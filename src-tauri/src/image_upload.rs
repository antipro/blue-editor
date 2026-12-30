// 本机图片上传：保存图片后签发一次性凭据、在本机回环地址对接 PicGo / PicList，
// 以及核对上传过的本地图片副本。

use std::collections::HashMap;
use std::fs;
use std::io::{self, ErrorKind, Read, Write};
use std::net::{Ipv4Addr, Ipv6Addr};
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::thread;
use std::time::{Duration, Instant, UNIX_EPOCH};

use base64::Engine;
use serde::Serialize;
use tauri::Manager;

use crate::common::{assets_dir_of, file_fingerprint, now_ms, validate_shared_asset_dir_name};
use crate::fs_ops::{is_link, resolve_asset_dir, write_asset};

/// 单个待上传凭据的有效期（毫秒），从签发时刻起按单调时钟计算
const TICKET_TTL_MS: u64 = 120_000;
/// 唯一允许保存图片并申请上传凭据的编辑器窗口标签（与 tauri.conf.json 主窗口默认标签一致）
const EDITOR_WINDOW_LABEL: &str = "main";
/// 单窗口未消费凭据携带的图片字节总上限（32 MiB）
const MAX_PENDING_BYTES_PER_WINDOW: u64 = 32 * 1024 * 1024;
/// 允许上传的单张图片体积上限（10,000,000 字节）
const MAX_UPLOAD_IMAGE_BYTES: u64 = 10_000_000;
/// 允许核对读取的本地图片体积上限（与上传上限一致）
const MAX_VERIFIED_ASSET_BYTES: u64 = 10_000_000;
/// HTTP 响应正文读取上限（64 KiB），超过即视为无效响应
const MAX_RESPONSE_BYTES: usize = 64 * 1024;
/// 上传结果图片地址的字节长度上限
const MAX_IMAGE_URL_BYTES: usize = 4096;
/// 应用私有缓存目录下的上传暂存子目录名
pub(crate) const STAGING_DIR_NAME: &str = "upload-staging";
/// 启动时清理孤儿暂存文件的年龄阈值：1 小时
pub(crate) const STAGING_MAX_AGE_MS: u64 = 60 * 60 * 1000;
/// 临时文件名随机部分的十六进制长度（16 字节随机数）
const STAGING_STEM_LEN: usize = 32;

const UPLOAD_TIMEOUTS: RequestTimeouts = RequestTimeouts {
    connect: Duration::from_secs(1),
    total: Duration::from_secs(15),
};

const PROBE_TIMEOUTS: RequestTimeouts = RequestTimeouts {
    connect: Duration::from_secs(1),
    total: Duration::from_secs(2),
};

#[derive(Debug, Clone, Copy)]
pub(crate) struct RequestTimeouts {
    pub(crate) connect: Duration,
    pub(crate) total: Duration,
}

/// 按文件头识别出的真实图片格式
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum ImageFormat {
    Png,
    Jpeg,
    Gif,
    WebP,
}

impl ImageFormat {
    fn mime(self) -> &'static str {
        match self {
            Self::Png => "image/png",
            Self::Jpeg => "image/jpeg",
            Self::Gif => "image/gif",
            Self::WebP => "image/webp",
        }
    }

    fn staging_ext(self) -> &'static str {
        match self {
            Self::Png => "png",
            Self::Jpeg => "jpg",
            Self::Gif => "gif",
            Self::WebP => "webp",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SavedAssetForUpload {
    pub rel_path: String,
    pub mime: String,
    pub size: u64,
    pub sha1: String,
    pub upload_ticket: Option<String>,
    pub skip_reason: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImageUploadResult {
    pub ok: bool,
    pub url: Option<String>,
    pub code: Option<String>,
    pub message: Option<String>,
    pub uncertain: Option<bool>,
}

impl ImageUploadResult {
    fn success(url: String) -> Self {
        Self {
            ok: true,
            url: Some(url),
            code: None,
            message: None,
            uncertain: None,
        }
    }

    fn failure(code: &str, message: &str, uncertain: bool) -> Self {
        Self {
            ok: false,
            url: None,
            code: Some(code.to_owned()),
            message: Some(message.to_owned()),
            uncertain: if uncertain { Some(true) } else { None },
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImageUploadProbeResult {
    pub ok: bool,
    pub code: String,
    pub message: String,
}

impl ImageUploadProbeResult {
    fn alive() -> Self {
        Self {
            ok: true,
            code: "alive".into(),
            message: "本机图床服务有响应，尚未验证图床配置与上传权限".into(),
        }
    }

    fn failure(code: &str, message: &str) -> Self {
        Self {
            ok: false,
            code: code.to_owned(),
            message: message.to_owned(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VerifiedLocalAsset {
    pub matched: bool,
    pub mime: Option<String>,
    pub base64: Option<String>,
    pub reason: Option<String>,
}

impl VerifiedLocalAsset {
    fn matched(mime: &str, base64: String) -> Self {
        Self {
            matched: true,
            mime: Some(mime.to_owned()),
            base64: Some(base64),
            reason: None,
        }
    }

    fn rejected(reason: &str) -> Self {
        Self {
            matched: false,
            mime: None,
            base64: None,
            reason: Some(reason.to_owned()),
        }
    }
}

// ---------- 一次性上传凭据 ----------

/// 只有编辑器主窗口可以签发、使用和丢弃上传凭据。
fn is_editor_window_label(label: &str) -> bool {
    label == EDITOR_WINDOW_LABEL
}

#[derive(Clone)]
struct UploadTicket {
    window_label: String,
    /// 签发时该窗口的代数；窗口销毁注销后代数不再匹配，已取出的待发任务也会作废
    window_generation: u64,
    /// 签发时已保存的本机图床端口，发送前必须再次核对端口没有变化
    port: u16,
    bytes: Vec<u8>,
    ext: &'static str,
    /// 保存到文档图片目录时的原始文档路径与相对路径，仅随凭据留在内存中供排查，不写日志。
    #[allow(dead_code)]
    doc_path: String,
    #[allow(dead_code)]
    rel_path: String,
    sha1: String,
    size: u64,
    /// 到期时刻，基于单调时钟计算
    expires_at: Instant,
}

/// 签发凭据可能失败的原因
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum IssueError {
    QuotaExceeded,
    RandomUnavailable,
    NotEditorWindow,
}

/// 生成上传凭据密钥的函数类型，默认使用系统随机源，测试可注入失败分支
type RandomHexFn = fn(usize) -> io::Result<String>;

#[derive(Default)]
struct UploadTicketsInner {
    tickets: HashMap<String, UploadTicket>,
    /// 当前活跃的编辑器窗口标签及其代数；窗口销毁注销后，旧代数签发的凭据即使已被取出也不能再发送
    window_generations: HashMap<String, u64>,
    next_generation: u64,
    shutdown: bool,
    /// 后台回收线程存活标记；为 None 表示尚未启动过回收线程
    reaper_alive: Option<Arc<AtomicBool>>,
    reaper: Option<thread::JoinHandle<()>>,
}

impl UploadTicketsInner {
    fn purge_expired(&mut self, now: Instant) {
        self.tickets.retain(|_, ticket| now < ticket.expires_at);
    }

    fn pending_bytes_for(&self, window_label: &str) -> u64 {
        self.tickets
            .values()
            .filter(|ticket| ticket.window_label == window_label)
            .fold(0u64, |total, ticket| total.saturating_add(ticket.size))
    }
}

struct UploadStateShared {
    inner: Mutex<UploadTicketsInner>,
    wake: Condvar,
}

impl UploadStateShared {
    fn new() -> Self {
        Self {
            inner: Mutex::new(UploadTicketsInner::default()),
            wake: Condvar::new(),
        }
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, UploadTicketsInner> {
        self.inner.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// 通知后台回收线程退出并等待它结束。
    fn shutdown(&self) {
        let handle = {
            let mut inner = self.lock();
            inner.shutdown = true;
            self.wake.notify_all();
            inner.reaper.take()
        };
        if let Some(handle) = handle {
            let _ = handle.join();
        }
    }
}

/// 线程退出时把存活标记置回 false，即使发生 panic 也能被观察到。
struct ReaperAliveGuard(Arc<AtomicBool>);

impl Drop for ReaperAliveGuard {
    fn drop(&mut self) {
        self.0.store(false, Ordering::Release);
    }
}

/// 后台回收线程：只在表中存在凭据时运行，按最近到期时间等待并清理，表空后立刻退出。
fn reaper_loop(shared: Arc<UploadStateShared>, alive: Arc<AtomicBool>) {
    let mut inner = shared.lock();
    // 故意在取得锁之后再声明存活标记守卫：退出时先置回 false 再释放锁，
    // 避免“锁已释放但存活标记仍是 true”的短暂窗口里新签发的凭据误以为回收线程还在。
    let _alive_guard = ReaperAliveGuard(alive);
    loop {
        if inner.shutdown {
            return;
        }
        inner.purge_expired(Instant::now());
        let Some(nearest) = inner.tickets.values().map(|ticket| ticket.expires_at).min() else {
            return;
        };
        let now = Instant::now();
        if nearest > now {
            let wait = nearest.saturating_duration_since(now);
            let (guard, _) = shared
                .wake
                .wait_timeout(inner, wait)
                .unwrap_or_else(|e| e.into_inner());
            inner = guard;
            continue;
        }
        // 最近到期的凭据已过期：回到循环开头清理，再重新计算下一次等待时间
    }
}

fn ensure_reaper(shared: &Arc<UploadStateShared>, inner: &mut UploadTicketsInner) {
    if inner.shutdown || inner.tickets.is_empty() {
        return;
    }
    if inner
        .reaper_alive
        .as_ref()
        .is_some_and(|alive| alive.load(Ordering::Acquire))
    {
        return;
    }
    let alive = Arc::new(AtomicBool::new(true));
    let thread_shared = Arc::clone(shared);
    let thread_alive = Arc::clone(&alive);
    let spawned = thread::Builder::new()
        .name("blue-image-upload-reaper".into())
        .spawn(move || reaper_loop(thread_shared, thread_alive));
    match spawned {
        Ok(handle) => {
            inner.reaper = Some(handle);
            inner.reaper_alive = Some(alive);
        }
        Err(_) => {
            // 线程创建失败时退回在签发、消费、丢弃时顺带清理过期凭据
            inner.reaper_alive = None;
        }
    }
}

/// 凭据表句柄：可安全持有到阻塞线程中，用来在真正发送 HTTP 前核对窗口是否仍然存活。
#[derive(Clone)]
pub(crate) struct TicketStateHandle {
    shared: Arc<UploadStateShared>,
}

impl TicketStateHandle {
    fn issue(
        &self,
        window_label: &str,
        mut ticket: UploadTicket,
        now: Instant,
        ttl: Duration,
        rng: RandomHexFn,
    ) -> Result<String, IssueError> {
        if !is_editor_window_label(window_label) {
            return Err(IssueError::NotEditorWindow);
        }
        let mut inner = self.shared.lock();
        inner.purge_expired(now);
        if inner.pending_bytes_for(window_label).saturating_add(ticket.size) > MAX_PENDING_BYTES_PER_WINDOW {
            return Err(IssueError::QuotaExceeded);
        }
        let key = loop {
            let key = rng(32).map_err(|_| IssueError::RandomUnavailable)?;
            if !key.is_empty() && !inner.tickets.contains_key(&key) {
                break key;
            }
        };
        let generation = match inner.window_generations.get(window_label) {
            Some(generation) => *generation,
            None => {
                let generation = inner.next_generation;
                inner.next_generation = inner.next_generation.wrapping_add(1);
                inner.window_generations.insert(window_label.to_owned(), generation);
                generation
            }
        };
        ticket.window_label = window_label.to_owned();
        ticket.window_generation = generation;
        ticket.expires_at = now + ttl;
        inner.tickets.insert(key.clone(), ticket);
        ensure_reaper(&self.shared, &mut inner);
        Ok(key)
    }

    fn consume(&self, window_label: &str, key: &str, now: Instant) -> Option<UploadTicket> {
        let mut inner = self.shared.lock();
        inner.purge_expired(now);
        let owned = match inner.tickets.get(key) {
            Some(ticket) => {
                ticket.window_label == window_label
                    && inner.window_generations.get(window_label) == Some(&ticket.window_generation)
            }
            None => false,
        };
        if !owned {
            return None;
        }
        let removed = inner.tickets.remove(key);
        self.shared.wake.notify_all();
        removed
    }

    fn discard(&self, window_label: &str, keys: &[String], now: Instant) {
        let mut inner = self.shared.lock();
        inner.purge_expired(now);
        let mut removed_any = false;
        for key in keys {
            let owned = inner
                .tickets
                .get(key)
                .is_some_and(|ticket| ticket.window_label == window_label);
            if owned {
                inner.tickets.remove(key);
                removed_any = true;
            }
        }
        if removed_any {
            self.shared.wake.notify_all();
        }
    }

    fn clear_window(&self, window_label: &str) {
        let mut inner = self.shared.lock();
        inner.tickets.retain(|_, ticket| ticket.window_label != window_label);
        inner.window_generations.remove(window_label);
        self.shared.wake.notify_all();
    }

    fn clear_all(&self) {
        let mut inner = self.shared.lock();
        inner.tickets.clear();
        inner.window_generations.clear();
        inner.next_generation = inner.next_generation.wrapping_add(1);
        self.shared.wake.notify_all();
    }

    fn is_window_active(&self, window_label: &str, generation: u64) -> bool {
        let inner = self.shared.lock();
        inner.window_generations.get(window_label) == Some(&generation)
    }
}

#[cfg(test)]
impl TicketStateHandle {
    fn ticket_count(&self, window_label: &str) -> usize {
        let inner = self.shared.lock();
        inner
            .tickets
            .values()
            .filter(|ticket| ticket.window_label == window_label)
            .count()
    }

    fn total_ticket_count(&self) -> usize {
        self.shared.lock().tickets.len()
    }

    fn pending_bytes_for(&self, window_label: &str, now: Instant) -> u64 {
        let mut inner = self.shared.lock();
        inner.purge_expired(now);
        inner.pending_bytes_for(window_label)
    }

    fn reaper_thread_alive(&self) -> bool {
        self.shared
            .lock()
            .reaper_alive
            .as_ref()
            .is_some_and(|alive| alive.load(Ordering::Acquire))
    }
}

/// 绑定窗口的待上传凭据表：只保存在内存里，凭据过期、消费、撤销或窗口销毁后立即释放图片字节。
pub struct UploadTicketState {
    shared: Arc<UploadStateShared>,
    ttl: Duration,
    rng: RandomHexFn,
}

impl Default for UploadTicketState {
    fn default() -> Self {
        Self {
            shared: Arc::new(UploadStateShared::new()),
            ttl: Duration::from_millis(TICKET_TTL_MS),
            rng: random_hex,
        }
    }
}

impl Drop for UploadTicketState {
    fn drop(&mut self) {
        self.shared.shutdown();
    }
}

impl UploadTicketState {
    fn handle(&self) -> TicketStateHandle {
        TicketStateHandle {
            shared: Arc::clone(&self.shared),
        }
    }

    fn issue(&self, window_label: &str, ticket: UploadTicket, now: Instant) -> Result<String, IssueError> {
        self.handle().issue(window_label, ticket, now, self.ttl, self.rng)
    }

    #[cfg(test)]
    fn consume(&self, window_label: &str, key: &str, now: Instant) -> Option<UploadTicket> {
        self.handle().consume(window_label, key, now)
    }

    fn discard(&self, window_label: &str, keys: &[String], now: Instant) {
        self.handle().discard(window_label, keys, now);
    }

    pub(crate) fn clear_window(&self, window_label: &str) {
        self.handle().clear_window(window_label);
    }

    pub(crate) fn clear_all(&self) {
        self.handle().clear_all();
    }
}

#[cfg(test)]
impl UploadTicketState {
    fn with_ttl(ttl: Duration) -> Self {
        Self {
            shared: Arc::new(UploadStateShared::new()),
            ttl,
            rng: random_hex,
        }
    }

    fn with_rng(rng: RandomHexFn) -> Self {
        Self {
            shared: Arc::new(UploadStateShared::new()),
            ttl: Duration::from_millis(TICKET_TTL_MS),
            rng,
        }
    }

    fn ticket_count(&self, window_label: &str) -> usize {
        self.handle().ticket_count(window_label)
    }

    fn total_ticket_count(&self) -> usize {
        self.handle().total_ticket_count()
    }

    fn pending_bytes_for(&self, window_label: &str, now: Instant) -> u64 {
        self.handle().pending_bytes_for(window_label, now)
    }

    fn reaper_thread_alive(&self) -> bool {
        self.handle().reaper_thread_alive()
    }
}

// ---------- 图片格式与文件名 ----------

pub(crate) fn detect_image_format(bytes: &[u8]) -> Option<ImageFormat> {
    if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        Some(ImageFormat::Png)
    } else if bytes.starts_with(b"\xff\xd8\xff") {
        Some(ImageFormat::Jpeg)
    } else if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        Some(ImageFormat::Gif)
    } else if bytes.len() >= 12 && &bytes[..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        Some(ImageFormat::WebP)
    } else {
        None
    }
}

/// 检查字节内容是否为结构完整、没有中途截断的图片（文件头、必要块/段边界、宽高与结束标记）。
/// 保存签发凭据与导出核验共用同一套规则，不依赖完整的图像解码库。
pub(crate) fn validate_image_structure(bytes: &[u8]) -> Option<ImageFormat> {
    let format = detect_image_format(bytes)?;
    let valid = match format {
        ImageFormat::Png => is_valid_png(bytes),
        ImageFormat::Jpeg => is_valid_jpeg(bytes),
        ImageFormat::Gif => is_valid_gif(bytes),
        ImageFormat::WebP => is_valid_webp(bytes),
    };
    valid.then_some(format)
}

fn read_u32_be(bytes: &[u8], offset: usize) -> Option<u32> {
    let slice = bytes.get(offset..offset.checked_add(4)?)?;
    Some(u32::from_be_bytes([slice[0], slice[1], slice[2], slice[3]]))
}

/// PNG：8 字节签名 + 首块为 13 字节 IHDR（宽高均大于 0、位深与色彩类型组合合法）+
/// 依次校验每个块的长度边界直到包含完整的 IEND 块（必须有至少一个 IDAT 数据块）。
fn is_valid_png(bytes: &[u8]) -> bool {
    const SIGNATURE: &[u8] = b"\x89PNG\r\n\x1a\n";
    if bytes.len() < SIGNATURE.len() + 25 + 12 || !bytes.starts_with(SIGNATURE) {
        return false;
    }
    let mut offset = SIGNATURE.len();
    let mut first_chunk = true;
    let mut has_idat = false;
    while offset + 8 <= bytes.len() {
        let Some(length) = read_u32_be(bytes, offset) else {
            return false;
        };
        // PNG 规范规定单个块长度不能超过 2^31 - 1
        if length > 0x7FFF_FFFF {
            return false;
        }
        let length = length as usize;
        let chunk_type = &bytes[offset + 4..offset + 8];
        let data_start = offset + 8;
        let Some(data_end) = data_start.checked_add(length) else {
            return false;
        };
        // 块数据之后还有 4 字节 CRC，必须完整落在文件内
        let Some(chunk_end) = data_end.checked_add(4) else {
            return false;
        };
        if chunk_end > bytes.len() {
            return false;
        }
        let data = &bytes[data_start..data_end];
        if first_chunk {
            if chunk_type != b"IHDR" || length != 13 {
                return false;
            }
            let Some(width) = read_u32_be(data, 0) else {
                return false;
            };
            let Some(height) = read_u32_be(data, 4) else {
                return false;
            };
            if width == 0 || height == 0 {
                return false;
            }
            let bit_depth = data[8];
            let color_type = data[9];
            let depth_ok = match color_type {
                0 => matches!(bit_depth, 1 | 2 | 4 | 8 | 16),
                2 | 4 | 6 => matches!(bit_depth, 8 | 16),
                3 => matches!(bit_depth, 1 | 2 | 4 | 8),
                _ => false,
            };
            // 压缩方法、过滤方法必须为 0，交错方法只能是 0 或 1
            if !depth_ok || data[10] != 0 || data[11] != 0 || data[12] > 1 {
                return false;
            }
            first_chunk = false;
        } else if chunk_type == b"IHDR" {
            return false;
        } else if chunk_type == b"IDAT" {
            has_idat = true;
        } else if chunk_type == b"IEND" {
            return length == 0 && has_idat;
        }
        offset = chunk_end;
    }
    false
}

fn is_jpeg_sof_marker(marker: u8) -> bool {
    // SOF0..SOF3、SOF5..SOF7、SOF9..SOF11、SOF13..SOF15（排除 DHT、JPG、DAC 等非帧头标记）
    matches!(marker, 0xC0..=0xC3 | 0xC5..=0xC7 | 0xC9..=0xCB | 0xCD..=0xCF)
}

/// JPEG：`FF D8` 开头，按段遍历所有带长度的标记；必须包含宽高大于 0 的合法帧头（SOF0..SOF3 等）、
/// 扫描数据段（SOS）以及完整的 `FF D9` 结束标记，避免只有文件头或中途截断的内容通过。
fn is_valid_jpeg(bytes: &[u8]) -> bool {
    if bytes.len() < 4 || bytes[0] != 0xFF || bytes[1] != 0xD8 {
        return false;
    }
    let mut offset = 2usize;
    let mut has_sof = false;
    let mut has_sos = false;
    loop {
        if offset >= bytes.len() || bytes[offset] != 0xFF {
            return false;
        }
        // 标记前允许出现若干 0xFF 填充字节
        while offset < bytes.len() && bytes[offset] == 0xFF {
            offset += 1;
        }
        let Some(&marker) = bytes.get(offset) else {
            return false;
        };
        offset += 1;
        match marker {
            0xD8 | 0x00 => return false,
            0xD9 => return has_sof && has_sos,
            // TEM 与重启标记 RSTn 没有长度字段
            0x01 | 0xD0..=0xD7 => continue,
            _ => {
                let Some(len_bytes) = bytes.get(offset..offset + 2) else {
                    return false;
                };
                let segment_length = u16::from_be_bytes([len_bytes[0], len_bytes[1]]) as usize;
                if segment_length < 2 {
                    return false;
                }
                let Some(segment_end) = offset.checked_add(segment_length) else {
                    return false;
                };
                if segment_end > bytes.len() {
                    return false;
                }
                if is_jpeg_sof_marker(marker) {
                    if segment_length < 8 {
                        return false;
                    }
                    let height = u16::from_be_bytes([bytes[offset + 3], bytes[offset + 4]]);
                    let width = u16::from_be_bytes([bytes[offset + 5], bytes[offset + 6]]);
                    let components = bytes[offset + 7] as usize;
                    if width == 0 || height == 0 || components == 0 {
                        return false;
                    }
                    if segment_length < 8 + 3 * components {
                        return false;
                    }
                    has_sof = true;
                }
                offset = segment_end;
                if marker == 0xDA {
                    if !has_sof {
                        return false;
                    }
                    has_sos = true;
                    // 跳过熵编码数据，直到遇到下一个真正的标记（跳过字节填充 0xFF00 与重启标记）
                    loop {
                        if offset >= bytes.len() {
                            return false;
                        }
                        if bytes[offset] != 0xFF {
                            offset += 1;
                            continue;
                        }
                        let Some(&next) = bytes.get(offset + 1) else {
                            return false;
                        };
                        match next {
                            0x00 | 0xD0..=0xD7 => offset += 2,
                            0xFF => offset += 1,
                            _ => break,
                        }
                    }
                }
            }
        }
    }
}

fn skip_gif_sub_blocks(bytes: &[u8], mut offset: usize) -> Option<usize> {
    loop {
        let size = *bytes.get(offset)? as usize;
        offset += 1;
        if size == 0 {
            return Some(offset);
        }
        offset = offset.checked_add(size)?;
        if offset > bytes.len() {
            return None;
        }
    }
}

/// GIF：`GIF87a` / `GIF89a` 文件头、至少 13 字节且逻辑屏宽高大于 0，
/// 依次校验扩展块与图像块的数据子块都不越界、至少有一幅完整图像，并以 `0x3B` 结束字节收尾。
fn is_valid_gif(bytes: &[u8]) -> bool {
    if bytes.len() < 14 || !(bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a")) {
        return false;
    }
    let width = u16::from_le_bytes([bytes[6], bytes[7]]);
    let height = u16::from_le_bytes([bytes[8], bytes[9]]);
    if width == 0 || height == 0 {
        return false;
    }
    let packed = bytes[10];
    let mut offset = 13usize;
    if packed & 0x80 != 0 {
        let table_size = 3usize << ((packed & 0x07) as usize + 1);
        offset = match offset.checked_add(table_size) {
            Some(next) if next <= bytes.len() => next,
            _ => return false,
        };
    }
    let mut has_image = false;
    loop {
        let Some(&block) = bytes.get(offset) else {
            return false;
        };
        match block {
            0x3B => return has_image && offset + 1 == bytes.len(),
            0x21 => {
                // 扩展块：引导字节、标签字节，随后是数据子块
                let Some(next) = offset.checked_add(2) else {
                    return false;
                };
                if next > bytes.len() {
                    return false;
                }
                offset = match skip_gif_sub_blocks(bytes, next) {
                    Some(end) => end,
                    None => return false,
                };
            }
            0x2C => {
                // 图像描述符：引导字节 + 9 字节固定字段
                if offset + 10 > bytes.len() {
                    return false;
                }
                let image_width = u16::from_le_bytes([bytes[offset + 5], bytes[offset + 6]]);
                let image_height = u16::from_le_bytes([bytes[offset + 7], bytes[offset + 8]]);
                if image_width == 0 || image_height == 0 {
                    return false;
                }
                let image_packed = bytes[offset + 9];
                offset += 10;
                if image_packed & 0x80 != 0 {
                    let table_size = 3usize << ((image_packed & 0x07) as usize + 1);
                    offset = match offset.checked_add(table_size) {
                        Some(next) if next <= bytes.len() => next,
                        _ => return false,
                    };
                }
                // LZW 最小码长字节 + 图像数据子块
                let Some(&min_code_size) = bytes.get(offset) else {
                    return false;
                };
                if !(2..=8).contains(&min_code_size) {
                    return false;
                }
                offset = match skip_gif_sub_blocks(bytes, offset + 1) {
                    Some(end) => end,
                    None => return false,
                };
                has_image = true;
            }
            _ => return false,
        }
    }
}

fn valid_vp8_lossy(payload: &[u8]) -> bool {
    if payload.len() < 10 || payload[3..6] != [0x9D, 0x01, 0x2A] {
        return false;
    }
    // 帧标签最低位为 0 表示关键帧
    if payload[0] & 0x01 != 0 {
        return false;
    }
    let width = u16::from_le_bytes([payload[6], payload[7]]) & 0x3FFF;
    let height = u16::from_le_bytes([payload[8], payload[9]]) & 0x3FFF;
    width > 0 && height > 0
}

fn valid_vp8_lossless(payload: &[u8]) -> bool {
    if payload.len() < 5 || payload[0] != 0x2F {
        return false;
    }
    let bits = u32::from_le_bytes([payload[1], payload[2], payload[3], payload[4]]);
    let width = (bits & 0x3FFF) + 1;
    let height = ((bits >> 14) & 0x3FFF) + 1;
    // 第 28 位表示透明通道，只有最高三位是版本号。
    let version = (bits >> 29) & 0x7;
    version == 0 && width > 0 && height > 0
}

fn valid_vp8_extended(payload: &[u8]) -> bool {
    if payload.len() < 10 {
        return false;
    }
    // 标志字节的保留位与 3 字节保留区必须为 0
    if payload[0] & 0xC1 != 0 || payload[1] != 0 || payload[2] != 0 || payload[3] != 0 {
        return false;
    }
    let width = 1 + (payload[4] as u32 | (payload[5] as u32) << 8 | (payload[6] as u32) << 16);
    let height = 1 + (payload[7] as u32 | (payload[8] as u32) << 8 | (payload[9] as u32) << 16);
    width > 0 && height > 0 && width <= 16_777_216 && height <= 16_777_216
}

/// 顶层与帧内共用同一套长度检查，子块不能读到下一帧。
fn take_webp_chunk<'a>(rest: &mut &'a [u8]) -> Option<(&'a [u8], &'a [u8])> {
    let header = rest.get(..8)?;
    let size = u32::from_le_bytes(header[4..].try_into().ok()?) as usize;
    let data = &rest[8..];
    let payload = data.get(..size)?;
    *rest = data.get(size.checked_add(size & 1)?..)?;
    Some((&header[..4], payload))
}

fn valid_webp_frame(payload: &[u8]) -> bool {
    let Some(mut rest) = payload.get(16..) else {
        return false;
    };
    let mut has_image = false;
    while !rest.is_empty() {
        let Some((tag, data)) = take_webp_chunk(&mut rest) else {
            return false;
        };
        match tag {
            b"VP8 " if !valid_vp8_lossy(data) => return false,
            b"VP8L" if !valid_vp8_lossless(data) => return false,
            b"VP8 " | b"VP8L" => has_image = true,
            _ => {}
        }
    }
    has_image
}

/// VP8X 只描述画布和特性，静态图要有图像块，动画要有控制块和实际帧。
fn is_valid_webp(bytes: &[u8]) -> bool {
    if bytes.len() < 20 || &bytes[..4] != b"RIFF" || &bytes[8..12] != b"WEBP" {
        return false;
    }
    let actual = bytes.len();
    let riff_size = u32::from_le_bytes([bytes[4], bytes[5], bytes[6], bytes[7]]) as usize;
    if riff_size < 4 {
        return false;
    }
    let Some(declared_total) = riff_size.checked_add(8) else {
        return false;
    };
    if declared_total.abs_diff(actual) > 1 {
        return false;
    }
    let mut rest = &bytes[12..];
    let mut has_image_chunk = false;
    let mut animation_flag = false;
    let mut has_anim = false;
    let mut has_frame = false;
    while !rest.is_empty() {
        let Some((fourcc, payload)) = take_webp_chunk(&mut rest) else {
            return false;
        };
        match fourcc {
            b"VP8 " => {
                if !valid_vp8_lossy(payload) {
                    return false;
                }
                has_image_chunk = true;
            }
            b"VP8L" => {
                if !valid_vp8_lossless(payload) {
                    return false;
                }
                has_image_chunk = true;
            }
            b"VP8X" => {
                if !valid_vp8_extended(payload) {
                    return false;
                }
                animation_flag |= payload[0] & 0x02 != 0;
            }
            b"ANIM" => {
                if payload.len() != 6 {
                    return false;
                }
                has_anim = true;
            }
            b"ANMF" => {
                if !valid_webp_frame(payload) {
                    return false;
                }
                has_frame = true;
            }
            _ => {}
        }
    }
    if animation_flag || has_anim || has_frame {
        has_anim && has_frame
    } else {
        has_image_chunk
    }
}

/// 文件名扩展名是否与图片真实格式一致；明显冲突（例如 PNG 内容标成 `.jpg`）时拒绝签发上传凭据。
fn file_name_matches_format(file_name: &str, format: ImageFormat) -> bool {
    let ext = file_name
        .rsplit_once('.')
        .map(|(_, ext)| ext.to_ascii_lowercase())
        .unwrap_or_default();
    match format {
        ImageFormat::Png => ext == "png",
        ImageFormat::Jpeg => ext == "jpg" || ext == "jpeg",
        ImageFormat::Gif => ext == "gif",
        ImageFormat::WebP => ext == "webp",
    }
}

/// 浏览器把 WebP 退回编码成 PNG 时，把前端标成 `.webp` 的文件名改回 `.png`。
fn corrected_file_name(file_name: &str, format: Option<ImageFormat>) -> String {
    if format == Some(ImageFormat::Png) {
        if let Some((stem, ext)) = file_name.rsplit_once('.') {
            if !stem.is_empty() && ext.eq_ignore_ascii_case("webp") {
                return format!("{stem}.png");
            }
        }
    }
    file_name.to_owned()
}

fn mime_from_file_name(file_name: &str) -> &'static str {
    let ext = file_name
        .rsplit_once('.')
        .map(|(_, ext)| ext.to_ascii_lowercase())
        .unwrap_or_default();
    match ext.as_str() {
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "svg" => "image/svg+xml",
        "bmp" => "image/bmp",
        "ico" => "image/x-icon",
        "avif" => "image/avif",
        "png" => "image/png",
        _ => "application/octet-stream",
    }
}

fn mime_for_saved_file(format: Option<ImageFormat>, file_name: &str) -> String {
    match format {
        Some(format) => format.mime().to_owned(),
        None => mime_from_file_name(file_name).to_owned(),
    }
}

// ---------- 保存图片并签发凭据 ----------

pub(crate) fn save_asset_for_upload_core(
    doc_path: &str,
    file_name: &str,
    bytes: Vec<u8>,
    asset_dir_mode: Option<&str>,
    asset_dir_name: Option<&str>,
    request_ticket: Option<bool>,
    image_upload_enabled: bool,
    port: u16,
    window_label: &str,
    state: &UploadTicketState,
    now: u64,
) -> Result<SavedAssetForUpload, String> {
    // 严格限定只有编辑器主窗口可以保存图片并申请上传凭据
    if !is_editor_window_label(window_label) {
        return Err("仅编辑器窗口可以保存图片并申请上传凭据".into());
    }
    let content_format = detect_image_format(&bytes);
    let verified_format = validate_image_structure(&bytes);
    let saved_name = corrected_file_name(file_name, verified_format);
    let doc = Path::new(doc_path);
    let dir = resolve_asset_dir(doc, asset_dir_mode, asset_dir_name)?;
    // 保存前再核对最终目录本身：按文档分开的目录也必须检查，不能借链接或联接点写到别处。
    let meta = fs::symlink_metadata(&dir).map_err(|e| format!("检查图片目录失败: {e}"))?;
    if is_link(&meta) || !meta.is_dir() {
        return Err("图片目录必须是普通文件夹，不能是链接或联接点".into());
    }
    let rel_path = write_asset(&dir, &saved_name, &bytes, now)?;
    let size = bytes.len() as u64;
    let sha1 = file_fingerprint(&bytes);
    let mime = mime_for_saved_file(content_format, &saved_name);

    let mut upload_ticket = None;
    let mut skip_reason = None;
    if request_ticket.unwrap_or(true) {
        if !image_upload_enabled {
            skip_reason = Some("disabled".to_owned());
        } else if let Some(format) = verified_format {
            if !file_name_matches_format(&saved_name, format) {
                // 图片内容完整但扩展名与真实格式明显冲突：只保留本地文件，不签发凭据
                skip_reason = Some("unsupported_format".to_owned());
            } else if size > MAX_UPLOAD_IMAGE_BYTES {
                skip_reason = Some("too_large".to_owned());
            } else {
                let ticket = UploadTicket {
                    window_label: String::new(),
                    window_generation: 0,
                    port,
                    bytes,
                    ext: format.staging_ext(),
                    doc_path: doc_path.to_owned(),
                    rel_path: rel_path.clone(),
                    sha1: sha1.clone(),
                    size,
                    expires_at: Instant::now(),
                };
                match state.issue(window_label, ticket, Instant::now()) {
                    Ok(key) => upload_ticket = Some(key),
                    Err(IssueError::QuotaExceeded) => skip_reason = Some("quota_exceeded".to_owned()),
                    Err(IssueError::RandomUnavailable) => skip_reason = Some("random_unavailable".to_owned()),
                    Err(IssueError::NotEditorWindow) => skip_reason = Some("disabled".to_owned()),
                }
            }
        } else {
            skip_reason = Some("unsupported_format".to_owned());
        }
    }

    Ok(SavedAssetForUpload {
        rel_path,
        mime,
        size,
        sha1,
        upload_ticket,
        skip_reason,
    })
}

#[tauri::command]
pub fn save_asset_for_upload(
    app: tauri::AppHandle,
    window: tauri::Window,
    state: tauri::State<'_, UploadTicketState>,
    doc_path: String,
    file_name: String,
    bytes: Vec<u8>,
    asset_dir_mode: Option<String>,
    asset_dir_name: Option<String>,
    request_ticket: Option<bool>,
) -> Result<SavedAssetForUpload, String> {
    let window_label = window.label().to_owned();
    drop(window);
    let (enabled, port) = crate::settings_themes::read_image_upload_config(&app);
    save_asset_for_upload_core(
        &doc_path,
        &file_name,
        bytes,
        asset_dir_mode.as_deref(),
        asset_dir_name.as_deref(),
        request_ticket,
        enabled,
        port,
        &window_label,
        &state,
        now_ms(),
    )
}

#[tauri::command]
pub fn discard_image_upload_ticket(
    window: tauri::Window,
    state: tauri::State<'_, UploadTicketState>,
    tickets: Vec<String>,
) {
    let window_label = window.label().to_owned();
    drop(window);
    if !is_editor_window_label(&window_label) {
        return;
    }
    state.discard(&window_label, &tickets, Instant::now());
}

// ---------- 文件与目录物理身份 ----------

/// 读取已打开文件句柄的物理身份：Windows 为（卷序列号，文件索引），Unix 为（设备号，inode）。
#[cfg(unix)]
fn handle_identity(file: &fs::File) -> Option<(u64, u64)> {
    use std::os::unix::fs::MetadataExt;
    let meta = file.metadata().ok()?;
    Some((meta.dev() as u64, meta.ino() as u64))
}

#[cfg(windows)]
fn handle_identity(file: &fs::File) -> Option<(u64, u64)> {
    crate::common::windows_file_identity(file).map(|(volume, index)| (volume as u64, index))
}

#[cfg(not(any(unix, windows)))]
fn handle_identity(_file: &fs::File) -> Option<(u64, u64)> {
    None
}

/// 打开规范路径指向的文件并读取其物理身份，用来与已打开句柄核对是否仍是同一个文件。
fn path_identity(path: &Path) -> Option<(u64, u64)> {
    let file = fs::File::open(path).ok()?;
    handle_identity(&file)
}

/// 打开文件时不跟随末级符号链接或重解析点。
fn open_regular_file_nofollow(path: &Path, read: bool, write: bool) -> io::Result<fs::File> {
    let mut options = fs::File::options();
    options.read(read).write(write);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;
        options.custom_flags(FILE_FLAG_OPEN_REPARSE_POINT);
    }
    options.open(path)
}

/// 以不跟随重解析点的方式打开目录句柄。
fn open_dir_nofollow(path: &Path) -> io::Result<fs::File> {
    let mut options = fs::File::options();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW | libc::O_DIRECTORY | libc::O_NONBLOCK);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        const FILE_FLAG_BACKUP_SEMANTICS: u32 = 0x0200_0000;
        const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;
        options.custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT);
    }
    options.open(path)
}

/// 打开目录句柄并确认它是普通目录（不是链接或联接点），返回它的物理身份。
fn dir_identity(path: &Path) -> Option<(u64, u64)> {
    let dir = open_dir_nofollow(path).ok()?;
    let meta = dir.metadata().ok()?;
    if is_link(&meta) || !meta.is_dir() {
        return None;
    }
    handle_identity(&dir)
}

// ---------- 暂存目录与临时副本 ----------

/// 判断路径前缀是否是不允许的网络共享（UNC）或设备命名空间。
fn is_forbidden_prefix(prefix: std::path::Prefix<'_>) -> bool {
    use std::path::Prefix;
    matches!(
        prefix,
        Prefix::UNC(..) | Prefix::VerbatimUNC(..) | Prefix::DeviceNS(..)
    )
}

/// Windows：用 GetDriveTypeW 核对盘符确实是本机磁盘，拒绝映射的网络盘（DRIVE_REMOTE）和无法识别的类型。
#[cfg(windows)]
fn windows_path_is_local_drive(path: &Path) -> bool {
    use std::path::Prefix;
    let Some(Component::Prefix(prefix)) = path.components().next() else {
        return false;
    };
    let letter = match prefix.kind() {
        Prefix::Disk(letter) | Prefix::VerbatimDisk(letter) => letter,
        _ => return false,
    };
    let root = [letter as u16, b':' as u16, b'\\' as u16, 0u16];
    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn GetDriveTypeW(root_path_name: *const u16) -> u32;
    }
    const DRIVE_UNKNOWN: u32 = 0;
    const DRIVE_NO_ROOT_DIR: u32 = 1;
    const DRIVE_REMOTE: u32 = 4;
    let drive_type = unsafe { GetDriveTypeW(root.as_ptr()) };
    drive_type != DRIVE_REMOTE && drive_type != DRIVE_UNKNOWN && drive_type != DRIVE_NO_ROOT_DIR
}

/// 核对缓存目录的起始前缀：Windows 上必须是本机磁盘盘符，不能是 UNC、设备路径或映射网络盘。
fn check_cache_root_prefix(cache_dir: &Path) -> io::Result<()> {
    match cache_dir.components().next() {
        Some(Component::Prefix(prefix)) => {
            if is_forbidden_prefix(prefix.kind()) {
                return Err(io::Error::new(ErrorKind::InvalidInput, "不允许使用网络共享或设备路径"));
            }
            #[cfg(windows)]
            {
                use std::path::Prefix;
                if !matches!(prefix.kind(), Prefix::Disk(_) | Prefix::VerbatimDisk(_))
                    || !windows_path_is_local_drive(cache_dir)
                {
                    return Err(io::Error::new(
                        ErrorKind::InvalidInput,
                        "不允许使用网络共享、映射网络盘或设备路径",
                    ));
                }
            }
            let _ = prefix;
            Ok(())
        }
        _ => {
            #[cfg(windows)]
            {
                Err(io::Error::new(ErrorKind::InvalidInput, "缓存目录必须从本机盘符开始"))
            }
            #[cfg(not(windows))]
            {
                Ok(())
            }
        }
    }
}

/// 逐级核对暂存缓存路径：绝对路径、无上级引用、本机磁盘，每一级都必须是普通目录且不是符号链接或联接点。
/// `create` 为 true 时缺失的目录以私有权限创建；为 false 时只接受已经存在的目录（启动清理绝不创建或修改权限）。
fn resolve_staging_dir(cache_dir: &Path, create: bool) -> io::Result<PathBuf> {
    if !cache_dir.is_absolute() {
        return Err(io::Error::new(ErrorKind::InvalidInput, "缓存目录不是绝对路径"));
    }
    check_cache_root_prefix(cache_dir)?;
    let mut current = PathBuf::new();
    for component in cache_dir.components() {
        match component {
            Component::Prefix(_) | Component::RootDir => current.push(component.as_os_str()),
            Component::CurDir => continue,
            Component::ParentDir => {
                return Err(io::Error::new(ErrorKind::InvalidInput, "缓存目录不能包含上级引用"));
            }
            Component::Normal(part) => {
                current.push(part);
                if create {
                    ensure_real_dir(&current)?;
                } else {
                    ensure_existing_real_dir(&current)?;
                }
            }
        }
    }
    let staging = cache_dir.join(STAGING_DIR_NAME);
    if create {
        ensure_real_dir(&staging)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&staging, fs::Permissions::from_mode(0o700))?;
        }
    } else {
        ensure_existing_real_dir(&staging)?;
    }
    Ok(staging)
}

