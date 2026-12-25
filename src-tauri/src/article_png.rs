// 整篇文档导出长图（PNG）：输入校验、任务取消、安全保存与平台渲染调度

use std::fs;
use std::io::{self, ErrorKind, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{mpsc, Arc, LazyLock, Mutex};
use std::time::{Duration, Instant};

use serde::Deserialize;

use crate::common::{has_ext, now_ms, MD_EXTS};

#[cfg(target_os = "macos")]
mod macos;
#[cfg(target_os = "macos")]
use macos::render_png;
#[cfg(windows)]
mod windows;
#[cfg(windows)]
use windows::render_png;

// ---------- 常量 ----------

pub(crate) const ALLOWED_WIDTHS: [u32; 2] = [375, 800];
pub(crate) const MAX_SOURCE_BYTES: usize = 24 * 1024 * 1024;
pub(crate) const MAX_OUTPUT_HEIGHT: u64 = 12_000;
pub(crate) const MAX_OUTPUT_PIXELS: u64 = 19_200_000;
pub(crate) const RENDER_TIMEOUT: Duration = Duration::from_secs(30);
pub(crate) const MAX_PNG_BYTES: usize = 20 * 1024 * 1024;
pub(crate) const MAX_PNG_DIMENSION: u32 = 20_000;

pub(crate) const MSG_TOO_LONG_MOBILE: &str = "这篇内容太长，试试切换桌面版，或改用导出 PDF";
pub(crate) const MSG_TOO_LONG_DESKTOP: &str = "文章太长，请分篇保存或改用导出 PDF";
pub(crate) const MSG_CANCELED: &str = "导出已取消";
pub(crate) const MSG_PREEMPTED: &str = "导出任务已被新的导出请求取消";
pub(crate) const MSG_TIMEOUT: &str = "导出超时（30 秒）";

const SAVE_PATH_HEADER: &str = "x-blue-save-path";
const MAX_SAVE_PATH_HEADER_BYTES: usize = 8192;
/// JSON 通道 Base64 文本长度上限，覆盖 MAX_PNG_BYTES 原始字节编码后的最大长度
const MAX_PNG_BASE64_BYTES: usize = (MAX_PNG_BYTES / 3 + 2) * 4;

pub(crate) const STATIC_CSP: &str = "default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; base-uri 'none'; form-action 'none';";

const BASE_CSS: &str = r#"html, body { margin: 0; padding: 0; background: #ffffff; }
html { -webkit-text-size-adjust: 100%; scrollbar-width: none; }
::-webkit-scrollbar { width: 0; height: 0; display: none; }
img { max-width: 100%; height: auto; }"#;

// ---------- 输入校验与静态 HTML 拼接 ----------

pub(crate) fn validate_job_id(job_id: &str) -> Result<(), String> {
    if job_id.is_empty()
        || job_id.len() > 128
        || !job_id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    {
        return Err("任务编号无效：需为 1-128 位字母、数字、短横线或下划线".to_string());
    }
    Ok(())
}

pub(crate) fn validate_width(width: u32) -> Result<(), String> {
    if ALLOWED_WIDTHS.contains(&width) {
        Ok(())
    } else {
        Err("仅支持导出手机版（375）或桌面版（800）长图".to_string())
    }
}

/// 去掉 CSS 注释与空白后转小写，用于拦截外部资源引用
fn compact_css_for_check(css: &str) -> String {
    let lower = css.to_ascii_lowercase();
    let bytes = lower.as_bytes();
    let mut compact = String::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if i + 1 < bytes.len() && bytes[i] == b'/' && bytes[i + 1] == b'*' {
            i += 2;
            while i + 1 < bytes.len() && !(bytes[i] == b'*' && bytes[i + 1] == b'/') {
                i += 1;
            }
            i = (i + 2).min(bytes.len());
        } else if bytes[i].is_ascii_whitespace() {
            i += 1;
        } else {
            compact.push(bytes[i] as char);
            i += 1;
        }
    }
    compact
}

pub(crate) fn validate_css(css: &str) -> Result<(), String> {
    if css.to_ascii_lowercase().contains("</style") {
        return Err("样式内容包含非法标签，已拒绝导出".to_string());
    }
    let compact = compact_css_for_check(css);
    for pattern in [
        "@import",
        "url(http",
        "url(//",
        "url('http",
        "url(\"http",
        "url('//",
        "url(\"//",
    ] {
        if compact.contains(pattern) {
            return Err("样式内容不允许引用外部资源".to_string());
        }
    }
    Ok(())
}

pub(crate) fn validate_render_input(
    job_id: &str,
    width: u32,
    body: &str,
    css: &str,
) -> Result<(), String> {
    validate_job_id(job_id)?;
    validate_width(width)?;
    let total = body
        .len()
        .checked_add(css.len())
        .ok_or_else(|| "正文与样式合计超过 24 MB 上限，请精简后再导出".to_string())?;
    if total > MAX_SOURCE_BYTES {
        return Err("正文与样式合计超过 24 MB 上限，请精简后再导出".to_string());
    }
    validate_css(css)?;
    Ok(())
}

pub(crate) fn build_document_html(width: u32, body: &str, css: &str) -> String {
    format!(
        "<!doctype html>\n<html lang=\"zh-CN\">\n<head>\n<meta charset=\"utf-8\">\n<meta http-equiv=\"Content-Security-Policy\" content=\"{STATIC_CSP}\">\n<meta name=\"viewport\" content=\"width={width}, initial-scale=1\">\n<title>Blue Editor</title>\n<style>\n{BASE_CSS}\n{css}\n</style>\n</head>\n<body>\n<main id=\"blue-article-root\" class=\"blue-article-root\">{body}</main>\n</body>\n</html>\n"
    )
}

fn too_long_message(width: u32) -> &'static str {
    if width == 375 {
        MSG_TOO_LONG_MOBILE
    } else {
        MSG_TOO_LONG_DESKTOP
    }
}

/// 计算物理输出尺寸并执行高度与总像素上限校验。
/// 优先 2 倍输出；超高内容按高度与总像素余量连续降倍（0.25 步进，下限 1 倍），
/// 让长文的清晰度平滑过渡而不是从 2 倍直接掉到 1 倍；1 倍仍超出才按太长拒绝。
/// 返回 (物理宽, 物理高, 输出倍率)，倍率供各平台截图端按同一比例取景。
pub(crate) fn compute_output_size(width: u32, css_height: f64) -> Result<(u32, u32, f64), String> {
    // 这里不依赖上游 validate_width，零宽度直接拒绝，避免绕过校验时算出 0 宽或超宽结果。
    if width == 0 {
        return Err("图片宽度异常，无法导出".to_string());
    }
    if !css_height.is_finite() || css_height <= 0.0 {
        return Err("图片高度异常，无法导出".to_string());
    }
    let ceil_height = css_height.ceil();
    if !ceil_height.is_finite() || ceil_height <= 0.0 || ceil_height > MAX_PNG_DIMENSION as f64 {
        return Err(too_long_message(width).to_string());
    }
    // 同时满足高度上限与总像素上限的最大倍率（不超过 2 倍，不低于 1 倍）。
    let by_height = MAX_OUTPUT_HEIGHT as f64 / ceil_height;
    let by_pixels = (MAX_OUTPUT_PIXELS as f64 / (f64::from(width) * ceil_height)).sqrt();
    let raw = 2.0_f64.min(by_height).min(by_pixels).max(1.0);
    let dpr = (raw * 4.0).floor() / 4.0;
    let out_w = (f64::from(width) * dpr).floor() as u32;
    let out_h = (ceil_height * dpr).floor() as u64;
    if out_h > MAX_OUTPUT_HEIGHT || u64::from(out_w).saturating_mul(out_h) > MAX_OUTPUT_PIXELS {
        return Err(too_long_message(width).to_string());
    }
    Ok((out_w, out_h as u32, dpr))
}

// ---------- 任务状态与取消 ----------

/// 一次长图渲染任务：承载取消标记、离屏窗口句柄与结果通道。
/// 所有方法都可在任意线程安全调用（窗口销毁通过 Tauri 调度回主线程）。
#[cfg_attr(not(any(windows, target_os = "macos")), allow(dead_code))]
pub(crate) struct RenderJob {
    job_id: String,
    started: Instant,
    cancelled: AtomicBool,
    finished: AtomicBool,
    window: Mutex<Option<tauri::WebviewWindow>>,
    sender: Mutex<Option<mpsc::Sender<Result<Vec<u8>, String>>>>,
    receiver: Mutex<Option<mpsc::Receiver<Result<Vec<u8>, String>>>>,
}

#[cfg_attr(not(any(windows, target_os = "macos")), allow(dead_code))]
impl RenderJob {
    fn new(job_id: String) -> Arc<Self> {
        let (tx, rx) = mpsc::channel();
        Arc::new(Self {
            job_id,
            started: Instant::now(),
            cancelled: AtomicBool::new(false),
            finished: AtomicBool::new(false),
            window: Mutex::new(None),
            sender: Mutex::new(Some(tx)),
            receiver: Mutex::new(Some(rx)),
        })
    }

    pub(crate) fn is_cancelled(&self) -> bool {
        self.cancelled.load(Ordering::SeqCst)
    }

    /// 登记离屏窗口；若任务在登记前已被取消则返回 false，调用方必须立即销毁窗口。
    pub(crate) fn attach_window(&self, window: tauri::WebviewWindow) -> bool {
        let mut slot = self.window.lock().unwrap_or_else(|e| e.into_inner());
        if self.is_cancelled() {
            return false;
        }
        *slot = Some(window);
        true
    }

    pub(crate) fn destroy_window(&self) {
        let window = self.window.lock().unwrap_or_else(|e| e.into_inner()).take();
        if let Some(window) = window {
            let _ = window.destroy();
        }
    }

    /// 发送最终结果；只有第一次调用生效。
    pub(crate) fn finish(&self, result: Result<Vec<u8>, String>) -> bool {
        if self.finished.swap(true, Ordering::SeqCst) {
            return false;
        }
        let tx = self.sender.lock().unwrap_or_else(|e| e.into_inner()).take();
        match tx {
            Some(tx) => {
                let _ = tx.send(result);
                true
            }
            None => false,
        }
    }

