// 共享基础工具：时间、路径、目录定位与跨模块结构体

use serde::{Deserialize, Serialize};
use sha1::{Digest, Sha1};
use std::fs;
use std::io::{self, Read};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tauri::Manager;

pub const MD_EXTS: &[&str] = &["md", "markdown", "mdown", "txt"];
pub const IMG_EXTS: &[&str] = &["png", "jpg", "jpeg", "gif", "webp", "svg", "bmp", "ico", "avif"];
pub const HIST_KEEP: usize = 100;
pub const HIST_MAX_AGE_MS: u64 = 90 * 24 * 3600 * 1000;
/// 单个自定义 CSS 主题的体积上限（512 KB），防止误导入巨型文件拖垮渲染
pub const THEME_CSS_MAX_BYTES: u64 = 512 * 1024;

pub const LARGE_FILE_BYTES: u64 = 2_000_000;
pub const MAX_FILE_BYTES: u64 = 10_000_000;

#[cfg(windows)]
#[repr(C)]
struct ByHandleFileInformation {
    file_attributes: u32,
    creation_time: [u32; 2],
    last_access_time: [u32; 2],
    last_write_time: [u32; 2],
    volume_serial_number: u32,
    file_size_high: u32,
    file_size_low: u32,
    number_of_links: u32,
    file_index_high: u32,
    file_index_low: u32,
}

#[cfg(windows)]
#[link(name = "kernel32")]
unsafe extern "system" {
    fn GetFileInformationByHandle(file: *mut std::ffi::c_void, info: *mut ByHandleFileInformation) -> i32;
}

/// 文件和目录共用卷序列号与文件索引，重命名不改变这两个值。
#[cfg(windows)]
pub(crate) fn windows_file_identity(file: &fs::File) -> Option<(u32, u64)> {
    use std::os::windows::io::AsRawHandle;
    let mut info = std::mem::MaybeUninit::<ByHandleFileInformation>::zeroed();
    let ok = unsafe { GetFileInformationByHandle(file.as_raw_handle(), info.as_mut_ptr()) };
    if ok == 0 {
        return None;
    }
    let info = unsafe { info.assume_init() };
    let index = ((info.file_index_high as u64) << 32) | info.file_index_low as u64;
    Some((info.volume_serial_number, index))
}

#[derive(Debug)]
pub enum ReadLimitError {
    Io(io::Error),
    TooLarge(u64),
    Grew,
    LargeFile,
}

impl From<io::Error> for ReadLimitError {
    fn from(e: io::Error) -> Self { Self::Io(e) }
}

impl ReadLimitError {
    pub fn missing(&self) -> bool {
        matches!(self, Self::Io(e) if e.kind() == io::ErrorKind::NotFound)
    }

    pub fn message(self, context: &str) -> String {
        match self {
            Self::Io(e) => format!("{context}: {e}"),
            Self::TooLarge(size) => format!("[TOO_LARGE] 文件大小 {size} 字节，超过 10 MB 安全上限，请先拆分后再编辑。"),
            Self::Grew => "[TOO_LARGE] 读取时文件已超过 10 MB，未打开".into(),
            Self::LargeFile => "[LARGE_FILE] 文件较大，请手动打开".into(),
        }
    }
}

#[cfg(test)]
thread_local! {
    pub(crate) static GROW_AFTER_STAT: std::cell::Cell<Option<(PathBuf, u64)>> = const { std::cell::Cell::new(None) };
}

#[cfg(test)]
pub(crate) fn grow_after_stat() -> io::Result<()> {
    if let Some((path, size)) = GROW_AFTER_STAT.take() {
        fs::File::options().write(true).open(path)?.set_len(size)?;
    }
    Ok(())
}

fn read_handle_for(file: &mut fs::File, limit: u64, small_only: bool) -> Result<Vec<u8>, ReadLimitError> {
    let meta = file.metadata()?;
    if !meta.is_file() { return Err(io::Error::other("只能读取普通文件").into()); }
    if meta.len() > limit { return Err(ReadLimitError::TooLarge(meta.len())); }
    if small_only && meta.len() >= LARGE_FILE_BYTES { return Err(ReadLimitError::LargeFile); }
    #[cfg(test)]
    grow_after_stat()?;
    let budget = if small_only { limit.min(LARGE_FILE_BYTES - 1) } else { limit };
    let mut buf = Vec::with_capacity(meta.len() as usize);
    Read::take(&mut *file, budget + 1).read_to_end(&mut buf)?;
    if buf.len() as u64 > budget {
        return Err(if budget < limit { ReadLimitError::LargeFile } else { ReadLimitError::Grew });
    }
    Ok(buf)
}

pub fn read_handle_limited(file: &mut fs::File, limit: u64) -> Result<Vec<u8>, ReadLimitError> {
    read_handle_for(file, limit, false)
}

pub fn open_for_read(path: &Path) -> io::Result<fs::File> {
    let mut options = fs::File::options();
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NONBLOCK);
    }
    options.read(true).open(path)
}

pub fn read_path_limited(path: &Path, limit: u64) -> Result<Vec<u8>, ReadLimitError> {
    read_handle_limited(&mut open_for_read(path)?, limit)
}

pub fn read_small_file(path: &Path) -> Result<Vec<u8>, ReadLimitError> {
    read_handle_for(&mut open_for_read(path)?, MAX_FILE_BYTES, true)
}

pub fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

// 正文、原版备份和正文快照共用截止时间，避免一次保存连续等好几个 5 秒。
pub fn lock_deadline() -> Instant {
    Instant::now() + Duration::from_secs(5)
}

pub fn wait_for_lock<T>(
    deadline: Instant,
    busy: &str,
    mut attempt: impl FnMut() -> Result<Option<T>, String>,
) -> Result<T, String> {
    loop {
        if let Some(guard) = attempt()? {
            return Ok(guard);
        }
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return Err(format!("{busy}，请稍后重试"));
        }
        std::thread::sleep(remaining.min(Duration::from_millis(20)));
    }
}

pub fn lock_file_until(path: &Path, deadline: Instant, name: &str) -> Result<fs::File, String> {
    let file = fs::File::options().create(true).truncate(false).read(true).write(true)
        .open(path).map_err(|e| format!("打开{name}锁文件失败: {e}"))?;
    wait_for_lock(deadline, &format!("{name}正被另一写入占用"), || match file.try_lock() {
        Ok(()) => Ok(Some(())),
        Err(fs::TryLockError::WouldBlock) => Ok(None),
        Err(fs::TryLockError::Error(e)) => Err(format!("锁定{name}失败: {e}")),
    })?;
    Ok(file)
}