/// 创建暂存目录（缓存目录各级缺失时以私有权限创建），并返回 `upload-staging` 子目录。
pub(crate) fn prepare_staging_dir(cache_dir: &Path) -> io::Result<PathBuf> {
    resolve_staging_dir(cache_dir, true)
}

/// 只接受已经存在的普通目录，绝不创建或修改权限。
fn ensure_existing_real_dir(path: &Path) -> io::Result<()> {
    match fs::symlink_metadata(path) {
        Ok(meta) if !is_link(&meta) && meta.is_dir() => Ok(()),
        Ok(_) => Err(io::Error::new(ErrorKind::InvalidInput, "目录包含链接或不是普通文件夹")),
        Err(e) => Err(e),
    }
}

fn ensure_real_dir(path: &Path) -> io::Result<()> {
    match fs::symlink_metadata(path) {
        Ok(meta) => {
            if is_link(&meta) || !meta.is_dir() {
                return Err(io::Error::new(ErrorKind::InvalidInput, "目录包含链接或不是普通文件夹"));
            }
            Ok(())
        }
        Err(e) if e.kind() == ErrorKind::NotFound => {
            match new_private_dir_builder().create(path) {
                Ok(()) => {}
                Err(e) if e.kind() == ErrorKind::AlreadyExists => {}
                Err(e) => return Err(e),
            }
            let meta = fs::symlink_metadata(path)?;
            if is_link(&meta) || !meta.is_dir() {
                return Err(io::Error::new(ErrorKind::InvalidInput, "目录包含链接或不是普通文件夹"));
            }
            Ok(())
        }
        Err(e) => Err(e),
    }
}

#[cfg(unix)]
fn new_private_dir_builder() -> fs::DirBuilder {
    use std::os::unix::fs::DirBuilderExt;
    let mut builder = fs::DirBuilder::new();
    builder.mode(0o700);
    builder
}

#[cfg(not(unix))]
fn new_private_dir_builder() -> fs::DirBuilder {
    fs::DirBuilder::new()
}

/// 暂存的上传副本：写完即关闭图片文件句柄让客户端正常读取；
/// 同时持有一个独占锁定的伴生 `.lock` 文件表示上传仍在进行，启动清理看到锁被占用就会跳过。
struct StagedUploadFile {
    path: PathBuf,
    lock_path: PathBuf,
    _lock: fs::File,
}

impl StagedUploadFile {
    fn path(&self) -> &Path {
        &self.path
    }
}

impl Drop for StagedUploadFile {
    fn drop(&mut self) {
        remove_file_with_retry(&self.path);
        remove_file_with_retry(&self.lock_path);
    }
}

fn remove_file_with_retry(path: &Path) {
    #[cfg(windows)]
    {
        // Windows 上客户端短暂占用时稍等再删；其它错误不反复重试。
        for attempt in 0..20 {
            match fs::remove_file(path) {
                Ok(()) => return,
                Err(e) if e.kind() == ErrorKind::NotFound => return,
                Err(e) if matches!(e.raw_os_error(), Some(5 | 32 | 33)) && attempt < 19 => {
                    std::thread::sleep(Duration::from_millis(25));
                }
                Err(_) => return,
            }
        }
    }
    #[cfg(not(windows))]
    {
        let _ = fs::remove_file(path);
    }
}

fn stage_upload_file(staging_dir: &Path, ext: &str, bytes: &[u8]) -> io::Result<StagedUploadFile> {
    stage_upload_file_with_rng(staging_dir, ext, bytes, random_bytes_32)
}

fn stage_upload_file_with_rng(
    staging_dir: &Path,
    ext: &str,
    bytes: &[u8],
    mut rng: impl FnMut() -> io::Result<[u8; 32]>,
) -> io::Result<StagedUploadFile> {
    let ext = match ext {
        "png" | "jpg" | "jpeg" | "gif" | "webp" => ext,
        _ => "png",
    };
    for _ in 0..8 {
        let stem = random_hex_from(rng()?, 16);
        let path = staging_dir.join(format!("{stem}.{ext}"));
        let lock_path = staging_dir.join(format!("{stem}.lock"));
        // 先创建并独占锁定伴生锁文件，再创建图片文件；系统随机源失败时直接取消上传。
        let mut lock_options = fs::File::options();
        lock_options.read(true).write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            lock_options.mode(0o600);
        }
        let lock_file = match lock_options.open(&lock_path) {
            Ok(file) => file,
            Err(e) if e.kind() == ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(e),
        };
        if lock_file.try_lock().is_err() {
            // 极少见的命名碰撞：放弃这个名字重新生成
            drop(lock_file);
            let _ = fs::remove_file(&lock_path);
            continue;
        }
        let mut options = fs::File::options();
        options.read(true).write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        match options.open(&path) {
            Ok(mut file) => {
                let guard = StagedUploadFile {
                    path,
                    lock_path,
                    _lock: lock_file,
                };
                if let Err(e) = file.write_all(bytes).and_then(|_| file.flush()) {
                    drop(file);
                    return Err(e);
                }
                // 写完立即关闭图片文件句柄，再通知本机图床客户端读取这份临时副本。
                drop(file);
                return Ok(guard);
            }
            Err(e) => {
                drop(lock_file);
                let _ = fs::remove_file(&lock_path);
                if e.kind() == ErrorKind::AlreadyExists {
                    continue;
                }
                return Err(e);
            }
        }
    }
    Err(io::Error::new(ErrorKind::AlreadyExists, "无法生成唯一的临时文件名"))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum StagingEntryKind {
    Image,
    Lock,
}