    /// 在剩余总时限内等待渲染结果。
    pub(crate) fn wait_result(&self) -> Result<Vec<u8>, String> {
        let rx = self.receiver.lock().unwrap_or_else(|e| e.into_inner()).take();
        let Some(rx) = rx else {
            return Err("导出任务状态异常".to_string());
        };
        let remaining = RENDER_TIMEOUT.saturating_sub(self.started.elapsed());
        if remaining.is_zero() {
            return Err(MSG_TIMEOUT.to_string());
        }
        match rx.recv_timeout(remaining) {
            Ok(result) => result,
            Err(mpsc::RecvTimeoutError::Timeout) => Err(MSG_TIMEOUT.to_string()),
            Err(mpsc::RecvTimeoutError::Disconnected) => Err("导出任务意外中断".to_string()),
        }
    }

    pub(crate) fn cancel(&self, message: &str) {
        self.cancelled.store(true, Ordering::SeqCst);
        self.finish(Err(message.to_string()));
        self.destroy_window();
    }
}

static ACTIVE_JOB: LazyLock<Mutex<Option<Arc<RenderJob>>>> = LazyLock::new(|| Mutex::new(None));

fn ensure_main_window(window: &tauri::Window) -> Result<(), String> {
    if window.label() == "main" {
        Ok(())
    } else {
        Err("仅允许主窗口调用长图导出接口".to_string())
    }
}

#[cfg(not(any(windows, target_os = "macos")))]
pub(crate) async fn render_png(
    _app: &tauri::AppHandle,
    _width: u32,
    _html: String,
    _job: Arc<RenderJob>,
) -> Result<Vec<u8>, String> {
    Err("当前平台暂未支持导出长图，请改用导出 PDF".to_string())
}

// ---------- Tauri 命令 ----------

#[tauri::command]
pub async fn render_article_png(
    app: tauri::AppHandle,
    window: tauri::Window,
    job_id: String,
    width: u32,
    body: String,
    css: String,
) -> Result<tauri::ipc::Response, String> {
    ensure_main_window(&window)?;
    validate_render_input(&job_id, width, &body, &css)?;
    let html = build_document_html(width, &body, &css);
    let job = RenderJob::new(job_id);

    // 串行队列 + 抢占取消：同一时间只保留一个渲染任务
    let previous = {
        let mut slot = ACTIVE_JOB.lock().unwrap_or_else(|e| e.into_inner());
        slot.replace(job.clone())
    };
    if let Some(previous) = previous {
        previous.cancel(MSG_PREEMPTED);
    }

    let result = render_png(&app, width, html, job.clone()).await;
    {
        let mut slot = ACTIVE_JOB.lock().unwrap_or_else(|e| e.into_inner());
        if slot.as_ref().is_some_and(|current| Arc::ptr_eq(current, &job)) {
            *slot = None;
        }
    }
    job.destroy_window();
    result.map(tauri::ipc::Response::new)
}

#[tauri::command]
pub fn cancel_article_png(window: tauri::Window, job_id: String) -> Result<(), String> {
    ensure_main_window(&window)?;
    let job = {
        let mut slot = ACTIVE_JOB.lock().unwrap_or_else(|e| e.into_inner());
        match slot.as_ref() {
            Some(job) if job_id.is_empty() || job.job_id == job_id => {
                let job = job.clone();
                *slot = None;
                Some(job)
            }
            _ => None,
        }
    };
    if let Some(job) = job {
        job.cancel(MSG_CANCELED);
    }
    Ok(())
}

// ---------- 保存 PNG ----------

fn percent_decode(input: &str) -> Result<Vec<u8>, String> {
    fn hex_value(byte: u8) -> Option<u8> {
        match byte {
            b'0'..=b'9' => Some(byte - b'0'),
            b'a'..=b'f' => Some(byte - b'a' + 10),
            b'A'..=b'F' => Some(byte - b'A' + 10),
            _ => None,
        }
    }
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            if i + 2 >= bytes.len() {
                return Err("保存路径转义不完整".to_string());
            }
            let hi = hex_value(bytes[i + 1]).ok_or_else(|| "保存路径转义格式无效".to_string())?;
            let lo = hex_value(bytes[i + 2]).ok_or_else(|| "保存路径转义格式无效".to_string())?;
            out.push((hi << 4) | lo);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    Ok(out)
}

fn read_save_path_header(request: &tauri::ipc::Request<'_>) -> Result<String, String> {
    let raw = request
        .headers()
        .get(SAVE_PATH_HEADER)
        .ok_or_else(|| "缺少保存路径参数".to_string())?;
    let bytes = raw.as_bytes();
    if bytes.is_empty() {
        return Err("保存路径不能为空".to_string());
    }
    if bytes.len() > MAX_SAVE_PATH_HEADER_BYTES {
        return Err("保存路径过长".to_string());
    }
    let encoded = std::str::from_utf8(bytes).map_err(|_| "保存路径编码无效".to_string())?;
    let decoded = percent_decode(encoded)?;
    String::from_utf8(decoded).map_err(|_| "保存路径不是有效的 UTF-8 文本".to_string())
}

/// 仅允许 `C:\` 或 `\\?\C:\` / `\\.\C:\` 形式的盘符冒号，拒绝备用数据流
fn has_disallowed_colon(path: &str) -> bool {
    let bytes = path.as_bytes();
    for (i, &byte) in bytes.iter().enumerate() {
        if byte != b':' {
            continue;
        }
        let is_drive = i == 1
            && bytes[0].is_ascii_alphabetic()
            && matches!(bytes.get(2), Some(b'\\' | b'/'));
        let is_extended_drive = i == 5
            && (path.starts_with(r"\\?\") || path.starts_with(r"\\.\"))
            && bytes[4].is_ascii_alphabetic()
            && matches!(bytes.get(6), Some(b'\\' | b'/'));
        if !(is_drive || is_extended_drive) {
            return true;
        }
    }
    false
}

pub(crate) fn validate_save_path(path: &str) -> Result<PathBuf, String> {
    if path.is_empty() || path.trim().is_empty() {
        return Err("保存路径不能为空".to_string());
    }
    if path.chars().any(char::is_control) {
        return Err("保存路径不能包含控制字符".to_string());
    }
    if path.ends_with('.') || path.ends_with(' ') {
        return Err("保存路径不能以点或空格结尾".to_string());
    }
    if has_disallowed_colon(path) {
        return Err("保存路径包含非法的冒号字符".to_string());
    }
    let p = PathBuf::from(path);
    if !p.is_absolute() {
        return Err("保存路径必须是绝对路径".to_string());
    }
    let Some(name) = p.file_name().and_then(|n| n.to_str()) else {
        return Err("保存路径缺少有效文件名".to_string());
    };
    if name.is_empty() || name == "." || name == ".." {
        return Err("保存路径缺少有效文件名".to_string());
    }
    if has_ext(&p, MD_EXTS) {
        return Err("导出图片不能覆盖文稿或文本文件".to_string());
    }
    if !has_ext(&p, &["png"]) {
        return Err("导出图片仅支持 .png 扩展名".to_string());
    }
    Ok(p)
}

fn is_link(meta: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        // IO_REPARSE_TAG_MOUNT_POINT 目录联接也可能不是普通符号链接。
        if meta.file_attributes() & 0x400 != 0 {
            return true;
        }
    }
    meta.is_symlink()
}

/// 检查目标现状：返回目标是否已存在；符号链接、重解析点、目录与只读文件直接拒绝
fn inspect_target(target: &Path) -> Result<bool, String> {
    match fs::symlink_metadata(target) {
        Ok(meta) => {
            if is_link(&meta) {
                return Err("不能覆盖符号链接或重解析点文件，请更换保存位置".to_string());
            }
            if meta.is_dir() {
                return Err("保存目标是文件夹，请输入完整的 .png 文件路径".to_string());
            }
            if !meta.is_file() {
                return Err("保存目标不是普通文件".to_string());
            }
            if meta.permissions().readonly() {
                return Err("目标文件为只读，请更换保存位置或取消只读属性".to_string());
            }
            Ok(true)
        }
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(false),
        Err(e) => Err(format!("检查保存目标失败: {e}")),
    }
}

fn random_u64() -> u64 {
    use std::hash::{BuildHasher, Hasher};
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let mut hasher = std::collections::hash_map::RandomState::new().build_hasher();
    hasher.write_u64(now_ms());
    hasher.write_u64(COUNTER.fetch_add(1, Ordering::Relaxed));
    hasher.write_u32(std::process::id());
    hasher.finish()
}

fn create_temp_sibling(dir: &Path) -> Result<(PathBuf, fs::File), String> {
    for _ in 0..8 {
        let name = format!(
            ".blue-png-{}-{}-{:016x}.tmp",
            std::process::id(),
            now_ms(),
            random_u64()
        );
        let path = dir.join(name);
        match fs::File::options().write(true).create_new(true).open(&path) {
            Ok(file) => return Ok((path, file)),
            Err(e) if e.kind() == ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(format!("创建 PNG 临时文件失败: {e}")),
        }
    }
    Err("创建 PNG 临时文件失败：同名文件过多".to_string())
}

#[cfg(windows)]
fn wide_path(path: &Path) -> io::Result<Vec<u16>> {
    use std::os::windows::ffi::OsStrExt;
    let absolute = std::path::absolute(path)?;
    let full = match (absolute.parent(), absolute.file_name()) {
        (Some(parent), Some(name)) => match fs::canonicalize(parent) {
            Ok(parent) => parent.join(name),
            Err(_) => absolute,
        },
        _ => absolute,
    };
    let wide: Vec<u16> = full.as_os_str().encode_wide().chain(std::iter::once(0)).collect();
    if wide[..wide.len() - 1].contains(&0) {
        return Err(ErrorKind::InvalidInput.into());
    }
    Ok(wide)
}

#[cfg(windows)]
fn move_new_file(src: &Path, dst: &Path) -> io::Result<()> {
    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn MoveFileExW(src: *const u16, dst: *const u16, flags: u32) -> i32;
    }
    let src_w = wide_path(src)?;
    let dst_w = wide_path(dst)?;
    // 不传 MOVEFILE_REPLACE_EXISTING，最后一刻出现的同名文件也不会被覆盖。
    if unsafe { MoveFileExW(src_w.as_ptr(), dst_w.as_ptr(), 0) } == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

#[cfg(not(windows))]
fn move_new_file(src: &Path, dst: &Path) -> io::Result<()> {
    fs::hard_link(src, dst)?;
    fs::remove_file(src)
}

#[cfg(windows)]
fn replace_existing_file(tmp: &Path, dst: &Path) -> Result<(), String> {
    use std::ptr::null;
    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn ReplaceFileW(
            original: *const u16,
            replacement: *const u16,
            backup: *const u16,
            flags: u32,
            exclude: *const std::ffi::c_void,
            reserved: *const std::ffi::c_void,
        ) -> i32;
    }
    let backup = tmp.with_extension("bak");
    if fs::symlink_metadata(&backup).is_ok() {
        let _ = fs::remove_file(&backup);
    }
    let prepare = |path: &Path| wide_path(path).map_err(|e| format!("准备替换 PNG 失败: {e}"));
    let dst_w = prepare(dst)?;
    let tmp_w = prepare(tmp)?;
    let bak_w = prepare(&backup)?;
    let ok = unsafe {
        ReplaceFileW(
            dst_w.as_ptr(),
            tmp_w.as_ptr(),
            bak_w.as_ptr(),
            0,
            null(),
            null(),
        )
    };
    if ok == 0 {
        let err = io::Error::last_os_error();
        if fs::symlink_metadata(dst).is_ok() {
            let _ = fs::remove_file(tmp);
            let _ = fs::remove_file(&backup);
            return Err(format!("替换 PNG 文件失败，原文件未改动: {err}"));
        }
        if fs::symlink_metadata(&backup).is_ok() {
            let _ = move_new_file(&backup, dst);
            let _ = fs::remove_file(tmp);
            return Err(format!("替换 PNG 文件失败，已尝试恢复原文件: {err}"));
        }
        // 原文件在替换前被外部移除：不擅自改成新建，清理临时文件后中止。
        let _ = fs::remove_file(tmp);
        return Err(format!("原文件在替换前已被移除，未保存新文件，请重新确认后保存: {err}"));
    }
    let _ = fs::remove_file(&backup);
    Ok(())
}