pub fn has_ext(p: &Path, exts: &[&str]) -> bool {
    p.extension()
        .and_then(|e| e.to_str())
        .map(|e| exts.contains(&e.to_lowercase().as_str()))
        .unwrap_or(false)
}

// 在任意测试宿主上也能模拟区分大小写的文档卷，不影响其他测试线程。
#[cfg(test)]
thread_local! {
    pub(crate) static CASE_SENSITIVE_VOLUME: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

// 只有卷明确不区分大小写时才折叠路径。其余 Unix 没有通用的查询接口。
pub(crate) fn ignores_case(_path: &str) -> bool {
    #[cfg(test)]
    if CASE_SENSITIVE_VOLUME.get() { return false; }
    #[cfg(target_os = "macos")]
    {
        use std::os::unix::ffi::OsStrExt;
        let parent = Path::new(_path).parent().filter(|p| !p.as_os_str().is_empty()).unwrap_or(Path::new("."));
        let Ok(dir) = std::ffi::CString::new(parent.as_os_str().as_bytes()) else { return false };
        // 查询失败返回 -1，保留原大小写。
        unsafe { libc::pathconf(dir.as_ptr(), libc::_PC_CASE_SENSITIVE) == 0 }
    }
    #[cfg(not(target_os = "macos"))]
    cfg!(windows)
}

pub fn path_sha1(s: &str) -> String {
    if ignores_case(s) {
        file_fingerprint(s.to_lowercase().as_bytes())
    } else {
        file_fingerprint(s.as_bytes())
    }
}

/// 把 SHA-1 摘要原始字节转成 40 位小写十六进制，供整段计算和分块流式计算共用。
pub fn sha1_hex(digest: impl AsRef<[u8]>) -> String {
    use std::fmt::Write as _;
    let bytes = digest.as_ref();
    let mut out = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        let _ = write!(out, "{byte:02x}");
    }
    out
}

pub fn file_fingerprint(bytes: &[u8]) -> String {
    sha1_hex(Sha1::digest(bytes))
}

/// 目录列表与目录树都不展示的隐藏项或体积很大的依赖目录。
pub fn is_hidden_or_heavy_name(name: &str) -> bool {
    name.starts_with('.') || name == "node_modules" || name == "target" || name == "dist"
}

/// 文档专用图片目录（以 `.assets` 结尾）。
pub fn is_assets_dir_name(name: &str) -> bool {
    name.ends_with(".assets")
}

/// 目录树整支跳过的目录名：点开头、node_modules、target、dist 或 `.assets` 结尾。
pub fn is_excluded_tree_segment(name: &str) -> bool {
    is_hidden_or_heavy_name(name) || is_assets_dir_name(name)
}

/// 应用自己保存正文时产生的临时文件与旧版备份名，不能作为树条目或文档事件发给前端。
pub fn is_blue_temp_name(name: &str) -> bool {
    name.starts_with(".blue-") && (name.ends_with(".tmp") || name.ends_with(".bak"))
}

pub fn validate_shared_asset_dir_name(raw: Option<&str>) -> Result<String, String> {
    let raw = raw.unwrap_or_default();
    if raw.chars().any(char::is_control) {
        return Err("共用图片文件夹名不能包含控制字符".into());
    }
    let name = raw.trim();
    if name.is_empty() {
        return Ok("assets".to_owned());
    }
    if raw.ends_with([' ', '.']) || name.ends_with('.') {
        return Err("共用图片文件夹名不能以空格或点号结尾".into());
    }
    if name.contains("..") || name.contains(['/', '\\', ':', '<', '>', '"', '|', '?', '*'])
    {
        return Err("共用图片文件夹名不能包含路径、连续点号或非法符号".into());
    }
    if name.to_ascii_lowercase().ends_with(".assets") {
        return Err("共用图片文件夹名不能以 .assets 结尾，这是文档专用目录".into());
    }
    let stem = name.split('.').next().unwrap_or_default().trim_end().to_ascii_uppercase();
    if matches!(stem.as_str(), "CON" | "PRN" | "AUX" | "NUL")
        || stem.strip_prefix("COM").or_else(|| stem.strip_prefix("LPT"))
            .is_some_and(|n| matches!(n, "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³"))
    {
        return Err("共用图片文件夹名不能使用 Windows 保留设备名".into());
    }
    Ok(name.to_owned())
}

pub fn assets_dir_of(doc_path: &Path) -> PathBuf {
    let stem = doc_path
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("document");
    doc_path.with_file_name(format!("{stem}.assets"))
}

pub fn app_data_dir(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    // Windows：setup 最前面选定并解析好的固定配置根优先，设置、草稿、历史、锁与路由统一使用它
    #[cfg(windows)]
    if let Some(root) = app.try_state::<ProfileRoot>() {
        return Ok(root.0.clone());
    }
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("无法获取应用数据目录: {e}"))?;
    fs::create_dir_all(&dir).map_err(|e| format!("创建应用数据目录失败: {e}"))?;
    Ok(dir)
}

// ---------- Windows 固定配置根与外部路径校验 ----------

/// Windows 本进程固定配置根（已创建并解析 Junction 的物理路径）。
/// 注册后 `app_data_dir` 与保存历史等所有入口都只返回这一份路径。
#[cfg(windows)]
#[derive(Debug, Clone)]
pub struct ProfileRoot(pub PathBuf);

#[cfg(windows)]
fn same_directory(a: &Path, b: &Path) -> bool {
    let normalize = |p: &Path| -> String {
        let text = p.to_string_lossy().replace('/', "\\");
        text.trim_end_matches('\\').to_ascii_lowercase()
    };
    if normalize(a) == normalize(b) {
        return true;
    }
    match (fs::canonicalize(a), fs::canonicalize(b)) {
        (Ok(ca), Ok(cb)) => normalize(&ca) == normalize(&cb),
        _ => false,
    }
}

