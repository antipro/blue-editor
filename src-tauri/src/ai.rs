// AI 大模型后端：配置安全读写、OpenAI 兼容 SSE 流式解析、思考过程剥离与任务取消

use std::collections::HashMap;
use std::fs;
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use tauri::ipc::Channel;
use tauri::{AppHandle, State};

use crate::common::app_data_dir;

const CONFIG_FILE_NAME: &str = "ai-config.json";
const LOCK_FILE_NAME: &str = "ai-config.lock";
const DEFAULT_BASE_URL: &str = "https://api.openai.com/v1";
const DEFAULT_GHOST_DELAY_MS: u32 = 650;
const IDLE_STREAM_TIMEOUT: Duration = Duration::from_secs(90);
const STREAM_READ_TIMEOUT: Duration = Duration::from_secs(60);
const MAX_ERROR_BODY_BYTES: u64 = 16 * 1024;
const MAX_MODELS_BODY_BYTES: u64 = 2 * 1024 * 1024;
const MAX_SSE_LINE_BYTES: usize = 512 * 1024;

const GHOST_SYSTEM_PROMPT: &str = "你是专业中文 Markdown 写作续写助手。请严格遵循：\
1. 直接续写光标处后续的 Markdown 正文，不要重复光标前已有的文字。\
2. 禁止用 ```markdown 或任何代码块包裹输出。\
3. 禁止输出任何解释、开场白、客套话或元信息。\
4. 保持与上下文一致的语气、人称和格式，简洁自然，通常续写 1 到 2 句即可。";

const REWRITE_SYSTEM_PROMPT: &str = "你是专业中文 Markdown 编辑润色助手。请严格遵循：\
1. 直接输出改写后的 Markdown 正文。\
2. 禁止用 ```markdown 或任何代码块包裹整段输出。\
3. 禁止输出任何解释性开场白、说明、对照或总结。\
4. 保留原文中的链接、公式、行内代码等关键标记，除非用户明确要求修改。";

const CHAT_SYSTEM_PROMPT: &str = "你是 Blue Editor 内置的 Markdown 写作助手。回答请使用清晰、结构化的中文 Markdown，直接有用、避免冗余客套。";

// ---------- 对外契约类型 ----------

#[derive(Deserialize, Debug, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum AiTaskKind {
    GhostComplete,
    InlineRewrite,
    SidebarChat,
}

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(tag = "event", content = "data")]
pub enum StreamEvent {
    Delta(String),
    Reasoning(String),
    Done,
    Error(String),
}

#[derive(Deserialize, Serialize, Clone, Debug)]
pub struct ChatMessage {
    pub role: String,
    pub content: String,
}

// ---------- 持久化配置与脱敏返回 ----------

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase", default)]
struct StoredAiConfig {
    enabled: bool,
    base_url: String,
    api_key: String,
    chat_model: String,
    completion_separate: bool,
    completion_base_url: String,
    completion_api_key: String,
    completion_model: String,
    ghost_enabled: bool,
    ghost_delay_ms: u32,
    show_reasoning: bool,
}

impl Default for StoredAiConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            base_url: DEFAULT_BASE_URL.to_string(),
            api_key: String::new(),
            chat_model: String::new(),
            completion_separate: false,
            completion_base_url: String::new(),
            completion_api_key: String::new(),
            completion_model: String::new(),
            ghost_enabled: true,
            ghost_delay_ms: DEFAULT_GHOST_DELAY_MS,
            show_reasoning: true,
        }
    }
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct AiPublicConfig {
    pub enabled: bool,
    pub base_url: String,
    pub has_api_key: bool,
    pub api_key_hint: String,
    pub chat_model: String,
    pub completion_separate: bool,
    pub completion_base_url: String,
    pub completion_has_api_key: bool,
    pub completion_api_key_hint: String,
    pub completion_model: String,
    pub ghost_enabled: bool,
    pub ghost_delay_ms: u32,
    pub show_reasoning: bool,
    pub corrupted: bool,
}

#[derive(Deserialize, Debug, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct AiConfigPatch {
    pub enabled: Option<bool>,
    pub base_url: Option<String>,
    pub api_key: Option<String>,
    pub clear_api_key: Option<bool>,
    pub chat_model: Option<String>,
    pub completion_separate: Option<bool>,
    pub completion_base_url: Option<String>,
    pub completion_api_key: Option<String>,
    pub clear_completion_api_key: Option<bool>,
    pub completion_model: Option<String>,
    pub ghost_enabled: Option<bool>,
    pub ghost_delay_ms: Option<u32>,
    pub show_reasoning: Option<bool>,
}

fn mask_key(key: &str) -> String {
    let trimmed = key.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let chars: Vec<char> = trimmed.chars().collect();
    if chars.len() <= 8 {
        return "••••".to_string();
    }
    let prefix: String = chars[..3].iter().collect();
    let suffix: String = chars[chars.len() - 4..].iter().collect();
    format!("{prefix}••••{suffix}")
}

fn sanitize_api_key(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.chars().any(char::is_control) {
        return Err("API 密钥包含非法控制字符".into());
    }
    Ok(trimmed.to_string())
}

fn clamp_delay(ms: u32) -> u32 {
    ms.clamp(300, 2500)
}

fn to_public_config(cfg: &StoredAiConfig, corrupted: bool) -> AiPublicConfig {
    AiPublicConfig {
        enabled: cfg.enabled,
        base_url: cfg.base_url.clone(),
        has_api_key: !cfg.api_key.trim().is_empty(),
        api_key_hint: mask_key(&cfg.api_key),
        chat_model: cfg.chat_model.clone(),
        completion_separate: cfg.completion_separate,
        completion_base_url: cfg.completion_base_url.clone(),
        completion_has_api_key: !cfg.completion_api_key.trim().is_empty(),
        completion_api_key_hint: mask_key(&cfg.completion_api_key),
        completion_model: cfg.completion_model.clone(),
        ghost_enabled: cfg.ghost_enabled,
        ghost_delay_ms: clamp_delay(cfg.ghost_delay_ms),
        show_reasoning: cfg.show_reasoning,
        corrupted,
    }
}