#[cfg(target_os = "macos")]
fn replace_existing_file(tmp: &Path, dst: &Path) -> Result<(), String> {
    fn swap(tmp: &Path, dst: &Path) -> io::Result<()> {
        use std::os::unix::ffi::OsStrExt;
        let from = std::ffi::CString::new(tmp.as_os_str().as_bytes())?;
        let to = std::ffi::CString::new(dst.as_os_str().as_bytes())?;
        // 两个路径在调用期间都有效。交换要求两端都存在，目标消失时不能退回普通改名。
        if unsafe { libc::renamex_np(from.as_ptr(), to.as_ptr(), libc::RENAME_SWAP) } != 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(())
    }

    if let Err(e) = swap(tmp, dst) {
        let _ = fs::remove_file(tmp);
        return Err(format!("替换 PNG 文件失败，未保存新文件: {e}"));
    }
    // 交换后旧图位于临时路径，清理失败时要说明新图已经写入。
    fs::remove_file(tmp).map_err(|e| format!("PNG 已保存，但旧图未能删除（{}）: {e}", tmp.display()))
}

#[cfg(not(any(windows, target_os = "macos")))]
fn replace_existing_file(tmp: &Path, dst: &Path) -> Result<(), String> {
    fs::rename(tmp, dst).map_err(|e| {
        let _ = fs::remove_file(tmp);
        format!("替换 PNG 文件失败，原文件未改动: {e}")
    })
}

fn write_png_safely(target: &Path, bytes: &[u8]) -> Result<(), String> {
    write_png_safely_with(target, bytes, |_, _| {})
}

/// 临时文件写完并同步后调用 `before_place`（测试用钩子），再按首次检查确定的
/// “新建 / 替换”意图落位；写入期间目标状态变化不会被悄悄改成覆盖。
fn write_png_safely_with<F>(target: &Path, bytes: &[u8], before_place: F) -> Result<(), String>
where
    F: FnOnce(&Path, &Path),
{
    let replace_existing = inspect_target(target)?;
    let parent = target
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .ok_or_else(|| "保存路径缺少所在目录".to_string())?;
    fs::create_dir_all(parent).map_err(|e| format!("创建保存目录失败: {e}"))?;
    let parent = fs::canonicalize(parent).map_err(|e| format!("定位保存目录失败: {e}"))?;
    let file_name = target
        .file_name()
        .ok_or_else(|| "保存路径缺少有效文件名".to_string())?;
    let target = parent.join(file_name);

    let (tmp_path, mut tmp_file) = create_temp_sibling(&parent)?;
    let write_result = tmp_file.write_all(bytes).and_then(|_| tmp_file.sync_all());
    drop(tmp_file);
    if let Err(e) = write_result {
        let _ = fs::remove_file(&tmp_path);
        return Err(format!("写入 PNG 文件失败: {e}"));
    }

    before_place(&tmp_path, &target);

    if replace_existing {
        // 原本已有普通文件：替换前再确认它仍可安全替换，变成符号链接、重解析点或消失就中止。
        match inspect_target(&target) {
            Ok(true) => replace_existing_file(&tmp_path, &target),
            Ok(false) => {
                let _ = fs::remove_file(&tmp_path);
                Err("目标文件在写入期间已被移除，未保存新文件，请重新确认后保存".to_string())
            }
            Err(e) => {
                let _ = fs::remove_file(&tmp_path);
                Err(e)
            }
        }
    } else {
        // 原本不存在：只走原子独占新建；写入途中出现的同名文件归其他程序所有，绝不转为覆盖。
        match move_new_file(&tmp_path, &target) {
            Ok(()) => Ok(()),
            Err(e) => {
                let _ = fs::remove_file(&tmp_path);
                if e.kind() == ErrorKind::AlreadyExists || fs::symlink_metadata(&target).is_ok() {
                    Err("目标位置已出现同名文件，请换个文件名重新保存".to_string())
                } else {
                    Err(format!("保存 PNG 文件失败: {e}"))
                }
            }
        }
    }
}

pub(crate) fn save_png_bytes(path: &str, bytes: &[u8]) -> Result<(), String> {
    let target = validate_save_path(path)?;
    validate_png_structure(bytes, MAX_PNG_BYTES)?;
    write_png_safely(&target, bytes)
}

/// JSON 通道的保存参数（前端传 `{ path, pngBase64 }`）
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SavePngJsonBody {
    path: String,
    png_base64: String,
}

/// 解析 JSON 请求体并按 Base64 解码后保存；字段缺失或类型不符时报参数格式错误
fn save_png_from_json(value: &serde_json::Value) -> Result<(), String> {
    let body = SavePngJsonBody::deserialize(value)
        .map_err(|_| "保存 PNG 参数格式无效".to_string())?;
    save_png_from_base64(&body.path, &body.png_base64)
}

/// JSON 通道保存：先限制路径与 Base64 文本长度，再解码并复用同一套 PNG 校验与原子保存逻辑
fn save_png_from_base64(path: &str, png_base64: &str) -> Result<(), String> {
    if path.is_empty() {
        return Err("保存路径不能为空".to_string());
    }
    if path.len() > MAX_SAVE_PATH_HEADER_BYTES {
        return Err("保存路径过长".to_string());
    }
    if png_base64.is_empty() {
        return Err("图片数据为空，无法保存".to_string());
    }
    if png_base64.len() > MAX_PNG_BASE64_BYTES {
        return Err(format!(
            "PNG 文件超过 {} MB 上限",
            MAX_PNG_BYTES / (1024 * 1024)
        ));
    }
    let decoded = base64::Engine::decode(&base64::engine::general_purpose::STANDARD, png_base64)
        .map_err(|_| "图片数据无效，无法保存".to_string())?;
    save_png_bytes(path, &decoded)
}

#[tauri::command]
pub fn save_article_png(
    window: tauri::Window,
    request: tauri::ipc::Request<'_>,
) -> Result<(), String> {
    ensure_main_window(&window)?;
    match request.body() {
        tauri::ipc::InvokeBody::Raw(bytes) => {
            let path = read_save_path_header(&request)?;
            save_png_bytes(&path, bytes)
        }
        tauri::ipc::InvokeBody::Json(value) => save_png_from_json(value),
    }
}

// ---------- PNG 结构、像素与校验 ----------

const PNG_MAGIC: [u8; 8] = [0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct PngDimensions {
    pub width: u32,
    pub height: u32,
}

pub(crate) fn parse_png_dimensions(bytes: &[u8]) -> Result<PngDimensions, String> {
    if bytes.len() < 33 {
        return Err("PNG 数据不完整".to_string());
    }
    if bytes[..8] != PNG_MAGIC {
        return Err("不是有效的 PNG 图片".to_string());
    }
    let ihdr_len = u32::from_be_bytes(bytes[8..12].try_into().unwrap());
    if ihdr_len != 13 || &bytes[12..16] != b"IHDR" {
        return Err("PNG 缺少有效的 IHDR 头".to_string());
    }
    let width = u32::from_be_bytes(bytes[16..20].try_into().unwrap());
    let height = u32::from_be_bytes(bytes[20..24].try_into().unwrap());
    if width == 0 || height == 0 || width > MAX_PNG_DIMENSION || height > MAX_PNG_DIMENSION {
        return Err(format!("PNG 尺寸超出允许范围：{width}×{height}"));
    }
    Ok(PngDimensions { width, height })
}

struct PngChunk<'a> {
    kind: [u8; 4],
    data: &'a [u8],
}