fn classify_staging_name(name: &str) -> Option<(&str, StagingEntryKind)> {
    let (stem, ext) = name.rsplit_once('.')?;
    if stem.len() != STAGING_STEM_LEN
        || !stem
            .bytes()
            .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
    {
        return None;
    }
    match ext {
        "png" | "jpg" | "gif" | "webp" => Some((stem, StagingEntryKind::Image)),
        "lock" => Some((stem, StagingEntryKind::Lock)),
        _ => None,
    }
}

/// 伴生锁文件是否仍被某个上传任务独占持有；锁文件缺失视为无占用，存在但无法确认时按占用处理。
fn staging_lock_is_held(staging: &Path, stem: &str) -> bool {
    let lock_path = staging.join(format!("{stem}.lock"));
    match open_regular_file_nofollow(&lock_path, true, true) {
        Ok(lock_file) => {
            let Ok(meta) = lock_file.metadata() else {
                return true;
            };
            if is_link(&meta) || !meta.is_file() {
                return true;
            }
            match lock_file.try_lock() {
                Ok(()) => false,
                Err(_) => true,
            }
        }
        Err(e) if e.kind() == ErrorKind::NotFound => false,
        Err(_) => true,
    }
}

/// 启动时轻量清理 `upload-staging` 里超过保存期限的孤儿临时图片和孤儿锁文件：
/// 只打开已经存在且逐级校验通过的本机目录（不创建、不改权限），不跟随链接、不进入子目录；
/// 删除前核对文件句柄的物理身份，仍被上传任务占用锁的图片坚决跳过。
pub(crate) fn cleanup_stale_staging_files(cache_dir: &Path, now: u64, max_age_ms: u64) {
    let Ok(staging) = resolve_staging_dir(cache_dir, false) else {
        return;
    };
    let Some(dir_id) = dir_identity(&staging) else {
        return;
    };
    let Ok(real_dir) = fs::canonicalize(&staging) else {
        return;
    };
    if dir_identity(&real_dir) != Some(dir_id) {
        return;
    }
    let Ok(entries) = fs::read_dir(&real_dir) else {
        return;
    };
    for entry in entries.flatten() {
        let file_name = entry.file_name();
        let Some(name) = file_name.to_str() else {
            continue;
        };
        let Some((stem, kind)) = classify_staging_name(name) else {
            continue;
        };
        // 用已核对身份的规范目录路径拼接文件名，并再次确认目录仍未被链接替换
        let path = real_dir.join(&file_name);
        if dir_identity(&real_dir) != Some(dir_id) {
            return;
        }
        let Ok(file) = open_regular_file_nofollow(&path, true, true) else {
            continue;
        };
        let Ok(meta) = file.metadata() else {
            continue;
        };
        if is_link(&meta) || !meta.is_file() {
            continue;
        }
        let Ok(modified) = meta.modified() else {
            continue;
        };
        let modified_ms = modified
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0);
        if now.saturating_sub(modified_ms) <= max_age_ms {
            continue;
        }
        let Some(handle_id) = handle_identity(&file) else {
            continue;
        };
        let Ok(real_path) = fs::canonicalize(&path) else {
            continue;
        };
        if real_path.parent() != Some(real_dir.as_path()) {
            continue;
        }
        if path_identity(&real_path) != Some(handle_id) {
            continue;
        }
        match kind {
            StagingEntryKind::Lock => {
                // 仍被上传任务占用的锁文件保留；只有确认无占用的孤儿锁才删除
                if file.try_lock().is_ok() {
                    let _ = fs::remove_file(&path);
                }
            }
            StagingEntryKind::Image => {
                if staging_lock_is_held(&real_dir, stem) {
                    continue;
                }
                // 仍被其它进程加锁的文件视为活跃文件，留到下次启动再判断。
                if file.try_lock().is_ok() {
                    let _ = fs::remove_file(&path);
                }
            }
        }
    }
}

// ---------- 本机 HTTP 上传 ----------

#[derive(Serialize)]
struct UploadRequestBody<'a> {
    list: [&'a str; 1],
}

fn build_upload_body(staged_path: &str) -> Result<Vec<u8>, serde_json::Error> {
    serde_json::to_vec(&UploadRequestBody {
        list: [staged_path],
    })
}

fn build_local_agent(timeouts: RequestTimeouts) -> ureq::Agent {
    ureq::AgentBuilder::new()
        .redirects(0)
        .try_proxy_from_env(false)
        .timeout_connect(timeouts.connect)
        .timeout(timeouts.total)
        .build()
}

fn transport_source_io_kind(transport: &ureq::Transport) -> Option<ErrorKind> {
    let source = std::error::Error::source(transport)?;
    source
        .downcast_ref::<io::Error>()
        .map(|error| error.kind())
}

fn transport_is_timeout(transport: &ureq::Transport) -> bool {
    matches!(
        transport_source_io_kind(transport),
        Some(ErrorKind::TimedOut | ErrorKind::WouldBlock)
    )
}

/// 上传任务的可控等待点，仅用于测试在排队期间或暂存完成后注入设置变更、窗口销毁等场景。
#[derive(Default)]
struct UploadPausePoints<'a> {
    /// 进入阻塞任务时（排队刚结束、准备暂存之前）调用
    queued: Option<&'a (dyn Fn() + Send + Sync)>,
    /// 写完暂存文件、真正发送 HTTP 之前调用
    staged: Option<&'a (dyn Fn() + Send + Sync)>,
}

/// 真正执行上传：校验凭据内容、写暂存文件，并在调用 `ureq` 发送 HTTP 之前调用 `still_allowed`
/// 复核窗口、开关和端口是否仍然有效。所有检查读取的锁都在 `still_allowed` 返回前释放。
fn upload_image_blocking_checked(
    cache_dir: Option<PathBuf>,
    ticket: UploadTicket,
    port: u16,
    timeouts: RequestTimeouts,
    still_allowed: &(dyn Fn() -> bool + Send + Sync),
    pauses: &UploadPausePoints<'_>,
) -> ImageUploadResult {
    if let Some(pause) = pauses.queued {
        pause();
    }
    if port != ticket.port {
        return ImageUploadResult::failure(
            "disabled",
            "图片自动上传未开启或端口已变更，图片已保留在本地",
            false,
        );
    }
    let Some(cache_dir) = cache_dir else {
        return ImageUploadResult::failure("io_error", "无法确定本机缓存目录，图片已保留在本地", false);
    };
    if ticket.bytes.len() as u64 != ticket.size || file_fingerprint(&ticket.bytes) != ticket.sha1 {
        return ImageUploadResult::failure("invalid_ticket", "上传凭据内容校验失败，请重新粘贴图片", false);
    }
    let staging_dir = match prepare_staging_dir(&cache_dir) {
        Ok(dir) => dir,
        Err(_) => {
            return ImageUploadResult::failure("io_error", "无法准备本地上传临时目录，图片已保留在本地", false);
        }
    };
    let staged = match stage_upload_file(&staging_dir, ticket.ext, &ticket.bytes) {
        Ok(staged) => staged,
        Err(_) => {
            return ImageUploadResult::failure("io_error", "无法写入本地上传临时文件，图片已保留在本地", false);
        }
    };
    let staged_path = match staged.path().to_str() {
        Some(path) if !path.is_empty() && staged.path().is_absolute() => path.to_owned(),
        _ => {
            return ImageUploadResult::failure("io_error", "本地上传临时路径无效，图片已保留在本地", false);
        }
    };
    let body = match build_upload_body(&staged_path) {
        Ok(body) => body,
        Err(_) => {
            return ImageUploadResult::failure("io_error", "无法生成本地上传请求，图片已保留在本地", false);
        }
    };
    if let Some(pause) = pauses.staged {
        pause();
    }
    // 发送前最后一次复核：排队或暂存期间用户可能关闭了上传开关、修改了端口或销毁了窗口
    if !still_allowed() {
        return ImageUploadResult::failure(
            "disabled",
            "图片自动上传未开启、端口已变更或窗口已关闭，图片已保留在本地",
            false,
        );
    }
    let result = upload_over_http(port, &body, timeouts);
    // 无论成功失败都立即删除临时副本，不把临时文件留给下一次上传。
    drop(staged);
    result
}

#[cfg(test)]
fn upload_image_blocking(
    cache_dir: Option<PathBuf>,
    ticket: UploadTicket,
    port: u16,
    timeouts: RequestTimeouts,
) -> ImageUploadResult {
    upload_image_blocking_checked(
        cache_dir,
        ticket,
        port,
        timeouts,
        &|| true,
        &UploadPausePoints::default(),
    )
}

/// 响应正文的读取结果：超长内容只读到上限即停止，不把完整正文堆积进内存。
enum ResponseBodyRead {
    Ok(Vec<u8>),
    TooLarge,
    Timeout,
    Interrupted,
}

fn read_response_body_limited(response: ureq::Response) -> ResponseBodyRead {
    let mut body = Vec::new();
    match response
        .into_reader()
        .take(MAX_RESPONSE_BYTES as u64 + 1)
        .read_to_end(&mut body)
    {
        Ok(_) if body.len() > MAX_RESPONSE_BYTES => ResponseBodyRead::TooLarge,
        Ok(_) => ResponseBodyRead::Ok(body),
        Err(error) => match error.kind() {
            ErrorKind::TimedOut | ErrorKind::WouldBlock => ResponseBodyRead::Timeout,
            _ => ResponseBodyRead::Interrupted,
        },
    }
}

fn upload_over_http(port: u16, body: &[u8], timeouts: RequestTimeouts) -> ImageUploadResult {
    let agent = build_local_agent(timeouts);
    let url = format!("http://127.0.0.1:{port}/upload");
    let response = match agent
        .post(&url)
        .set("Content-Type", "application/json")
        .send_bytes(body)
    {
        Ok(response) => response,
        Err(error) => return classify_upload_transport_error(error),
    };
    let status = response.status();
    if !(200..300).contains(&status) {
        return classify_non_success_response(status, response);
    }
    match read_response_body_limited(response) {
        ResponseBodyRead::Ok(response_body) => parse_upload_response(&response_body),
        ResponseBodyRead::TooLarge => ImageUploadResult::failure(
            "invalid_response",
            "本机图床服务返回的内容过大，已拒绝处理，图片已保留在本地",
            false,
        ),
        ResponseBodyRead::Timeout => ImageUploadResult::failure(
            "timeout",
            "等待本机图床服务响应超时，图床可能已经收到图片，请先查看相册",
            true,
        ),
        ResponseBodyRead::Interrupted => ImageUploadResult::failure(
            "uncertain",
            "读取本机图床服务响应时连接中断，图床可能已经收到图片，请先查看相册",
            true,
        ),
    }
}

/// 判断响应正文的 JSON 是否带有 `stage: "finalization"`（图床后处理未完成但图片可能已送达）。
fn reports_finalization_stage(body: &[u8]) -> bool {
    serde_json::from_slice::<serde_json::Value>(body)
        .ok()
        .and_then(|value| {
            value
                .get("stage")
                .and_then(serde_json::Value::as_str)
                .map(|stage| stage == "finalization")
        })
        .unwrap_or(false)
}

/// 非 2xx 响应：同样限量读取正文（最多 64 KiB，绝不回显原文），若带 `stage: "finalization"`
/// 则说明图片可能已经送达，返回结果不确定并提醒先查相册，其余按状态码分类。
fn classify_non_success_response(status: u16, response: ureq::Response) -> ImageUploadResult {
    if let ResponseBodyRead::Ok(body) = read_response_body_limited(response) {
        if reports_finalization_stage(&body) {
            return ImageUploadResult::failure(
                "uncertain",
                "图床服务提示图片可能已经送达，但后处理未完成，请先查看相册",
                true,
            );
        }
    }
    classify_upload_status(status)
}

fn classify_upload_transport_error(error: ureq::Error) -> ImageUploadResult {
    match error {
        ureq::Error::Status(status, response) => classify_non_success_response(status, response),
        ureq::Error::Transport(transport) => match transport.kind() {
            // 本机回环端口在 Windows 上可能需要约 2 秒才返回拒绝，建立连接阶段超时同样按无法连接处理；
            // 连接建立成功后的读等待超时会在下方按超时且结果不确定处理。
            ureq::ErrorKind::ConnectionFailed => ImageUploadResult::failure(
                "connection_refused",
                "无法连接本机图床服务，请确认 PicGo 或 PicList 已启动并开启 HTTP 服务",
                false,
            ),
            ureq::ErrorKind::Io if transport_is_timeout(&transport) => ImageUploadResult::failure(
                "timeout",
                "等待本机图床服务响应超时，图床可能已经收到图片，请先查看相册",
                true,
            ),
            ureq::ErrorKind::Io => ImageUploadResult::failure(
                "uncertain",
                "与本机图床服务的连接意外中断，图床可能已经收到图片，请先查看相册",
                true,
            ),
            _ => ImageUploadResult::failure(
                "invalid_response",
                "本机端口返回的内容不像有效的图床服务响应，请确认端口与客户端",
                false,
            ),
        },
    }
}

fn classify_upload_status(status: u16) -> ImageUploadResult {
    match status {
        401 | 403 => ImageUploadResult::failure(
            "auth_required",
            "本机图床服务要求身份验证，请先在客户端完成密钥配置",
            false,
        ),
        300..=399 => ImageUploadResult::failure(
            "invalid_response",
            "本机图床服务返回了意外的跳转，已拒绝处理，图片已保留在本地",
            false,
        ),
        400..=499 => ImageUploadResult::failure(
            "client_error",
            &format!("本机图床服务拒绝了本次上传（HTTP {status}），图片已保留在本地"),
            false,
        ),
        500..=599 => ImageUploadResult::failure(
            "invalid_response",
            &format!("本机图床服务返回了错误状态（HTTP {status}），图片已保留在本地"),
            false,
        ),
        _ => ImageUploadResult::failure(
            "invalid_response",
            "本机图床服务返回了无法识别的响应状态，图片已保留在本地",
            false,
        ),
    }
}

fn parse_upload_response(body: &[u8]) -> ImageUploadResult {
    let value: serde_json::Value = match serde_json::from_slice(body) {
        Ok(value) => value,
        Err(_) => {
            return ImageUploadResult::failure(
                "invalid_response",
                "本机图床服务返回了无法解析的内容，图片已保留在本地",
                false,
            );
        }
    };
    let success = value.get("success").and_then(serde_json::Value::as_bool);
    if success != Some(true) {
        if reports_finalization_stage(body) {
            return ImageUploadResult::failure(
                "uncertain",
                "图床服务提示图片可能已经送达，但后处理未完成，请先查看相册",
                true,
            );
        }
        return ImageUploadResult::failure(
            "invalid_response",
            "本机图床服务未能完成上传，图片已保留在本地",
            false,
        );
    }
    let result_url = match value.get("result").and_then(serde_json::Value::as_array) {
        Some(items) if items.len() == 1 => items[0].as_str(),
        _ => None,
    };
    let Some(url) = result_url else {
        return ImageUploadResult::failure(
            "invalid_response",
            "本机图床服务返回的图片地址格式异常，图片已保留在本地",
            false,
        );
    };
    match validate_image_url(url) {
        Ok(url) => ImageUploadResult::success(url),
        Err(()) => ImageUploadResult::failure(
            "invalid_url",
            // 图床已经返回成功，说明图片大概率已经送达，只是链接不合规无法回填
            "图床返回的图片地址不符合安全要求，图床可能已经收到图片，请先查看相册",
            true,
        ),
    }
}

/// 读取设置可能等待文件锁，必须等它返回后再检查窗口和签发时的代数。
fn upload_still_allowed(
    state: &TicketStateHandle,
    label: &str,
    generation: u64,
    expected_port: u16,
    read_config: impl FnOnce() -> (bool, u16),
    window_exists: impl FnOnce() -> bool,
) -> bool {
    let (enabled, port) = read_config();
    enabled && port == expected_port && window_exists() && state.is_window_active(label, generation)
}

#[tauri::command]
pub async fn upload_image_ticket(
    app: tauri::AppHandle,
    window: tauri::Window,
    state: tauri::State<'_, UploadTicketState>,
    ticket: String,
    expected_port: Option<u16>,
) -> Result<ImageUploadResult, String> {
    let window_label = window.label().to_owned();
    drop(window);
    if !is_editor_window_label(&window_label) {
        return Ok(ImageUploadResult::failure(
            "invalid_ticket",
            "上传凭据无效或已过期，请重新粘贴图片",
            false,
        ));
    }
    let state_handle = state.handle();
    drop(state);
    let Some(ticket) = state_handle.consume(&window_label, &ticket, Instant::now()) else {
        return Ok(ImageUploadResult::failure(
            "invalid_ticket",
            "上传凭据无效或已过期，请重新粘贴图片",
            false,
        ));
    };
    let ticket_port = ticket.port;
    let window_generation = ticket.window_generation;
    if expected_port.is_some_and(|expected| expected != ticket_port)
        || !upload_still_allowed(
            &state_handle,
            &window_label,
            window_generation,
            ticket_port,
            || crate::settings_themes::read_image_upload_config(&app),
            || app.get_webview_window(&window_label).is_some(),
        )
    {
        drop(app);
        return Ok(ImageUploadResult::failure(
            "disabled",
            "图片自动上传未开启或端口已变更，图片已保留在本地",
            false,
        ));
    }
    let cache_dir = app.path().app_cache_dir().ok();
    let result = tauri::async_runtime::spawn_blocking(move || {
        let still_allowed = || {
            upload_still_allowed(
                &state_handle,
                &window_label,
                window_generation,
                ticket_port,
                || crate::settings_themes::read_image_upload_config(&app),
                || app.get_webview_window(&window_label).is_some(),
            )
        };
        upload_image_blocking_checked(
            cache_dir,
            ticket,
            ticket_port,
            UPLOAD_TIMEOUTS,
            &still_allowed,
            &UploadPausePoints::default(),
        )
    })
    .await
    .unwrap_or_else(|_| {
        ImageUploadResult::failure(
            "io_error",
            "上传任务异常中断，图片已保留在本地",
            false,
        )
    });
    Ok(result)
}

// ---------- 测试连接（只发心跳） ----------

pub(crate) fn probe_image_upload_service(port: u16, timeouts: RequestTimeouts) -> ImageUploadProbeResult {
    if port < 1024 {
        return ImageUploadProbeResult::failure("invalid_port", "端口必须是 1024 到 65535 之间的整数");
    }
    let agent = build_local_agent(timeouts);
    let url = format!("http://127.0.0.1:{port}/heartbeat");
    let response = match agent.post(&url).call() {
        Ok(response) => response,
        Err(ureq::Error::Status(_, _)) => {
            return ImageUploadProbeResult::failure(
                "incompatible",
                "本机端口有响应，但不符合 PicGo / PicList 心跳服务，请核对端口是否填写正确",
            );
        }
        Err(ureq::Error::Transport(transport)) => {
            return match transport.kind() {
                // 回环端口建立连接失败（含 Windows 约 2 秒才返回拒绝导致连接超时）按无法连接处理
                ureq::ErrorKind::ConnectionFailed => ImageUploadProbeResult::failure(
                    "connection_refused",
                    "无法连接本机图床服务，请确认 PicGo 或 PicList 已启动并开启 HTTP 服务",
                ),
                ureq::ErrorKind::Io if transport_is_timeout(&transport) => {
                    ImageUploadProbeResult::failure(
                        "timeout",
                        "连接本机图床服务超时，请确认 PicGo 或 PicList 已启动且端口填写正确",
                    )
                }
                _ => ImageUploadProbeResult::failure(
                    "network_error",
                    "与本机图床服务通信失败，请检查端口和客户端状态",
                ),
            };
        }
    };
    if !(200..300).contains(&response.status()) {
        return ImageUploadProbeResult::failure(
            "incompatible",
            "本机端口有响应，但不符合 PicGo / PicList 心跳服务，请核对端口是否填写正确",
        );
    }
    let mut body = Vec::new();
    if let Err(error) = response
        .into_reader()
        .take(MAX_RESPONSE_BYTES as u64 + 1)
        .read_to_end(&mut body)
    {
        return match error.kind() {
            ErrorKind::TimedOut | ErrorKind::WouldBlock => ImageUploadProbeResult::failure(
                "timeout",
                "连接本机图床服务超时，请确认 PicGo 或 PicList 已启动且端口填写正确",
            ),
            _ => ImageUploadProbeResult::failure(
                "network_error",
                "读取本机图床服务响应失败，请检查端口和客户端状态",
            ),
        };
    }
    if body.len() > MAX_RESPONSE_BYTES {
        return ImageUploadProbeResult::failure(
            "incompatible",
            "本机端口返回的内容过大，不像 PicGo / PicList 心跳响应，请核对端口",
        );
    }
    let value: serde_json::Value = match serde_json::from_slice(&body) {
        Ok(value) => value,
        Err(_) => {
            return ImageUploadProbeResult::failure(
                "incompatible",
                "本机端口返回的内容不符合 PicGo / PicList 心跳格式，请核对端口",
            );
        }
    };
    let alive = value.get("success").and_then(serde_json::Value::as_bool) == Some(true)
        && value.get("result").and_then(serde_json::Value::as_str) == Some("alive");
    if alive {
        ImageUploadProbeResult::alive()
    } else {
        ImageUploadProbeResult::failure(
            "incompatible",
            "本机端口返回的内容不符合 PicGo / PicList 心跳格式，请核对端口",
        )
    }
}

#[tauri::command]
pub async fn test_image_upload_connection(port: u16) -> ImageUploadProbeResult {
    tauri::async_runtime::spawn_blocking(move || probe_image_upload_service(port, PROBE_TIMEOUTS))
        .await
        .unwrap_or_else(|_| {
            ImageUploadProbeResult::failure("network_error", "检测本机图床服务时出现异常，请稍后重试")
        })
}

// ---------- 上传结果 URL 安全校验 ----------

fn raw_authority(raw: &str) -> Option<&str> {
    let scheme_end = raw.find("://")?;
    let rest = &raw[scheme_end + 3..];
    let authority_end = rest.find(['/', '?', '#']).unwrap_or(rest.len());
    Some(&rest[..authority_end])
}

fn is_disallowed_ipv4(ip: Ipv4Addr) -> bool {
    let [a, b, c, _d] = ip.octets();
    if a == 0 || a == 10 || a == 127 || a >= 224 {
        return true;
    }
    if a == 100 && (b & 0xc0) == 64 {
        // 100.64.0.0/10 运营商级地址
        return true;
    }
    if a == 169 && b == 254 {
        return true;
    }
    if a == 172 && (b & 0xf0) == 16 {
        return true;
    }
    if a == 192 && b == 168 {
        return true;
    }
    if a == 192 && b == 0 && (c == 0 || c == 2) {
        // 192.0.0.0/24 协议保留、192.0.2.0/24 文档地址
        return true;
    }
    if a == 192 && b == 88 && c == 99 {
        return true;
    }
    if a == 198 && (b == 18 || b == 19) {
        // 198.18.0.0/15 基准测试地址
        return true;
    }
    if a == 198 && b == 51 && c == 100 {
        return true;
    }
    if a == 203 && b == 0 && c == 113 {
        return true;
    }
    false
}

fn is_disallowed_ipv6(ip: Ipv6Addr) -> bool {
    // IPv4 映射地址等内嵌地址一律拒绝
    if ip.to_ipv4_mapped().is_some() {
        return true;
    }
    let segments = ip.segments();
    // 只允许 2000::/3 全球单播地址，其余回环、私网、链路本地、组播、未指定等全部拒绝
    if (segments[0] & 0xe000) != 0x2000 {
        return true;
    }
    if segments[0] == 0x2001 && segments[1] == 0x0db8 {
        // 2001:db8::/32 文档地址
        return true;
    }
    if segments[0] == 0x2001 && segments[1] == 0x0000 {
        // 2001::/32 Teredo 内嵌 IPv4
        return true;
    }
    if segments[0] == 0x2001 && segments[1] == 0x0002 && segments[2] == 0x0000 {
        // 2001:2::/48 基准测试地址
        return true;
    }
    if segments[0] == 0x2001 && (segments[1] & 0xfff0) == 0x0010 {
        // 2001:10::/28 ORCHID
        return true;
    }
    if segments[0] == 0x2001 && (segments[1] & 0xfff0) == 0x0020 {
        // 2001:20::/28 ORCHIDv2
        return true;
    }
    if segments[0] == 0x2002 {
        // 2002::/16 6to4 内嵌 IPv4
        return true;
    }
    if segments[0] == 0x3fff && (segments[1] & 0xf000) == 0 {
        // 3fff::/20 文档地址
        return true;
    }
    false
}