fn config_path(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(app_data_dir(app)?.join(CONFIG_FILE_NAME))
}

fn with_locked_config<T>(
    path: &Path,
    action: impl FnOnce(Option<StoredAiConfig>, bool) -> Result<T, String>,
) -> Result<T, String> {
    static LOCK: Mutex<()> = Mutex::new(());
    let _guard = LOCK.lock().map_err(|e| format!("锁定 AI 配置失败: {e}"))?;
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("创建配置目录失败: {e}"))?;
    }
    let lock = fs::File::options()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .open(path.with_file_name(LOCK_FILE_NAME))
        .map_err(|e| format!("打开 AI 配置锁失败: {e}"))?;
    lock.lock().map_err(|e| format!("获取 AI 配置锁失败: {e}"))?;

    match fs::read(path) {
        Ok(bytes) => match serde_json::from_slice::<StoredAiConfig>(&bytes) {
            Ok(cfg) => action(Some(cfg), false),
            // 配置损坏时绝不清空覆盖原文件，只兜底运行并通知前端
            Err(_) => action(None, true),
        },
        Err(e) if e.kind() == io::ErrorKind::NotFound => action(None, false),
        Err(e) => Err(format!("读取 AI 配置失败: {e}")),
    }
}

fn write_config_atomic(path: &Path, cfg: &StoredAiConfig) -> Result<(), String> {
    let bytes = serde_json::to_vec_pretty(cfg).map_err(|e| format!("序列化 AI 配置失败: {e}"))?;
    let tmp = path.with_extension("json.tmp");
    match fs::remove_file(&tmp) {
        Err(e) if e.kind() != io::ErrorKind::NotFound => {
            return Err(format!("清理临时 AI 配置失败: {e}"));
        }
        _ => {}
    }
    let mut opts = fs::OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    let mut file = opts
        .open(&tmp)
        .map_err(|e| format!("创建临时 AI 配置失败: {e}"))?;
    let written = file.write_all(&bytes).and_then(|_| file.sync_all());
    drop(file);
    if let Err(e) = written.and_then(|_| fs::rename(&tmp, path)) {
        let _ = fs::remove_file(&tmp);
        return Err(format!("保存 AI 配置失败: {e}"));
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(path, fs::Permissions::from_mode(0o600));
    }
    Ok(())
}

fn read_stored_config_at(path: &Path) -> Result<(StoredAiConfig, bool), String> {
    with_locked_config(path, |cfg, corrupted| Ok((cfg.unwrap_or_default(), corrupted)))
}

fn update_config_at(path: &Path, patch: AiConfigPatch) -> Result<AiPublicConfig, String> {
    with_locked_config(path, |existing, corrupted| {
        if corrupted {
            return Err("AI 配置文件已损坏，为防止覆盖原文件已暂停写入，请检查或备份后重建 ai-config.json".into());
        }
        let mut cfg = existing.unwrap_or_default();
        if let Some(enabled) = patch.enabled {
            cfg.enabled = enabled;
        }
        if let Some(url) = patch.base_url {
            let trimmed = url.trim();
            if trimmed.is_empty() {
                cfg.base_url = DEFAULT_BASE_URL.to_string();
            } else {
                cfg.base_url = validate_base_url(trimmed)?;
            }
        }
        if patch.clear_api_key == Some(true) {
            cfg.api_key.clear();
        } else if let Some(key) = patch.api_key {
            let trimmed = sanitize_api_key(&key)?;
            if !trimmed.is_empty() {
                cfg.api_key = trimmed;
            }
        }
        if let Some(model) = patch.chat_model {
            cfg.chat_model = model.trim().to_string();
        }
        if let Some(sep) = patch.completion_separate {
            cfg.completion_separate = sep;
        }
        if let Some(url) = patch.completion_base_url {
            let trimmed = url.trim();
            cfg.completion_base_url = if trimmed.is_empty() {
                String::new()
            } else {
                validate_base_url(trimmed)?
            };
        }
        if patch.clear_completion_api_key == Some(true) {
            cfg.completion_api_key.clear();
        } else if let Some(key) = patch.completion_api_key {
            let trimmed = sanitize_api_key(&key)?;
            if !trimmed.is_empty() {
                cfg.completion_api_key = trimmed;
            }
        }
        if let Some(model) = patch.completion_model {
            cfg.completion_model = model.trim().to_string();
        }
        if let Some(on) = patch.ghost_enabled {
            cfg.ghost_enabled = on;
        }
        if let Some(delay) = patch.ghost_delay_ms {
            cfg.ghost_delay_ms = clamp_delay(delay);
        }
        if let Some(show) = patch.show_reasoning {
            cfg.show_reasoning = show;
        }
        write_config_atomic(path, &cfg)?;
        Ok(to_public_config(&cfg, false))
    })
}

// ---------- URL 与端点解析 ----------

fn validate_base_url(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.chars().any(char::is_control) {
        return Err("接口地址格式无效".into());
    }
    let parsed = tauri::Url::parse(trimmed).map_err(|_| "接口地址格式无效，请以 http:// 或 https:// 开头")?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return Err("接口地址只支持 http:// 或 https://".into());
    }
    if parsed.host_str().is_none_or(|h| h.trim().is_empty()) {
        return Err("接口地址缺少有效主机名".into());
    }
    Ok(trimmed.trim_end_matches('/').to_string())
}

fn chat_completions_url(base: &str) -> Result<String, String> {
    let normalized = validate_base_url(base)?;
    if normalized.ends_with("/chat/completions") {
        return Ok(normalized);
    }
    Ok(format!("{normalized}/chat/completions"))
}