fn walk_png_chunks(bytes: &[u8]) -> Result<Vec<PngChunk<'_>>, String> {
    if bytes.len() < 8 || bytes[..8] != PNG_MAGIC {
        return Err("不是有效的 PNG 图片".to_string());
    }
    let mut chunks = Vec::new();
    let mut pos = 8usize;
    let mut ended = false;
    while pos < bytes.len() {
        if bytes.len() - pos < 12 {
            return Err("PNG 数据块不完整".to_string());
        }
        let len = u32::from_be_bytes(bytes[pos..pos + 4].try_into().unwrap()) as usize;
        let mut kind = [0u8; 4];
        kind.copy_from_slice(&bytes[pos + 4..pos + 8]);
        let data_start = pos + 8;
        let data_end = data_start
            .checked_add(len)
            .ok_or_else(|| "PNG 数据块长度溢出".to_string())?;
        let next = data_end
            .checked_add(4)
            .ok_or_else(|| "PNG 数据块长度溢出".to_string())?;
        if next > bytes.len() {
            return Err("PNG 数据块越界".to_string());
        }
        chunks.push(PngChunk {
            kind,
            data: &bytes[data_start..data_end],
        });
        pos = next;
        if kind == *b"IEND" {
            ended = true;
            break;
        }
    }
    if chunks.first().map(|c| c.kind) != Some(*b"IHDR") || chunks[0].data.len() != 13 {
        return Err("PNG 缺少有效的 IHDR 头".to_string());
    }
    if !chunks.iter().any(|c| c.kind == *b"IDAT") {
        return Err("PNG 缺少图像数据".to_string());
    }
    if !ended {
        return Err("PNG 数据不完整".to_string());
    }
    Ok(chunks)
}

pub(crate) fn validate_png_structure(bytes: &[u8], max_bytes: usize) -> Result<PngDimensions, String> {
    if bytes.is_empty() {
        return Err("PNG 数据为空".to_string());
    }
    if bytes.len() > max_bytes {
        return Err(format!(
            "PNG 文件超过 {} MB 上限",
            max_bytes / (1024 * 1024)
        ));
    }
    let dims = parse_png_dimensions(bytes)?;
    walk_png_chunks(bytes)?;
    let bit_depth = bytes[24];
    let color_type = bytes[25];
    let compression = bytes[26];
    let filter = bytes[27];
    let interlace = bytes[28];
    if compression != 0 || filter != 0 {
        return Err("PNG 压缩或滤波方式无效".to_string());
    }
    if !matches!(bit_depth, 1 | 2 | 4 | 8 | 16) {
        return Err("PNG 位深无效".to_string());
    }
    if !matches!(color_type, 0 | 2 | 3 | 4 | 6) {
        return Err("PNG 颜色类型无效".to_string());
    }
    if interlace > 1 {
        return Err("PNG 隔行方式无效".to_string());
    }
    Ok(dims)
}

/// 校验离屏截图：结构合法、尺寸与预期误差不超过 2px、画面不是全白/空白
pub(crate) fn validate_rendered_png(
    bytes: &[u8],
    expected_w: u32,
    expected_h: u32,
) -> Result<PngDimensions, String> {
    let dims = validate_png_structure(bytes, MAX_PNG_BYTES)
        .map_err(|e| format!("图片截图的 PNG 无效：{e}"))?;
    let dw = dims.width.abs_diff(expected_w);
    let dh = dims.height.abs_diff(expected_h);
    if dw > 2 || dh > 2 {
        return Err(format!(
            "图片截图尺寸异常：期望 {expected_w}×{expected_h}，实际 {}×{}",
            dims.width, dims.height
        ));
    }
    if dw != 0 || dh != 0 {
        eprintln!(
            "长图截图尺寸与预期相差 {dw}×{dh} 像素（实际 {}×{}，预期 {expected_w}×{expected_h}），按实际尺寸返回",
            dims.width, dims.height
        );
    }
    // ±2px 误差可能会把实际尺寸顶过上限，按真实像素再核一次高度与总像素。
    let pixels = u64::from(dims.width).saturating_mul(u64::from(dims.height));
    if u64::from(dims.height) > MAX_OUTPUT_HEIGHT || pixels > MAX_OUTPUT_PIXELS {
        return Err(format!(
            "图片截图尺寸超出上限：实际 {}×{}（高度上限 {MAX_OUTPUT_HEIGHT}，总像素上限 {MAX_OUTPUT_PIXELS}）",
            dims.width, dims.height
        ));
    }
    if !png_has_visible_content(bytes)? {
        return Err("图片截图内容为空白，请重试或改用导出 PDF".to_string());
    }
    Ok(dims)
}

// ---------- 最小 PNG 解码器（zlib inflate + 行滤波还原），不引入第三方依赖 ----------

struct BitReader<'a> {
    data: &'a [u8],
    pos: usize,
    bit_buf: u32,
    bit_cnt: u32,
}

impl<'a> BitReader<'a> {
    fn new(data: &'a [u8]) -> Self {
        Self {
            data,
            pos: 0,
            bit_buf: 0,
            bit_cnt: 0,
        }
    }

    #[inline]
    fn ensure(&mut self, need: u32) {
        while self.bit_cnt < need && self.pos < self.data.len() {
            self.bit_buf |= (self.data[self.pos] as u32) << self.bit_cnt;
            self.pos += 1;
            self.bit_cnt += 8;
        }
    }

    fn read_bits(&mut self, n: u32) -> Result<u32, String> {
        if n == 0 {
            return Ok(0);
        }
        self.ensure(n);
        if self.bit_cnt < n {
            return Err("压缩数据意外结束".to_string());
        }
        let value = self.bit_buf & ((1u32 << n) - 1);
        self.bit_buf >>= n;
        self.bit_cnt -= n;
        Ok(value)
    }

    fn align_byte(&mut self) {
        let drop = self.bit_cnt % 8;
        if drop > 0 {
            self.bit_buf >>= drop;
            self.bit_cnt -= drop;
        }
    }
}

struct HuffTable {
    bits: u32,
    table: Vec<u32>,
}

fn reverse_bits(mut code: u32, len: usize) -> u32 {
    let mut reversed = 0u32;
    for _ in 0..len {
        reversed = (reversed << 1) | (code & 1);
        code >>= 1;
    }
    reversed
}

impl HuffTable {
    fn build(lengths: &[u8]) -> Result<Self, String> {
        let mut counts = [0u16; 16];
        let mut max_len = 0u32;
        for &len in lengths {
            if len > 15 {
                return Err("Huffman 码长无效".to_string());
            }
            if len > 0 {
                counts[len as usize] += 1;
                max_len = max_len.max(len as u32);
            }
        }
        if max_len == 0 {
            return Ok(Self {
                bits: 0,
                table: Vec::new(),
            });
        }
        let mut left: i32 = 1;
        for len in 1..=15 {
            left <<= 1;
            left -= counts[len] as i32;
            if left < 0 {
                return Err("Huffman 码表非法".to_string());
            }
        }
        let mut next_code = [0u32; 16];
        let mut code = 0u32;
        for len in 1..=15 {
            code = (code + counts[len - 1] as u32) << 1;
            next_code[len] = code;
        }
        let size = 1usize << max_len;
        let mut table = vec![0u32; size];
        for (symbol, &len) in lengths.iter().enumerate() {
            if len == 0 {
                continue;
            }
            let len = len as usize;
            let code = next_code[len];
            next_code[len] += 1;
            let reversed = reverse_bits(code, len);
            let entry = ((len as u32) << 16) | symbol as u32;
            let step = 1usize << len;
            let mut index = reversed as usize;
            while index < size {
                table[index] = entry;
                index += step;
            }
        }
        Ok(Self {
            bits: max_len,
            table,
        })
    }

    #[inline]
    fn decode(&self, reader: &mut BitReader) -> Result<u16, String> {
        if self.bits == 0 {
            return Err("Huffman 树为空".to_string());
        }
        reader.ensure(self.bits);
        let mask = (1u32 << self.bits) - 1;
        let entry = self.table[(reader.bit_buf & mask) as usize];
        if entry == 0 {
            return Err("Huffman 解码失败".to_string());
        }
        let len = entry >> 16;
        if reader.bit_cnt < len {
            return Err("压缩数据意外结束".to_string());
        }
        reader.bit_buf >>= len;
        reader.bit_cnt -= len;
        Ok((entry & 0xffff) as u16)
    }
}

fn adler32(data: &[u8]) -> u32 {
    let mut a = 1u32;
    let mut b = 0u32;
    for chunk in data.chunks(5552) {
        for &byte in chunk {
            a += byte as u32;
            b += a;
        }
        a %= 65521;
        b %= 65521;
    }
    (b << 16) | a
}

fn inflate_block(
    reader: &mut BitReader,
    lit: &HuffTable,
    dist: &HuffTable,
    out: &mut Vec<u8>,
) -> Result<(), String> {
    const LEN_BASE: [u16; 29] = [
        3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115,
        131, 163, 195, 227, 258,
    ];
    const LEN_EXTRA: [u8; 29] = [
        0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0,
    ];
    const DIST_BASE: [u16; 30] = [
        1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537,
        2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577,
    ];
    const DIST_EXTRA: [u8; 30] = [
        0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12,
        13, 13,
    ];
    loop {
        let symbol = lit.decode(reader)?;
        if symbol < 256 {
            out.push(symbol as u8);
        } else if symbol == 256 {
            break;
        } else {
            let li = (symbol - 257) as usize;
            if li >= 29 {
                return Err("压缩长度码非法".to_string());
            }
            let len =
                LEN_BASE[li] as usize + reader.read_bits(LEN_EXTRA[li] as u32)? as usize;
            let di = dist.decode(reader)? as usize;
            if di >= 30 {
                return Err("压缩距离码非法".to_string());
            }
            let distance =
                DIST_BASE[di] as usize + reader.read_bits(DIST_EXTRA[di] as u32)? as usize;
            if distance == 0 || distance > out.len() {
                return Err("压缩回溯距离越界".to_string());
            }
            out.reserve(len);
            for _ in 0..len {
                let byte = out[out.len() - distance];
                out.push(byte);
            }
        }
    }
    Ok(())
}