/// 选定并创建本次启动的固定配置根：
/// - APPDATA 未设置：使用 Tauri 默认目录；
/// - APPDATA 与 Tauri 默认目录的父目录指向同一物理目录：仍用 Tauri 默认目录；
/// - APPDATA 明确指向另一个绝对目录：改用 `APPDATA/<identifier>` 隔离；
/// - 空值、相对路径、创建或解析失败：明确报错停止，绝不回退到真实目录。
#[cfg(windows)]
pub fn resolve_profile_root(
    tauri_default: &Path,
    identifier: &str,
    appdata: Option<&std::ffi::OsStr>,
) -> Result<ProfileRoot, String> {
    if identifier.is_empty()
        || identifier == "."
        || identifier == ".."
        || identifier.contains(['/', '\\', ':', '\0'])
    {
        return Err("应用标识不合法，无法确定配置目录".into());
    }
    if !tauri_default.is_absolute() {
        return Err("应用默认配置目录不是绝对路径".into());
    }
    let chosen = match appdata {
        None => tauri_default.to_path_buf(),
        Some(raw) => {
            if raw.is_empty() {
                return Err("APPDATA 为空，无法确定隔离配置目录".into());
            }
            let provided = PathBuf::from(raw);
            if !provided.is_absolute() {
                return Err("APPDATA 不是绝对路径，无法确定隔离配置目录".into());
            }
            match tauri_default.parent() {
                Some(parent) if same_directory(&provided, parent) => tauri_default.to_path_buf(),
                Some(_) => provided.join(identifier),
                None => return Err("无法确定应用默认配置目录的父目录".into()),
            }
        }
    };
    // 只在选定后创建目录；失败直接报错，绝不回退到真实目录
    fs::create_dir_all(&chosen).map_err(|e| format!("创建应用配置目录失败: {e}"))?;
    let physical = fs::canonicalize(&chosen).map_err(|e| format!("解析应用配置目录失败: {e}"))?;
    if !physical.is_dir() {
        return Err("应用配置目录不是目录".into());
    }
    Ok(ProfileRoot(physical))
}

#[cfg(windows)]
const MAX_WINDOWS_PATH_UNITS: usize = 32767;

#[cfg(windows)]
fn is_reserved_device_component(component: &str) -> bool {
    let stem = component.split('.').next().unwrap_or_default().trim_end().to_ascii_uppercase();
    matches!(stem.as_str(), "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$")
        || stem
            .strip_prefix("COM")
            .or_else(|| stem.strip_prefix("LPT"))
            .is_some_and(|n| {
                matches!(n, "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³")
            })
}

#[cfg(windows)]
fn valid_relative_components(rest: &str) -> bool {
    if rest.is_empty() || rest.contains(':') {
        return false;
    }
    let mut has_component = false;
    for component in rest.split(['\\', '/']) {
        if component.is_empty() {
            continue;
        }
        has_component = true;
        if is_reserved_device_component(component) {
            return false;
        }
    }
    has_component
}

/// tail 形如 `server\share\rest...`
#[cfg(windows)]
fn valid_unc_share_tail(tail: &str) -> bool {
    let mut parts = tail.splitn(3, ['\\', '/']);
    let Some(server) = parts.next() else { return false };
    let Some(share) = parts.next() else { return false };
    let Some(rest) = parts.next() else { return false };
    if server.is_empty() || share.is_empty() {
        return false;
    }
    // 拒绝设备命名空间（\\.\、\\?\）与带冒号的伪服务器/共享名
    if server == "." || server == "?" || server.contains(':') || share.contains(':') {
        return false;
    }
    if is_reserved_device_component(server) || is_reserved_device_component(share) {
        return false;
    }
    valid_relative_components(rest)
}

#[cfg(windows)]
fn valid_drive_tail(s: &str) -> bool {
    let bytes = s.as_bytes();
    if bytes.len() < 4 {
        return false;
    }
    if !bytes[0].is_ascii_alphabetic() || bytes[1] != b':' {
        return false;
    }
    if bytes[2] != b'\\' && bytes[2] != b'/' {
        return false;
    }
    valid_relative_components(&s[3..])
}

/// `\\?\Volume{GUID}\rest`（Volume 大小写不敏感，GUID 必须为标准 8-4-4-4-12 十六进制）
#[cfg(windows)]
fn valid_volume_guid_tail(s: &str) -> bool {
    let bytes = s.as_bytes();
    if bytes.len() < 9 || !bytes[..7].eq_ignore_ascii_case(b"volume{") {
        return false;
    }
    let after = &s[7..];
    let Some(close) = after.find('}') else { return false };
    let guid = &after[..close];
    if guid.len() != 36 {
        return false;
    }
    for (i, b) in guid.bytes().enumerate() {
        let expect_dash = matches!(i, 8 | 13 | 18 | 23);
        if expect_dash {
            if b != b'-' {
                return false;
            }
        } else if !b.is_ascii_hexdigit() {
            return false;
        }
    }
    let rest = &after[close + 1..];
    let Some(rest) = rest.strip_prefix('\\').or_else(|| rest.strip_prefix('/')) else {
        return false;
    };
    valid_relative_components(rest)
}

/// `\\?\` 之后只允许盘符、UNC 或 Volume{GUID}
#[cfg(windows)]
fn valid_extended_tail(rest: &str) -> bool {
    let bytes = rest.as_bytes();
    if bytes.len() >= 4 && bytes[..4].eq_ignore_ascii_case(b"unc\\") {
        let tail = &rest[4..];
        if tail.starts_with(['\\', '/']) {
            return false;
        }
        return valid_unc_share_tail(tail);
    }
    if bytes.len() >= 3
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && matches!(bytes[2], b'\\' | b'/')
    {
        return valid_relative_components(&rest[3..]);
    }
    valid_volume_guid_tail(rest)
}

/// 校验接收到的外部路径是否为合法 Windows 绝对文件路径（只做语法与伪路径检查，不触碰磁盘）。
/// 保留盘符、UNC、`\\?\C:\`、`\\?\UNC\` 与合法卷 GUID；拒绝相对路径、设备、命名管道、
/// GLOBALROOT、备用数据流以及保留设备名。
#[cfg(windows)]
pub fn is_valid_incoming_windows_path(raw: &str) -> bool {
    if raw.is_empty() || raw.contains('\0') {
        return false;
    }
    if raw.encode_utf16().count() > MAX_WINDOWS_PATH_UNITS {
        return false;
    }
    if let Some(rest) = raw.strip_prefix(r"\\?\") {
        return valid_extended_tail(rest);
    }
    if let Some(rest) = raw.strip_prefix(r"\\").or_else(|| raw.strip_prefix("//")) {
        // 拒绝 \\.\ 设备命名空间、//?/ 以及重复分隔符
        if rest.starts_with(['\\', '/']) || rest.starts_with("./") || rest.starts_with("?/") {
            return false;
        }
        return valid_unc_share_tail(rest);
    }
    valid_drive_tail(raw)
}

/// 接收端路径校验：先做绝对路径/伪路径语法检查，再次执行 `canonical_md_file`
///（沿用 md/markdown/mdown/txt 大小写无关白名单与真实普通文件检查），保留原路径给读写。
#[cfg(windows)]
pub fn validate_incoming_path(raw: &str) -> Option<String> {
    if !is_valid_incoming_windows_path(raw) {
        return None;
    }
    canonical_md_file(raw)
}