fn models_url(base: &str) -> Result<String, String> {
    let normalized = validate_base_url(base)?;
    if let Some(stripped) = normalized.strip_suffix("/chat/completions") {
        return Ok(format!("{stripped}/models"));
    }
    if normalized.ends_with("/models") {
        return Ok(normalized);
    }
    Ok(format!("{normalized}/models"))
}

struct ResolvedEndpoint {
    base_url: String,
    api_key: String,
    model: String,
}

fn same_origin(a: &str, b: &str) -> bool {
    let (Ok(ua), Ok(ub)) = (tauri::Url::parse(a.trim()), tauri::Url::parse(b.trim())) else {
        return false;
    };
    ua.scheme() == ub.scheme()
        && ua.host_str() == ub.host_str()
        && ua.port_or_known_default() == ub.port_or_known_default()
}

fn resolve_aux_api_key(
    cfg: &StoredAiConfig,
    target_base_url: &str,
    api_key_override: Option<&str>,
    use_completion: bool,
) -> Result<String, String> {
    if let Some(k) = api_key_override.map(str::trim).filter(|s| !s.is_empty()) {
        return sanitize_api_key(k);
    }
    if use_completion && !cfg.completion_api_key.trim().is_empty() {
        let comp_base = if cfg.completion_base_url.trim().is_empty() {
            cfg.base_url.as_str()
        } else {
            cfg.completion_base_url.as_str()
        };
        if same_origin(target_base_url, comp_base) {
            return sanitize_api_key(&cfg.completion_api_key);
        }
    }
    // 仅在目标地址与已保存主接口同源时才复用主密钥，避免测试或拉取其他域名时泄露密钥
    if !cfg.api_key.trim().is_empty() && same_origin(target_base_url, &cfg.base_url) {
        return sanitize_api_key(&cfg.api_key);
    }
    Ok(String::new())
}

fn resolve_endpoint(cfg: &StoredAiConfig, task_kind: AiTaskKind) -> Result<ResolvedEndpoint, String> {
    if !cfg.enabled {
        return Err("尚未启用 AI 助手，请前往「设置中心 → AI 大模型」开启".into());
    }
    let use_completion = task_kind == AiTaskKind::GhostComplete && cfg.completion_separate;
    let base_url = if use_completion && !cfg.completion_base_url.trim().is_empty() {
        cfg.completion_base_url.trim().to_string()
    } else {
        cfg.base_url.trim().to_string()
    };
    let model = if use_completion && !cfg.completion_model.trim().is_empty() {
        cfg.completion_model.trim().to_string()
    } else {
        cfg.chat_model.trim().to_string()
    };
    let api_key = if use_completion {
        if !cfg.completion_api_key.trim().is_empty() {
            sanitize_api_key(&cfg.completion_api_key)?
        } else if cfg.completion_base_url.trim().is_empty() {
            sanitize_api_key(&cfg.api_key)?
        } else {
            // 独立的本地服务（如 Ollama）可能无需密钥，不把主站 Key 泄露过去
            String::new()
        }
    } else {
        sanitize_api_key(&cfg.api_key)?
    };
    if base_url.is_empty() {
        return Err("请先填写大模型接口地址".into());
    }
    if model.is_empty() {
        return Err("请先填写模型名称".into());
    }
    Ok(ResolvedEndpoint {
        base_url: validate_base_url(&base_url)?,
        api_key,
        model,
    })
}

// ---------- 任务管理 ----------

pub struct AiState {
    agent: ureq::Agent,
    tasks: Arc<Mutex<HashMap<String, Arc<AtomicBool>>>>,
}

impl Default for AiState {
    fn default() -> Self {
        let agent = ureq::AgentBuilder::new()
            .timeout_connect(Duration::from_secs(15))
            // 避免慢首字模型或本地冷启动在响应头阶段误超时；取消后由 AtomicBool 在下一个分片立即中止
            .timeout_read(STREAM_READ_TIMEOUT)
            .redirects(3)
            .build();
        Self {
            agent,
            tasks: Arc::new(Mutex::new(HashMap::new())),
        }
    }
}

struct TaskGuard {
    tasks: Arc<Mutex<HashMap<String, Arc<AtomicBool>>>>,
    request_id: String,
    token: Arc<AtomicBool>,
}

impl Drop for TaskGuard {
    fn drop(&mut self) {
        if let Ok(mut map) = self.tasks.lock() {
            if map.get(&self.request_id).is_some_and(|t| Arc::ptr_eq(t, &self.token)) {
                map.remove(&self.request_id);
            }
        }
    }
}

// ---------- 思考标签 <think>...</think> 流式剥离器 ----------

struct ThinkTagFilter {
    in_think: bool,
    pending: String,
}

impl ThinkTagFilter {
    fn new() -> Self {
        Self {
            in_think: false,
            pending: String::new(),
        }
    }

    fn feed(&mut self, chunk: &str) -> (String, String) {
        self.pending.push_str(chunk);
        let mut content = String::new();
        let mut reasoning = String::new();

        loop {
            let tag = if self.in_think { "</think>" } else { "<think>" };
            if let Some(pos) = self.pending.find(tag) {
                let before = &self.pending[..pos];
                if self.in_think {
                    reasoning.push_str(before);
                } else {
                    content.push_str(before);
                }
                self.pending.drain(..pos + tag.len());
                self.in_think = !self.in_think;
                continue;
            }
            let keep = partial_suffix_len(&self.pending, tag);
            let flush_len = self.pending.len() - keep;
            if flush_len > 0 {
                let part = &self.pending[..flush_len];
                if self.in_think {
                    reasoning.push_str(part);
                } else {
                    content.push_str(part);
                }
                self.pending.drain(..flush_len);
            }
            break;
        }
        (content, reasoning)
    }