fn zlib_decompress(input: &[u8]) -> Result<Vec<u8>, String> {
    if input.len() < 6 {
        return Err("压缩数据过短".to_string());
    }
    let cmf = input[0];
    let flg = input[1];
    if cmf & 0x0f != 8 {
        return Err("不支持的压缩算法".to_string());
    }
    if ((cmf as u16) << 8 | flg as u16) % 31 != 0 {
        return Err("压缩头校验失败".to_string());
    }
    if flg & 0x20 != 0 {
        return Err("不支持预设字典".to_string());
    }
    let deflate = &input[2..input.len() - 4];
    let mut reader = BitReader::new(deflate);
    let mut out: Vec<u8> = Vec::new();
    loop {
        let bfinal = reader.read_bits(1)?;
        let btype = reader.read_bits(2)?;
        match btype {
            0 => {
                reader.align_byte();
                let len = reader.read_bits(16)? as usize;
                let nlen = reader.read_bits(16)? as usize;
                if len != (!nlen & 0xffff) {
                    return Err("存储块长度校验失败".to_string());
                }
                out.reserve(len);
                for _ in 0..len {
                    out.push(reader.read_bits(8)? as u8);
                }
            }
            1 => {
                let mut lit_lengths = [0u8; 288];
                for item in lit_lengths.iter_mut().take(144) {
                    *item = 8;
                }
                for item in lit_lengths.iter_mut().take(256).skip(144) {
                    *item = 9;
                }
                for item in lit_lengths.iter_mut().take(280).skip(256) {
                    *item = 7;
                }
                for item in lit_lengths.iter_mut().take(288).skip(280) {
                    *item = 8;
                }
                let dist_lengths = [5u8; 32];
                let lit = HuffTable::build(&lit_lengths)?;
                let dist = HuffTable::build(&dist_lengths)?;
                inflate_block(&mut reader, &lit, &dist, &mut out)?;
            }
            2 => {
                let hlit = reader.read_bits(5)? as usize + 257;
                let hdist = reader.read_bits(5)? as usize + 1;
                let hclen = reader.read_bits(4)? as usize + 4;
                if hlit > 286 || hdist > 30 {
                    return Err("动态 Huffman 头非法".to_string());
                }
                const ORDER: [usize; 19] = [
                    16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15,
                ];
                let mut cl_lengths = [0u8; 19];
                for &slot in ORDER.iter().take(hclen) {
                    cl_lengths[slot] = reader.read_bits(3)? as u8;
                }
                let code_table = HuffTable::build(&cl_lengths)?;
                let total = hlit + hdist;
                let mut lengths = vec![0u8; total];
                let mut i = 0;
                while i < total {
                    let symbol = code_table.decode(&mut reader)?;
                    match symbol {
                        0..=15 => {
                            lengths[i] = symbol as u8;
                            i += 1;
                        }
                        16 => {
                            if i == 0 {
                                return Err("动态 Huffman 重复码非法".to_string());
                            }
                            let previous = lengths[i - 1];
                            let repeat = reader.read_bits(2)? as usize + 3;
                            if i + repeat > total {
                                return Err("动态 Huffman 码长越界".to_string());
                            }
                            for _ in 0..repeat {
                                lengths[i] = previous;
                                i += 1;
                            }
                        }
                        17 => {
                            let repeat = reader.read_bits(3)? as usize + 3;
                            if i + repeat > total {
                                return Err("动态 Huffman 码长越界".to_string());
                            }
                            i += repeat;
                        }
                        18 => {
                            let repeat = reader.read_bits(7)? as usize + 11;
                            if i + repeat > total {
                                return Err("动态 Huffman 码长越界".to_string());
                            }
                            i += repeat;
                        }
                        _ => return Err("动态 Huffman 码长符号非法".to_string()),
                    }
                }
                if lengths[256] == 0 {
                    return Err("动态 Huffman 缺少结束码".to_string());
                }
                let lit = HuffTable::build(&lengths[..hlit])?;
                let dist = HuffTable::build(&lengths[hlit..])?;
                inflate_block(&mut reader, &lit, &dist, &mut out)?;
            }
            _ => return Err("不支持的压缩块类型".to_string()),
        }
        if bfinal == 1 {
            break;
        }
    }
    let expected = u32::from_be_bytes(input[input.len() - 4..].try_into().unwrap());
    if expected != adler32(&out) {
        return Err("压缩数据校验失败".to_string());
    }
    Ok(out)
}

struct DecodedPng {
    channels: usize,
    pixels: Vec<u8>,
}

fn paeth(a: u8, b: u8, c: u8) -> u8 {
    let a = a as i32;
    let b = b as i32;
    let c = c as i32;
    let p = a + b - c;
    let pa = (p - a).abs();
    let pb = (p - b).abs();
    let pc = (p - c).abs();
    if pa <= pb && pa <= pc {
        a as u8
    } else if pb <= pc {
        b as u8
    } else {
        c as u8
    }
}

fn decode_png_pixels(bytes: &[u8]) -> Result<DecodedPng, String> {
    let dims = parse_png_dimensions(bytes)?;
    let chunks = walk_png_chunks(bytes)?;
    let bit_depth = bytes[24];
    let color_type = bytes[25];
    let interlace = bytes[28];
    if bit_depth != 8 || !(color_type == 2 || color_type == 6) || interlace != 0 {
        return Err("PNG 像素格式不受支持".to_string());
    }
    let channels = if color_type == 6 { 4usize } else { 3usize };
    let mut compressed = Vec::new();
    for chunk in &chunks {
        if chunk.kind == *b"IDAT" {
            compressed.extend_from_slice(chunk.data);
        }
    }
    let mut raw = zlib_decompress(&compressed)?;
    let row_len = dims.width as usize * channels;
    let expected = (row_len + 1)
        .checked_mul(dims.height as usize)
        .ok_or_else(|| "PNG 图像数据过大".to_string())?;
    if raw.len() < expected {
        return Err("PNG 图像数据长度不足".to_string());
    }
    raw.truncate(expected);
    let bpp = channels;
    // 原地还原行滤波：目标行偏移 y*row_len 始终小于源行偏移 y*(row_len+1)
    for y in 0..dims.height as usize {
        let src_row = y * (row_len + 1);
        let dst_row = y * row_len;
        let filter_type = raw[src_row];
        for i in 0..row_len {
            let x = raw[src_row + 1 + i];
            let left = if i >= bpp { raw[dst_row + i - bpp] } else { 0 };
            let up = if y > 0 { raw[dst_row - row_len + i] } else { 0 };
            let up_left = if y > 0 && i >= bpp {
                raw[dst_row - row_len + i - bpp]
            } else {
                0
            };
            let value = match filter_type {
                0 => x,
                1 => x.wrapping_add(left),
                2 => x.wrapping_add(up),
                3 => x.wrapping_add(((left as u16 + up as u16) / 2) as u8),
                4 => x.wrapping_add(paeth(left, up, up_left)),
                _ => return Err(format!("PNG 行滤波类型无效：{filter_type}")),
            };
            raw[dst_row + i] = value;
        }
    }
    raw.truncate(row_len * dims.height as usize);
    Ok(DecodedPng {
        channels,
        pixels: raw,
    })
}

fn png_has_visible_content(bytes: &[u8]) -> Result<bool, String> {
    let decoded = match decode_png_pixels(bytes) {
        Ok(decoded) => decoded,
        Err(e) if e == "PNG 像素格式不受支持" => return Ok(bytes.len() > 64),
        Err(e) => return Err(format!("解析截图 PNG 失败：{e}")),
    };
    let channels = decoded.channels;
    for pixel in decoded.pixels.chunks_exact(channels) {
        let (r, g, b, a) = if channels == 4 {
            (pixel[0], pixel[1], pixel[2], pixel[3])
        } else {
            (pixel[0], pixel[1], pixel[2], 255)
        };
        if a > 16 && (r < 245 || g < 245 || b < 245) {
            return Ok(true);
        }
    }
    Ok(false)
}

#[cfg(test)]
fn png_pixel_at(bytes: &[u8], x: u32, y: u32) -> Result<[u8; 4], String> {
    let dims = parse_png_dimensions(bytes)?;
    let decoded = decode_png_pixels(bytes)?;
    if x >= dims.width || y >= dims.height {
        return Err("像素坐标越界".to_string());
    }
    let channels = decoded.channels;
    let index = (y as usize * dims.width as usize + x as usize) * channels;
    let pixel = &decoded.pixels[index..index + channels];
    Ok(if channels == 4 {
        [pixel[0], pixel[1], pixel[2], pixel[3]]
    } else {
        [pixel[0], pixel[1], pixel[2], 255]
    })
}

// ---------- 单元测试 ----------

#[cfg(test)]
mod tests {
    use super::*;
    use base64::Engine as _;
    use std::sync::atomic::AtomicU64;

    // 由 Node zlib 生成的真实压缩 PNG：6×4 RGBA（首行红、底行蓝、中间白与绿）
    const COLOR_PNG_B64: &str = "iVBORw0KGgoAAAANSUhEUgAAAAYAAAAECAYAAACtBE5DAAAAIElEQVR42mO4IyL3Hxtm+A8FXAs0/iMD3BIiNnf+Y8MAP65Ey00PFYYAAAAASUVORK5CYII=";
    // 4×4 全白 RGBA PNG
    const BLANK_PNG_B64: &str = "iVBORw0KGgoAAAANSUhEUgAAAAQAAAAECAYAAACp8Z5+AAAAD0lEQVR42mP4jwYYSBcAAHg8P8HhlZXvAAAAAElFTkSuQmCC";
    // 3×2 RGB PNG（颜色类型 2）
    const RGB_PNG_B64: &str = "iVBORw0KGgoAAAANSUhEUgAAAAMAAAACCAIAAAASFvFNAAAAE0lEQVR4nGM4oREFQQxyGlEQBABEDAW/aC5tQgAAAABJRU5ErkJggg==";

    fn b64(text: &str) -> Vec<u8> {
        base64::engine::general_purpose::STANDARD
            .decode(text.as_bytes())
            .unwrap()
    }

    fn color_png() -> Vec<u8> {
        b64(COLOR_PNG_B64)
    }