/// 整批校验并按输入顺序去重；任何一项无效都拒绝整批（无效项不能转成 activate）。
#[cfg(windows)]
pub fn validate_incoming_paths(raw_paths: &[String]) -> Result<Vec<String>, String> {
    if raw_paths.is_empty() {
        return Err("没有可打开的路径".into());
    }
    if raw_paths.len() > 8192 {
        return Err("单帧路径数量超过上限".into());
    }
    let mut seen = std::collections::HashSet::new();
    let mut out = Vec::with_capacity(raw_paths.len());
    for raw in raw_paths {
        let path = validate_incoming_path(raw).ok_or_else(|| format!("无效路径: {raw}"))?;
        if seen.insert(path.clone()) {
            out.push(path);
        }
    }
    Ok(out)
}

pub fn history_root(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    Ok(app_data_dir(app)?.join("history"))
}

/// 仅用于比较和定位历史目录，不改变实际打开的文件路径。
pub fn normalize_doc_path_key(path: &str) -> String {
    #[cfg(windows)]
    {
        #[cfg(test)]
        if CASE_SENSITIVE_VOLUME.get() { return path.trim_end_matches('/').to_owned(); }
        let mut key = path.replace('/', "\\").to_lowercase();
        if key.starts_with(r"\\?\unc\") {
            key.replace_range(..8, r"\\");
        } else if key.starts_with(r"\\?\") {
            key.drain(..4);
        }
        key.truncate(key.trim_end_matches('\\').len());
        key
    }
    #[cfg(not(windows))]
    path.trim_end_matches('/').to_owned()
}

pub fn same_history_owner(a: &str, b: &str) -> bool {
    let a = normalize_doc_path_key(a);
    let b = normalize_doc_path_key(b);
    a == b || (ignores_case(&a) && ignores_case(&b) && a.to_lowercase() == b.to_lowercase())
}

pub fn history_dir(root: &Path, doc_path: &str) -> PathBuf {
    let key = normalize_doc_path_key(doc_path);
    let dir = root.join(path_sha1(&key));
    #[cfg(windows)]
    if !dir.exists() && ignores_case(doc_path) {
        // 旧版直接对原路径取哈希。即使这次从不同入口打开，也要找到原目录。
        let extended = match key.strip_prefix(r"\\") {
            Some(unc) => format!(r"\\?\UNC\{unc}"),
            None => format!(r"\\?\{key}"),
        };
        for alias in [doc_path, &key.replace('\\', "/"), &extended, &extended.replace('\\', "/")] {
            let old = root.join(path_sha1(alias));
            if old != dir && fs::read_dir(&old).is_ok_and(|mut entries| entries.next().is_some()) {
                return old;
            }
        }
    }
    // 旧目录和它的归属目录都已存在时，小写文稿会使用独立目录。
    if !ignores_case(doc_path) && dir.with_extension("case").is_dir() {
        return dir.with_extension("case");
    }
    dir
}

pub fn drafts_dir(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let dir = app_data_dir(app)?.join("drafts");
    fs::create_dir_all(&dir).map_err(|e| format!("创建草稿目录失败: {e}"))?;
    Ok(dir)
}

pub fn settings_file(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    Ok(app_data_dir(app)?.join("settings.json"))
}

pub fn themes_dir(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let dir = app_data_dir(app)?.join("themes");
    fs::create_dir_all(&dir).map_err(|e| format!("创建主题目录失败: {e}"))?;
    Ok(dir)
}