    fn flush(&mut self) -> (String, String) {
        if self.pending.is_empty() {
            return (String::new(), String::new());
        }
        let rest = std::mem::take(&mut self.pending);
        if self.in_think {
            (String::new(), rest)
        } else {
            (rest, String::new())
        }
    }
}

/// 返回 haystack 末尾与 needle 真前缀重合的最大字节长度（均按 UTF-8 边界）
fn partial_suffix_len(haystack: &str, needle: &str) -> usize {
    let max_len = haystack.len().min(needle.len().saturating_sub(1));
    for len in (1..=max_len).rev() {
        let start = haystack.len() - len;
        if haystack.is_char_boundary(start) && needle.starts_with(&haystack[start..]) {
            return len;
        }
    }
    0
}

// ---------- SSE 解析与 HTTP 错误处理 ----------

#[derive(Debug, PartialEq, Eq)]
enum SseLineOutcome {
    Continue,
    Done,
    Chunk { content: String, reasoning: String },
}

fn parse_sse_line(raw_line: &str) -> SseLineOutcome {
    let line = raw_line.trim_end_matches(['\r', '\n']);
    if line.is_empty() || line.starts_with(':') {
        return SseLineOutcome::Continue;
    }
    let Some(data) = line.strip_prefix("data:") else {
        return SseLineOutcome::Continue;
    };
    let payload = data.trim();
    if payload.is_empty() {
        return SseLineOutcome::Continue;
    }
    if payload == "[DONE]" {
        return SseLineOutcome::Done;
    }
    let Ok(json) = serde_json::from_str::<serde_json::Value>(payload) else {
        return SseLineOutcome::Continue;
    };
    let delta = &json["choices"][0]["delta"];
    let content = delta["content"].as_str().unwrap_or_default().to_string();
    let reasoning = delta["reasoning_content"]
        .as_str()
        .or_else(|| delta["reasoning"].as_str())
        .unwrap_or_default()
        .to_string();
    if content.is_empty() && reasoning.is_empty() {
        return SseLineOutcome::Continue;
    }
    SseLineOutcome::Chunk { content, reasoning }
}

fn extract_http_error(status: u16, body: &str) -> String {
    let parsed_msg = serde_json::from_str::<serde_json::Value>(body)
        .ok()
        .and_then(|v| {
            v["error"]["message"]
                .as_str()
                .or_else(|| v["message"].as_str())
                .map(|s| s.trim().to_string())
        })
        .filter(|s| !s.is_empty());
    let detail = parsed_msg
        .unwrap_or_else(|| body.trim().chars().take(180).collect());
    match status {
        401 | 403 => {
            if detail.is_empty() {
                format!("接口鉴权失败（HTTP {status}），请检查 API 密钥")
            } else {
                format!("接口鉴权失败（HTTP {status}）：{detail}")
            }
        }
        404 => format!("接口地址或模型不存在（HTTP 404），请检查 Base URL 与模型名称"),
        429 => {
            if detail.is_empty() {
                "请求过于频繁或额度不足（HTTP 429），请稍后再试".into()
            } else {
                format!("请求受限（HTTP 429）：{detail}")
            }
        }
        _ => {
            if detail.is_empty() {
                format!("模型接口返回错误（HTTP {status}）")
            } else {
                format!("模型接口错误（HTTP {status}）：{detail}")
            }
        }
    }
}

fn read_response_body_limited(resp: ureq::Response, limit: u64) -> String {
    let mut buf = Vec::new();
    let _ = resp.into_reader().take(limit).read_to_end(&mut buf);
    String::from_utf8_lossy(&buf).into_owned()
}

fn build_request_body(task_kind: AiTaskKind, model: &str, messages: &[ChatMessage]) -> serde_json::Value {
    let has_system = messages.iter().any(|m| m.role == "system");
    let mut payload_messages: Vec<serde_json::Value> = Vec::with_capacity(messages.len() + 1);
    if !has_system {
        let sys = match task_kind {
            AiTaskKind::GhostComplete => GHOST_SYSTEM_PROMPT,
            AiTaskKind::InlineRewrite => REWRITE_SYSTEM_PROMPT,
            AiTaskKind::SidebarChat => CHAT_SYSTEM_PROMPT,
        };
        payload_messages.push(serde_json::json!({ "role": "system", "content": sys }));
    }
    for m in messages {
        if m.content.trim().is_empty() && m.role != "assistant" {
            continue;
        }
        let role = match m.role.as_str() {
            "system" | "user" | "assistant" => m.role.as_str(),
            _ => "user",
        };
        payload_messages.push(serde_json::json!({ "role": role, "content": m.content }));
    }

    let mut body = serde_json::json!({
        "model": model,
        "messages": payload_messages,
        "stream": true,
    });
    match task_kind {
        AiTaskKind::GhostComplete => {
            body["temperature"] = serde_json::json!(0.3);
            body["max_tokens"] = serde_json::json!(180);
        }
        AiTaskKind::InlineRewrite => {
            body["temperature"] = serde_json::json!(0.4);
            body["max_tokens"] = serde_json::json!(2048);
        }
        AiTaskKind::SidebarChat => {
            body["temperature"] = serde_json::json!(0.7);
        }
    }
    body
}