    fn blank_png() -> Vec<u8> {
        b64(BLANK_PNG_B64)
    }

    struct TempDir(PathBuf);

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    impl TempDir {
        fn new() -> Self {
            static ID: AtomicU64 = AtomicU64::new(0);
            let dir = std::env::temp_dir().join(format!(
                "blue-png-{}-{}-{}",
                std::process::id(),
                now_ms(),
                ID.fetch_add(1, Ordering::Relaxed)
            ));
            fs::create_dir_all(&dir).unwrap();
            Self(dir)
        }

        fn path(&self, name: &str) -> PathBuf {
            self.0.join(name)
        }
    }

    fn push_chunk(out: &mut Vec<u8>, kind: &[u8; 4], data: &[u8]) {
        out.extend_from_slice(&(data.len() as u32).to_be_bytes());
        out.extend_from_slice(kind);
        out.extend_from_slice(data);
        out.extend_from_slice(&0u32.to_be_bytes());
    }

    /// 使用存储块（BTYPE=0）构造合法 PNG，覆盖解压的存储块路径与 1-4 号行滤波
    fn stored_png(width: u32, height: u32, color_type: u8, pixels: &[[u8; 4]], filters: &[u8]) -> Vec<u8> {
        let channels = if color_type == 6 { 4 } else { 3 };
        let mut raw = Vec::new();
        let mut prev = vec![0u8; width as usize * channels];
        for y in 0..height as usize {
            let filter = filters[y % filters.len()];
            let mut line = vec![0u8; width as usize * channels];
            for x in 0..width as usize {
                let px = pixels[y * width as usize + x];
                if channels == 4 {
                    line[x * 4..x * 4 + 4].copy_from_slice(&px);
                } else {
                    line[x * 3..x * 3 + 3].copy_from_slice(&px[..3]);
                }
            }
            raw.push(filter);
            for i in 0..line.len() {
                let left = if i >= channels { line[i - channels] } else { 0 };
                let up = prev[i];
                let up_left = if i >= channels { prev[i - channels] } else { 0 };
                let encoded = match filter {
                    0 => line[i],
                    1 => line[i].wrapping_sub(left),
                    2 => line[i].wrapping_sub(up),
                    3 => line[i].wrapping_sub(((left as u16 + up as u16) / 2) as u8),
                    4 => line[i].wrapping_sub(paeth(left, up, up_left)),
                    _ => unreachable!(),
                };
                raw.push(encoded);
            }
            prev = line;
        }
        let mut zlib = vec![0x78, 0x01];
        let mut offset = 0;
        while offset < raw.len() {
            let len = (raw.len() - offset).min(65535);
            let last = if offset + len >= raw.len() { 1u8 } else { 0 };
            zlib.push(last);
            zlib.extend_from_slice(&(len as u16).to_le_bytes());
            zlib.extend_from_slice(&(!(len as u16)).to_le_bytes());
            zlib.extend_from_slice(&raw[offset..offset + len]);
            offset += len;
        }
        zlib.extend_from_slice(&adler32(&raw).to_be_bytes());
        let mut out = Vec::new();
        out.extend_from_slice(&PNG_MAGIC);
        let mut ihdr = Vec::new();
        ihdr.extend_from_slice(&width.to_be_bytes());
        ihdr.extend_from_slice(&height.to_be_bytes());
        ihdr.extend_from_slice(&[8, color_type, 0, 0, 0]);
        push_chunk(&mut out, b"IHDR", &ihdr);
        push_chunk(&mut out, b"IDAT", &zlib);
        push_chunk(&mut out, b"IEND", &[]);
        out
    }

    #[test]
    fn validates_render_inputs() {
        assert!(validate_render_input("job-1_A", 375, "<p>正文</p>", "body{}").is_ok());
        assert!(validate_render_input("job-1_A", 800, "<p>正文</p>", "body{}").is_ok());

        for width in [0, 374, 376, 799, 801, 1600, u32::MAX] {
            assert!(validate_render_input("job", width, "", "").is_err(), "{width}");
        }
        for job_id in ["", "a b", "任务", "a/b", "a.b", "a\nb", &"a".repeat(129)] {
            assert!(validate_render_input(job_id, 800, "", "").is_err(), "{job_id:?}");
        }
        assert!(validate_job_id(&"a".repeat(128)).is_ok());

        let huge = "a".repeat(MAX_SOURCE_BYTES);
        assert!(validate_render_input("job", 800, &huge, "b").is_err());
        assert!(validate_render_input("job", 800, &huge, "").is_ok());
    }

    #[test]
    fn blocks_css_escape_and_external_resources() {
        for bad in [
            "</style>",
            "</STYLE >",
            "a { content: '</StYlE' }",
            "@import url('x.css');",
            "@IMPORT \"x.css\";",
            "background: url(http://evil.test/a.png)",
            "background: URL( https://evil.test/a.png )",
            "background: url(//cdn.test/a.png)",
            "background: url( 'http://evil.test/a.png' )",
            "background: url(\"//cdn.test/a.png\")",
            "/* c */ background: url( /* x */ http://evil.test/a.png );",
        ] {
            assert!(validate_css(bad).is_err(), "{bad:?}");
        }
        for good in [
            "body { color: #333; }",
            "img { background: url(data:image/png;base64,AAAA); }",
            ".katex { font-family: KaTeX_Main; }",
        ] {
            assert!(validate_css(good).is_ok(), "{good:?}");
        }
        // 注释里的外部引用会被忽略，但注释外的 @import 仍会被拦下
        assert!(validate_css("/* @import url(http://x); */ p { color: red }").is_ok());
        assert!(validate_css("/* ok */ @import 'x.css';").is_err());
    }

    #[test]
    fn builds_static_html_with_strict_csp() {
        let html = build_document_html(800, "<p>你好</p>", "p{color:red}");
        assert!(html.contains(&format!(
            "<meta http-equiv=\"Content-Security-Policy\" content=\"{STATIC_CSP}\">"
        )));
        assert!(html.contains("default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; base-uri 'none'; form-action 'none';"));
        assert!(html.contains("<main id=\"blue-article-root\" class=\"blue-article-root\"><p>你好</p></main>"));
        assert!(html.contains("<style>\n"));
        assert!(html.contains("p{color:red}"));
        assert!(!html.contains("<script"));
    }

    #[test]
    fn computes_output_size_and_height_limits() {
        assert_eq!(compute_output_size(800, 3000.0).unwrap(), (1600, 6000, 2.0));
        assert_eq!(compute_output_size(800, 3000.2).unwrap(), (1600, 6002, 2.0));
        assert_eq!(compute_output_size(375, 6000.0).unwrap(), (750, 12000, 2.0));
        assert_eq!(compute_output_size(800, 6000.0).unwrap(), (1600, 12000, 2.0));

        // 超高内容连续降倍（0.25 步进），清晰度平滑过渡。
        assert_eq!(compute_output_size(375, 6000.01).unwrap(), (656, 10501, 1.75));
        assert_eq!(compute_output_size(800, 6000.01).unwrap(), (1400, 10501, 1.75));
        assert_eq!(compute_output_size(800, 8000.0).unwrap(), (1200, 12000, 1.5));
        assert_eq!(compute_output_size(800, 12000.0).unwrap(), (800, 12000, 1.0));

        // 1 倍也无法容纳时仍按太长拒绝。
        let mobile = compute_output_size(375, 12000.01).unwrap_err();
        assert_eq!(mobile, MSG_TOO_LONG_MOBILE);
        let desktop = compute_output_size(800, 12000.01).unwrap_err();
        assert_eq!(desktop, MSG_TOO_LONG_DESKTOP);
        assert_eq!(compute_output_size(375, 99999.0).unwrap_err(), MSG_TOO_LONG_MOBILE);
        assert_eq!(compute_output_size(800, 99999.0).unwrap_err(), MSG_TOO_LONG_DESKTOP);
        assert!(compute_output_size(800, 0.0).is_err());
        assert!(compute_output_size(800, -1.0).is_err());
        assert!(compute_output_size(800, f64::NAN).is_err());
        assert!(compute_output_size(800, f64::INFINITY).is_err());
        // 零宽在函数自身拒绝，不依赖上游 validate_width。
        assert!(compute_output_size(0, 3000.0).is_err());
        assert!(compute_output_size(0, 0.0).is_err());
    }

    #[test]
    fn computes_output_size_boundaries_across_dpr_steps() {
        let mobile = [
            (6000.0, Some((750, 12000, 2.0))),
            (6001.0, Some((656, 10501, 1.75))),
            (6857.0, Some((656, 11999, 1.75))),
            (6858.0, Some((562, 10287, 1.5))),
            (8000.0, Some((562, 12000, 1.5))),
            (8001.0, Some((468, 10001, 1.25))),
            (9600.0, Some((468, 12000, 1.25))),
            (9601.0, Some((375, 9601, 1.0))),
            (12000.0, Some((375, 12000, 1.0))),
            (12001.0, None),
        ];
        let desktop = [
            (6000.0, Some((1600, 12000, 2.0))),
            (6001.0, Some((1400, 10501, 1.75))),
            (6857.0, Some((1400, 11999, 1.75))),
            (6858.0, Some((1200, 10287, 1.5))),
            (8000.0, Some((1200, 12000, 1.5))),
            (8001.0, Some((1000, 10001, 1.25))),
            (9600.0, Some((1000, 12000, 1.25))),
            (9601.0, Some((800, 9601, 1.0))),
            (12000.0, Some((800, 12000, 1.0))),
            (12001.0, None),
        ];
        for (height, expected) in mobile {
            match expected {
                Some(size) => assert_eq!(compute_output_size(375, height).unwrap(), size, "375x{height}"),
                None => assert_eq!(compute_output_size(375, height).unwrap_err(), MSG_TOO_LONG_MOBILE, "375x{height}"),
            }
        }
        for (height, expected) in desktop {
            match expected {
                Some(size) => assert_eq!(compute_output_size(800, height).unwrap(), size, "800x{height}"),
                None => assert_eq!(compute_output_size(800, height).unwrap_err(), MSG_TOO_LONG_DESKTOP, "800x{height}"),
            }
        }
    }