#[cfg(feature = "e2e-loopback-image-url")]
fn is_e2e_loopback_allowed(raw: &str) -> bool {
    raw.starts_with("http://127.0.0.1:48731/")
}

/// 独立校验图床返回的图片地址：仅接受指向公网主机的绝对 HTTP(S) 地址，原样保留查询串和特殊字符。
pub(crate) fn validate_image_url(raw: &str) -> Result<String, ()> {
    if raw.is_empty() || raw.len() > MAX_IMAGE_URL_BYTES {
        return Err(());
    }
    if raw
        .chars()
        .any(|c| c.is_control() || c.is_whitespace() || matches!(c, '"' | '<' | '>' | '`'))
        || raw.contains('\\')
    {
        return Err(());
    }
    let lower = raw.to_ascii_lowercase();
    if !lower.starts_with("http://") && !lower.starts_with("https://") {
        return Err(());
    }
    let parsed = tauri::Url::parse(raw).map_err(|_| ())?;
    if parsed.scheme() != "http" && parsed.scheme() != "https" {
        return Err(());
    }
    let Some(authority) = raw_authority(raw) else {
        return Err(());
    };
    if authority.is_empty() || authority.contains('@') {
        return Err(());
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err(());
    }
    #[cfg(feature = "e2e-loopback-image-url")]
    if is_e2e_loopback_allowed(raw) {
        return Ok(raw.to_owned());
    }
    let host = parsed.host_str().ok_or(())?;
    let bare_host = host
        .strip_prefix('[')
        .and_then(|inner| inner.strip_suffix(']'))
        .unwrap_or(host);
    if let Ok(ipv6) = bare_host.parse::<Ipv6Addr>() {
        if is_disallowed_ipv6(ipv6) {
            return Err(());
        }
        return Ok(raw.to_owned());
    }
    let host_trimmed = bare_host.trim_end_matches('.');
    if let Ok(ipv4) = host_trimmed.parse::<Ipv4Addr>() {
        if is_disallowed_ipv4(ipv4) {
            return Err(());
        }
        return Ok(raw.to_owned());
    }
    if host_trimmed.is_empty() || host_trimmed.len() > 253 {
        return Err(());
    }
    let host_lower = host_trimmed.to_ascii_lowercase();
    if host_lower == "localhost"
        || host_lower.ends_with(".localhost")
        || host_lower == "localhost.localdomain"
        || host_lower.ends_with(".localhost.localdomain")
    {
        return Err(());
    }
    if !host_trimmed
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'.' | b'_'))
    {
        return Err(());
    }
    if host_trimmed.contains("..") || host_trimmed.starts_with('.') || host_trimmed.starts_with('-') {
        return Err(());
    }
    Ok(raw.to_owned())
}

// ---------- 核对本地图片副本 ----------

enum ChainProblem {
    NotFound,
    Invalid,
}

/// 逐级检查一个绝对目录路径的每一级：必须存在、是普通目录、不是符号链接或联接点，
/// 且不能包含上级引用或受禁的 Windows 前缀（UNC、设备命名空间）。
fn verify_absolute_dir_chain(path: &Path) -> Result<(), ChainProblem> {
    if !path.is_absolute() {
        return Err(ChainProblem::Invalid);
    }
    let mut current = PathBuf::new();
    for component in path.components() {
        match component {
            Component::Prefix(prefix) => {
                if is_forbidden_prefix(prefix.kind()) {
                    return Err(ChainProblem::Invalid);
                }
                current.push(component.as_os_str());
            }
            Component::RootDir => current.push(component.as_os_str()),
            Component::CurDir => continue,
            Component::ParentDir => return Err(ChainProblem::Invalid),
            Component::Normal(part) => {
                current.push(part);
                match fs::symlink_metadata(&current) {
                    Ok(meta) if !is_link(&meta) && meta.is_dir() => {}
                    Ok(_) => return Err(ChainProblem::Invalid),
                    Err(error) if error.kind() == ErrorKind::NotFound => {
                        return Err(ChainProblem::NotFound);
                    }
                    Err(_) => return Err(ChainProblem::Invalid),
                }
            }
        }
    }
    Ok(())
}

fn validate_doc_path_for_asset(doc_path: &str) -> Option<&Path> {
    if doc_path.is_empty() || doc_path.contains('\0') {
        return None;
    }
    if doc_path.ends_with('/') || doc_path.ends_with('\\') {
        return None;
    }
    let doc = Path::new(doc_path);
    // 文档路径必须是绝对路径，且不能包含 `..` 上级引用或受禁的 Windows 前缀
    if !doc.is_absolute() {
        return None;
    }
    for component in doc.components() {
        match component {
            Component::ParentDir => return None,
            Component::Prefix(prefix) => {
                if is_forbidden_prefix(prefix.kind()) {
                    return None;
                }
            }
            _ => {}
        }
    }
    let file_name = doc.file_name()?;
    if file_name.is_empty() {
        return None;
    }
    let stem = doc.file_stem()?;
    if stem.is_empty() {
        return None;
    }
    doc.parent()?;
    Some(doc)
}

fn split_rel_asset_path(rel_path: &str) -> Option<(&str, &str)> {
    if rel_path.is_empty() || rel_path.len() > 4096 {
        return None;
    }
    if rel_path.chars().any(char::is_control) {
        return None;
    }
    if rel_path.starts_with('/') || rel_path.contains('\\') || rel_path.contains(':') {
        return None;
    }
    let mut parts = rel_path.split('/');
    let dir = parts.next()?;
    let file = parts.next()?;
    if parts.next().is_some() {
        return None;
    }
    if dir.is_empty() || file.is_empty() || dir == "." || dir == ".." || file == "." || file == ".." {
        return None;
    }
    Some((dir, file))
}

pub(crate) fn read_verified_local_asset_sync(
    doc_path: &str,
    rel_path: &str,
    expected_sha1: &str,
    expected_size: u64,
    asset_dir_mode: Option<&str>,
    asset_dir_name: Option<&str>,
) -> VerifiedLocalAsset {
    let Some(doc) = validate_doc_path_for_asset(doc_path) else {
        return VerifiedLocalAsset::rejected("invalid_path");
    };
    let expected_dir = match asset_dir_mode {
        None | Some("per-doc") => assets_dir_of(doc),
        Some("shared") => {
            let Ok(name) = validate_shared_asset_dir_name(asset_dir_name) else {
                return VerifiedLocalAsset::rejected("invalid_path");
            };
            let Some(parent) = doc.parent() else {
                return VerifiedLocalAsset::rejected("invalid_path");
            };
            parent.join(name)
        }
        _ => return VerifiedLocalAsset::rejected("invalid_path"),
    };
    let Some(expected_dir_name) = expected_dir.file_name().and_then(|name| name.to_str()) else {
        return VerifiedLocalAsset::rejected("invalid_path");
    };
    let Some((rel_dir, rel_file)) = split_rel_asset_path(rel_path) else {
        return VerifiedLocalAsset::rejected("invalid_path");
    };
    let Some(doc_parent) = doc.parent() else {
        return VerifiedLocalAsset::rejected("invalid_path");
    };

    // 从根目录开始逐级核对文档父目录直到资产目录：每一级都必须是普通目录且不是符号链接或重解析点
    match verify_absolute_dir_chain(&expected_dir) {
        Ok(()) => {}
        Err(ChainProblem::NotFound) => return VerifiedLocalAsset::rejected("not_found"),
        Err(ChainProblem::Invalid) => return VerifiedLocalAsset::rejected("invalid_path"),
    }
    let Some(expected_dir_id) = dir_identity(&expected_dir) else {
        return VerifiedLocalAsset::rejected("invalid_path");
    };
    // 相对路径中的目录名与预期目录名按字节不同（例如 Windows 大小写或 8.3 短名）时，
    // 用打开后的物理目录身份确认它确实就是同一个资产目录，而不是在区分大小写的文件系统上放宽比较。
    if rel_dir != expected_dir_name {
        let alias_dir = doc_parent.join(rel_dir);
        if alias_dir.parent() != Some(doc_parent) {
            return VerifiedLocalAsset::rejected("invalid_path");
        }
        match fs::symlink_metadata(&alias_dir) {
            Ok(meta) if !is_link(&meta) && meta.is_dir() => {}
            Ok(_) => return VerifiedLocalAsset::rejected("invalid_path"),
            Err(_) => return VerifiedLocalAsset::rejected("invalid_path"),
        }
        if dir_identity(&alias_dir) != Some(expected_dir_id) {
            return VerifiedLocalAsset::rejected("invalid_path");
        }
    }
    let candidate = expected_dir.join(rel_file);
    let Ok(real_dir) = fs::canonicalize(&expected_dir) else {
        return VerifiedLocalAsset::rejected("invalid_path");
    };
    if dir_identity(&real_dir) != Some(expected_dir_id) {
        return VerifiedLocalAsset::rejected("invalid_path");
    }
    let real_file = match fs::canonicalize(&candidate) {
        Ok(path) => path,
        Err(error) if error.kind() == ErrorKind::NotFound => {
            return VerifiedLocalAsset::rejected("not_found");
        }
        Err(_) => return VerifiedLocalAsset::rejected("invalid_path"),
    };
    // 规范目标必须直接位于资产目录内，不再单独按字节比较末级文件名以兼容大小写和短文件名别名
    if real_file.parent() != Some(real_dir.as_path()) {
        return VerifiedLocalAsset::rejected("invalid_path");
    }

    let mut file = match open_regular_file_nofollow(&candidate, true, false) {
        Ok(file) => file,
        Err(error) if error.kind() == ErrorKind::NotFound => {
            return VerifiedLocalAsset::rejected("not_found");
        }
        Err(_) => return VerifiedLocalAsset::rejected("invalid_path"),
    };
    let Ok(meta) = file.metadata() else {
        return VerifiedLocalAsset::rejected("invalid_path");
    };
    if is_link(&meta) || !meta.is_file() {
        return VerifiedLocalAsset::rejected("invalid_path");
    }
    // 打开后的句柄物理身份必须与规范目标路径一致，防止检查与打开之间路径被替换为链接或其它文件
    let Some(handle_id) = handle_identity(&file) else {
        return VerifiedLocalAsset::rejected("invalid_path");
    };
    if path_identity(&real_file) != Some(handle_id) {
        return VerifiedLocalAsset::rejected("invalid_path");
    }
    // 再次确认资产目录仍是同一个没有链接替换的普通目录
    if dir_identity(&expected_dir) != Some(expected_dir_id) || dir_identity(&real_dir) != Some(expected_dir_id) {
        return VerifiedLocalAsset::rejected("invalid_path");
    }
    if meta.len() > MAX_VERIFIED_ASSET_BYTES {
        return VerifiedLocalAsset::rejected("too_large");
    }
    let mut bytes = Vec::with_capacity(meta.len() as usize);
    if (&mut file)
        .take(MAX_VERIFIED_ASSET_BYTES + 1)
        .read_to_end(&mut bytes)
        .is_err()
    {
        return VerifiedLocalAsset::rejected("mismatch");
    }
    if bytes.len() as u64 > MAX_VERIFIED_ASSET_BYTES {
        return VerifiedLocalAsset::rejected("too_large");
    }
    if bytes.len() as u64 != expected_size || file_fingerprint(&bytes) != expected_sha1 {
        return VerifiedLocalAsset::rejected("mismatch");
    }
    // 与保存签发共用同一套完整图片结构校验；截断或只有文件头的内容不能用
    let Some(format) = validate_image_structure(&bytes) else {
        return VerifiedLocalAsset::rejected("unsupported_format");
    };
    if !file_name_matches_format(rel_file, format) {
        return VerifiedLocalAsset::rejected("unsupported_format");
    }
    VerifiedLocalAsset::matched(format.mime(), base64::engine::general_purpose::STANDARD.encode(&bytes))
}

#[tauri::command]
pub async fn read_verified_local_asset(
    doc_path: String,
    rel_path: String,
    expected_sha1: String,
    expected_size: u64,
    asset_dir_mode: Option<String>,
    asset_dir_name: Option<String>,
) -> VerifiedLocalAsset {
    tauri::async_runtime::spawn_blocking(move || {
        read_verified_local_asset_sync(
            &doc_path,
            &rel_path,
            &expected_sha1,
            expected_size,
            asset_dir_mode.as_deref(),
            asset_dir_name.as_deref(),
        )
    })
    .await
    .unwrap_or_else(|_| VerifiedLocalAsset::rejected("mismatch"))
}

// ---------- 随机数 ----------

/// 从系统随机源读取 32 字节；随机源不可用时直接返回错误，绝不退回伪随机数。
fn random_bytes_32() -> io::Result<[u8; 32]> {
    #[cfg(windows)]
    {
        #[link(name = "bcrypt")]
        unsafe extern "system" {
            fn BCryptGenRandom(
                h_algorithm: *mut std::ffi::c_void,
                buffer: *mut u8,
                buffer_len: u32,
                flags: u32,
            ) -> i32;
        }
        // BCRYPT_USE_SYSTEM_PREFERRED_RNG = 0x0000_0002
        let mut bytes = [0u8; 32];
        let status = unsafe {
            BCryptGenRandom(
                std::ptr::null_mut(),
                bytes.as_mut_ptr(),
                bytes.len() as u32,
                0x0000_0002,
            )
        };
        if status == 0 {
            Ok(bytes)
        } else {
            Err(io::Error::other("系统随机源不可用"))
        }
    }
    #[cfg(unix)]
    {
        let mut bytes = [0u8; 32];
        let mut file = fs::File::open("/dev/urandom").map_err(|_| io::Error::other("系统随机源不可用"))?;
        file.read_exact(&mut bytes)
            .map_err(|_| io::Error::other("系统随机源不可用"))?;
        Ok(bytes)
    }
    #[cfg(not(any(windows, unix)))]
    {
        Err(io::Error::other("当前平台没有可用的系统随机源"))
    }
}

fn random_hex_from(source: [u8; 32], byte_len: usize) -> String {
    use std::fmt::Write as _;
    let mut out = String::with_capacity(byte_len * 2);
    for byte in source.iter().take(byte_len.min(source.len())) {
        let _ = write!(out, "{byte:02x}");
    }
    out
}