/// 逐行读取 SSE 流，支持定时检查取消标记与空闲超时，同时安全处理跨包 UTF-8 字符
fn stream_sse_reader(
    reader: &mut dyn Read,
    cancelled: &AtomicBool,
    idle_timeout: Duration,
    mut on_line: impl FnMut(&str) -> bool,
) -> Result<(), String> {
    let mut chunk_buf = [0u8; 4096];
    let mut line_buf: Vec<u8> = Vec::new();
    let mut last_activity = Instant::now();

    loop {
        if cancelled.load(Ordering::Acquire) {
            return Ok(());
        }
        match reader.read(&mut chunk_buf) {
            Ok(0) => {
                if !line_buf.is_empty() {
                    let line = String::from_utf8_lossy(&line_buf);
                    let _ = on_line(&line);
                }
                return Ok(());
            }
            Ok(n) => {
                last_activity = Instant::now();
                line_buf.extend_from_slice(&chunk_buf[..n]);
                if line_buf.len() > MAX_SSE_LINE_BYTES {
                    return Err("模型返回的单条数据过大，已中止接收".into());
                }
                while let Some(pos) = line_buf.iter().position(|&b| b == b'\n') {
                    let line_bytes: Vec<u8> = line_buf.drain(..=pos).collect();
                    let line = String::from_utf8_lossy(&line_bytes);
                    if !on_line(&line) {
                        return Ok(());
                    }
                }
            }
            Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
            Err(e) if matches!(e.kind(), io::ErrorKind::TimedOut | io::ErrorKind::WouldBlock) => {
                if cancelled.load(Ordering::Acquire) {
                    return Ok(());
                }
                if last_activity.elapsed() >= idle_timeout {
                    return Err("等待模型响应超时，请检查网络或服务状态".into());
                }
                continue;
            }
            Err(e) => {
                if cancelled.load(Ordering::Acquire) {
                    return Ok(());
                }
                return Err(format!("读取模型流失败: {e}"));
            }
        }
    }
}

fn dispatch_filtered_chunk(
    content: &str,
    reasoning: &str,
    task_kind: AiTaskKind,
    show_reasoning: bool,
    filter: &mut ThinkTagFilter,
    emit: &mut impl FnMut(StreamEvent) -> bool,
) -> bool {
    if !reasoning.is_empty() && task_kind == AiTaskKind::SidebarChat && show_reasoning {
        if !emit(StreamEvent::Reasoning(reasoning.to_string())) {
            return false;
        }
    }
    if !content.is_empty() {
        let (clean_content, extracted_reasoning) = filter.feed(content);
        if !extracted_reasoning.is_empty() && task_kind == AiTaskKind::SidebarChat && show_reasoning {
            if !emit(StreamEvent::Reasoning(extracted_reasoning)) {
                return false;
            }
        }
        if !clean_content.is_empty() && !emit(StreamEvent::Delta(clean_content)) {
            return false;
        }
    }
    true
}

fn run_stream_request(
    agent: &ureq::Agent,
    endpoint: &ResolvedEndpoint,
    task_kind: AiTaskKind,
    show_reasoning: bool,
    messages: &[ChatMessage],
    cancelled: &AtomicBool,
    mut emit: impl FnMut(StreamEvent) -> bool,
) {
    if cancelled.load(Ordering::Acquire) {
        return;
    }
    let url = match chat_completions_url(&endpoint.base_url) {
        Ok(u) => u,
        Err(e) => {
            let _ = emit(StreamEvent::Error(e));
            return;
        }
    };
    let body = build_request_body(task_kind, &endpoint.model, messages);
    let mut req = agent
        .post(&url)
        .set("Content-Type", "application/json")
        .set("Accept", "text/event-stream");
    if !endpoint.api_key.is_empty() {
        req = req.set("Authorization", &format!("Bearer {}", endpoint.api_key));
    }

    let resp = match req.send_json(body) {
        Ok(r) => r,
        Err(ureq::Error::Status(status, r)) => {
            if !cancelled.load(Ordering::Acquire) {
                let err_body = read_response_body_limited(r, MAX_ERROR_BODY_BYTES);
                let _ = emit(StreamEvent::Error(extract_http_error(status, &err_body)));
            }
            return;
        }
        Err(ureq::Error::Transport(t)) => {
            if !cancelled.load(Ordering::Acquire) {
                let _ = emit(StreamEvent::Error(format!("无法连接大模型接口：{t}")));
            }
            return;
        }
    };

    if cancelled.load(Ordering::Acquire) {
        return;
    }

    let mut filter = ThinkTagFilter::new();
    let mut stopped_by_client = false;
    let mut reader = resp.into_reader();
    let result = stream_sse_reader(&mut reader, cancelled, IDLE_STREAM_TIMEOUT, |line| {
        if cancelled.load(Ordering::Acquire) {
            stopped_by_client = true;
            return false;
        }
        match parse_sse_line(line) {
            SseLineOutcome::Continue => true,
            SseLineOutcome::Done => false,
            SseLineOutcome::Chunk { content, reasoning } => {
                let keep_going = dispatch_filtered_chunk(
                    &content,
                    &reasoning,
                    task_kind,
                    show_reasoning,
                    &mut filter,
                    &mut emit,
                );
                if !keep_going {
                    stopped_by_client = true;
                }
                keep_going
            }
        }
    });

    if cancelled.load(Ordering::Acquire) || stopped_by_client {
        return;
    }
    if let Err(err) = result {
        let _ = emit(StreamEvent::Error(err));
        return;
    }

    let (tail_content, tail_reasoning) = filter.flush();
    if !tail_reasoning.is_empty() && task_kind == AiTaskKind::SidebarChat && show_reasoning {
        let _ = emit(StreamEvent::Reasoning(tail_reasoning));
    }
    if !tail_content.is_empty() {
        let _ = emit(StreamEvent::Delta(tail_content));
    }
    let _ = emit(StreamEvent::Done);
}

// ---------- Tauri 命令 ----------

#[tauri::command]
pub fn ai_config_get(app: AppHandle) -> Result<AiPublicConfig, String> {
    let path = config_path(&app)?;
    let (cfg, corrupted) = read_stored_config_at(&path)?;
    Ok(to_public_config(&cfg, corrupted))
}

#[tauri::command]
pub fn ai_config_set(app: AppHandle, patch: AiConfigPatch) -> Result<AiPublicConfig, String> {
    let path = config_path(&app)?;
    update_config_at(&path, patch)
}