    #[test]
    fn parses_png_headers_and_rejects_bad_structures() {
        let color = color_png();
        assert_eq!(
            parse_png_dimensions(&color).unwrap(),
            PngDimensions { width: 6, height: 4 }
        );
        assert_eq!(
            validate_png_structure(&color, MAX_PNG_BYTES).unwrap(),
            PngDimensions { width: 6, height: 4 }
        );

        assert!(parse_png_dimensions(b"not a png").is_err());
        let mut bad_magic = color.clone();
        bad_magic[0] = 0;
        assert!(validate_png_structure(&bad_magic, MAX_PNG_BYTES).is_err());

        let mut truncated = color.clone();
        truncated.truncate(color.len() - 6);
        assert!(validate_png_structure(&truncated, MAX_PNG_BYTES).is_err());

        let mut no_idat = color.clone();
        let idat_pos = no_idat.windows(4).position(|w| w == b"IDAT").unwrap();
        no_idat[idat_pos..idat_pos + 4].copy_from_slice(b"tEXt");
        assert!(validate_png_structure(&no_idat, MAX_PNG_BYTES).is_err());

        let mut zero_w = color.clone();
        zero_w[16..20].copy_from_slice(&0u32.to_be_bytes());
        assert!(validate_png_structure(&zero_w, MAX_PNG_BYTES).is_err());

        let mut too_wide = color.clone();
        too_wide[16..20].copy_from_slice(&(MAX_PNG_DIMENSION + 1).to_be_bytes());
        assert!(validate_png_structure(&too_wide, MAX_PNG_BYTES).is_err());
        let mut too_tall = color.clone();
        too_tall[20..24].copy_from_slice(&(MAX_PNG_DIMENSION + 1).to_be_bytes());
        assert!(validate_png_structure(&too_tall, MAX_PNG_BYTES).is_err());
        let mut max_ok = color.clone();
        max_ok[16..20].copy_from_slice(&MAX_PNG_DIMENSION.to_be_bytes());
        max_ok[20..24].copy_from_slice(&MAX_PNG_DIMENSION.to_be_bytes());
        assert_eq!(
            parse_png_dimensions(&max_ok).unwrap(),
            PngDimensions { width: 20_000, height: 20_000 }
        );

        let oversized = vec![0u8; MAX_PNG_BYTES + 1];
        assert!(validate_png_structure(&oversized, MAX_PNG_BYTES).is_err());
        assert!(validate_png_structure(&[], MAX_PNG_BYTES).is_err());
    }

    #[test]
    fn decodes_real_and_stored_png_pixels() {
        let color = color_png();
        assert_eq!(png_pixel_at(&color, 0, 0).unwrap(), [220, 20, 30, 255]);
        assert_eq!(png_pixel_at(&color, 2, 1).unwrap(), [10, 160, 40, 255]);
        assert_eq!(png_pixel_at(&color, 0, 3).unwrap(), [20, 60, 220, 255]);
        assert!(png_has_visible_content(&color).unwrap());

        let blank = blank_png();
        assert_eq!(png_pixel_at(&blank, 3, 3).unwrap(), [255, 255, 255, 255]);
        assert!(!png_has_visible_content(&blank).unwrap());

        let rgb = b64(RGB_PNG_B64);
        assert_eq!(png_pixel_at(&rgb, 0, 0).unwrap(), [200, 40, 90, 255]);
        assert_eq!(png_pixel_at(&rgb, 2, 1).unwrap(), [30, 40, 90, 255]);
        assert!(png_has_visible_content(&rgb).unwrap());

        // 4 行分别使用 Sub/Up/Average/Paeth 滤波，验证行滤波还原
        let mut pixels = Vec::new();
        for y in 0..4u8 {
            for x in 0..5u8 {
                pixels.push([x * 30 + y * 7, y * 50 + x * 3, 255 - x * 20, 255]);
            }
        }
        let filtered = stored_png(5, 4, 6, &pixels, &[1, 2, 3, 4]);
        for y in 0..4u32 {
            for x in 0..5u32 {
                let expected = pixels[(y * 5 + x) as usize];
                assert_eq!(png_pixel_at(&filtered, x, y).unwrap(), expected, "{x},{y}");
            }
        }
        // 多存储块（>65535 字节原始数据）与 RGB 三通道
        let wide = 200u32;
        let tall = 120u32;
        let mut rgb_pixels = Vec::new();
        for i in 0..(wide * tall) as usize {
            rgb_pixels.push([(i % 251) as u8, 10, 20, 255]);
        }
        let big = stored_png(wide, tall, 2, &rgb_pixels, &[0]);
        assert_eq!(png_pixel_at(&big, 199, 119).unwrap(), [((wide * tall - 1) % 251) as u8, 10, 20, 255]);
        assert!(png_has_visible_content(&big).unwrap());
    }

    #[test]
    fn validates_rendered_png_dimensions_and_blank_check() {
        let color = color_png();
        assert_eq!(
            validate_rendered_png(&color, 6, 4).unwrap(),
            PngDimensions { width: 6, height: 4 }
        );
        // 容许 ≤2px 误差
        assert!(validate_rendered_png(&color, 7, 5).is_ok());
        assert!(validate_rendered_png(&color, 8, 4).is_ok());
        assert!(validate_rendered_png(&color, 9, 4).is_err());
        assert!(validate_rendered_png(&color, 6, 7).is_err());
        // 全白图拒绝
        let err = validate_rendered_png(&blank_png(), 4, 4).unwrap_err();
        assert!(err.contains("空白"), "{err}");
        // 非法数据拒绝
        assert!(validate_rendered_png(b"nope", 4, 4).is_err());
    }

    #[test]
    fn rejects_actual_png_exceeding_limits_within_size_tolerance() {
        let resized = |width: u32, height: u32| {
            let mut png = color_png();
            png[16..20].copy_from_slice(&width.to_be_bytes());
            png[20..24].copy_from_slice(&height.to_be_bytes());
            png
        };
        // 高度只比上限多 1px：在 ±2px 尺寸容差内，但实际输出高度已越界。
        let too_tall = resized(800, (MAX_OUTPUT_HEIGHT + 1) as u32);
        let err = validate_rendered_png(&too_tall, 800, MAX_OUTPUT_HEIGHT as u32).unwrap_err();
        assert!(err.contains("超出上限"), "{err}");
        // 高度未超限但总像素越界：2000 × 10000 = 20,000,000 > 19,200,000。
        let too_many_pixels = resized(2000, 10_000);
        let err = validate_rendered_png(&too_many_pixels, 2000, 10_000).unwrap_err();
        assert!(err.contains("超出上限"), "{err}");
        // 恰好达到上限（1600 × 12000 = 19,200,000）不会被上限分支拦下，后续由像素内容校验处理。
        let boundary = resized(1600, MAX_OUTPUT_HEIGHT as u32);
        let err = validate_rendered_png(&boundary, 1600, MAX_OUTPUT_HEIGHT as u32).unwrap_err();
        assert!(!err.contains("超出上限"), "{err}");
    }

    #[test]
    fn validates_save_paths_strictly() {
        let dir = TempDir::new();
        let root = dir.0.to_str().unwrap();
        for name in ["ok.png", "OK.PNG", "图文 长图.png", "a.b.png"] {
            let path = dir.path(name);
            assert_eq!(validate_save_path(path.to_str().unwrap()).unwrap(), path);
        }
        for name in [
            "a.md", "a.markdown", "a.mdown", "a.txt", "a.MD", "a.TXT", "a.png.md", "a.md.png.txt",
            "a.jpg", "a.webp", "a", "a.png.",
            "a.png ",
        ] {
            let path = dir.path(name);
            let err = validate_save_path(path.to_str().unwrap()).unwrap_err();
            assert!(
                err.contains("文稿") || err.contains("png") || err.contains("点或空格"),
                "{name}: {err}"
            );
        }
        assert!(validate_save_path("").is_err());
        assert!(validate_save_path("   ").is_err());
        assert!(validate_save_path("relative.png").is_err());
        assert!(validate_save_path(&format!("{root}/a\nb.png")).is_err());
        assert!(validate_save_path(&format!("{root}/a\0b.png")).is_err());
        // Windows 备用数据流 / 非法冒号
        assert!(validate_save_path(r"C:\dir\a.png:stream").is_err());
        assert!(validate_save_path(r"C:\dir\a:stream.png").is_err());
        assert!(validate_save_path(r"C:relative.png").is_err());
        assert!(validate_save_path(r"\\server\share\a.png:stream").is_err());
        assert!(!has_disallowed_colon(r"C:\dir\a.png"));
        assert!(!has_disallowed_colon(r"C:/dir/a.png"));
        assert!(!has_disallowed_colon(r"\\?\C:\dir\a.png"));
        assert!(!has_disallowed_colon("/tmp/dir/a.png"));
        assert!(has_disallowed_colon("/tmp/dir/a.png:x"));
        // 路径是已存在的目录
        let folder = dir.path("folder.png");
        fs::create_dir(&folder).unwrap();
        assert!(save_png_bytes(folder.to_str().unwrap(), &color_png())
            .unwrap_err()
            .contains("文件夹"));
    }

    #[test]
    fn saves_png_atomically_and_rejects_bad_bytes() {
        let dir = TempDir::new();
        let target = dir.path("nested/deeper/长图.png");
        let target_str = target.to_str().unwrap();
        let color = color_png();
        save_png_bytes(target_str, &color).unwrap();
        assert_eq!(fs::read(&target).unwrap(), color);

        let blank = blank_png();
        save_png_bytes(target_str, &blank).unwrap();
        assert_eq!(fs::read(&target).unwrap(), blank);

        // 目录里只剩目标文件，没有遗留临时文件
        let names: Vec<_> = fs::read_dir(target.parent().unwrap())
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        assert_eq!(names, vec!["长图.png".to_string()]);

        // 非法 PNG 不改动已有文件
        for bad in [&b""[..], b"not png", &color[..color.len() - 4]] {
            assert!(save_png_bytes(target_str, bad).is_err());
            assert_eq!(fs::read(&target).unwrap(), blank);
        }
        let mut bad_magic = color.clone();
        bad_magic[1] = b'X';
        assert!(save_png_bytes(target_str, &bad_magic).is_err());
        assert_eq!(fs::read(&target).unwrap(), blank);

        // 目标原本已存在普通文件时正常替换（写入途中才出现同名文件的场景由下方独占新建用例验证）
        let fresh = dir.path("fresh.png");
        fs::write(&fresh, b"existing").unwrap();
        assert!(save_png_bytes(fresh.to_str().unwrap(), &color).is_ok());
        assert_eq!(fs::read(&fresh).unwrap(), color);
    }