// ---------- 数据结构 ----------

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReadFileResp {
    pub disk_bytes: u64,
    pub path: String,
    pub name: String,
    pub content: String,
    pub encoding: String,
    pub had_errors: bool,
    pub eol: String,
    pub fingerprint: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WriteFileResp {
    pub disk_bytes: u64,
    pub fingerprint: String,
    pub snapshot_status: String,
    pub snapshot_error: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DirEntryItem {
    pub name: String,
    pub path: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ListDirResp {
    pub path: String,
    pub dirs: Vec<DirEntryItem>,
    pub files: Vec<DirEntryItem>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchHit {
    pub path: String,
    pub name: String,
    pub rel_path: String,
    pub line: usize,
    pub snippet: String,
}

#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct HistoryIndex {
    pub path: String,
    pub snaps: Vec<u64>,
    #[serde(default)]
    pub last_doc_snap_ts: Option<u64>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HistorySnapMeta {
    pub ts: u64,
    pub size: u64,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DraftRecord {
    pub id: String,
    pub path: Option<String>,
    pub content: String,
    pub saved_at: u64,
    #[serde(default)]
    pub base_fingerprint: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImageBase64Resp {
    pub mime: String,
    pub base64: String,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct CustomThemeMeta {
    pub id: String,
    pub name: String,
    pub path: String,
    pub size: u64,
}

/// GitHub Releases 最新发行版信息（camelCase 交给前端）
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GithubReleaseInfo {
    pub current_version: String,
    pub latest_version: String,
    pub has_update: bool,
    pub release_name: String,
    pub release_notes: String,
    pub published_at: String,
    pub html_url: String,
    pub download_url: Option<String>,
    pub asset_name: Option<String>,
    pub asset_size: Option<u64>,
}

/// macOS 冷启动时 Finder 双击传入、但前端尚未就绪的文件路径暂存区；
/// Windows 同时承载启动命令行文件、命名管道收到的外部文件与关窗握手状态。
#[derive(Default)]
pub struct OpenedFilesInner {
    pub pending: Vec<String>,
    pub ready: bool,
    #[cfg(windows)]
    pub closing: bool,
}

#[derive(Default)]
pub struct OpenedFilesState(pub std::sync::Mutex<OpenedFilesInner>);

/// Windows 未交给前端的文件队列字节上限，防止异常请求把内存撑大
#[cfg(windows)]
pub const MAX_PENDING_BYTES: usize = 32 * 1024 * 1024;

/// 把校验后的外部文件放入队列（与关窗共用同一把锁，调用方已持锁）。
/// 返回固定确认状态 accepted / closing / busy；任何情况下都不在此锁内做 I/O 或 emit。
#[cfg(windows)]
pub fn try_enqueue_incoming(
    inner: &mut OpenedFilesInner,
    paths: &[String],
    max_bytes: usize,
) -> &'static str {
    if inner.closing {
        return "closing";
    }
    let bytes_of = |p: &String| p.len().saturating_add(std::mem::size_of::<String>());
    let queued: usize = inner.pending.iter().map(bytes_of).sum();
    let added: usize = paths.iter().map(bytes_of).sum();
    if queued.saturating_add(added) > max_bytes {
        return "busy";
    }
    inner.pending.extend(paths.iter().cloned());
    "accepted"
}

/// 关窗握手状态机：`closing == true` 时有尚未交给前端的文件就拒绝并保持可接收，
/// 队列为空才进入关闭态；`closing == false` 无条件恢复可接收。
#[cfg(windows)]
pub fn windows_set_closing_state(inner: &mut OpenedFilesInner, closing: bool) -> bool {
    if closing {
        if !inner.pending.is_empty() {
            return false;
        }
        inner.closing = true;
    } else {
        inner.closing = false;
    }
    true
}

/// 一次性取走并清空 Windows 尚未交给前端的文件队列
#[cfg(windows)]
pub fn windows_take_pending(inner: &mut OpenedFilesInner) -> Vec<String> {
    inner.pending.drain(..).collect()
}

/// 只有 main 窗口可以取走文件队列或参与关窗握手；其他标签的窗口一律拒绝
fn is_main_window_label(label: &str) -> bool {
    label == "main"
}

/// Windows 前端取件提醒：一次性取走 Rust 队列（事件只作提醒，payload 不再重复追加）
#[cfg(windows)]
#[tauri::command]
pub fn windows_take_open_files(
    window: tauri::WebviewWindow,
    _app: tauri::AppHandle,
    state: tauri::State<'_, OpenedFilesState>,
) -> Vec<String> {
    if !is_main_window_label(window.label()) {
        return Vec::new();
    }
    let mut inner = state.0.lock().unwrap_or_else(|e| e.into_inner());
    windows_take_pending(&mut inner)
}

#[cfg(not(windows))]
#[tauri::command]
pub fn windows_take_open_files(
    window: tauri::WebviewWindow,
    _app: tauri::AppHandle,
    _state: tauri::State<'_, OpenedFilesState>,
) -> Vec<String> {
    if !is_main_window_label(window.label()) {
        return Vec::new();
    }
    Vec::new()
}

/// Windows 关窗握手：与接收线程共用 `OpenedFilesState` 的同一把锁
#[cfg(windows)]
#[tauri::command]
pub fn windows_set_closing(
    window: tauri::WebviewWindow,
    state: tauri::State<'_, OpenedFilesState>,
    closing: bool,
) -> bool {
    if !is_main_window_label(window.label()) {
        return false;
    }
    let mut inner = state.0.lock().unwrap_or_else(|e| e.into_inner());
    windows_set_closing_state(&mut inner, closing)
}

#[cfg(not(windows))]
#[tauri::command]
pub fn windows_set_closing(
    window: tauri::WebviewWindow,
    _state: tauri::State<'_, OpenedFilesState>,
    closing: bool,
) -> bool {
    if !is_main_window_label(window.label()) {
        return false;
    }
    let _ = closing;
    true
}

// ---------- 启动文件 ----------

fn startup_path(p: &Path) -> PathBuf {
    // 只补全路径，保留末端符号链接供保存前检查，也避免展开 Windows 映射盘。
    std::path::absolute(p).unwrap_or_else(|_| p.to_path_buf())
}

/// 把命令行 / Finder 事件传入的参数规整为真实存在的 Markdown 文件路径
pub(crate) fn canonical_md_file(arg: &str) -> Option<String> {
    let p = Path::new(arg);
    (has_ext(p, MD_EXTS) && p.is_file()).then(|| startup_path(p).to_string_lossy().into_owned())
}

/// 启动参数解析结果：`files` 为规整后的真实 Markdown 文件路径；
/// `had_non_option_args` 记录命令行是否传过非选项参数（即使最终不是存在的 Markdown 文件），
/// 用来区分“真正零参数启动”和“传了无效/不存在路径”，避免把后者静默变成纯唤起。
#[derive(Debug, Default, PartialEq, Eq)]
pub struct StartupArgs {
    pub files: Vec<String>,
    #[cfg_attr(not(windows), allow(dead_code))]
    pub had_non_option_args: bool,
}

/// 共用启动参数过滤（参数已跳过程序名）：无损转成 Unicode，丢弃 `-` 开头选项，
/// 复用 `canonical_md_file` 按当前进程 cwd 补成绝对路径并保留输入顺序；
/// 同时保留是否传过非选项参数的标记（无法无损转成 Unicode 的参数也算非选项参数）。
pub fn startup_args_from_args<I>(args: I) -> StartupArgs
where
    I: IntoIterator<Item = std::ffi::OsString>,
{
    let mut parsed = StartupArgs::default();
    for arg in args {
        let Ok(text) = arg.into_string() else {
            parsed.had_non_option_args = true;
            continue;
        };
        if text.starts_with('-') {
            continue;
        }
        parsed.had_non_option_args = true;
        if let Some(file) = canonical_md_file(&text) {
            parsed.files.push(file);
        }
    }
    parsed
}

#[tauri::command]
pub fn get_startup_files(state: tauri::State<'_, OpenedFilesState>) -> Vec<String> {
    // Windows 启动参数已在 setup 判断是否转发时合并入队一次，这里只取出 Rust 队列；
    // macOS 保持原有 Finder 事件 + 命令行参数合并。
    #[cfg(windows)]
    let mut files: Vec<String> = Vec::new();
    #[cfg(not(windows))]
    let mut files: Vec<String> = startup_args_from_args(std::env::args_os().skip(1)).files;
    // Finder 冷启动事件可能早于前端就绪：同一把锁内标记就绪并取出清空，消除竞态与重复打开
    if let Ok(mut inner) = state.0.lock() {
        inner.ready = true;
        #[cfg(windows)]
        files.extend(inner.pending.drain(..));
        #[cfg(not(windows))]
        files.extend(inner.pending.drain(..).filter_map(|a| canonical_md_file(&a)));
    }
    let mut seen = std::collections::HashSet::new();
    files.retain(|f| seen.insert(f.clone()));
    files
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sha1_hex_matches_standard_fingerprint_and_filters_tree_noise() {
        assert_eq!(sha1_hex(Sha1::digest(b"")), "da39a3ee5e6b4b0d3255bfef95601890afd80709");
        assert_eq!(file_fingerprint(b"abc"), "a9993e364706816aba3e25717850c26c9cd0d89d");
        for name in [".git", ".cache", ".notes.md", "node_modules", "target", "dist", "图.assets", ".assets"] {
            assert!(is_excluded_tree_segment(name), "{name}");
        }
        for name in ["notes", "assets", "target-notes", "dist2", "my.assets.bak", "Node_Modules"] {
            assert!(!is_excluded_tree_segment(name), "{name}");
        }
        assert!(!is_excluded_tree_segment("target-notes"));
        assert!(is_blue_temp_name(".blue-1-2-3.tmp"));
        assert!(is_blue_temp_name(".blue-9-9-9.bak"));
        assert!(!is_blue_temp_name(".blue-notes.md"));
        assert!(!is_blue_temp_name("notes.md"));
    }

    #[test]
    fn small_only_stops_at_the_protection_boundary() {
        use std::io::Seek;
        let path = std::env::temp_dir().join(format!("blue-limit-{}-{}", std::process::id(), now_ms()));
        let mut file = fs::File::create_new(&path).unwrap();
        GROW_AFTER_STAT.set(Some((path.clone(), MAX_FILE_BYTES + 1)));
        assert!(matches!(read_handle_for(&mut file, MAX_FILE_BYTES, true), Err(ReadLimitError::LargeFile)));
        assert_eq!(file.stream_position().unwrap(), LARGE_FILE_BYTES);
        file.rewind().unwrap();
        assert!(matches!(read_handle_for(&mut file, MAX_FILE_BYTES, true), Err(ReadLimitError::TooLarge(_))));
        assert_eq!(file.stream_position().unwrap(), 0);
        drop(file);
        fs::remove_file(path).unwrap();
    }

    #[test]
    fn validates_shared_directory_before_trimming() {
        for empty in [None, Some(""), Some("   ")] {
            assert_eq!(validate_shared_asset_dir_name(empty).unwrap(), "assets");
        }
        for name in [" 中文 图库", "COM10", "lpt0", "a.b"] {
            assert_eq!(validate_shared_asset_dir_name(Some(name)).unwrap(), name.trim());
        }
        for name in [".", "..", "图..库", "../x", "a/b", "a\\b", "c:", "x\n", "x\0y", "a<", "b>",
            "a\"", "b|", "?", "*", "图库.", "图库 ", "图.AsSeTs", ".assets", "CON.txt", "pRn", "AUX",
            "nul", "COM1", "com9.png", "lPt1.test", "LPT9", "con .txt", "\t", "\n\r", " \t ", "\u{85}",
            "COM¹", "com².jpg", "COM³", "lpt¹.test", "LPT²", "LpT³ .png"] {
            assert!(validate_shared_asset_dir_name(Some(name)).is_err(), "{name:?}");
        }
    }

    #[cfg(unix)]
    #[test]
    fn startup_keeps_file_symlink() {
        let dir = std::env::temp_dir().join(format!("blue-link-{}-{}", std::process::id(), now_ms()));
        fs::create_dir(&dir).unwrap();
        let link = dir.join("link.md");
        fs::write(dir.join("note.md"), "原文").unwrap();
        std::os::unix::fs::symlink("note.md", &link).unwrap();
        let path = canonical_md_file(link.to_str().unwrap()).unwrap();
        assert!(fs::symlink_metadata(path).unwrap().is_symlink());
        fs::remove_dir_all(dir).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn history_keys_follow_the_document_volume() {
        let root = std::env::temp_dir().join(format!("blue-case-{}-{}", std::process::id(), now_ms()));
        fs::create_dir(&root).unwrap();
        let a = root.join("A.md");
        let b = root.join("a.md");
        fs::write(&a, "A").unwrap();
        let (upper, lower) = (a.to_str().unwrap(), b.to_str().unwrap());
        assert_eq!(path_sha1(upper) == path_sha1(lower), b.exists());
        assert_eq!(same_history_owner(upper, lower), b.exists());
        fs::remove_dir_all(root).unwrap();
        assert_ne!(path_sha1(upper), path_sha1(lower));
    }

    #[cfg(windows)]
    #[test]
    fn windows_history_keys_and_legacy_aliases() {
        let root = std::env::temp_dir().join(format!("blue-paths-{}-{}", std::process::id(), now_ms()));
        let paths = [r"C:\Foo\a.md", "c:/foo/a.md", r"\\?\C:\Foo\a.md\"];
        for path in paths {
            assert_eq!(normalize_doc_path_key(path), r"c:\foo\a.md");
            assert_eq!(history_dir(&root, path), history_dir(&root, paths[0]));
        }
        assert_eq!(normalize_doc_path_key(r"\\?\UNC\Server\Share\a.md"), r"\\server\share\a.md");
        let old = root.join(path_sha1(paths[1]));
        fs::create_dir_all(&old).unwrap();
        fs::write(old.join("1.md"), "旧版").unwrap();
        for path in paths {
            assert_eq!(history_dir(&root, path), old);
        }
        fs::remove_dir_all(root).unwrap();
    }

    #[cfg(windows)]
    #[test]
    fn startup_preserves_windows_prefixes() {
        for path in [
            r"Z:\foo.md",
            r"Z:\dir\foo.md",
            r"\\server\share\foo.md",
            r"\\?\UNC\server\share\foo.md",
            r"\\?\C:\dir\foo.md",
            r"\\?\Volume{1234}\dir\foo.md",
        ] {
            assert_eq!(startup_path(Path::new(path)).to_str(), Some(path));
        }
        assert_eq!(startup_path(Path::new(r"Z:\dir\..\foo.md")), Path::new(r"Z:\foo.md"));
    }

    #[test]
    fn startup_opens_relative_absolute_and_long_paths() {
        // 在当前目录下临时建目录，不改变其他测试的工作目录。
        let dir = Path::new(".").join(format!("startup-{}-{}", std::process::id(), now_ms()));
        fs::create_dir(&dir).unwrap();
        let relative = dir.join("a.md");
        fs::write(&relative, "a").unwrap();
        #[cfg(windows)]
        let absolute = std::env::current_dir().unwrap().join(dir.file_name().unwrap()).join("a.md");
        #[cfg(not(windows))]
        let absolute = fs::canonicalize(&relative).unwrap();
        let long = absolute.parent().unwrap().join("a".repeat(130)).join("b".repeat(130)).join("a.md");
        fs::create_dir_all(long.parent().unwrap()).unwrap();
        fs::write(&long, "b").unwrap();
        let results = [&relative, &absolute, &long].map(|p| canonical_md_file(p.to_str().unwrap()));
        fs::remove_dir_all(dir).unwrap();
        assert_eq!(results[0].as_deref(), absolute.to_str());
        assert_eq!(results[1].as_deref(), absolute.to_str());
        assert_eq!(results[2].as_deref(), long.to_str());
    }

    fn fresh_temp_dir(tag: &str) -> PathBuf {
        let nanos = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
        let dir = std::env::temp_dir().join(format!("blue-{tag}-{}-{nanos}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn startup_args_filter_options_non_unicode_and_keep_order() {
        let dir = fresh_temp_dir("args");
        let first = dir.join("first.md");
        let second = dir.join("second.txt");
        let ignored = dir.join("image.png");
        fs::write(&first, "a").unwrap();
        fs::write(&second, "b").unwrap();
        fs::write(&ignored, "c").unwrap();
        let missing = dir.join("missing.md");
        let mut args: Vec<std::ffi::OsString> = vec![
            "--flag".into(),
            first.clone().into(),
            "-x".into(),
            ignored.clone().into(),
            second.clone().into(),
            missing.clone().into(),
            first.clone().into(),
        ];
        #[cfg(windows)]
        let bad_arg = {
            use std::os::windows::ffi::OsStringExt;
            // 孤立代理项无法无损转成 Unicode，必须丢弃而不是替换成 '?'
            std::ffi::OsString::from_wide(&[0xD800u16])
        };
        #[cfg(unix)]
        let bad_arg = {
            use std::os::unix::ffi::OsStringExt;
            std::ffi::OsString::from_vec(vec![0xff, 0xfe])
        };
        args.insert(1, bad_arg);
        let parsed = startup_args_from_args(args);
        assert_eq!(parsed.files, vec![
            first.to_string_lossy().into_owned(),
            second.to_string_lossy().into_owned(),
            first.to_string_lossy().into_owned(),
        ]);
        assert!(parsed.had_non_option_args);
        // 只有选项或真正零参数：不算传过非选项参数
        let options_only = startup_args_from_args(vec!["--flag".into(), "-x".into()]);
        assert!(options_only.files.is_empty());
        assert!(!options_only.had_non_option_args);
        let empty = startup_args_from_args(Vec::<std::ffi::OsString>::new());
        assert!(empty.files.is_empty());
        assert!(!empty.had_non_option_args);
        // 传了不存在的 missing.md（过滤后 files 为空）仍须保留非选项参数标记，
        // 不能当成“零文件参数”静默变成 activate 纯唤起
        let missing_parsed = startup_args_from_args(vec![missing.into()]);
        assert!(missing_parsed.files.is_empty());
        assert!(missing_parsed.had_non_option_args);
        // 只有非 Unicode 参数时同样不能当成零参数启动
        #[cfg(windows)]
        let bad_unicode_arg = {
            use std::os::windows::ffi::OsStringExt;
            std::ffi::OsString::from_wide(&[0xD800u16])
        };
        #[cfg(unix)]
        let bad_unicode_arg = {
            use std::os::unix::ffi::OsStringExt;
            std::ffi::OsString::from_vec(vec![0xff, 0xfe])
        };
        let bad_unicode = startup_args_from_args(vec![bad_unicode_arg]);
        assert!(bad_unicode.files.is_empty());
        assert!(bad_unicode.had_non_option_args);
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn main_window_label_check_only_accepts_main() {
        assert!(is_main_window_label("main"));
        assert!(!is_main_window_label("settings"));
        assert!(!is_main_window_label(""));
        assert!(!is_main_window_label("MAIN"));
    }

    #[cfg(windows)]
    #[test]
    fn profile_root_normal_and_appdata_isolation() {
        use std::ffi::OsStr;
        let base = fresh_temp_dir("profile");
        let roaming = base.join("roaming");
        let real = roaming.join("blue.editor.v1");
        fs::create_dir_all(&real).unwrap();
        let canonical_real = fs::canonicalize(&real).unwrap();

        // 无 APPDATA：使用 Tauri 默认目录
        assert_eq!(resolve_profile_root(&real, "blue.editor.v1", None).unwrap().0, canonical_real);
        // APPDATA 与 Tauri 默认目录的父目录相同（大小写/斜杠不同也算）：仍用 Tauri 原值
        let same = roaming.to_string_lossy().replace('\\', "/").to_uppercase();
        assert_eq!(
            resolve_profile_root(&real, "blue.editor.v1", Some(OsStr::new(&same))).unwrap().0,
            canonical_real
        );
        // APPDATA 明确指向另一个绝对目录：隔离到 APPDATA/<identifier>，不碰真实目录
        let isolated_parent = base.join("isolated");
        fs::create_dir_all(&isolated_parent).unwrap();
        let marker = real.join("keep.txt");
        fs::write(&marker, "original").unwrap();
        let isolated = resolve_profile_root(&real, "blue.editor.v1", Some(isolated_parent.as_os_str())).unwrap();
        assert_eq!(isolated.0, fs::canonicalize(isolated_parent.join("blue.editor.v1")).unwrap());
        assert_ne!(isolated.0, canonical_real);
        assert!(isolated.0.is_dir());
        assert_eq!(fs::read_to_string(&marker).unwrap(), "original");
        assert!(!isolated_parent.join("blue.editor.v1").join("keep.txt").exists());

        // 隔离目录尚不存在时按选定后创建
        let fresh_parent = base.join("fresh");
        let created = resolve_profile_root(&real, "blue.editor.v1", Some(fresh_parent.as_os_str())).unwrap();
        assert!(created.0.is_dir());
        assert_eq!(created.0, fs::canonicalize(fresh_parent.join("blue.editor.v1")).unwrap());

        // 空值、相对路径、非目录：明确报错且不回退、不创建真实目录
        for bad in ["", "relative\\dir", ".", "C:drive-relative"] {
            assert!(resolve_profile_root(&real, "blue.editor.v1", Some(OsStr::new(bad))).is_err(), "{bad:?}");
        }
        let untouched = base.join("untouched").join("roaming").join("blue.editor.v1");
        let file_as_appdata = base.join("not-a-dir");
        fs::write(&file_as_appdata, "x").unwrap();
        assert!(resolve_profile_root(&untouched, "blue.editor.v1", Some(file_as_appdata.as_os_str())).is_err());
        assert!(!untouched.exists(), "隔离失败时绝不能回退创建真实目录");
        assert!(resolve_profile_root(&real, "bad/id", Some(isolated_parent.as_os_str())).is_err());

        // 同一物理目录的 Junction 别名按实际目录身份比较，仍使用 Tauri 原值
        let alias = base.join("alias");
        let status = std::process::Command::new("cmd")
            .args(["/d", "/c", "mklink", "/J"])
            .arg(&alias)
            .arg(&roaming)
            .output()
            .unwrap();
        if status.status.success() {
            let via_alias = resolve_profile_root(&real, "blue.editor.v1", Some(alias.as_os_str())).unwrap();
            assert_eq!(via_alias.0, canonical_real);
        }
        fs::remove_dir_all(base).unwrap();
    }

    #[cfg(windows)]
    #[test]
    fn incoming_path_syntax_rejects_devices_and_pseudo_paths() {
        let valid = [
            r"C:\docs\a.md",
            r"c:/docs/a.md",
            r"\\server\share\docs\a.md",
            r"\\server\share\a.md",
            r"\\?\C:\docs\a.md",
            r"\\?\UNC\server\share\docs\a.md",
            r"\\?\Volume{12345678-1234-1234-1234-123456789abc}\docs\a.md",
            r"\\?\volume{ABCDEF01-2345-6789-abcd-ef0123456789}\a.md",
        ];
        for path in valid {
            assert!(is_valid_incoming_windows_path(path), "{path}");
        }
        let invalid = [
            "",
            "a.md",
            r"\a.md",
            "/a.md",
            r"C:a.md",
            r"C:",
            r"C:\a.md:stream",
            r"C:\docs\CON.md",
            r"C:\docs\nul.txt",
            r"C:\docs\COM1.md",
            r"C:\docs\LPT¹.txt",
            r"C:\docs\con .txt",
            "C:\\a\0.md",
            "C:\\a.md\0",
            r"\\.\pipe\evil.md",
            r"\\.\C:\docs\a.md",
            r"\\.\GLOBALROOT\a.md",
            r"\\?\GLOBALROOT\Device\HarddiskVolume1\a.md",
            r"\\?\PIPE\evil.md",
            r"\\?\C:\docs\a.md:zone",
            r"\\?\Volume{not-a-guid}\a.md",
            r"\\?\Volume{12345678-1234-1234-1234-123456789abc}\a.md:zone",
            r"\\server\share",
            r"\\server\share\",
            r"\\server\share\a.md:zone",
            r"\\?\UNC\server\share\CON.txt",
            r"//?/C:/a.md",
            r"\\?\UNC\server\share",
            r"\Device\HarddiskVolume1\a.md",
            "\\\\?\\C:\\docs\\a.md\0",
        ];
        for path in invalid {
            assert!(!is_valid_incoming_windows_path(path), "{path:?}");
        }
        // 超过 Windows 命令行路径上限（32767 UTF-16 码元）拒绝
        let huge = format!(r"C:\{}.md", "a".repeat(32768));
        assert!(!is_valid_incoming_windows_path(&huge));
    }

    #[cfg(windows)]
    #[test]
    fn incoming_paths_require_real_markdown_files_and_dedupe_in_order() {
        let dir = fresh_temp_dir("incoming");
        let a = dir.join("甲 文档.md");
        let b = dir.join("B.MARKDOWN");
        let c = dir.join("c.txt");
        let exe = dir.join("other.exe");
        let folder = dir.join("folder.md");
        for path in [&a, &b, &c, &exe] {
            fs::write(path, "x").unwrap();
        }
        fs::create_dir(&folder).unwrap();
        let a_s = a.to_string_lossy().into_owned();
        let b_s = b.to_string_lossy().into_owned();
        let c_s = c.to_string_lossy().into_owned();
        assert_eq!(validate_incoming_path(&a_s).as_deref(), Some(a_s.as_str()));
        assert_eq!(validate_incoming_path(&b_s).as_deref(), Some(b_s.as_str()));
        assert_eq!(validate_incoming_path(&c_s).as_deref(), Some(c_s.as_str()));
        assert_eq!(validate_incoming_path(&exe.to_string_lossy()), None);
        assert_eq!(validate_incoming_path(&folder.to_string_lossy()), None);
        assert_eq!(validate_incoming_path("甲 文档.md"), None);
        assert_eq!(validate_incoming_path(&format!("{a_s}:zone")), None);
        let extended = format!(r"\\?\{}", a_s);
        assert_eq!(validate_incoming_path(&extended).as_deref(), Some(extended.as_str()));
        // 超长路径（>260 字符）不截断
        let long_dir = dir.join("甲".repeat(100)).join("b".repeat(100)).join("c".repeat(100));
        fs::create_dir_all(&long_dir).unwrap();
        let long_file = long_dir.join("长路径.md");
        fs::write(&long_file, "long").unwrap();
        let long_s = long_file.to_string_lossy().into_owned();
        assert!(long_s.chars().count() > 260);
        assert_eq!(validate_incoming_path(&long_s).as_deref(), Some(long_s.as_str()));

        let batch = validate_incoming_paths(&[
            a_s.clone(), b_s.clone(), a_s.clone(), c_s.clone(), b_s.clone(),
        ]).unwrap();
        assert_eq!(batch, vec![a_s.clone(), b_s.clone(), c_s.clone()]);
        // 任一项无效拒绝整批（含目录、非白名单扩展名、缺失文件），不能把无效项转成 activate
        for bad in [
            vec![a_s.clone(), exe.to_string_lossy().into_owned()],
            vec![a_s.clone(), folder.to_string_lossy().into_owned()],
            vec![a_s.clone(), dir.join("missing.md").to_string_lossy().into_owned()],
            vec![a_s.clone(), String::new()],
            vec![a_s.clone(), r"\\.\pipe\evil.md".to_string()],
            Vec::new(),
        ] {
            assert!(validate_incoming_paths(&bad).is_err(), "{bad:?}");
        }
        fs::remove_dir_all(dir).unwrap();
    }

    #[cfg(windows)]
    #[test]
    fn windows_opened_files_state_machine() {
        let mut inner = OpenedFilesInner::default();
        assert!(!inner.closing);
        assert_eq!(try_enqueue_incoming(&mut inner, &["a.md".into()], MAX_PENDING_BYTES), "accepted");
        // 队列字节上限：超限返回 busy 且不入队
        assert_eq!(try_enqueue_incoming(&mut inner, &["b.md".into()], 8), "busy");
        assert_eq!(inner.pending, vec!["a.md".to_string()]);
        // 尚有未取走文件时拒绝进入关闭态，并保持可接收
        assert!(!windows_set_closing_state(&mut inner, true));
        assert!(!inner.closing);
        assert_eq!(try_enqueue_incoming(&mut inner, &["b.md".into()], MAX_PENDING_BYTES), "accepted");
        // 一次性取走并按入队顺序返回
        assert_eq!(windows_take_pending(&mut inner), vec!["a.md".to_string(), "b.md".to_string()]);
        assert!(inner.pending.is_empty());
        assert_eq!(windows_take_pending(&mut inner), Vec::<String>::new());
        // 队列已空才允许进入关闭态；关闭后新文件明确回复 closing 且不入队
        assert!(windows_set_closing_state(&mut inner, true));
        assert!(inner.closing);
        assert_eq!(try_enqueue_incoming(&mut inner, &["c.md".into()], MAX_PENDING_BYTES), "closing");
        assert!(inner.pending.is_empty());
        // closing=false 无条件恢复可接收
        assert!(windows_set_closing_state(&mut inner, false));
        assert!(!inner.closing);
        assert_eq!(try_enqueue_incoming(&mut inner, &["c.md".into()], MAX_PENDING_BYTES), "accepted");
        assert!(!windows_set_closing_state(&mut inner, true));
        assert_eq!(windows_take_pending(&mut inner), vec!["c.md".to_string()]);
        assert!(windows_set_closing_state(&mut inner, true));
    }
}