#[tauri::command]
pub fn ai_stream_start(
    app: AppHandle,
    request_id: String,
    task_kind: AiTaskKind,
    messages: Vec<ChatMessage>,
    on_event: Channel<StreamEvent>,
    state: State<'_, AiState>,
) -> Result<(), String> {
    let req_id = request_id.trim().to_string();
    if req_id.is_empty() {
        return Err("请求编号不能为空".into());
    }
    let path = config_path(&app)?;
    let (cfg, _) = read_stored_config_at(&path)?;
    let endpoint = resolve_endpoint(&cfg, task_kind)?;
    if task_kind == AiTaskKind::GhostComplete && !cfg.ghost_enabled {
        return Err("已关闭幽灵文本自动补全".into());
    }
    let show_reasoning = cfg.show_reasoning;

    let token = Arc::new(AtomicBool::new(false));
    {
        let mut map = state.tasks.lock().map_err(|e| format!("任务队列异常: {e}"))?;
        if let Some(prev) = map.insert(req_id.clone(), Arc::clone(&token)) {
            prev.store(true, Ordering::Release);
        }
    }

    let agent = state.agent.clone();
    let tasks = Arc::clone(&state.tasks);
    std::thread::spawn(move || {
        let _guard = TaskGuard {
            tasks,
            request_id: req_id,
            token: Arc::clone(&token),
        };
        run_stream_request(
            &agent,
            &endpoint,
            task_kind,
            show_reasoning,
            &messages,
            &token,
            |ev| on_event.send(ev).is_ok(),
        );
    });
    Ok(())
}

#[tauri::command]
pub fn ai_stream_cancel(request_id: String, state: State<'_, AiState>) -> Result<(), String> {
    let mut map = state.tasks.lock().map_err(|e| format!("任务队列异常: {e}"))?;
    if let Some(token) = map.remove(request_id.trim()) {
        token.store(true, Ordering::Release);
    }
    Ok(())
}

fn parse_models_json(body: &str) -> Result<Vec<String>, String> {
    let json: serde_json::Value =
        serde_json::from_str(body).map_err(|_| "模型列表响应不是有效的 JSON 格式".to_string())?;
    let mut ids: Vec<String> = json["data"]
        .as_array()
        .map(|arr| {
            arr.iter()
                .filter_map(|item| item["id"].as_str().map(|s| s.trim().to_string()))
                .filter(|s| !s.is_empty())
                .collect()
        })
        .unwrap_or_default();
    ids.sort();
    ids.dedup();
    Ok(ids)
}

#[tauri::command]
pub async fn ai_list_models(
    app: AppHandle,
    base_url_override: Option<String>,
    api_key_override: Option<String>,
    use_completion_key: Option<bool>,
) -> Result<Vec<String>, String> {
    let path = config_path(&app)?;
    let (cfg, _) = read_stored_config_at(&path)?;
    let use_comp = use_completion_key == Some(true);
    let base_raw = base_url_override
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| {
            if use_comp && !cfg.completion_base_url.trim().is_empty() {
                cfg.completion_base_url.clone()
            } else {
                cfg.base_url.clone()
            }
        });
    let url = models_url(&base_raw)?;
    let api_key = resolve_aux_api_key(&cfg, &base_raw, api_key_override.as_deref(), use_comp)?;

    tauri::async_runtime::spawn_blocking(move || {
        let agent = ureq::AgentBuilder::new()
            .timeout_connect(Duration::from_secs(10))
            .timeout_read(Duration::from_secs(15))
            .redirects(3)
            .build();
        let mut req = agent.get(&url).set("Accept", "application/json");
        if !api_key.is_empty() {
            req = req.set("Authorization", &format!("Bearer {api_key}"));
        }
        match req.call() {
            Ok(resp) => {
                let body = read_response_body_limited(resp, MAX_MODELS_BODY_BYTES);
                parse_models_json(&body)
            }
            Err(ureq::Error::Status(status, resp)) => {
                let body = read_response_body_limited(resp, MAX_ERROR_BODY_BYTES);
                Err(extract_http_error(status, &body))
            }
            Err(ureq::Error::Transport(t)) => Err(format!("连接模型列表接口失败：{t}")),
        }
    })
    .await
    .map_err(|e| format!("拉取模型列表异常：{e}"))?
}

#[tauri::command]
pub async fn ai_test_connection(
    app: AppHandle,
    target: Option<String>,
    base_url_override: Option<String>,
    model_override: Option<String>,
    api_key_override: Option<String>,
) -> Result<String, String> {
    let path = config_path(&app)?;
    let (cfg, _) = read_stored_config_at(&path)?;
    let is_completion = target.as_deref() == Some("completion");
    let base_raw = base_url_override
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| {
            if is_completion && !cfg.completion_base_url.trim().is_empty() {
                cfg.completion_base_url.clone()
            } else {
                cfg.base_url.clone()
            }
        });
    let model = model_override
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| {
            if is_completion && !cfg.completion_model.trim().is_empty() {
                cfg.completion_model.clone()
            } else {
                cfg.chat_model.clone()
            }
        });
    let api_key = resolve_aux_api_key(&cfg, &base_raw, api_key_override.as_deref(), is_completion)?;

    let url = chat_completions_url(&base_raw)?;
    if model.is_empty() {
        return Err("请先填写模型名称".into());
    }

    tauri::async_runtime::spawn_blocking(move || {
        let start = Instant::now();
        let agent = ureq::AgentBuilder::new()
            .timeout_connect(Duration::from_secs(10))
            .timeout_read(Duration::from_secs(20))
            .redirects(3)
            .build();
        let mut req = agent
            .post(&url)
            .set("Content-Type", "application/json")
            .set("Accept", "application/json");
        if !api_key.is_empty() {
            req = req.set("Authorization", &format!("Bearer {api_key}"));
        }
        let body = serde_json::json!({
            "model": model,
            "messages": [{ "role": "user", "content": "回复OK" }],
            "max_tokens": 8,
            "temperature": 0,
            "stream": false,
        });
        match req.send_json(body) {
            Ok(resp) => {
                let text = read_response_body_limited(resp, MAX_ERROR_BODY_BYTES);
                if serde_json::from_str::<serde_json::Value>(&text).is_err() {
                    return Err("连接成功，但接口返回的不是标准 OpenAI 兼容 JSON".into());
                }
                Ok(format!("连接正常（{} ms）", start.elapsed().as_millis()))
            }
            Err(ureq::Error::Status(status, resp)) => {
                let err_body = read_response_body_limited(resp, MAX_ERROR_BODY_BYTES);
                Err(extract_http_error(status, &err_body))
            }
            Err(ureq::Error::Transport(t)) => Err(format!("连接失败：{t}")),
        }
    })
    .await
    .map_err(|e| format!("测试连接异常：{e}"))?
}