    #[test]
    fn saves_png_from_json_base64_and_rejects_bad_payloads() {
        let dir = TempDir::new();
        let target = dir.path("json/长图.png");
        let target_str = target.to_str().unwrap();
        let color = color_png();

        // 合法 PNG：camelCase 字段与前端一致，保存结果与原字节逐字节相同
        let ok = serde_json::json!({ "path": target_str, "pngBase64": COLOR_PNG_B64 });
        save_png_from_json(&ok).unwrap();
        assert_eq!(fs::read(&target).unwrap(), color);

        // 字段名不是 camelCase 或缺少字段时拒绝
        let snake = serde_json::json!({ "path": target_str, "png_base64": COLOR_PNG_B64 });
        assert_eq!(
            save_png_from_json(&snake).unwrap_err(),
            "保存 PNG 参数格式无效"
        );
        assert_eq!(
            save_png_from_json(&serde_json::json!({ "pngBase64": COLOR_PNG_B64 })).unwrap_err(),
            "保存 PNG 参数格式无效"
        );

        // 空路径、过长路径、空数据
        assert_eq!(
            save_png_from_json(&serde_json::json!({ "path": "", "pngBase64": COLOR_PNG_B64 }))
                .unwrap_err(),
            "保存路径不能为空"
        );
        let long_path = format!(
            "{}\\{}",
            dir.0.to_str().unwrap(),
            "a".repeat(MAX_SAVE_PATH_HEADER_BYTES)
        );
        assert_eq!(
            save_png_from_json(&serde_json::json!({ "path": long_path, "pngBase64": COLOR_PNG_B64 }))
                .unwrap_err(),
            "保存路径过长"
        );
        assert_eq!(
            save_png_from_json(&serde_json::json!({ "path": target_str, "pngBase64": "" }))
                .unwrap_err(),
            "图片数据为空，无法保存"
        );

        // 非法 Base64 拒绝，且不改动已保存的文件
        for bad in ["not base64!!", "iVBORw0KGgo", "===="] {
            let err =
                save_png_from_json(&serde_json::json!({ "path": target_str, "pngBase64": bad }))
                    .unwrap_err();
            assert_eq!(err, "图片数据无效，无法保存", "{bad}");
        }
        assert_eq!(fs::read(&target).unwrap(), color);

        // Base64 合法但不是 PNG 时沿用 PNG 结构校验
        let err = save_png_from_json(
            &serde_json::json!({ "path": target_str, "pngBase64": "aGVsbG8=" }),
        )
        .unwrap_err();
        assert!(err.contains("PNG"), "{err}");
        assert_eq!(fs::read(&target).unwrap(), color);

        // 超出长度上限的 Base64 在解码前直接拒绝
        let oversized = "A".repeat(MAX_PNG_BASE64_BYTES + 1);
        let err = save_png_from_json(
            &serde_json::json!({ "path": target_str, "pngBase64": oversized }),
        )
        .unwrap_err();
        assert!(err.contains("20 MB 上限"), "{err}");
        assert_eq!(fs::read(&target).unwrap(), color);

        // 非 .png 目标（含 .md 原稿）拒绝且不创建文件
        let md_path = dir.path("原稿.md");
        let err = save_png_from_json(
            &serde_json::json!({ "path": md_path.to_str().unwrap(), "pngBase64": COLOR_PNG_B64 }),
        )
        .unwrap_err();
        assert!(err.contains("文稿"), "{err}");
        assert!(!md_path.exists());
        let jpg_path = dir.path("a.jpg");
        let err = save_png_from_json(
            &serde_json::json!({ "path": jpg_path.to_str().unwrap(), "pngBase64": COLOR_PNG_B64 }),
        )
        .unwrap_err();
        assert!(err.contains("png"), "{err}");
        assert!(!jpg_path.exists());
    }

    #[test]
    fn new_target_created_during_write_is_never_overwritten() {
        let dir = TempDir::new();
        let target = dir.path("article.png");
        let exported = blank_png();
        let rival = color_png();
        // 目标起初不存在；临时文件写完并同步后，另一个程序独占新建同名 PNG
        let err = write_png_safely_with(&target, &exported, |_tmp, target| {
            let mut file = fs::File::options()
                .write(true)
                .create_new(true)
                .open(target)
                .unwrap();
            file.write_all(&rival).unwrap();
            file.sync_all().unwrap();
        })
        .unwrap_err();
        assert!(err.contains("目标位置已出现同名文件"), "{err}");
        assert_eq!(fs::read(&target).unwrap(), rival);
        let names: Vec<_> = fs::read_dir(&dir.0)
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        assert_eq!(names, vec!["article.png".to_string()]);
    }

    #[test]
    fn existing_target_removed_during_write_aborts_and_cleans_temp() {
        let dir = TempDir::new();
        let target = dir.path("gone.png");
        fs::write(&target, color_png()).unwrap();
        let err = write_png_safely_with(&target, &blank_png(), |_tmp, target| {
            fs::remove_file(target).unwrap();
        })
        .unwrap_err();
        assert!(err.contains("已被移除"), "{err}");
        assert!(fs::symlink_metadata(&target).is_err());
        let names: Vec<_> = fs::read_dir(&dir.0)
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        assert!(names.is_empty(), "{names:?}");
    }

    #[cfg(any(windows, target_os = "macos"))]
    #[test]
    fn replace_requires_target_even_after_final_check() {
        let dir = TempDir::new();
        let target = dir.path("gone.png");
        let tmp = dir.path("new.tmp");
        fs::write(&target, color_png()).unwrap();
        fs::write(&tmp, blank_png()).unwrap();
        assert!(inspect_target(&target).unwrap());
        fs::remove_file(&target).unwrap();
        replace_existing_file(&tmp, &target).unwrap_err();
        assert_eq!(fs::read_dir(&dir.0).unwrap().count(), 0);
    }

    #[cfg(windows)]
    #[test]
    fn failed_replace_keeps_original_and_cleans_temp() {
        use std::os::windows::fs::OpenOptionsExt;
        let dir = TempDir::new();
        let target = dir.path("keep.png");
        let old = color_png();
        fs::write(&target, &old).unwrap();
        // 允许读写但不共享删除权限，确保 ReplaceFileW 真正失败
        let held = fs::File::options()
            .read(true)
            .share_mode(3)
            .open(&target)
            .unwrap();
        let err = save_png_bytes(target.to_str().unwrap(), &blank_png()).unwrap_err();
        assert!(err.contains("替换 PNG 文件失败") && err.contains("原文件未改动"), "{err}");
        assert_eq!(fs::read(&target).unwrap(), old);
        let names: Vec<_> = fs::read_dir(&dir.0)
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        assert_eq!(names, vec!["keep.png".to_string()]);
        drop(held);
        save_png_bytes(target.to_str().unwrap(), &blank_png()).unwrap();
        assert_eq!(fs::read(&target).unwrap(), blank_png());
        assert_eq!(fs::read_dir(&dir.0).unwrap().count(), 1);
    }

    #[test]
    fn rejects_symlink_and_reparse_targets() {
        let dir = TempDir::new();
        let real = dir.path("real.png");
        let original = color_png();
        fs::write(&real, &original).unwrap();
        let link = dir.path("link.png");
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(&real, &link).unwrap();
        }
        #[cfg(windows)]
        {
            if std::os::windows::fs::symlink_file(&real, &link).is_err() {
                // 未启用开发者模式时退回到不需要管理员权限的目录联接（同样是重解析点）
                let folder = dir.path("folder");
                fs::create_dir(&folder).unwrap();
                let ok = std::process::Command::new("cmd.exe")
                    .current_dir(&dir.0)
                    .args(["/d", "/c", "mklink", "/J", "link.png", "folder"])
                    .output()
                    .unwrap()
                    .status
                    .success();
                assert!(ok, "无法创建测试链接");
            }
        }
        let err = save_png_bytes(link.to_str().unwrap(), &blank_png()).unwrap_err();
        assert!(err.contains("符号链接") || err.contains("重解析点"), "{err}");
        assert_eq!(fs::read(&real).unwrap(), original);
    }

    #[test]
    fn percent_decodes_save_path_header() {
        assert_eq!(
            String::from_utf8(percent_decode("%E9%95%BF%E5%9B%BE%201.png").unwrap()).unwrap(),
            "长图 1.png"
        );
        assert_eq!(percent_decode("a+b%2B.png").unwrap(), b"a+b+.png");
        assert_eq!(percent_decode("plain.png").unwrap(), b"plain.png");
        assert!(percent_decode("%E9%9").is_err());
        assert!(percent_decode("%ZZ.png").is_err());
        assert!(percent_decode("%").is_err());
    }

    #[test]
    fn job_cancel_wakes_waiter_once() {
        let job = RenderJob::new("job-1".to_string());
        let waiter = job.clone();
        let handle = std::thread::spawn(move || waiter.wait_result());
        std::thread::sleep(Duration::from_millis(30));
        job.cancel(MSG_CANCELED);
        assert_eq!(handle.join().unwrap().unwrap_err(), MSG_CANCELED);
        assert!(job.is_cancelled());
        assert!(!job.finish(Ok(vec![1, 2, 3])));

        let job2 = RenderJob::new("job-2".to_string());
        assert!(job2.finish(Ok(vec![1, 2, 3])));
        assert!(!job2.finish(Ok(vec![4])));
        assert_eq!(job2.wait_result().unwrap(), vec![1, 2, 3]);
    }
}