fn random_hex(byte_len: usize) -> io::Result<String> {
    Ok(random_hex_from(random_bytes_32()?, byte_len))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::{TcpListener, TcpStream};
    use std::sync::atomic::{AtomicBool, AtomicU64, AtomicU16, Ordering};
    use std::sync::Arc;
    use std::thread;

    fn from_hex(hex: &str) -> Vec<u8> {
        assert_eq!(hex.len() % 2, 0, "十六进制样本长度必须是偶数");
        (0..hex.len())
            .step_by(2)
            .map(|i| u8::from_str_radix(&hex[i..i + 2], 16).unwrap())
            .collect()
    }

    /// 真实合法的 1x1 RGBA PNG（70 字节，由 Pillow 生成并解码验证）
    fn sample_png() -> Vec<u8> {
        from_hex(concat!(
            "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c63f8cfc0f01f00",
            "050001ff89993d1d0000000049454e44ae426082"
        ))
    }

    /// 真实合法的 1x1 RGB JPEG（286 字节，由 Pillow 生成并解码验证）
    fn sample_jpeg() -> Vec<u8> {
        from_hex(concat!(
            "ffd8ffe000104a46494600010100000100010000ffdb00430050373c463c32504641465a55505f78c882786e6e78f5afb991",
            "c8ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffdb004301555a5a786978",
            "eb8282ebffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff",
            "ffffffffffffffffffc00011080001000103012200021101031101ffc4001500010100000000000000000000000000000003",
            "ffc40014100100000000000000000000000000000000ffc4001501010100000000000000000000000000000304ffc4001411",
            "0100000000000000000000000000000000ffda000c03010002110311003f00900358ffd9"
        ))
    }

    /// 真实合法的 1x1 GIF87a（43 字节，由 Pillow 生成并解码验证）
    fn sample_gif() -> Vec<u8> {
        from_hex("47494638376101000100810000ff00000000000000000000002c000000000100010000080400010404003b")
    }

    /// 真实合法的 1x1 无损 WebP（VP8L，36 字节，由 Pillow 生成并解码验证）
    fn sample_webp() -> Vec<u8> {
        from_hex("524946461c000000574542505650384c0f0000002f000000000710fd8ffe0722a2ff0100")
    }

    /// 真实合法的 1x1 有损 WebP（VP8，68 字节，由 Pillow 生成并解码验证）
    fn sample_webp_lossy() -> Vec<u8> {
        from_hex(concat!(
            "524946463c000000574542505650382030000000d001009d012a0100010002003425a00274ba01f80003b000fef0c40bff20",
            "b96175c8d7ff203fe407fc80fff8f2000000"
        ))
    }

    fn decode_base64(value: &str) -> Vec<u8> {
        use base64::Engine as _;
        base64::engine::general_purpose::STANDARD.decode(value).unwrap()
    }

    struct TempDir(PathBuf);

    impl TempDir {
        fn new(tag: &str) -> Self {
            static NEXT: AtomicU64 = AtomicU64::new(0);
            let n = NEXT.fetch_add(1, Ordering::Relaxed);
            // 刻意带中文和空格，覆盖上传请求里 Windows 路径的 UTF-8 JSON 编码。
            let dir = std::env::temp_dir().join(format!(
                "blue-upload-{tag} 测试 目录-{}-{}-{n}",
                std::process::id(),
                now_ms()
            ));
            fs::create_dir_all(&dir).unwrap();
            // macOS 的 /var 等临时目录祖先是指向 /private 的符号链接，测试统一改用真实物理路径
            #[cfg(not(windows))]
            let dir = fs::canonicalize(&dir).unwrap_or(dir);
            Self(dir)
        }

        fn path(&self) -> &Path {
            &self.0
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    // ---------- 模拟 HTTP 服务 ----------

    #[derive(Clone)]
    struct ReceivedRequest {
        method: String,
        path: String,
        headers: Vec<(String, String)>,
        body: Vec<u8>,
    }

    impl ReceivedRequest {
        fn header(&self, name: &str) -> Option<&str> {
            self.headers
                .iter()
                .find(|(key, _)| key.eq_ignore_ascii_case(name))
                .map(|(_, value)| value.as_str())
        }
    }

    struct MockServer {
        port: u16,
        requests: Arc<Mutex<Vec<ReceivedRequest>>>,
        stop: Arc<AtomicBool>,
        join: Option<thread::JoinHandle<()>>,
    }

    impl MockServer {
        fn start(
            handler: impl Fn(&ReceivedRequest) -> Vec<u8> + Send + Sync + 'static,
        ) -> Self {
            let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
            listener.set_nonblocking(true).unwrap();
            let port = listener.local_addr().unwrap().port();
            let requests = Arc::new(Mutex::new(Vec::new()));
            let stop = Arc::new(AtomicBool::new(false));
            let handler = Arc::new(handler);
            let requests_for_thread = requests.clone();
            let stop_for_thread = stop.clone();
            let join = thread::spawn(move || {
                while !stop_for_thread.load(Ordering::SeqCst) {
                    match listener.accept() {
                        Ok((stream, _)) => {
                            let requests = requests_for_thread.clone();
                            let handler = handler.clone();
                            thread::spawn(move || handle_connection(stream, requests, handler));
                        }
                        Err(error) if error.kind() == ErrorKind::WouldBlock => {
                            thread::sleep(Duration::from_millis(2));
                        }
                        Err(_) => break,
                    }
                }
            });
            Self {
                port,
                requests,
                stop,
                join: Some(join),
            }
        }

        fn requests(&self) -> Vec<ReceivedRequest> {
            self.requests.lock().unwrap().clone()
        }
    }

    impl Drop for MockServer {
        fn drop(&mut self) {
            self.stop.store(true, Ordering::SeqCst);
            if let Some(join) = self.join.take() {
                let _ = join.join();
            }
        }
    }

    fn handle_connection(
        stream: TcpStream,
        requests: Arc<Mutex<Vec<ReceivedRequest>>>,
        handler: Arc<dyn Fn(&ReceivedRequest) -> Vec<u8> + Send + Sync>,
    ) {
        let _ = stream.set_nonblocking(false);
        let _ = stream.set_read_timeout(Some(Duration::from_secs(3)));
        let _ = stream.set_write_timeout(Some(Duration::from_secs(3)));
        let Some(request) = read_http_request(&stream) else {
            return;
        };
        requests.lock().unwrap().push(request.clone());
        let response = handler(&request);
        let mut stream = stream;
        let _ = stream.write_all(&response);
        let _ = stream.flush();
    }

    fn read_http_request(mut stream: &TcpStream) -> Option<ReceivedRequest> {
        let mut buffer = Vec::new();
        let mut chunk = [0u8; 1024];
        let header_end = loop {
            if let Some(position) = buffer.windows(4).position(|window| window == b"\r\n\r\n") {
                break position;
            }
            if buffer.len() > 32 * 1024 {
                return None;
            }
            let read = stream.read(&mut chunk).ok()?;
            if read == 0 {
                return None;
            }
            buffer.extend_from_slice(&chunk[..read]);
        };
        let head = String::from_utf8_lossy(&buffer[..header_end]).to_string();
        let mut lines = head.split("\r\n");
        let mut request_line = lines.next()?.split_whitespace();
        let method = request_line.next()?.to_owned();
        let path = request_line.next()?.to_owned();
        let mut headers = Vec::new();
        for line in lines {
            if let Some((key, value)) = line.split_once(':') {
                headers.push((key.trim().to_owned(), value.trim().to_owned()));
            }
        }
        let content_length = headers
            .iter()
            .find(|(key, _)| key.eq_ignore_ascii_case("content-length"))
            .and_then(|(_, value)| value.parse::<usize>().ok())
            .unwrap_or(0);
        let mut body = buffer[header_end + 4..].to_vec();
        while body.len() < content_length {
            let read = stream.read(&mut chunk).ok()?;
            if read == 0 {
                break;
            }
            body.extend_from_slice(&chunk[..read]);
        }
        body.truncate(content_length);
        Some(ReceivedRequest {
            method,
            path,
            headers,
            body,
        })
    }

    fn http_response(status: u16, reason: &str, content_type: Option<&str>, extra_headers: &str, body: &[u8]) -> Vec<u8> {
        let mut head = format!(
            "HTTP/1.1 {status} {reason}\r\nContent-Length: {}\r\nConnection: close\r\n",
            body.len()
        );
        if let Some(content_type) = content_type {
            head.push_str(&format!("Content-Type: {content_type}\r\n"));
        }
        head.push_str(extra_headers);
        head.push_str("\r\n");
        let mut out = head.into_bytes();
        out.extend_from_slice(body);
        out
    }

    fn json_response(status: u16, body: &str) -> Vec<u8> {
        http_response(status, "OK", Some("application/json"), "", body.as_bytes())
    }

    fn chunked_response(chunks: &[&[u8]]) -> Vec<u8> {
        let mut body = Vec::new();
        for chunk in chunks {
            body.extend_from_slice(format!("{:x}\r\n", chunk.len()).as_bytes());
            body.extend_from_slice(chunk);
            body.extend_from_slice(b"\r\n");
        }
        body.extend_from_slice(b"0\r\n\r\n");
        let mut out = b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n".to_vec();
        out.extend_from_slice(&body);
        out
    }

    // ---------- 凭据与暂存辅助 ----------

    fn build_ticket(window: &str, png: &[u8]) -> UploadTicket {
        UploadTicket {
            window_label: window.to_owned(),
            window_generation: 0,
            port: 36677,
            bytes: png.to_vec(),
            ext: "png",
            doc_path: "C:\\测试 目录\\文稿.md".to_owned(),
            rel_path: "文稿.assets/1000-图.png".to_owned(),
            sha1: file_fingerprint(png),
            size: png.len() as u64,
            expires_at: Instant::now(),
        }
    }

    fn issue_and_consume(state: &UploadTicketState, window: &str, png: Vec<u8>, port: u16) -> UploadTicket {
        let now = Instant::now();
        let mut ticket = build_ticket(window, &png);
        ticket.port = port;
        let key = state.issue(window, ticket, now).unwrap();
        state.consume(window, &key, now).unwrap()
    }

    fn run_upload_case(
        handler: impl Fn(&ReceivedRequest) -> Vec<u8> + Send + Sync + 'static,
        timeouts: RequestTimeouts,
    ) -> (ImageUploadResult, Vec<ReceivedRequest>, TempDir) {
        let tmp = TempDir::new("upload");
        let cache_base = tmp.path().join("cache 根目录");
        let server = MockServer::start(handler);
        let state = UploadTicketState::default();
        let ticket = issue_and_consume(&state, "main", sample_png(), server.port);
        let result = upload_image_blocking(Some(cache_base.clone()), ticket, server.port, timeouts);
        let requests = server.requests();
        let staging = cache_base.join(STAGING_DIR_NAME);
        if staging.exists() {
            assert_eq!(
                fs::read_dir(&staging).unwrap().count(),
                0,
                "上传结束后暂存目录不能残留临时文件"
            );
        }
        (result, requests, tmp)
    }

    fn fast_timeouts() -> RequestTimeouts {
        RequestTimeouts {
            connect: Duration::from_millis(200),
            total: Duration::from_millis(300),
        }
    }

    #[cfg(unix)]
    fn make_dir_link(link: &Path, target: &Path) -> bool {
        std::os::unix::fs::symlink(target, link).is_ok()
    }

    #[cfg(windows)]
    fn make_dir_link(link: &Path, target: &Path) -> bool {
        std::process::Command::new("cmd.exe")
            .args(["/d", "/c", "mklink", "/J"])
            .arg(link)
            .arg(target)
            .output()
            .map(|output| output.status.success())
            .unwrap_or(false)
    }

    #[cfg(not(any(unix, windows)))]
    fn make_dir_link(_link: &Path, _target: &Path) -> bool {
        false
    }

    // ---------- 单元测试：格式识别与文件名纠偏 ----------

    #[test]
    fn detects_standard_image_magic_numbers() {
        assert_eq!(detect_image_format(&sample_png()), Some(ImageFormat::Png));
        assert_eq!(detect_image_format(&sample_jpeg()), Some(ImageFormat::Jpeg));
        assert_eq!(detect_image_format(b"GIF87a-rest"), Some(ImageFormat::Gif));
        assert_eq!(detect_image_format(&sample_gif()), Some(ImageFormat::Gif));
        assert_eq!(detect_image_format(&sample_webp()), Some(ImageFormat::WebP));
        assert_eq!(detect_image_format(b""), None);
        assert_eq!(detect_image_format(b"\x89PNG\r\n\x1a"), None);
        assert_eq!(detect_image_format(b"\xff\xd8"), None);
        assert_eq!(detect_image_format(b"RIFF1234WEB"), None);
        assert_eq!(detect_image_format(b"RIFF1234AVI "), None);
        assert_eq!(detect_image_format(b"<svg xmlns=\"http://www.w3.org/2000/svg\"/>"), None);
        assert_eq!(detect_image_format(b"not an image"), None);
        assert_eq!(ImageFormat::Png.mime(), "image/png");
        assert_eq!(ImageFormat::Jpeg.mime(), "image/jpeg");
        assert_eq!(ImageFormat::Gif.mime(), "image/gif");
        assert_eq!(ImageFormat::WebP.mime(), "image/webp");
    }

    #[test]
    fn validate_image_structure_accepts_complete_images_and_rejects_truncated_or_broken_content() {
        let png = sample_png();
        let jpeg = sample_jpeg();
        let gif = sample_gif();
        let webp = sample_webp();
        let webp_lossy = sample_webp_lossy();
        assert_eq!(validate_image_structure(&png), Some(ImageFormat::Png));
        assert_eq!(validate_image_structure(&jpeg), Some(ImageFormat::Jpeg));
        assert_eq!(validate_image_structure(&gif), Some(ImageFormat::Gif));
        assert_eq!(validate_image_structure(&webp), Some(ImageFormat::WebP));
        assert_eq!(validate_image_structure(&webp_lossy), Some(ImageFormat::WebP));

        // 只有文件头或中途截断的样本全部拒绝
        let truncated: Vec<(&str, Vec<u8>)> = vec![
            ("3 字节 JPEG", vec![0xFF, 0xD8, 0xFF]),
            ("8 字节 PNG 签名", b"\x89PNG\r\n\x1a\n".to_vec()),
            ("6 字节 GIF", b"GIF89a".to_vec()),
            ("12 字节 WebP 声明长度为 0", {
                let mut bytes = b"RIFF".to_vec();
                bytes.extend_from_slice(&[0, 0, 0, 0]);
                bytes.extend_from_slice(b"WEBP");
                bytes
            }),
            ("PNG 缺少 IEND", png[..png.len() - 1].to_vec()),
            ("PNG 截断 IHDR", png[..8 + 20].to_vec()),
            ("JPEG 缺少 EOI", jpeg[..jpeg.len() - 2].to_vec()),
            ("JPEG 截断帧头", jpeg[..40].to_vec()),
            ("GIF 缺少结束字节", gif[..gif.len() - 1].to_vec()),
            ("GIF 截断图像数据", gif[..30].to_vec()),
            ("WebP 截断块数据", webp[..webp.len() - 5].to_vec()),
            ("WebP 声明长度与实际不符", {
                let mut bytes = webp.clone();
                bytes[4..8].copy_from_slice(&0x40u32.to_le_bytes());
                bytes
            }),
        ];
        for (label, bytes) in truncated {
            assert_eq!(validate_image_structure(&bytes), None, "{label}");
        }

        // 尺寸为 0 或关键结构被破坏的样本同样拒绝
        let mut zero_width_png = png.clone();
        zero_width_png[16..20].copy_from_slice(&0u32.to_be_bytes());
        let mut missing_idat_png = png.clone();
        let idat_pos = missing_idat_png
            .windows(4)
            .position(|window| window == b"IDAT")
            .unwrap();
        missing_idat_png[idat_pos + 3] = b't';
        let mut tiny_gif = gif.clone();
        tiny_gif[6..8].copy_from_slice(&0u16.to_le_bytes());
        let mut zero_width_jpeg = jpeg.clone();
        let sof_pos = zero_width_jpeg
            .windows(2)
            .position(|window| window == [0xFF, 0xC0])
            .unwrap();
        zero_width_jpeg[sof_pos + 7..sof_pos + 9].copy_from_slice(&0u16.to_be_bytes());
        let mut bad_vp8_start = webp_lossy.clone();
        bad_vp8_start[23] = 0x00;
        let mut bad_vp8l_version = webp.clone();
        bad_vp8l_version[24] = 0x20;
        let broken: Vec<(&str, Vec<u8>)> = vec![
            ("PNG 宽为 0", zero_width_png),
            ("PNG 缺少 IDAT", missing_idat_png),
            ("GIF 逻辑屏宽为 0", tiny_gif),
            ("JPEG 帧头宽为 0", zero_width_jpeg),
            ("WebP 有损块起始码错误", bad_vp8_start),
            ("WebP 无损块版本号非法", bad_vp8l_version),
        ];
        for (label, bytes) in broken {
            assert_eq!(validate_image_structure(&bytes), None, "{label}");
        }
    }

    #[test]
    fn save_asset_corrects_webp_fallback_to_png_and_skips_fake_suffix() {
        let tmp = TempDir::new("save-format");
        let doc = tmp.path().join("文稿.md");
        fs::write(&doc, "正文").unwrap();
        let doc_str = doc.to_string_lossy().into_owned();
        let state = UploadTicketState::default();

        // 前端标 .webp，但浏览器实际退回编码成 PNG：自动改成 .png 并签发凭据
        let png = sample_png();
        let saved = save_asset_for_upload_core(
            &doc_str,
            "shot.webp",
            png.clone(),
            None,
            None,
            Some(true),
            true,
            36677,
            "main",
            &state,
            1_000,
        )
        .unwrap();
        assert!(saved.rel_path.starts_with("文稿.assets/"), "{}", saved.rel_path);
        assert!(saved.rel_path.ends_with("-shot.png"), "{}", saved.rel_path);
        assert_eq!(saved.mime, "image/png");
        assert_eq!(saved.size, png.len() as u64);
        assert_eq!(saved.sha1, file_fingerprint(&png));
        assert!(saved.upload_ticket.is_some());
        assert!(saved.skip_reason.is_none());
        assert_eq!(fs::read(tmp.path().join(&saved.rel_path)).unwrap(), png);
        let key = saved.upload_ticket.clone().unwrap();
        assert_eq!(key.len(), 64);
        assert!(key.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')));
        let consumed = state.consume("main", &key, Instant::now()).unwrap();
        assert_eq!(consumed.bytes, png);
        assert_eq!(consumed.ext, "png");
        assert_eq!(consumed.doc_path, doc_str);
        assert_eq!(consumed.rel_path, saved.rel_path);
        assert_eq!(consumed.sha1, saved.sha1);
        assert_eq!(consumed.size, saved.size);
        // 凭据绑定签发时的已保存端口，并记录窗口代数
        assert_eq!(consumed.port, 36677);
        assert!(state.handle().is_window_active("main", consumed.window_generation));
        // 一次性：再次消费失败
        assert!(state.consume("main", &key, Instant::now()).is_none());

        // 大写 .WEBP 同样纠正
        let saved_upper = save_asset_for_upload_core(
            &doc_str,
            "UPPER.WEBP",
            sample_png(),
            None,
            None,
            Some(false),
            true,
            36677,
            "main",
            &state,
            1_000,
        )
        .unwrap();
        assert!(saved_upper.rel_path.ends_with("-UPPER.png"), "{}", saved_upper.rel_path);
        assert!(saved_upper.upload_ticket.is_none());
        assert!(saved_upper.skip_reason.is_none());

        // 真实 WebP 保留 .webp 扩展名
        let saved_webp = save_asset_for_upload_core(
            &doc_str,
            "real.webp",
            sample_webp(),
            None,
            None,
            Some(true),
            true,
            36677,
            "main",
            &state,
            1_000,
        )
        .unwrap();
        assert!(saved_webp.rel_path.ends_with("-real.webp"));
        assert_eq!(saved_webp.mime, "image/webp");
        assert!(saved_webp.upload_ticket.is_some());
        let webp_consumed = state
            .consume("main", saved_webp.upload_ticket.as_deref().unwrap(), Instant::now())
            .unwrap();
        assert_eq!(webp_consumed.ext, "webp");

        // JPEG / GIF 识别后同样签发凭据，并使用各自的暂存扩展名
        for (file_name, bytes, mime, ext) in [
            ("photo.jpg", sample_jpeg(), "image/jpeg", "jpg"),
            ("anim.gif", sample_gif(), "image/gif", "gif"),
        ] {
            let saved = save_asset_for_upload_core(
                &doc_str,
                file_name,
                bytes,
                None,
                None,
                Some(true),
                true,
                36677,
                "main",
                &state,
                1_000,
            )
            .unwrap();
            assert_eq!(saved.mime, mime, "{file_name}");
            assert!(saved.upload_ticket.is_some(), "{file_name}");
            let consumed = state
                .consume("main", saved.upload_ticket.as_deref().unwrap(), Instant::now())
                .unwrap();
            assert_eq!(consumed.ext, ext, "{file_name}");
        }

        // 假后缀：不是图片字节，仍按原规则保存本地，但不签发凭据
        let fake = b"this is not really an image".to_vec();
        let saved_fake = save_asset_for_upload_core(
            &doc_str,
            "fake.png",
            fake.clone(),
            None,
            None,
            Some(true),
            true,
            36677,
            "main",
            &state,
            1_000,
        )
        .unwrap();
        assert!(saved_fake.rel_path.ends_with("-fake.png"));
        assert!(saved_fake.upload_ticket.is_none());
        assert_eq!(saved_fake.skip_reason.as_deref(), Some("unsupported_format"));
        assert_eq!(fs::read(tmp.path().join(&saved_fake.rel_path)).unwrap(), fake);

        // SVG 同样本地保存但不签发凭据
        let svg = b"<svg xmlns=\"http://www.w3.org/2000/svg\"></svg>".to_vec();
        let saved_svg = save_asset_for_upload_core(
            &doc_str,
            "icon.svg",
            svg.clone(),
            None,
            None,
            Some(true),
            true,
            36677,
            "main",
            &state,
            1_000,
        )
        .unwrap();
        assert!(saved_svg.rel_path.ends_with("-icon.svg"));
        assert_eq!(saved_svg.mime, "image/svg+xml");
        assert!(saved_svg.upload_ticket.is_none());
        assert_eq!(saved_svg.skip_reason.as_deref(), Some("unsupported_format"));
        assert_eq!(fs::read(tmp.path().join(&saved_svg.rel_path)).unwrap(), svg);
    }

    #[test]
    fn save_and_verify_transparent_lossless_and_animated_webp() {
        // Pillow 生成并逐帧解码的 4×4 两帧动画，含 sRGB ICC、EXIF 和透明像素。
        let animated = decode_base64(concat!(
            "UklGRggDAABXRUJQVlA4WAoAAAA6AAAAAwAAAwAASUNDUEwCAAAAAAJMbGNtcwRAAABtbnRyUkdCIFhZWiAH6gAMABoABQA1ADdhY3Nw",
            "TVNGVAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA9tYAAQAAAADTLWxjbXMAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
            "AAAAAAAAAAAAAAAAAAtkZXNjAAABCAAAADZjcHJ0AAABQAAAAEx3dHB0AAABjAAAABRjaGFkAAABoAAAACxyWFlaAAABzAAAABRiWFla",
            "AAAB4AAAABRnWFlaAAAB9AAAABRyVFJDAAACCAAAACBnVFJDAAACCAAAACBiVFJDAAACCAAAACBjaHJtAAACKAAAACRtbHVjAAAAAAAA",
            "AAEAAAAMZW5VUwAAABoAAAAcAHMAUgBHAEIAIABiAHUAaQBsAHQALQBpAG4AAG1sdWMAAAAAAAAAAQAAAAxlblVTAAAAMAAAABwATgBv",
            "ACAAYwBvAHAAeQByAGkAZwBoAHQALAAgAHUAcwBlACAAZgByAGUAZQBsAHlYWVogAAAAAAAA9tYAAQAAAADTLXNmMzIAAAAAAAEMQgAA",
            "Bd7///MlAAAHkwAA/ZD///uh///9ogAAA9wAAMBuWFlaIAAAAAAAAG+gAAA49QAAA5BYWVogAAAAAAAAJJ8AAA+EAAC2w1hZWiAAAAAA",
            "AABilwAAt4cAABjZcGFyYQAAAAAAAwAAAAJmZgAA8qcAAA1ZAAAT0AAACltjaHJtAAAAAAADAAAAAKPXAABUewAATM0AAJmaAAAmZgAA",
            "D1xBTklNBgAAAAAAAAAAAEFOTUYqAAAAAAAAAAAAAwAAAwAAZAAAAlZQOEwRAAAALwPAABAPEDH/AxiMEYjofwgAQU5NRigAAAAAAAAA",
            "AAADAAADAABkAAAAVlA4TA8AAAAvA8AAAAdQwIj+ByKi/wEARVhJRiYAAABFeGlmAABNTQAqAAAACAABAQ4AAgAAAAUAAAAaAAAAAFRlc3QAAA==",
        ));
        // 取第一帧的完整 VP8L 块，分别保留和去掉元数据。
        let first = &animated[664..690];
        let mut tagged = [&animated[..626], first, &animated[738..]].concat();
        tagged[20] &= !0x02;
        let mut plain = [&animated[..12], first].concat();
        for bytes in [&mut plain, &mut tagged] {
            let size = (bytes.len() - 8) as u32;
            bytes[4..8].copy_from_slice(&size.to_le_bytes());
        }
        let tmp = TempDir::new("webp");
        let doc = tmp.path().join("文稿.md");
        fs::write(&doc, "正文").unwrap();
        let state = UploadTicketState::default();
        for (name, bytes) in [("alpha.webp", plain), ("icc.webp", tagged), ("anim.webp", animated)] {
            let saved = save_asset_for_upload_core(
                &doc.to_string_lossy(), name, bytes.clone(), None, None, Some(true), true,
                36677, "main", &state, 1_000,
            ).unwrap();
            assert!(saved.upload_ticket.is_some(), "{name}");
            let verified = read_verified_local_asset_sync(
                &doc.to_string_lossy(), &saved.rel_path, &saved.sha1, saved.size, None, None,
            );
            assert!(verified.matched, "{name}: {verified:?}");
            assert_eq!(decode_base64(verified.base64.as_deref().unwrap()), bytes, "{name}");
        }
    }

    #[test]
    fn save_asset_rejects_truncated_and_conflicting_images_without_ticket_or_verification() {
        let tmp = TempDir::new("save-invalid-image");
        let doc = tmp.path().join("文稿.md");
        fs::write(&doc, "正文").unwrap();
        let doc_str = doc.to_string_lossy().into_owned();
        let state = UploadTicketState::default();
        let png = sample_png();
        let jpeg = sample_jpeg();
        let gif = sample_gif();
        let webp = sample_webp();
        let cases: Vec<(&str, &str, Vec<u8>)> = vec![
            ("截断 PNG", "cut.png", png[..png.len() - 1].to_vec()),
            ("截断 JPEG", "cut.jpg", jpeg[..jpeg.len() - 2].to_vec()),
            ("截断 GIF", "cut.gif", gif[..gif.len() - 1].to_vec()),
            ("截断 WebP", "cut.webp", webp[..webp.len() - 5].to_vec()),
            ("WebP 仅有画布", "canvas.webp", from_hex(
                "524946461600000057454250565038580a00000000000000030000030000",
            )),
            ("WebP 动画缺帧", "no-frame.webp", from_hex(concat!(
                "524946462400000057454250565038580a00000002000000030000030000",
                "414e494d06000000000000000000",
            ))),
            ("WebP 动画帧没有图像", "no-data.webp", from_hex(concat!(
                "524946463c00000057454250565038580a00000002000000030000030000",
                "414e494d06000000000000000000414e4d461000000000000000000003000003000064000000",
            ))),
            ("PNG 标成 .jpg", "fake.jpg", png.clone()),
            ("PNG 标成 .jpeg", "fake.jpeg", png.clone()),
            ("PNG 标成 .gif", "fake.gif", png.clone()),
            ("JPEG 标成 .png", "fake.png", jpeg.clone()),
        ];
        for (label, file_name, bytes) in cases {
            let saved = save_asset_for_upload_core(
                &doc_str,
                file_name,
                bytes.clone(),
                None,
                None,
                Some(true),
                true,
                36677,
                "main",
                &state,
                1_000,
            )
            .unwrap();
            assert!(saved.upload_ticket.is_none(), "{label}");
            assert_eq!(saved.skip_reason.as_deref(), Some("unsupported_format"), "{label}");
            // 本地文件仍按原规则完整保留
            assert_eq!(fs::read(tmp.path().join(&saved.rel_path)).unwrap(), bytes, "{label}");
            // 导出核验复用同一套结构与后缀规则，必须返回 matched=false
            let verified = read_verified_local_asset_sync(
                &doc_str,
                &saved.rel_path,
                &saved.sha1,
                saved.size,
                None,
                None,
            );
            assert!(!verified.matched, "{label}: {verified:?}");
            assert_eq!(verified.reason.as_deref(), Some("unsupported_format"), "{label}");
            assert!(verified.mime.is_none() && verified.base64.is_none(), "{label}");
        }
        assert_eq!(state.total_ticket_count(), 0);
    }

    #[test]
    fn save_asset_skip_reasons_for_disabled_and_oversized() {
        let tmp = TempDir::new("save-skip");
        let doc = tmp.path().join("文稿.md");
        let doc_str = doc.to_string_lossy().into_owned();
        let state = UploadTicketState::default();

        // 设置未启用：照常保存，不签发凭据
        let saved = save_asset_for_upload_core(
            &doc_str,
            "a.png",
            sample_png(),
            None,
            None,
            None,
            false,
            36677,
            "main",
            &state,
            1_000,
        )
        .unwrap();
        assert!(saved.upload_ticket.is_none());
        assert_eq!(saved.skip_reason.as_deref(), Some("disabled"));
        assert!(fs::read(tmp.path().join(&saved.rel_path)).is_ok());

        // 超过 10,000,000 字节：保存本地，跳过上传
        let mut big = sample_png();
        big.resize(10_000_001, 0);
        let saved_big = save_asset_for_upload_core(
            &doc_str,
            "big.png",
            big,
            None,
            None,
            Some(true),
            true,
            36677,
            "main",
            &state,
            1_000,
        )
        .unwrap();
        assert!(saved_big.upload_ticket.is_none());
        assert_eq!(saved_big.skip_reason.as_deref(), Some("too_large"));
        assert_eq!(saved_big.size, 10_000_001);
        assert_eq!(fs::metadata(tmp.path().join(&saved_big.rel_path)).unwrap().len(), 10_000_001);
        assert_eq!(state.total_ticket_count(), 0);

        // 恰好 10,000,000 字节允许签发
        let mut boundary = sample_png();
        boundary.resize(10_000_000, 0);
        let saved_boundary = save_asset_for_upload_core(
            &doc_str,
            "limit.png",
            boundary,
            None,
            None,
            Some(true),
            true,
            36677,
            "main",
            &state,
            1_000,
        )
        .unwrap();
        assert!(saved_boundary.upload_ticket.is_some());
        assert!(saved_boundary.skip_reason.is_none());
    }

    #[test]
    fn save_asset_reports_quota_exceeded_without_losing_local_file() {
        let tmp = TempDir::new("save-quota");
        let doc = tmp.path().join("文稿.md");
        let doc_str = doc.to_string_lossy().into_owned();
        let state = UploadTicketState::default();
        // 先占满当前窗口 32 MiB 配额
        let now = Instant::now();
        for _ in 0..4 {
            let mut filler = build_ticket("main", b"x");
            filler.size = 8 * 1024 * 1024;
            state.issue("main", filler, now).unwrap();
        }
        let png = sample_png();
        let saved = save_asset_for_upload_core(
            &doc_str,
            "over.png",
            png.clone(),
            None,
            None,
            Some(true),
            true,
            36677,
            "main",
            &state,
            1_000,
        )
        .unwrap();
        assert!(saved.upload_ticket.is_none());
        assert_eq!(saved.skip_reason.as_deref(), Some("quota_exceeded"));
        assert_eq!(fs::read(tmp.path().join(&saved.rel_path)).unwrap(), png);
        // 非编辑器窗口（例如 settings）既不能保存图片也不能签发凭据，本地不产生文件
        let other_doc = tmp.path().join("其它文稿.md");
        fs::write(&other_doc, "正文").unwrap();
        let rejected = save_asset_for_upload_core(
            &other_doc.to_string_lossy(),
            "other.png",
            png.clone(),
            None,
            None,
            Some(true),
            true,
            36677,
            "settings",
            &state,
            1_000,
        );
        assert!(rejected.is_err());
        assert!(!tmp.path().join("其它文稿.assets").exists());
        assert_eq!(state.ticket_count("settings"), 0);
    }

    #[test]
    fn save_asset_rejects_linked_shared_directory() {
        let tmp = TempDir::new("save-link");
        let doc = tmp.path().join("文稿.md");
        fs::write(&doc, "正文").unwrap();
        let outside = tmp.path().join("outside");
        fs::create_dir_all(&outside).unwrap();
        let assets = tmp.path().join("assets");
        if !make_dir_link(&assets, &outside) {
            return;
        }
        let state = UploadTicketState::default();
        let result = save_asset_for_upload_core(
            &doc.to_string_lossy(),
            "x.png",
            sample_png(),
            Some("shared"),
            None,
            Some(true),
            true,
            36677,
            "main",
            &state,
            1_000,
        );
        assert!(result.is_err());
        assert_eq!(fs::read_dir(&outside).unwrap().count(), 0);

        // 按文档分开的目录如果是联接点 / 符号链接同样拒绝保存
        let doc2 = tmp.path().join("文稿2.md");
        fs::write(&doc2, "正文").unwrap();
        let outside2 = tmp.path().join("outside2");
        fs::create_dir_all(&outside2).unwrap();
        let per_doc_dir = tmp.path().join("文稿2.assets");
        if make_dir_link(&per_doc_dir, &outside2) {
            let result = save_asset_for_upload_core(
                &doc2.to_string_lossy(),
                "x.png",
                sample_png(),
                None,
                None,
                Some(true),
                true,
                36677,
                "main",
                &state,
                1_000,
            );
            assert!(result.is_err());
            assert_eq!(fs::read_dir(&outside2).unwrap().count(), 0);
        }
    }

    // ---------- 单元测试：一次性凭据 ----------

    #[test]
    fn ticket_is_one_time_and_bound_to_window() {
        let state = UploadTicketState::default();
        let now = Instant::now();
        let png = sample_png();
        let key = state.issue("main", build_ticket("main", &png), now).unwrap();
        assert_eq!(state.ticket_count("main"), 1);
        assert_eq!(state.pending_bytes_for("main", now), png.len() as u64);

        // 跨窗口盗用失败，且不能破坏原窗口的凭据
        assert!(state.consume("other", &key, now).is_none());
        assert_eq!(state.ticket_count("main"), 1);
        // 原窗口正常消费
        let consumed = state.consume("main", &key, now).unwrap();
        assert_eq!(consumed.bytes, png);
        assert_eq!(consumed.size, png.len() as u64);
        assert_eq!(consumed.port, 36677);
        // 重复消费失败
        assert!(state.consume("main", &key, now).is_none());
        assert_eq!(state.pending_bytes_for("main", now), 0);
        // 不存在的伪造凭据失败
        assert!(state.consume("main", "not-a-real-ticket", now).is_none());
    }

    #[test]
    fn only_editor_window_can_issue_or_use_tickets() {
        let state = UploadTicketState::default();
        let now = Instant::now();
        for label in ["settings", "print", "MAIN", "", "main-2"] {
            assert_eq!(
                state.issue(label, build_ticket(label, &sample_png()), now),
                Err(IssueError::NotEditorWindow),
                "{label:?}"
            );
            assert_eq!(state.ticket_count(label), 0);
        }
        assert_eq!(state.total_ticket_count(), 0);
        // 编辑器窗口正常签发；窗口销毁注销后，即使凭据已被取出，代数也不再视为活跃
        let key = state.issue("main", build_ticket("main", &sample_png()), now).unwrap();
        let consumed = state.consume("main", &key, now).unwrap();
        assert!(state.handle().is_window_active("main", consumed.window_generation));
        state.clear_window("main");
        assert!(!state.handle().is_window_active("main", consumed.window_generation));
        // 重新注册窗口会拿到新的代数，旧代数永远不会重新生效
        let key = state.issue("main", build_ticket("main", &sample_png()), now).unwrap();
        let reissued = state.consume("main", &key, now).unwrap();
        assert_ne!(reissued.window_generation, consumed.window_generation);
        assert!(!state.handle().is_window_active("main", consumed.window_generation));
        assert!(state.handle().is_window_active("main", reissued.window_generation));
    }

    #[test]
    fn ticket_expires_after_120_seconds_and_purges_on_issue() {
        let state = UploadTicketState::default();
        let png = sample_png();
        let base = Instant::now();
        let ttl = Duration::from_millis(TICKET_TTL_MS);
        let key = state.issue("main", build_ticket("main", &png), base).unwrap();
        // 到期前 1 毫秒仍可用
        assert!(state.consume("main", &key, base + ttl - Duration::from_millis(1)).is_some());

        let key = state.issue("main", build_ticket("main", &png), base).unwrap();
        // 到达有效期即失效，且消费失败后凭据被清理
        assert!(state.consume("main", &key, base + ttl).is_none());
        assert_eq!(state.ticket_count("main"), 0);
        assert_eq!(state.pending_bytes_for("main", base + ttl), 0);

        // 签发前先清理过期凭据：配额重新可用
        for _ in 0..4 {
            let mut filler = build_ticket("main", b"x");
            filler.size = 8 * 1024 * 1024;
            state.issue("main", filler, base).unwrap();
        }
        let mut overflow = build_ticket("main", b"y");
        overflow.size = 1;
        assert!(state.issue("main", overflow.clone(), base).is_err());
        let later = base + ttl;
        assert!(state.issue("main", overflow.clone(), later).is_ok());
        assert_eq!(state.pending_bytes_for("main", later), 1);
    }

    #[test]
    fn ticket_quota_is_32_mib_and_discard_releases_it() {
        let state = UploadTicketState::default();
        let now = Instant::now();
        let mut keys = Vec::new();
        for _ in 0..4 {
            let mut filler = build_ticket("main", b"x");
            filler.size = 8 * 1024 * 1024;
            keys.push(state.issue("main", filler, now).unwrap());
        }
        assert_eq!(state.pending_bytes_for("main", now), 32 * 1024 * 1024);
        let mut tiny = build_ticket("main", b"z");
        tiny.size = 1;
        assert!(state.issue("main", tiny.clone(), now).is_err());

        // 非编辑器窗口不能签发凭据；以其它窗口标签或伪造的凭据键丢弃都不会影响 main 的凭据
        assert_eq!(state.issue("settings", tiny.clone(), now), Err(IssueError::NotEditorWindow));
        state.discard("settings", &keys[..1], now);
        assert_eq!(state.ticket_count("main"), 4);
        state.discard("main", &["not-a-real-ticket".to_owned()], now);
        assert_eq!(state.ticket_count("main"), 4);

        // 本窗口丢弃后配额立刻归还
        state.discard("main", &keys[..1], now);
        assert_eq!(state.pending_bytes_for("main", now), 24 * 1024 * 1024);
        let small_main = state.issue("main", tiny.clone(), now).unwrap();
        assert_eq!(state.pending_bytes_for("main", now), 24 * 1024 * 1024 + 1);

        // 消费同样释放配额
        let consumed = state.consume("main", &keys[1], now).unwrap();
        assert_eq!(consumed.size, 8 * 1024 * 1024);
        assert_eq!(state.pending_bytes_for("main", now), 16 * 1024 * 1024 + 1);
        state.discard("main", &[small_main], now);
        assert_eq!(state.pending_bytes_for("main", now), 16 * 1024 * 1024);

        // 补满到恰好 32 MiB 允许，再多 1 字节拒绝
        let mut more = build_ticket("main", b"m");
        more.size = 8 * 1024 * 1024;
        let extra1 = state.issue("main", more.clone(), now).unwrap();
        let extra2 = state.issue("main", more.clone(), now).unwrap();
        assert_eq!(state.pending_bytes_for("main", now), 32 * 1024 * 1024);
        assert!(state.issue("main", tiny.clone(), now).is_err());

        // 24 MiB 占用下，8 MiB + 1 字节被拒，恰好 8 MiB 允许
        state.discard("main", &[extra2], now);
        let mut over = build_ticket("main", b"o");
        over.size = 8 * 1024 * 1024 + 1;
        assert!(state.issue("main", over, now).is_err());
        let extra3 = state.issue("main", more, now).unwrap();
        assert_eq!(state.pending_bytes_for("main", now), 32 * 1024 * 1024);
        let _ = (extra1, extra3);

        // 窗口销毁清理只清本窗口凭据并注销窗口；退出清理清空全部
        state.clear_window("main");
        assert_eq!(state.ticket_count("main"), 0);
        state.clear_all();
        assert_eq!(state.total_ticket_count(), 0);
    }

    #[test]
    fn clear_window_invalidates_tickets_and_exit_clears_all() {
        let state = UploadTicketState::default();
        let now = Instant::now();
        let main_key = state.issue("main", build_ticket("main", b"a"), now).unwrap();
        state.clear_window("main");
        assert!(state.consume("main", &main_key, now).is_none());
        assert_eq!(state.ticket_count("main"), 0);
        let again = state.issue("main", build_ticket("main", b"b"), now).unwrap();
        state.clear_all();
        assert_eq!(state.total_ticket_count(), 0);
        assert!(state.consume("main", &again, now).is_none());
    }

    #[test]
    fn reaper_frees_expired_tickets_and_exits_when_table_empties() {
        let state = UploadTicketState::with_ttl(Duration::from_millis(120));
        let now = Instant::now();
        let bytes = vec![7u8; 4096];
        let mut ticket = build_ticket("main", b"payload");
        ticket.sha1 = file_fingerprint(&bytes);
        ticket.size = bytes.len() as u64;
        ticket.bytes = bytes;
        let _key = state.issue("main", ticket, now).unwrap();
        assert_eq!(state.total_ticket_count(), 1);
        assert!(state.reaper_thread_alive(), "签发凭据后应按需启动后台回收线程");
        let deadline = Instant::now() + Duration::from_secs(5);
        while state.total_ticket_count() != 0 && Instant::now() < deadline {
            thread::sleep(Duration::from_millis(10));
        }
        assert_eq!(state.total_ticket_count(), 0, "到期凭据应被后台线程自动清理");
        assert_eq!(state.pending_bytes_for("main", Instant::now()), 0);
        let deadline = Instant::now() + Duration::from_secs(2);
        while state.reaper_thread_alive() && Instant::now() < deadline {
            thread::sleep(Duration::from_millis(5));
        }
        assert!(!state.reaper_thread_alive(), "表空后回收线程应自行退出");
    }

    #[test]
    fn reaper_thread_exits_on_clear_and_on_drop() {
        let state = UploadTicketState::default();
        let now = Instant::now();
        let _key = state.issue("main", build_ticket("main", b"keep"), now).unwrap();
        assert!(state.reaper_thread_alive());
        // 清空凭据表后，回收线程被唤醒并立刻退出
        state.clear_all();
        let deadline = Instant::now() + Duration::from_secs(2);
        while state.reaper_thread_alive() && Instant::now() < deadline {
            thread::sleep(Duration::from_millis(5));
        }
        assert!(!state.reaper_thread_alive());
        // 再次签发票据会按需重新启动线程；Drop 时必须立刻通知并等待线程干净结束
        let _key = state.issue("main", build_ticket("main", b"again"), now).unwrap();
        assert!(state.reaper_thread_alive());
        let handle = state.handle();
        let started = Instant::now();
        drop(state);
        assert!(started.elapsed() < Duration::from_secs(2), "Drop 不应卡住");
        assert!(!handle.reaper_thread_alive(), "退出后回收线程必须已经结束");
    }

    #[test]
    fn random_source_failure_skips_upload_and_keeps_local_file() {
        fn failing_rng(_byte_len: usize) -> io::Result<String> {
            Err(io::Error::other("模拟系统随机源不可用"))
        }
        let state = UploadTicketState::with_rng(failing_rng);
        let tmp = TempDir::new("rng-fail");
        let doc = tmp.path().join("文稿.md");
        fs::write(&doc, "正文").unwrap();
        let png = sample_png();
        let saved = save_asset_for_upload_core(
            &doc.to_string_lossy(),
            "a.png",
            png.clone(),
            None,
            None,
            Some(true),
            true,
            36677,
            "main",
            &state,
            1_000,
        )
        .unwrap();
        assert!(saved.upload_ticket.is_none());
        assert_eq!(saved.skip_reason.as_deref(), Some("random_unavailable"));
        assert_eq!(fs::read(tmp.path().join(&saved.rel_path)).unwrap(), png);
        assert_eq!(state.total_ticket_count(), 0);
    }

    #[test]
    fn staging_failures_cancel_upload_without_writing_files_or_sending_http() {
        // 随机源失败：不生成任何暂存文件，暂存直接失败
        let tmp = TempDir::new("stage-rng-fail");
        let staging = prepare_staging_dir(tmp.path()).unwrap();
        let failed = stage_upload_file_with_rng(&staging, "png", &sample_png(), || -> io::Result<[u8; 32]> {
            Err(io::Error::other("模拟系统随机源不可用"))
        });
        assert!(failed.is_err());
        assert_eq!(fs::read_dir(&staging).unwrap().count(), 0);

        // 暂存目录准备失败（同名普通文件占位）：取消上传，模拟服务器收到 0 次请求
        let tmp2 = TempDir::new("stage-prepare-fail");
        let cache_base = tmp2.path().join("cache");
        fs::create_dir_all(&cache_base).unwrap();
        fs::write(cache_base.join(STAGING_DIR_NAME), b"not a directory").unwrap();
        let server = MockServer::start(|_request| {
            json_response(200, r#"{"success":true,"result":["https://cdn.example.com/a.png"]}"#)
        });
        let state = UploadTicketState::default();
        let ticket = issue_and_consume(&state, "main", sample_png(), server.port);
        let result = upload_image_blocking(Some(cache_base), ticket, server.port, UPLOAD_TIMEOUTS);
        assert!(!result.ok);
        assert_eq!(result.code.as_deref(), Some("io_error"), "{result:?}");
        assert!(server.requests().is_empty());
    }

    struct GateEnv {
        state: UploadTicketState,
        enabled: AtomicBool,
        port: AtomicU16,
    }

    #[derive(Clone, Copy)]
    enum GateChange {
        Disable,
        ChangePort,
        DestroyWindow,
    }

    #[test]
    fn upload_gate_blocks_after_config_change_or_window_destroy_at_each_wait_point() {
        for change in [GateChange::Disable, GateChange::ChangePort, GateChange::DestroyWindow] {
            for at_staged in [false, true] {
                let tmp = TempDir::new("gate");
                let cache_base = tmp.path().join("cache");
                let server = MockServer::start(|_request| {
                    json_response(200, r#"{"success":true,"result":["https://cdn.example.com/a.png"]}"#)
                });
                let other_server = MockServer::start(|_request| {
                    json_response(200, r#"{"success":true,"result":["https://cdn.example.com/b.png"]}"#)
                });
                let state = UploadTicketState::default();
                let now = Instant::now();
                let mut ticket = build_ticket("main", &sample_png());
                ticket.port = server.port;
                let key = state.issue("main", ticket, now).unwrap();
                let ticket = state.consume("main", &key, now).unwrap();
                let generation = ticket.window_generation;
                let gate_state = state.handle();
                let env = GateEnv {
                    state,
                    enabled: AtomicBool::new(true),
                    port: AtomicU16::new(server.port),
                };
                let still_allowed = || {
                    upload_still_allowed(
                        &gate_state,
                        "main",
                        generation,
                        server.port,
                        || (env.enabled.load(Ordering::SeqCst), env.port.load(Ordering::SeqCst)),
                        || true,
                    )
                };
                let apply_change = || match change {
                    GateChange::Disable => env.enabled.store(false, Ordering::SeqCst),
                    GateChange::ChangePort => env.port.store(other_server.port, Ordering::SeqCst),
                    GateChange::DestroyWindow => env.state.clear_window("main"),
                };
                let pauses = if at_staged {
                    UploadPausePoints {
                        queued: None,
                        staged: Some(&apply_change),
                    }
                } else {
                    UploadPausePoints {
                        queued: Some(&apply_change),
                        staged: None,
                    }
                };
                let result = upload_image_blocking_checked(
                    Some(cache_base.clone()),
                    ticket,
                    server.port,
                    UPLOAD_TIMEOUTS,
                    &still_allowed,
                    &pauses,
                );
                assert!(!result.ok);
                assert_eq!(result.code.as_deref(), Some("disabled"), "{result:?}");
                assert!(result.uncertain.is_none());
                assert!(server.requests().is_empty(), "旧端口不应收到 /upload 请求");
                assert!(other_server.requests().is_empty(), "新端口不应收到 /upload 请求");
                let staging = cache_base.join(STAGING_DIR_NAME);
                if staging.exists() {
                    assert_eq!(
                        fs::read_dir(&staging).unwrap().count(),
                        0,
                        "被拦下的任务不能残留临时文件"
                    );
                }
            }
        }
    }

    #[test]
    fn upload_gate_rejects_destroyed_or_reopened_window_while_waiting_for_config() {
        for reopen in [false, true] {
            let tmp = TempDir::new("gate-config-lock");
            let server = MockServer::start(|_| json_response(500, "{}"));
            let state = UploadTicketState::default();
            let handle = state.handle();
            let now = Instant::now();
            let mut ticket = build_ticket("main", &sample_png());
            ticket.port = server.port;
            let key = state.issue("main", ticket, now).unwrap();
            let ticket = state.consume("main", &key, now).unwrap();
            let generation = ticket.window_generation;
            let config = Mutex::new((true, server.port));
            let exists = AtomicBool::new(true);
            let (waiting, reader) = std::sync::mpsc::channel();
            let still_allowed = || {
                upload_still_allowed(
                    &handle,
                    "main",
                    generation,
                    server.port,
                    || {
                        assert!(matches!(config.try_lock(), Err(std::sync::TryLockError::WouldBlock)));
                        waiting.send(()).unwrap();
                        *config.lock().unwrap()
                    },
                    || exists.load(Ordering::SeqCst),
                )
            };
            let result = std::thread::scope(|scope| {
                let guard = config.lock().unwrap();
                let upload = scope.spawn(|| {
                    upload_image_blocking_checked(
                        Some(tmp.path().join("cache")),
                        ticket,
                        server.port,
                        UPLOAD_TIMEOUTS,
                        &still_allowed,
                        &UploadPausePoints::default(),
                    )
                });
                reader.recv_timeout(Duration::from_secs(10)).unwrap();
                exists.store(false, Ordering::SeqCst);
                state.clear_window("main");
                if reopen {
                    let key = state.issue("main", build_ticket("main", &sample_png()), now).unwrap();
                    let new_ticket = state.consume("main", &key, now).unwrap();
                    assert_ne!(new_ticket.window_generation, generation);
                    exists.store(true, Ordering::SeqCst);
                }
                drop(guard);
                upload.join().unwrap()
            });
            assert_eq!(result.code.as_deref(), Some("disabled"), "{result:?}");
            assert!(server.requests().is_empty(), "旧任务不得发送 HTTP 请求");
        }
    }

    #[test]
    fn upload_gate_allows_when_window_and_config_unchanged() {
        let tmp = TempDir::new("gate-ok");
        let cache_base = tmp.path().join("cache");
        let server = MockServer::start(|_request| {
            json_response(200, r#"{"success":true,"result":["https://cdn.example.com/a.png"]}"#)
        });
        let state = UploadTicketState::default();
        let now = Instant::now();
        let mut ticket = build_ticket("main", &sample_png());
        ticket.port = server.port;
        let key = state.issue("main", ticket, now).unwrap();
        let ticket = state.consume("main", &key, now).unwrap();
        let generation = ticket.window_generation;
        let handle = state.handle();
        let still_allowed = || {
            upload_still_allowed(&handle, "main", generation, server.port, || (true, server.port), || true)
        };
        let result = upload_image_blocking_checked(
            Some(cache_base),
            ticket,
            server.port,
            UPLOAD_TIMEOUTS,
            &still_allowed,
            &UploadPausePoints::default(),
        );
        assert!(result.ok, "{result:?}");
        assert_eq!(server.requests().len(), 1);
    }

    // ---------- 单元测试：上传 HTTP 边界 ----------

    #[test]
    fn upload_sends_utf8_json_with_single_absolute_path_and_cleans_temp_file() {
        let tmp = TempDir::new("upload-json");
        let cache_base = tmp.path().join("cache 根目录");
        let png = sample_png();
        let observed: Arc<Mutex<Option<(String, Vec<u8>)>>> = Arc::new(Mutex::new(None));
        let observed_in_handler = observed.clone();
        let server = MockServer::start(move |request| {
            let value: serde_json::Value = serde_json::from_slice(&request.body).unwrap();
            let path = value["list"][0].as_str().unwrap().to_owned();
            let bytes = fs::read(&path).unwrap_or_default();
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let mode = fs::metadata(&path).unwrap().permissions().mode() & 0o777;
                assert_eq!(mode, 0o600, "暂存文件必须是仅本人可读写的 0600");
            }
            *observed_in_handler.lock().unwrap() = Some((path, bytes));
            json_response(
                200,
                r#"{"success":true,"result":["https://cdn.example.com/upload/red.png?x-oss-process=image/resize,w_100&token=abc==&sig=a+b"]}"#,
            )
        });
        let state = UploadTicketState::default();
        let ticket = issue_and_consume(&state, "main", png.clone(), server.port);
        let result = upload_image_blocking(
            Some(cache_base.clone()),
            ticket,
            server.port,
            UPLOAD_TIMEOUTS,
        );
        assert!(result.ok, "{result:?}");
        assert_eq!(
            result.url.as_deref(),
            Some("https://cdn.example.com/upload/red.png?x-oss-process=image/resize,w_100&token=abc==&sig=a+b")
        );
        assert!(result.code.is_none() && result.message.is_none() && result.uncertain.is_none());

        let requests = server.requests();
        assert_eq!(requests.len(), 1);
        let request = &requests[0];
        assert_eq!(request.method, "POST");
        assert_eq!(request.path, "/upload");
        assert_eq!(request.header("content-type"), Some("application/json"));
        assert!(!request.body.is_empty(), "绝不能发送空正文");
        let parsed: serde_json::Value = serde_json::from_slice(&request.body).unwrap();
        let list = parsed["list"].as_array().unwrap();
        assert_eq!(list.len(), 1, "list 必须恰好一条");
        let sent_path = list[0].as_str().unwrap();
        assert!(Path::new(sent_path).is_absolute(), "{sent_path}");
        assert!(sent_path.contains("cache 根目录"), "中文与空格路径应原样进入 JSON：{sent_path}");
        let file_name = Path::new(sent_path).file_name().unwrap().to_str().unwrap();
        assert!(file_name.ends_with(".png"));
        assert_eq!(file_name.len(), STAGING_STEM_LEN + 4);
        assert!(file_name[..STAGING_STEM_LEN]
            .bytes()
            .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')));

        let (staged_path, staged_bytes) = observed.lock().unwrap().clone().unwrap();
        assert_eq!(staged_path, sent_path);
        assert_eq!(staged_bytes, png, "客户端读到的必须是本次保存的原字节");
        assert!(!Path::new(&staged_path).exists(), "上传结束后临时副本必须删除");
        let staging = cache_base.join(STAGING_DIR_NAME);
        assert_eq!(fs::read_dir(&staging).unwrap().count(), 0);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(fs::metadata(&staging).unwrap().permissions().mode() & 0o777, 0o700);
        }
    }

    #[test]
    fn upload_request_body_is_utf8_json_without_ascii_escaping() {
        let body = build_upload_body("C:\\Users\\测试 用户\\Temp\\blue-upload-73af\\a1.png").unwrap();
        let text = std::str::from_utf8(&body).unwrap();
        assert!(text.contains("测试 用户"), "{text}");
        let value: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(
            value["list"][0].as_str(),
            Some("C:\\Users\\测试 用户\\Temp\\blue-upload-73af\\a1.png")
        );
        assert!(value["list"].as_array().unwrap().len() == 1);
    }

    #[test]
    fn upload_cleans_up_staged_file_when_task_panics() {
        let tmp = TempDir::new("panic-cleanup");
        let staging = prepare_staging_dir(tmp.path()).unwrap();
        let mut leaked = PathBuf::new();
        let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            let staged = stage_upload_file(&staging, "png", &sample_png()).unwrap();
            leaked = staged.path().to_path_buf();
            assert!(leaked.is_file());
            panic!("模拟上传线程异常退出");
        }));
        assert!(result.is_err());
        assert!(!leaked.exists(), "panic 时也必须删除临时文件");
        assert_eq!(fs::read_dir(&staging).unwrap().count(), 0);
    }

    #[test]
    fn upload_reports_business_failures_and_bad_results() {
        let cases: Vec<(u16, &str, &str, Option<bool>)> = vec![
            (
                200,
                r#"{"success":false,"result":["https://cdn.example.com/a.png"],"message":"上传失败"}"#,
                "invalid_response",
                None,
            ),
            (200, r#"{"success":true,"result":[]}"#, "invalid_response", None),
            (
                200,
                r#"{"success":true,"result":["https://cdn.example.com/a.png","https://cdn.example.com/b.png"]}"#,
                "invalid_response",
                None,
            ),
            (200, r#"{"success":true,"result":[123]}"#, "invalid_response", None),
            (200, r#"{"success":true}"#, "invalid_response", None),
            // 服务端 2xx 且声称成功，但返回的图片地址不合规：图床可能已经收到图片，标为结果不确定
            (200, r#"{"success":true,"result":[""]}"#, "invalid_url", Some(true)),
            (200, r#"{"success":true,"result":["javascript:alert(1)"]}"#, "invalid_url", Some(true)),
            (200, r#"{"success":true,"result":["file:///etc/passwd"]}"#, "invalid_url", Some(true)),
            (200, r#"{"success":true,"result":["http://127.0.0.1/secret.png"]}"#, "invalid_url", Some(true)),
            (200, r#"{"result":["https://cdn.example.com/a.png"]}"#, "invalid_response", None),
            (
                200,
                r#"{"success":false,"stage":"finalization","message":"远端已收到，后处理失败"}"#,
                "uncertain",
                Some(true),
            ),
        ];
        for (status, body, expected_code, expected_uncertain) in cases {
            let label = body.to_owned();
            let response_body = body.to_owned();
            let (result, requests, _tmp) = run_upload_case(
                move |_request| json_response(status, &response_body),
                UPLOAD_TIMEOUTS,
            );
            assert!(!result.ok, "{label}");
            assert_eq!(result.code.as_deref(), Some(expected_code), "{label}: {result:?}");
            assert_eq!(result.uncertain, expected_uncertain, "{label}: {result:?}");
            assert!(result.url.is_none());
            let message = result.message.unwrap();
            assert!(!message.is_empty());
            assert!(!message.contains("远端已收到"), "错误消息不能回显原始响应正文");
            assert!(!message.contains("secret.png"), "错误消息不能包含图片地址或查询串");
            if expected_code == "invalid_url" {
                assert!(message.contains("相册"), "{label}: {message}");
            }
            assert_eq!(requests.len(), 1);
        }
    }

    #[test]
    fn non_2xx_finalization_stage_reports_uncertain_without_echoing_body() {
        for status in [400u16, 500u16, 502u16] {
            let (result, requests, _tmp) = run_upload_case(
                move |_request| {
                    json_response(
                        status,
                        r#"{"success":false,"stage":"finalization","message":"secret-body-marker 远端已收到"}"#,
                    )
                },
                UPLOAD_TIMEOUTS,
            );
            assert!(!result.ok);
            assert_eq!(result.code.as_deref(), Some("uncertain"), "{status}: {result:?}");
            assert_eq!(result.uncertain, Some(true), "{status}");
            let message = result.message.unwrap();
            assert!(message.contains("相册"), "{message}");
            assert!(!message.contains("secret-body-marker"), "错误消息不能回显原始响应正文");
            assert!(!message.contains("远端已收到"));
            assert_eq!(requests.len(), 1);
        }
        // 非 2xx 响应正文超过 64 KiB 时只按上限读取，不把超限内容当作后处理阶段信号
        let oversized = format!(
            r#"{{"success":false,"stage":"finalization","pad":"{}"}}"#,
            "x".repeat(MAX_RESPONSE_BYTES)
        );
        assert!(oversized.len() > MAX_RESPONSE_BYTES);
        let body = oversized.clone();
        let (result, requests, _tmp) = run_upload_case(
            move |_request| json_response(500, &body),
            UPLOAD_TIMEOUTS,
        );
        assert!(!result.ok);
        assert_eq!(result.code.as_deref(), Some("invalid_response"), "{result:?}");
        assert_eq!(result.uncertain, None);
        assert_eq!(requests.len(), 1);
        // 普通非 2xx 响应仍按状态码分类，不受正文内容影响
        let (result, _requests, _tmp) = run_upload_case(
            |_request| json_response(503, r#"{"success":false,"stage":"upload"}"#),
            UPLOAD_TIMEOUTS,
        );
        assert_eq!(result.code.as_deref(), Some("invalid_response"), "{result:?}");
        assert_eq!(result.uncertain, None);
        let (result, _requests, _tmp) = run_upload_case(
            |_request| json_response(400, r#"{"success":false,"stage":"upload"}"#),
            UPLOAD_TIMEOUTS,
        );
        assert_eq!(result.code.as_deref(), Some("client_error"), "{result:?}");
        assert_eq!(result.uncertain, None);
    }

    #[test]
    fn upload_handles_status_codes_and_redirects_without_following() {
        // 401 / 403 鉴权失败，响应正文里的敏感信息绝不能进入错误消息
        for status in [401u16, 403u16] {
            let (result, requests, _tmp) = run_upload_case(
                move |_request| {
                    json_response(
                        status,
                        r#"{"success":false,"message":"secret-token-abc123 C:\\Users\\private\\a.png"}"#,
                    )
                },
                UPLOAD_TIMEOUTS,
            );
            assert!(!result.ok);
            assert_eq!(result.code.as_deref(), Some("auth_required"), "{result:?}");
            assert_eq!(result.uncertain, None);
            let message = result.message.unwrap();
            assert!(message.contains("身份验证"));
            assert!(!message.contains("secret-token"));
            assert!(!message.contains("private"));
            assert_eq!(requests.len(), 1);
        }
        // 400 / 404 客户端错误
        for status in [400u16, 404u16] {
            let (result, _requests, _tmp) = run_upload_case(
                move |_request| json_response(status, r#"{"success":false}"#),
                UPLOAD_TIMEOUTS,
            );
            assert!(!result.ok);
            assert_eq!(result.code.as_deref(), Some("client_error"), "{result:?}");
            assert!(result.message.unwrap().contains(&format!("HTTP {status}")));
        }
        // 500 服务端错误
        let (result, _requests, _tmp) = run_upload_case(
            |_request| json_response(500, r#"{"success":false,"message":"C:\\secret\\path"}"#),
            UPLOAD_TIMEOUTS,
        );
        assert!(!result.ok);
        assert_eq!(result.code.as_deref(), Some("invalid_response"), "{result:?}");
        let message = result.message.unwrap();
        assert!(message.contains("HTTP 500"));
        assert!(!message.contains("secret"));

        // 302 跳转：拒绝且绝不发第二跳
        let trap_hits = Arc::new(AtomicU64::new(0));
        let hits_in_handler = trap_hits.clone();
        let (result, requests, _tmp) = run_upload_case(
            move |request| {
                if request.path == "/redirect-trap" {
                    hits_in_handler.fetch_add(1, Ordering::SeqCst);
                }
                http_response(
                    302,
                    "Found",
                    None,
                    "Location: http://127.0.0.1:48731/redirect-trap\r\n",
                    b"",
                )
            },
            UPLOAD_TIMEOUTS,
        );
        assert!(!result.ok);
        assert_eq!(result.code.as_deref(), Some("invalid_response"), "{result:?}");
        assert_eq!(requests.len(), 1);
        assert_eq!(requests[0].path, "/upload");
        assert_eq!(trap_hits.load(Ordering::SeqCst), 0);
    }

    #[test]
    fn upload_rejects_oversized_and_malformed_responses() {
        // 超过 64 KiB 的普通响应
        let big_body = format!(r#"{{"success":true,"result":["https://cdn.example.com/a.png"],"pad":"{}"}}"#, "x".repeat(MAX_RESPONSE_BYTES));
        assert!(big_body.len() > MAX_RESPONSE_BYTES);
        let (result, _requests, _tmp) = run_upload_case(
            move |_request| json_response(200, &big_body),
            UPLOAD_TIMEOUTS,
        );
        assert!(!result.ok);
        assert_eq!(result.code.as_deref(), Some("invalid_response"), "{result:?}");

        // 恰好 65,537 字节
        let exact_over = "x".repeat(MAX_RESPONSE_BYTES + 1);
        let (result, _requests, _tmp) = run_upload_case(
            move |_request| json_response(200, &exact_over),
            UPLOAD_TIMEOUTS,
        );
        assert!(!result.ok);
        assert_eq!(result.code.as_deref(), Some("invalid_response"), "{result:?}");

        // 分块传输的超大响应同样按解码后大小拒绝
        let (result, _requests, _tmp) = run_upload_case(
            |_request| {
                let part = vec![b'x'; 40 * 1024];
                chunked_response(&[&part, &part])
            },
            UPLOAD_TIMEOUTS,
        );
        assert!(!result.ok);
        assert_eq!(result.code.as_deref(), Some("invalid_response"), "{result:?}");

        // 畸形 JSON
        let (result, _requests, _tmp) = run_upload_case(
            |_request| json_response(200, "not json"),
            UPLOAD_TIMEOUTS,
        );
        assert!(!result.ok);
        assert_eq!(result.code.as_deref(), Some("invalid_response"), "{result:?}");

        // 响应正文为空
        let (result, _requests, _tmp) = run_upload_case(
            |_request| json_response(200, ""),
            UPLOAD_TIMEOUTS,
        );
        assert!(!result.ok);
        assert_eq!(result.code.as_deref(), Some("invalid_response"), "{result:?}");
    }

    #[test]
    fn upload_times_out_with_uncertain_result_and_cleans_up() {
        let (result, requests, _tmp) = run_upload_case(
            |_request| {
                thread::sleep(Duration::from_millis(900));
                json_response(200, r#"{"success":true,"result":["https://cdn.example.com/a.png"]}"#)
            },
            fast_timeouts(),
        );
        assert!(!result.ok);
        assert_eq!(result.code.as_deref(), Some("timeout"), "{result:?}");
        assert_eq!(result.uncertain, Some(true));
        let message = result.message.unwrap();
        assert!(message.contains("可能已经收到"));
        assert!(!message.contains("cache"));
        assert_eq!(requests.len(), 1);
    }

    #[test]
    fn upload_reports_connection_refused() {
        let tmp = TempDir::new("upload-refused");
        let cache_base = tmp.path().join("cache");
        let port = {
            let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
            listener.local_addr().unwrap().port()
        };
        let state = UploadTicketState::default();
        let ticket = issue_and_consume(&state, "main", sample_png(), port);
        let result = upload_image_blocking(
            Some(cache_base.clone()),
            ticket,
            port,
            RequestTimeouts {
                connect: Duration::from_millis(400),
                total: Duration::from_millis(800),
            },
        );
        assert!(!result.ok);
        assert_eq!(result.code.as_deref(), Some("connection_refused"), "{result:?}");
        assert_eq!(result.uncertain, None);
        assert!(!result.message.unwrap().contains("cache"));
        let staging = cache_base.join(STAGING_DIR_NAME);
        assert_eq!(fs::read_dir(&staging).unwrap().count(), 0);

        // 无法确定缓存目录时返回 io_error，且不泄漏路径信息
        let state = UploadTicketState::default();
        let ticket = issue_and_consume(&state, "main", sample_png(), port);
        let result = upload_image_blocking(None, ticket, port, UPLOAD_TIMEOUTS);
        assert!(!result.ok);
        assert_eq!(result.code.as_deref(), Some("io_error"), "{result:?}");
        assert!(!result.message.unwrap().contains("cache"));
    }

    #[test]
    fn upload_result_never_leaks_sensitive_message_fields() {
        let result = parse_upload_response(
            br#"{"success":true,"result":["https://cdn.example.com/a.png?token=supersecret"]}"#,
        );
        assert!(result.ok);
        assert_eq!(
            result.url.as_deref(),
            Some("https://cdn.example.com/a.png?token=supersecret")
        );
        assert!(result.message.is_none());
        let failed = parse_upload_response(
            br#"{"success":false,"message":"failed at C:\\Users\\me\\secret.png?token=abc","code":"ERR_SECRET"}"#,
        );
        assert!(!failed.ok);
        let message = failed.message.unwrap();
        assert!(!message.contains("secret"));
        assert!(!message.contains("token"));
        assert!(!message.contains("Users"));
    }

    // ---------- 单元测试：测试连接（只发心跳） ----------

    #[test]
    fn probe_accepts_alive_heartbeat_and_never_touches_upload() {
        let server = MockServer::start(|request| {
            assert_eq!(request.path, "/heartbeat");
            json_response(200, r#"{"success":true,"result":"alive"}"#)
        });
        let result = probe_image_upload_service(server.port, PROBE_TIMEOUTS);
        assert!(result.ok, "{result:?}");
        assert_eq!(result.code, "alive");
        assert!(result.message.contains("本机图床服务有响应"));
        assert!(result.message.contains("尚未验证图床配置与上传权限"));
        let requests = server.requests();
        assert_eq!(requests.len(), 1);
        assert_eq!(requests[0].method, "POST");
        assert_eq!(requests[0].path, "/heartbeat");
        assert!(requests.iter().all(|request| request.path != "/upload"));
    }

    #[test]
    fn probe_rejects_incompatible_and_failed_heartbeat_responses() {
        let cases: Vec<(&str, Vec<u8>)> = vec![
            ("wrong result", json_response(200, r#"{"success":true,"result":"pong"}"#)),
            ("not alive type", json_response(200, r#"{"success":true,"result":["alive"]}"#)),
            ("success string", json_response(200, r#"{"success":"true","result":"alive"}"#)),
            ("success false", json_response(200, r#"{"success":false,"result":"alive"}"#)),
            ("missing success", json_response(200, r#"{"result":"alive"}"#)),
            ("invalid json", json_response(200, "alive")),
            ("empty body", json_response(200, "")),
            ("404", json_response(404, r#"{"success":true,"result":"alive"}"#)),
            ("500", json_response(500, r#"{"success":true,"result":"alive"}"#)),
            ("401", json_response(401, r#"{"success":true,"result":"alive"}"#)),
            ("oversized", json_response(200, &format!(r#"{{"success":true,"result":"alive","pad":"{}"}}"#, "x".repeat(MAX_RESPONSE_BYTES)))),
            (
                "redirect",
                http_response(
                    302,
                    "Found",
                    None,
                    "Location: http://127.0.0.1:48731/redirect-trap\r\n",
                    b"",
                ),
            ),
        ];
        for (label, response) in cases {
            let server = MockServer::start(move |_request| response.clone());
            let result = probe_image_upload_service(server.port, PROBE_TIMEOUTS);
            assert!(!result.ok, "{label}: {result:?}");
            assert_eq!(result.code, "incompatible", "{label}: {result:?}");
            assert!(!result.message.is_empty());
            let requests = server.requests();
            assert_eq!(requests.len(), 1, "{label}");
            assert_eq!(requests[0].path, "/heartbeat", "{label}");
            assert!(requests.iter().all(|request| request.path != "/upload"), "{label}");
        }
    }

    #[test]
    fn probe_reports_invalid_port_timeout_and_connection_refused() {
        for port in [0u16, 1, 80, 1023] {
            let result = probe_image_upload_service(port, PROBE_TIMEOUTS);
            assert!(!result.ok);
            assert_eq!(result.code, "invalid_port", "{port}: {result:?}");
        }
        // 超时
        let server = MockServer::start(|_request| {
            thread::sleep(Duration::from_millis(900));
            json_response(200, r#"{"success":true,"result":"alive"}"#)
        });
        let result = probe_image_upload_service(server.port, fast_timeouts());
        assert!(!result.ok);
        assert_eq!(result.code, "timeout", "{result:?}");
        assert!(server.requests().iter().all(|request| request.path == "/heartbeat"));
        // 端口彻底未监听
        let port = {
            let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
            listener.local_addr().unwrap().port()
        };
        let result = probe_image_upload_service(
            port,
            RequestTimeouts {
                connect: Duration::from_millis(400),
                total: Duration::from_millis(800),
            },
        );
        assert!(!result.ok);
        assert_eq!(result.code, "connection_refused", "{result:?}");
    }

    // ---------- 单元测试：URL 安全校验 ----------

    #[test]
    fn image_url_accepts_public_http_and_https_and_preserves_query() {
        let urls = [
            "https://cdn.example.com/images/2026/photo.png",
            "http://img.example.org/a.jpg",
            "HTTPS://CDN.EXAMPLE.COM/Photo.PNG",
            "https://cdn.example.com:8443/a.png",
            "https://cdn.example.com/upload/red.png?x-oss-process=image/resize,w_100&token=abc==&sig=a+b%2Fc#section",
            "https://cdn.example.com/%E5%9B%BE%E7%89%87/%E7%BA%A2.png?name=%E5%80%BC",
            "https://cdn.example.com/图片/红.png?name=值",
            "https://8.8.8.8/a.png",
            "http://1.1.1.1/a.png",
            "https://[2606:4700:4700::1111]/a.png",
            "https://cdn.example.com/a(1).png",
            "https://cdn.example.com/a.png?redirect=https%3A%2F%2Fexample.com",
        ];
        for url in urls {
            assert_eq!(validate_image_url(url).as_deref(), Ok(url), "{url}");
        }
        // 查询串、签名中的特殊字符必须原样保留，不能重新排序或重复编码
        let signed = "https://cdn.example.com/a.png?Policy=eyJ0eXBlIjoxfQ%3D%3D&Signature=ab+c%2Fd%3D&Expires=1767225600";
        assert_eq!(validate_image_url(signed).unwrap(), signed);
    }

    #[test]
    fn image_url_rejects_unsafe_schemes_and_credentials() {
        let invalid = [
            "",
            "javascript:alert(1)",
            "file:///etc/passwd",
            "data:image/png;base64,AAAA",
            "blob:https://example.com/uuid",
            "ftp://cdn.example.com/a.png",
            "https:cdn.example.com/a.png",
            "//cdn.example.com/a.png",
            "/a.png",
            "a.png",
            "https://user:pass@cdn.example.com/a.png",
            "https://user@cdn.example.com/a.png",
            "https://@cdn.example.com/a.png",
            "https://cdn.example.com@evil.example/a.png",
            "https://cdn.example.com/a\\b.png",
            "https:\\\\cdn.example.com\\a.png",
            "https://cdn.example.com/a b.png",
            "https://cdn.example.com/a\nb.png",
            "https://cdn.example.com/a\tb.png",
            "https://cdn.example.com/a\u{0000}b.png",
            "https://cdn.example.com/a\u{0007}b.png",
            "https://cdn.example.com/a\u{007f}b.png",
            "https://cdn.example.com/a\u{0085}b.png",
            "https://cdn.example.com/a\u{3000}b.png",
            "https://cdn.example.com/a\"b.png",
            "http://asset.localhost/a.png",
            "http://tauri.localhost/a.png",
            "http://localhost/a.png",
            "http://LOCALHOST/a.png",
            "http://localhost./a.png",
            "http://sub.localhost/a.png",
            "http://localhost.localdomain/a.png",
            "http://../a.png",
            "http:///a.png",
        ];
        for url in invalid {
            assert!(validate_image_url(url).is_err(), "{url:?}");
        }
        let too_long = format!("https://cdn.example.com/{}", "a".repeat(4096));
        assert!(too_long.len() > 4096);
        assert!(validate_image_url(&too_long).is_err());
        // 恰好 4096 字节允许
        let exact = format!("https://cdn.example.com/{}", "a".repeat(4096 - "https://cdn.example.com/".len()));
        assert_eq!(exact.len(), 4096);
        assert_eq!(validate_image_url(&exact).unwrap(), exact);
    }

    #[test]
    fn image_url_rejects_non_public_ip_addresses() {
        let invalid = [
            "http://127.0.0.1/a.png",
            "http://127.0.0.1:8080/a.png",
            "http://127.0.0.2/a.png",
            "http://127.255.255.254/a.png",
            "http://127.1/a.png",
            "http://2130706433/a.png",
            "http://0x7f000001/a.png",
            "http://[::1]/a.png",
            "http://[0:0:0:0:0:0:0:1]/a.png",
            "http://10.0.0.1/a.png",
            "http://10.255.255.255/a.png",
            "http://172.16.0.1/a.png",
            "http://172.31.255.255/a.png",
            "http://192.168.1.1/a.png",
            "http://100.64.0.1/a.png",
            "http://169.254.1.1/a.png",
            "http://[fe80::1]/a.png",
            "http://[fc00::1]/a.png",
            "http://[fd12:3456::1]/a.png",
            "http://0.0.0.0/a.png",
            "http://0.1.2.3/a.png",
            "http://[::]/a.png",
            "http://255.255.255.255/a.png",
            "http://224.0.0.1/a.png",
            "http://239.1.2.3/a.png",
            "http://[ff02::1]/a.png",
            "http://[::ffff:127.0.0.1]/a.png",
            "http://[::ffff:10.0.0.1]/a.png",
            "http://[::ffff:8.8.8.8]/a.png",
            "http://[2001:db8::1]/a.png",
            "http://[2002:7f00:1::]/a.png",
            "http://[::127.0.0.1]/a.png",
            "http://192.0.2.1/a.png",
            "http://198.51.100.1/a.png",
            "http://203.0.113.1/a.png",
            "http://198.18.0.1/a.png",
            "http://192.0.0.1/a.png",
            "http://192.88.99.1/a.png",
        ];
        for url in invalid {
            assert!(validate_image_url(url).is_err(), "{url:?}");
        }
        // 边界上的公网私网分界地址允许
        for url in [
            "http://172.15.255.255/a.png",
            "http://172.32.0.1/a.png",
            "http://100.63.255.255/a.png",
            "http://100.128.0.1/a.png",
        ] {
            assert_eq!(validate_image_url(url).as_deref(), Ok(url), "{url:?}");
        }
    }

    #[cfg(not(feature = "e2e-loopback-image-url"))]
    #[test]
    fn e2e_loopback_prefix_is_rejected_in_default_build() {
        assert!(validate_image_url("http://127.0.0.1:48731/red.png").is_err());
        assert!(validate_image_url("http://127.0.0.1:48731/red.png?v=1").is_err());
        assert!(parse_upload_response(
            br#"{"success":true,"result":["http://127.0.0.1:48731/red.png"]}"#
        )
        .url
        .is_none());
    }

    #[cfg(feature = "e2e-loopback-image-url")]
    #[test]
    fn e2e_loopback_prefix_is_allowed_only_when_feature_is_enabled() {
        for url in [
            "http://127.0.0.1:48731/red.png",
            "http://127.0.0.1:48731/red.png?v=1&token=abc",
        ] {
            assert_eq!(validate_image_url(url).as_deref(), Ok(url), "{url}");
        }
        for url in [
            "http://127.0.0.1:48732/red.png",
            "https://127.0.0.1:48731/red.png",
            "http://127.0.0.1:48731.evil.com/red.png",
            "http://127.0.0.1:48731@evil.com/red.png",
            "http://127.0.0.2:48731/red.png",
            "http://[::1]:48731/red.png",
        ] {
            assert!(validate_image_url(url).is_err(), "{url}");
        }
    }

    // ---------- 单元测试：本地图片副本核对 ----------

    fn save_plain(doc: &Path, file_name: &str, bytes: Vec<u8>) -> SavedAssetForUpload {
        let state = UploadTicketState::default();
        save_asset_for_upload_core(
            &doc.to_string_lossy(),
            file_name,
            bytes,
            None,
            None,
            Some(false),
            true,
            36677,
            "main",
            &state,
            1_000,
        )
        .unwrap()
    }

    #[test]
    fn verified_local_asset_reads_once_and_matches_hash() {
        let tmp = TempDir::new("verify-ok");
        let doc = tmp.path().join("文稿.md");
        fs::write(&doc, "正文").unwrap();
        let png = sample_png();
        let saved = save_plain(&doc, "图.png", png.clone());
        let doc_str = doc.to_string_lossy().into_owned();
        let asset = read_verified_local_asset_sync(
            &doc_str,
            &saved.rel_path,
            &saved.sha1,
            saved.size,
            None,
            None,
        );
        assert!(asset.matched, "{asset:?}");
        assert_eq!(asset.mime.as_deref(), Some("image/png"));
        assert!(asset.reason.is_none());
        assert_eq!(decode_base64(asset.base64.as_deref().unwrap()), png);

        // 共用目录模式
        let state = UploadTicketState::default();
        let shared = save_asset_for_upload_core(
            &doc_str,
            "g.webp",
            sample_webp(),
            Some("shared"),
            Some("共用 图库"),
            Some(false),
            true,
            36677,
            "main",
            &state,
            1_000,
        )
        .unwrap();
        assert!(shared.rel_path.starts_with("共用 图库/"));
        let asset = read_verified_local_asset_sync(
            &doc_str,
            &shared.rel_path,
            &shared.sha1,
            shared.size,
            Some("shared"),
            Some("共用 图库"),
        );
        assert!(asset.matched, "{asset:?}");
        assert_eq!(asset.mime.as_deref(), Some("image/webp"));
        assert_eq!(decode_base64(asset.base64.as_deref().unwrap()), sample_webp());
        // 模式与目录不匹配时必须拒绝
        let wrong_mode = read_verified_local_asset_sync(
            &doc_str,
            &shared.rel_path,
            &shared.sha1,
            shared.size,
            None,
            None,
        );
        assert!(!wrong_mode.matched);
        assert_eq!(wrong_mode.reason.as_deref(), Some("invalid_path"));
    }

    #[test]
    fn verified_local_asset_reports_mismatch_for_same_size_rewrite() {
        let tmp = TempDir::new("verify-mismatch");
        let doc = tmp.path().join("文稿.md");
        let png = sample_png();
        let saved = save_plain(&doc, "图.png", png.clone());
        let doc_str = doc.to_string_lossy().into_owned();
        let full = tmp.path().join(&saved.rel_path);
        // 同大小、仍然带合法 PNG 文件头，但内容不同 -> 哈希不匹配
        let mut changed = png.clone();
        let last = changed.len() - 1;
        changed[last] ^= 0xff;
        assert_eq!(changed.len(), png.len());
        fs::write(&full, &changed).unwrap();
        let asset = read_verified_local_asset_sync(
            &doc_str,
            &saved.rel_path,
            &saved.sha1,
            saved.size,
            None,
            None,
        );
        assert!(!asset.matched);
        assert_eq!(asset.reason.as_deref(), Some("mismatch"));
        assert!(asset.mime.is_none() && asset.base64.is_none());

        // 同大小改写成纯文本同样按 mismatch 处理
        fs::write(&full, vec![b'x'; png.len()]).unwrap();
        let asset = read_verified_local_asset_sync(
            &doc_str,
            &saved.rel_path,
            &saved.sha1,
            saved.size,
            None,
            None,
        );
        assert!(!asset.matched);
        assert_eq!(asset.reason.as_deref(), Some("mismatch"));

        // 长度变化同样 mismatch
        fs::write(&full, &png[..png.len() - 1]).unwrap();
        let asset = read_verified_local_asset_sync(
            &doc_str,
            &saved.rel_path,
            &saved.sha1,
            saved.size,
            None,
            None,
        );
        assert!(!asset.matched);
        assert_eq!(asset.reason.as_deref(), Some("mismatch"));
    }

    #[test]
    fn verified_local_asset_rejects_traversal_and_outside_paths() {
        let tmp = TempDir::new("verify-traversal");
        let doc = tmp.path().join("文稿.md");
        let png = sample_png();
        let saved = save_plain(&doc, "图.png", png.clone());
        let doc_str = doc.to_string_lossy().into_owned();
        let sha = file_fingerprint(&png);
        let size = png.len() as u64;
        // 文档目录外放一份内容完全相同的图片，路径穿越尝试必须失败
        fs::write(tmp.path().join("secret.png"), &png).unwrap();
        let assets = tmp.path().join("文稿.assets");
        fs::create_dir_all(assets.join("sub")).unwrap();
        fs::write(assets.join("sub").join("nested.png"), &png).unwrap();
        fs::write(assets.join("secret.png"), &png).unwrap();
        let long_rel = format!("文稿.assets/{}", "a".repeat(4097));
        let invalid_paths = [
            "",
            "../secret.png",
            "文稿.assets/../secret.png",
            "文稿.assets/./secret.png",
            "文稿.assets/sub/nested.png",
            "文稿.assets/secret.png/",
            "文稿.assets//secret.png",
            "文稿.assets\\..\\secret.png",
            "文稿.assets\\secret.png",
            "/secret.png",
            "C:/secret.png",
            "文稿.assets/secret.png:stream",
            "other.assets/secret.png",
            "共用 图库/secret.png",
            "./secret.png",
            "文稿.assets/..",
            "文稿.assets/.",
            long_rel.as_str(),
        ];
        for rel in invalid_paths {
            let asset = read_verified_local_asset_sync(&doc_str, rel, &sha, size, None, None);
            assert!(!asset.matched, "{rel:?}");
            assert_eq!(asset.reason.as_deref(), Some("invalid_path"), "{rel:?}: {asset:?}");
        }
        // 合法文件仍能匹配，确认上面的失败是因为路径被拒绝
        let ok = read_verified_local_asset_sync(&doc_str, &saved.rel_path, &sha, size, None, None);
        assert!(ok.matched, "{ok:?}");
        // 文档路径本身非法
        for bad_doc in ["", "a\0.md", "/", "C:\\dir\\"] {
            let asset = read_verified_local_asset_sync(bad_doc, &saved.rel_path, &sha, size, None, None);
            assert!(!asset.matched);
            assert_eq!(asset.reason.as_deref(), Some("invalid_path"));
        }
        // 未知目录模式
        let unknown = read_verified_local_asset_sync(&doc_str, &saved.rel_path, &sha, size, Some("else"), None);
        assert!(!unknown.matched);
        assert_eq!(unknown.reason.as_deref(), Some("invalid_path"));

        let missing = read_verified_local_asset_sync(&doc_str, "文稿.assets/missing.png", &sha, size, None, None);
        assert!(!missing.matched);
        assert_eq!(missing.reason.as_deref(), Some("not_found"));
        let missing_dir = read_verified_local_asset_sync(
            &tmp.path().join("不存在.assets").join("不存在.md").to_string_lossy(),
            "不存在.assets/a.png",
            &sha,
            size,
            None,
            None,
        );
        assert!(!missing_dir.matched);
        assert_eq!(missing_dir.reason.as_deref(), Some("not_found"));
    }

    #[test]
    fn verified_local_asset_rejects_symlinks_and_junctions() {
        let tmp = TempDir::new("verify-link");
        let png = sample_png();
        let sha = file_fingerprint(&png);
        let size = png.len() as u64;

        // 图片目录是指向文档目录之外的符号链接 / 联接点
        let doc = tmp.path().join("链接文稿.md");
        fs::write(&doc, "正文").unwrap();
        let outside = tmp.path().join("outside");
        fs::create_dir_all(&outside).unwrap();
        fs::write(outside.join("a.png"), &png).unwrap();
        let linked_dir = tmp.path().join("链接文稿.assets");
        if make_dir_link(&linked_dir, &outside) {
            let asset = read_verified_local_asset_sync(
                &doc.to_string_lossy(),
                "链接文稿.assets/a.png",
                &sha,
                size,
                None,
                None,
            );
            assert!(!asset.matched, "{asset:?}");
            assert_eq!(asset.reason.as_deref(), Some("invalid_path"));
        }

        // 图片目录内的单个文件是指向外部文件的符号链接（Unix 总能创建；Windows 需要权限，能建则验）
        let doc2 = tmp.path().join("文件链接.md");
        fs::write(&doc2, "正文").unwrap();
        let assets2 = tmp.path().join("文件链接.assets");
        fs::create_dir(&assets2).unwrap();
        let outside_file = tmp.path().join("outside.png");
        fs::write(&outside_file, &png).unwrap();
        let link_file = assets2.join("linked.png");
        #[cfg(unix)]
        let linked_ok = std::os::unix::fs::symlink(&outside_file, &link_file).is_ok();
        #[cfg(windows)]
        let linked_ok = std::os::windows::fs::symlink_file(&outside_file, &link_file).is_ok();
        #[cfg(not(any(unix, windows)))]
        let linked_ok = false;
        if linked_ok {
            let asset = read_verified_local_asset_sync(
                &doc2.to_string_lossy(),
                "文件链接.assets/linked.png",
                &sha,
                size,
                None,
                None,
            );
            assert!(!asset.matched, "{asset:?}");
            assert_eq!(asset.reason.as_deref(), Some("invalid_path"));
        }
    }

    #[test]
    fn verified_local_asset_rejects_oversized_and_unsupported_files() {
        let tmp = TempDir::new("verify-limit");
        let doc = tmp.path().join("文稿.md");
        let png = sample_png();
        let saved = save_plain(&doc, "图.png", png.clone());
        let doc_str = doc.to_string_lossy().into_owned();
        let assets = tmp.path().join("文稿.assets");

        // 超过 10,000,000 字节的普通文件：只读元数据即拒绝，不把整文件读进内存
        let big = assets.join("big.png");
        fs::File::create(&big).unwrap().set_len(MAX_VERIFIED_ASSET_BYTES + 1).unwrap();
        let asset = read_verified_local_asset_sync(
            &doc_str,
            "文稿.assets/big.png",
            &saved.sha1,
            MAX_VERIFIED_ASSET_BYTES + 1,
            None,
            None,
        );
        assert!(!asset.matched);
        assert_eq!(asset.reason.as_deref(), Some("too_large"));

        // 大小和 SHA-1 都对得上，但不是支持的图片格式
        let svg = b"<svg xmlns=\"http://www.w3.org/2000/svg\"></svg>".to_vec();
        fs::write(assets.join("raw.svg"), &svg).unwrap();
        let asset = read_verified_local_asset_sync(
            &doc_str,
            "文稿.assets/raw.svg",
            &file_fingerprint(&svg),
            svg.len() as u64,
            None,
            None,
        );
        assert!(!asset.matched);
        assert_eq!(asset.reason.as_deref(), Some("unsupported_format"));

        // 大小不对（哈希正确）同样 mismatch
        let asset = read_verified_local_asset_sync(
            &doc_str,
            &saved.rel_path,
            &saved.sha1,
            saved.size - 1,
            None,
            None,
        );
        assert!(!asset.matched);
        assert_eq!(asset.reason.as_deref(), Some("mismatch"));
    }

    #[test]
    fn verified_local_asset_requires_absolute_doc_path_and_rejects_linked_ancestors() {
        let tmp = TempDir::new("verify-abs-chain");
        let doc = tmp.path().join("文稿.md");
        fs::write(&doc, "正文").unwrap();
        let png = sample_png();
        let saved = save_plain(&doc, "图.png", png.clone());
        let sha = saved.sha1.clone();
        let size = saved.size;

        // 相对文档路径一律拒绝
        for relative in ["文稿.md", "sub/文稿.md", "./文稿.md"] {
            let asset = read_verified_local_asset_sync(relative, &saved.rel_path, &sha, size, None, None);
            assert!(!asset.matched, "{relative}");
            assert_eq!(asset.reason.as_deref(), Some("invalid_path"), "{relative}");
        }
        // 带上级引用的绝对文档路径拒绝
        let dotted = tmp.path().join("sub").join("..").join("文稿.md");
        let asset = read_verified_local_asset_sync(&dotted.to_string_lossy(), &saved.rel_path, &sha, size, None, None);
        assert!(!asset.matched);
        assert_eq!(asset.reason.as_deref(), Some("invalid_path"));

        // 文档父目录的任一上级是符号链接 / 联接点时拒绝
        let real_docs = tmp.path().join("real-docs");
        fs::create_dir_all(&real_docs).unwrap();
        let real_doc = real_docs.join("链接文稿.md");
        fs::write(&real_doc, "正文").unwrap();
        let real_asset = save_plain(&real_doc, "图.png", png.clone());
        let linked_docs = tmp.path().join("linked-docs");
        if make_dir_link(&linked_docs, &real_docs) {
            let linked_doc = linked_docs.join("链接文稿.md");
            let asset = read_verified_local_asset_sync(
                &linked_doc.to_string_lossy(),
                &real_asset.rel_path,
                &real_asset.sha1,
                real_asset.size,
                None,
                None,
            );
            assert!(!asset.matched, "{asset:?}");
            assert_eq!(asset.reason.as_deref(), Some("invalid_path"));
        }
        // 真实物理路径仍可正常核验
        let ok = read_verified_local_asset_sync(
            &real_doc.to_string_lossy(),
            &real_asset.rel_path,
            &real_asset.sha1,
            real_asset.size,
            None,
            None,
        );
        assert!(ok.matched, "{ok:?}");
    }

    #[cfg(windows)]
    #[test]
    fn verified_local_asset_accepts_uppercase_relative_path_on_windows() {
        let tmp = TempDir::new("verify-case");
        let doc = tmp.path().join("文稿.md");
        fs::write(&doc, "正文").unwrap();
        let png = sample_png();
        let saved = save_plain(&doc, "图.png", png.clone());
        let upper_rel = saved.rel_path.to_uppercase();
        assert_ne!(upper_rel, saved.rel_path);
        let asset = read_verified_local_asset_sync(
            &doc.to_string_lossy(),
            &upper_rel,
            &saved.sha1,
            saved.size,
            None,
            None,
        );
        assert!(asset.matched, "{upper_rel}: {asset:?}");
        assert_eq!(asset.mime.as_deref(), Some("image/png"));
        assert_eq!(decode_base64(asset.base64.as_deref().unwrap()), png);
    }

    // ---------- 单元测试：暂存目录与启动清理 ----------

    #[test]
    fn staging_dir_checks_links_files_and_unc() {
        let tmp = TempDir::new("staging-check");
        let cache = tmp.path().join("cache 目录");
        let staging = prepare_staging_dir(&cache).unwrap();
        assert_eq!(staging, cache.join(STAGING_DIR_NAME));
        assert!(staging.is_dir());
        // 重复调用幂等
        assert_eq!(prepare_staging_dir(&cache).unwrap(), staging);

        // 某级路径是普通文件
        let file_component = tmp.path().join("不是目录");
        fs::write(&file_component, "x").unwrap();
        assert!(prepare_staging_dir(&file_component.join("cache")).is_err());

        // 祖先目录是链接 / 联接点
        let real = tmp.path().join("real");
        fs::create_dir(&real).unwrap();
        let linked = tmp.path().join("linked");
        if make_dir_link(&linked, &real) {
            assert!(prepare_staging_dir(&linked.join("cache")).is_err());
        }

        // upload-staging 本身是链接 / 联接点
        let cache2 = tmp.path().join("cache2");
        fs::create_dir(&cache2).unwrap();
        let outside = tmp.path().join("outside2");
        fs::create_dir(&outside).unwrap();
        if make_dir_link(&cache2.join(STAGING_DIR_NAME), &outside) {
            assert!(prepare_staging_dir(&cache2).is_err());
        }

        // 拒绝 UNC / 网络共享与相对路径
        assert!(prepare_staging_dir(Path::new("relative/cache")).is_err());
        #[cfg(windows)]
        {
            assert!(prepare_staging_dir(Path::new(r"\\server\share\cache")).is_err());
            // 本机系统盘通过 GetDriveTypeW 校验，UNC 路径不属于本机盘符
            assert!(windows_path_is_local_drive(Path::new(r"C:\")));
            assert!(!windows_path_is_local_drive(Path::new(r"\\server\share\cache")));
        }
    }

    #[test]
    fn startup_cleanup_removes_only_expired_staging_files() {
        let tmp = TempDir::new("cleanup");
        let cache = tmp.path().join("cache");
        let staging = prepare_staging_dir(&cache).unwrap();
        let png = sample_png();

        // 过期且命名符合规则的文件 -> 删除
        let stale_name = format!("{}.png", random_hex(16).unwrap());
        let stale_path = staging.join(&stale_name);
        fs::write(&stale_path, &png).unwrap();
        // 过期的孤儿锁文件（没有活跃上传占用）-> 一起删除
        let stale_lock_name = format!("{}.lock", random_hex(16).unwrap());
        let stale_lock_path = staging.join(&stale_lock_name);
        fs::write(&stale_lock_path, b"").unwrap();
        // 让新文件的修改时间明显晚于旧文件，避免同一毫秒让边界判断不稳定
        thread::sleep(Duration::from_millis(20));
        // 未过期的合法暂存文件 -> 保留
        let fresh_name = format!("{}.jpg", random_hex(16).unwrap());
        let fresh_path = staging.join(&fresh_name);
        fs::write(&fresh_path, &png).unwrap();
        // 未过期的孤儿锁文件 -> 保留
        let fresh_lock_name = format!("{}.lock", random_hex(16).unwrap());
        let fresh_lock_path = staging.join(&fresh_lock_name);
        fs::write(&fresh_lock_path, b"").unwrap();
        // 命名不符合规则的旧文件 -> 保留
        let foreign_name = "notes.png".to_owned();
        let foreign_path = staging.join(&foreign_name);
        fs::write(&foreign_path, &png).unwrap();
        // 子目录里的旧文件 -> 不递归，保留
        let nested_dir = staging.join("nested");
        fs::create_dir(&nested_dir).unwrap();
        let nested_name = format!("{}.webp", random_hex(16).unwrap());
        let nested_path = nested_dir.join(&nested_name);
        fs::write(&nested_path, &png).unwrap();

        // 把两个过期文件的修改时间固定到同一时刻，便于验证恰好到 1 小时的边界
        let stale_time = UNIX_EPOCH + Duration::from_secs(1_700_000_000);
        for path in [&stale_path, &stale_lock_path] {
            fs::File::options()
                .write(true)
                .open(path)
                .unwrap()
                .set_modified(stale_time)
                .unwrap();
        }
        let stale_ms = 1_700_000_000_000u64;
        // 刚好到 1 小时还不算超过，必须保留
        cleanup_stale_staging_files(&cache, stale_ms + STAGING_MAX_AGE_MS, STAGING_MAX_AGE_MS);
        assert!(stale_path.exists(), "未超过 1 小时不能删除");
        assert!(stale_lock_path.exists(), "未超过 1 小时的锁文件不能删除");
        // 超过 1 小时才删除
        cleanup_stale_staging_files(&cache, stale_ms + STAGING_MAX_AGE_MS + 1, STAGING_MAX_AGE_MS);
        assert!(!stale_path.exists());
        assert!(!stale_lock_path.exists());
        assert!(fresh_path.exists());
        assert!(fresh_lock_path.exists());
        assert!(foreign_path.exists());
        assert!(nested_path.exists());
        // 确认保留的只有符合预期的几项（外加 nested 目录）
        let remaining: Vec<String> = fs::read_dir(&staging)
            .unwrap()
            .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        assert!(remaining.contains(&fresh_name));
        assert!(remaining.contains(&fresh_lock_name));
        assert!(remaining.contains(&foreign_name));
        assert!(remaining.contains(&"nested".to_owned()));
        assert!(!remaining.contains(&stale_name));
        assert!(!remaining.contains(&stale_lock_name));
    }

    #[test]
    fn startup_cleanup_skips_linked_parent_directories() {
        let tmp = TempDir::new("cleanup-parent-link");
        // 真实的本机缓存结构：tmp/real-root/cache/upload-staging/<过期文件>
        let real_root = tmp.path().join("real-root");
        let real_cache = real_root.join("cache");
        let real_staging = prepare_staging_dir(&real_cache).unwrap();
        let stale_name = format!("{}.png", random_hex(16).unwrap());
        let stale_path = real_staging.join(&stale_name);
        fs::write(&stale_path, sample_png()).unwrap();

        // 上级目录是联接点 / 符号链接：linked-root -> real-root
        let linked_root = tmp.path().join("linked-root");
        if !make_dir_link(&linked_root, &real_root) {
            return;
        }
        let linked_cache = linked_root.join("cache");
        assert!(linked_cache.join(STAGING_DIR_NAME).join(&stale_name).exists());
        cleanup_stale_staging_files(&linked_cache, u64::MAX / 2, 0);
        assert!(stale_path.exists(), "上级目录是链接 / 联接点时目标文件必须毫发无损");

        // 直接指向真实本机缓存目录时，超过期限的孤儿文件才会被清理
        cleanup_stale_staging_files(&real_cache, u64::MAX / 2, 0);
        assert!(!stale_path.exists(), "正常本机缓存里的过期孤儿文件应被清理");
    }

    #[test]
    fn startup_cleanup_never_creates_missing_directories() {
        let tmp = TempDir::new("cleanup-missing");
        // 缓存根存在但没有 upload-staging：清理不能创建目录
        let cache = tmp.path().join("cache");
        fs::create_dir(&cache).unwrap();
        cleanup_stale_staging_files(&cache, u64::MAX / 2, 0);
        assert!(!cache.join(STAGING_DIR_NAME).exists(), "清理不能创建 upload-staging 目录");
        // 缓存根也不存在：同样不能创建任何目录
        let absent = tmp.path().join("absent").join("cache");
        cleanup_stale_staging_files(&absent, u64::MAX / 2, 0);
        assert!(!tmp.path().join("absent").exists());
        assert!(!absent.exists());
    }

    #[test]
    fn startup_cleanup_never_follows_links() {
        let tmp = TempDir::new("cleanup-links");
        let outside = tmp.path().join("outside");
        fs::create_dir_all(&outside).unwrap();
        let outside_file = outside.join(format!("{}.png", random_hex(16).unwrap()));
        fs::write(&outside_file, sample_png()).unwrap();

        // upload-staging 本身是连接点 / 符号链接：整段跳过，链接目标文件保持原样
        let cache = tmp.path().join("cache-linked-staging");
        fs::create_dir(&cache).unwrap();
        if make_dir_link(&cache.join(STAGING_DIR_NAME), &outside) {
            cleanup_stale_staging_files(&cache, u64::MAX / 2, 0);
            assert!(outside_file.exists(), "不能跟随 upload-staging 链接删除外部文件");
        }

        // 暂存目录里的文件链接：不跟随、不删除链接目标
        let cache2 = tmp.path().join("cache-file-link");
        let staging = prepare_staging_dir(&cache2).unwrap();
        let link_name = format!("{}.png", random_hex(16).unwrap());
        let link_path = staging.join(&link_name);
        #[cfg(unix)]
        {
            if std::os::unix::fs::symlink(&outside_file, &link_path).is_ok() {
                cleanup_stale_staging_files(&cache2, u64::MAX / 2, 0);
                assert!(outside_file.exists(), "不能跟随暂存目录内的文件符号链接删除外部文件");
                assert!(fs::symlink_metadata(&link_path).is_ok(), "链接本身也不应由清理逻辑处理");
            }
        }
        #[cfg(not(unix))]
        let _ = (&link_name, &link_path);
    }

    #[test]
    fn startup_cleanup_keeps_actively_locked_staging_upload() {
        let tmp = TempDir::new("cleanup-active");
        let cache = tmp.path().join("cache");
        let staging = prepare_staging_dir(&cache).unwrap();
        let staged = stage_upload_file(&staging, "png", &sample_png()).unwrap();
        let image_path = staged.path().to_path_buf();
        let file_name = image_path.file_name().unwrap().to_str().unwrap().to_owned();
        let stem = file_name.rsplit_once('.').unwrap().0.to_owned();
        let lock_path = staging.join(format!("{stem}.lock"));
        assert!(image_path.is_file() && lock_path.is_file(), "活跃上传应同时持有图片和伴生锁文件");

        // 即使把清理时钟推进到远超 1 小时之后，活跃暂存副本也不能被清理
        cleanup_stale_staging_files(&cache, u64::MAX / 2, STAGING_MAX_AGE_MS);
        assert!(image_path.exists(), "活跃上传的暂存图片必须保留");
        assert!(lock_path.exists(), "活跃上传的伴生锁文件必须保留");

        // 上传任务结束后（Drop）图片与锁文件一起删除
        drop(staged);
        assert!(!image_path.exists());
        assert!(!lock_path.exists());
        assert_eq!(fs::read_dir(&staging).unwrap().count(), 0);
    }

    #[test]
    fn staging_lock_file_is_held_exclusively_while_upload_is_active() {
        let tmp = TempDir::new("staging-lock");
        let cache = tmp.path().join("cache");
        let staging = prepare_staging_dir(&cache).unwrap();
        let staged = stage_upload_file(&staging, "jpg", &sample_jpeg()).unwrap();
        let file_name = staged.path().file_name().unwrap().to_str().unwrap().to_owned();
        let stem = file_name.rsplit_once('.').unwrap().0.to_owned();
        let lock_path = staging.join(format!("{stem}.lock"));
        // 另一个独立打开的文件句柄模拟清理方：尝试加锁应失败，说明锁被上传独占
        let other = open_regular_file_nofollow(&lock_path, true, true).unwrap();
        assert!(other.try_lock().is_err(), "活跃上传期间伴生锁必须已被独占");
        drop(other);
        // 图片文件本身写完即关闭句柄，其它程序可以正常打开读取
        assert_eq!(fs::read(staged.path()).unwrap(), sample_jpeg());
        drop(staged);
    }
}