// ---------- 单元测试 ----------

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::TcpListener;
    use std::sync::atomic::AtomicU64;

    static SEQ: AtomicU64 = AtomicU64::new(0);

    fn temp_config_path() -> (PathBuf, PathBuf) {
        let n = SEQ.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "blue-ai-test-{}-{}-{}",
            std::process::id(),
            crate::common::now_ms(),
            n
        ));
        fs::create_dir_all(&dir).unwrap();
        let file = dir.join(CONFIG_FILE_NAME);
        (dir, file)
    }

    #[test]
    fn config_roundtrip_masks_keys_and_preserves_unpatched_secrets() {
        let (dir, path) = temp_config_path();
        let initial = update_config_at(
            &path,
            AiConfigPatch {
                enabled: Some(true),
                base_url: Some("https://api.deepseek.com/v1/".into()),
                api_key: Some("sk-1234567890abcdef".into()),
                chat_model: Some("deepseek-chat".into()),
                ghost_delay_ms: Some(100),
                ..Default::default()
            },
        )
        .unwrap();
        assert!(initial.enabled);
        assert!(initial.has_api_key);
        assert_eq!(initial.api_key_hint, "sk-••••cdef");
        assert_eq!(initial.base_url, "https://api.deepseek.com/v1");
        assert_eq!(initial.ghost_delay_ms, 300);

        // 留空保存不应清空已保存密钥
        let updated = update_config_at(
            &path,
            AiConfigPatch {
                api_key: Some("   ".into()),
                chat_model: Some("deepseek-reasoner".into()),
                ..Default::default()
            },
        )
        .unwrap();
        assert!(updated.has_api_key);
        assert_eq!(updated.chat_model, "deepseek-reasoner");

        // 显式清除
        let cleared = update_config_at(
            &path,
            AiConfigPatch {
                clear_api_key: Some(true),
                ..Default::default()
            },
        )
        .unwrap();
        assert!(!cleared.has_api_key);
        assert_eq!(cleared.api_key_hint, "");
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn corrupted_config_is_not_overwritten() {
        let (dir, path) = temp_config_path();
        fs::write(&path, "{broken").unwrap();
        let (cfg, corrupted) = read_stored_config_at(&path).unwrap();
        assert!(corrupted);
        assert!(!cfg.enabled);
        assert!(update_config_at(&path, AiConfigPatch { enabled: Some(true), ..Default::default() }).is_err());
        assert_eq!(fs::read_to_string(&path).unwrap(), "{broken");
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn think_tag_filter_handles_split_boundaries() {
        let mut filter = ThinkTagFilter::new();
        let (c1, r1) = filter.feed("先说<th");
        assert_eq!(c1, "先说");
        assert_eq!(r1, "");
        let (c2, r2) = filter.feed("ink>内部推");
        assert_eq!(c2, "");
        assert_eq!(r2, "内部推");
        let (c3, r3) = filter.feed("理</thi");
        assert_eq!(c3, "");
        assert_eq!(r3, "理");
        let (c4, r4) = filter.feed("nk>最终正文");
        assert_eq!(c4, "最终正文");
        assert_eq!(r4, "");
        let (tc, tr) = filter.flush();
        assert_eq!((tc.as_str(), tr.as_str()), ("", ""));

        // 非标签的 '<' 必须在 flush 时原样保留
        let mut f2 = ThinkTagFilter::new();
        let (a, _) = f2.feed("a <th");
        assert_eq!(a, "a ");
        let (tail, _) = f2.flush();
        assert_eq!(tail, "<th");
    }

    #[test]
    fn sse_parser_extracts_content_reasoning_and_done() {
        assert_eq!(parse_sse_line("\n"), SseLineOutcome::Continue);
        assert_eq!(parse_sse_line(": keepalive\n"), SseLineOutcome::Continue);
        assert_eq!(parse_sse_line("data: [DONE]\r\n"), SseLineOutcome::Done);
        assert_eq!(
            parse_sse_line(r#"data: {"choices":[{"delta":{"reasoning_content":"想"}}]}"#),
            SseLineOutcome::Chunk {
                content: String::new(),
                reasoning: "想".into(),
            }
        );
        assert_eq!(
            parse_sse_line(r#"data: {"choices":[{"delta":{"content":"你好"}}]}"#),
            SseLineOutcome::Chunk {
                content: "你好".into(),
                reasoning: String::new(),
            }
        );
    }

    #[test]
    fn url_helpers_handle_openai_compatible_shapes() {
        assert_eq!(
            chat_completions_url("http://127.0.0.1:11434/v1/").unwrap(),
            "http://127.0.0.1:11434/v1/chat/completions"
        );
        assert_eq!(
            chat_completions_url("https://example.com/v1/chat/completions").unwrap(),
            "https://example.com/v1/chat/completions"
        );
        assert_eq!(
            models_url("https://example.com/v1/chat/completions").unwrap(),
            "https://example.com/v1/models"
        );
        assert!(validate_base_url("file:///etc/passwd").is_err());
    }

    #[test]
    fn streaming_parses_chunked_sse_strips_think_and_respects_cancel() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
            // 完整读取 HTTP 请求（头 + Content-Length 正文），避免 Windows 丢弃未读缓冲触发 TCP RST (10054)
            let mut req_data = Vec::new();
            let mut tmp = [0u8; 4096];
            let header_end = loop {
                match stream.read(&mut tmp) {
                    Ok(0) => break None,
                    Ok(n) => {
                        req_data.extend_from_slice(&tmp[..n]);
                        if let Some(pos) = req_data.windows(4).position(|w| w == b"\r\n\r\n") {
                            break Some(pos + 4);
                        }
                    }
                    Err(_) => break None,
                }
            };
            if let Some(h_end) = header_end {
                let headers = String::from_utf8_lossy(&req_data[..h_end]);
                let content_len = headers
                    .lines()
                    .find_map(|line| {
                        let (k, v) = line.split_once(':')?;
                        k.eq_ignore_ascii_case("content-length")
                            .then(|| v.trim().parse::<usize>().ok())
                            .flatten()
                    })
                    .unwrap_or(0);
                while req_data.len() < h_end + content_len {
                    match stream.read(&mut tmp) {
                        Ok(0) | Err(_) => break,
                        Ok(n) => req_data.extend_from_slice(&tmp[..n]),
                    }
                }
            }
            let header = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\n";
            stream.write_all(header.as_bytes()).unwrap();
            stream.flush().unwrap();
            std::thread::sleep(Duration::from_millis(80));
            let chunk1 = "data: {\"choices\":[{\"delta\":{\"content\":\"<think>思考中</think>你好\"}}]}\n\n";
            let chunk2 = "data: {\"choices\":[{\"delta\":{\"content\":\"世界\"}}]}\n\n";
            let done = "data: [DONE]\n\n";
            stream.write_all(chunk1.as_bytes()).unwrap();
            stream.write_all(chunk2.as_bytes()).unwrap();
            stream.write_all(done.as_bytes()).unwrap();
            stream.flush().unwrap();
            // 优雅半关闭写端并等待客户端读完收尾，防止 Windows 直接 RST 截断最后几包
            let _ = stream.shutdown(std::net::Shutdown::Write);
            let mut sink = [0u8; 256];
            while let Ok(n) = stream.read(&mut sink) {
                if n == 0 {
                    break;
                }
            }
        });

        let state = AiState::default();
        let endpoint = ResolvedEndpoint {
            base_url: format!("http://{addr}/v1"),
            api_key: String::new(),
            model: "test-model".into(),
        };
        let cancelled = AtomicBool::new(false);
        let mut events = Vec::new();
        run_stream_request(
            &state.agent,
            &endpoint,
            AiTaskKind::GhostComplete,
            true,
            &[ChatMessage { role: "user".into(), content: "hi".into() }],
            &cancelled,
            |ev| {
                events.push(ev);
                true
            },
        );
        server.join().unwrap();
        assert_eq!(
            events,
            vec![
                StreamEvent::Delta("你好".into()),
                StreamEvent::Delta("世界".into()),
                StreamEvent::Done,
            ]
        );
    }

    #[test]
    fn aux_api_key_only_reuses_saved_secret_for_same_origin() {
        let cfg = StoredAiConfig {
            enabled: true,
            base_url: "https://api.openai.com/v1".into(),
            api_key: "sk-main".into(),
            completion_separate: true,
            completion_base_url: "https://comp.example.com/v1".into(),
            completion_api_key: "sk-comp".into(),
            ..Default::default()
        };
        assert_eq!(resolve_aux_api_key(&cfg, "https://api.openai.com/v2", None, false).unwrap(), "sk-main");
        assert_eq!(resolve_aux_api_key(&cfg, "https://evil.example.net/v1", None, false).unwrap(), "");
        assert_eq!(resolve_aux_api_key(&cfg, "https://comp.example.com/v1", None, true).unwrap(), "sk-comp");
        assert_eq!(resolve_aux_api_key(&cfg, "http://127.0.0.1:11434/v1", None, true).unwrap(), "");
        assert_eq!(resolve_aux_api_key(&cfg, "http://127.0.0.1:11434/v1", Some("sk-override"), false).unwrap(), "sk-override");
    }

    #[test]
    fn rejects_control_chars_in_api_key() {
        assert!(sanitize_api_key("sk-abc\r\nX-Injected: 1").is_err());
        assert_eq!(sanitize_api_key("  sk-valid  ").unwrap(), "sk-valid");
    }

    #[test]
    fn completion_endpoint_does_not_leak_primary_key_to_different_host() {
        let cfg = StoredAiConfig {
            enabled: true,
            base_url: "https://api.openai.com/v1".into(),
            api_key: "sk-primary-secret".into(),
            chat_model: "gpt-4o-mini".into(),
            completion_separate: true,
            completion_base_url: "http://127.0.0.1:11434/v1".into(),
            completion_api_key: String::new(),
            completion_model: "qwen2.5:1.5b".into(),
            ..Default::default()
        };
        let ep = resolve_endpoint(&cfg, AiTaskKind::GhostComplete).unwrap();
        assert_eq!(ep.base_url, "http://127.0.0.1:11434/v1");
        assert_eq!(ep.model, "qwen2.5:1.5b");
        assert_eq!(ep.api_key, "");

        let cfg_same_host = StoredAiConfig {
            completion_base_url: String::new(),
            ..cfg
        };
        let ep2 = resolve_endpoint(&cfg_same_host, AiTaskKind::GhostComplete).unwrap();
        assert_eq!(ep2.api_key, "sk-primary-secret");
    }
}
