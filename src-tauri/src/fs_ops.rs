// 文件读写、目录浏览与图片资源

use base64::Engine;
use encoding_rs::{GBK, UTF_16BE, UTF_16LE, UTF_8};
use serde::Serialize;
use sha1::{Digest, Sha1};
use std::collections::HashMap;
use std::fs;
use std::io::{self, ErrorKind, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{LazyLock, Mutex};
use tauri::Manager;

use crate::common::{
    assets_dir_of, file_fingerprint, has_ext, history_dir, history_root,
    is_assets_dir_name, is_hidden_or_heavy_name, lock_deadline, lock_file_until, normalize_doc_path_key,
    now_ms, open_for_read, sha1_hex, validate_shared_asset_dir_name,
    read_path_limited, read_handle_limited, read_small_file, ReadLimitError, LARGE_FILE_BYTES, MAX_FILE_BYTES,
    DirEntryItem, ImageBase64Resp, ListDirResp, ReadFileResp, WriteFileResp, IMG_EXTS, MD_EXTS,
};
use crate::snapshots::{migrate_history, save_backup_until, save_snapshot_until, SnapshotKind};
use crate::watcher::FileWatcherState;

/// 按 BOM 与编码特征探测并解码：UTF-8 / UTF-16 / GBK(GB18030 兼容子集)
pub fn decode_bytes(buf: &[u8]) -> (String, &'static str) {
    let (text, encoding, _) = decode_with_status(buf);
    (text, encoding)
}

fn decode_with_status(buf: &[u8]) -> (String, &'static str, bool) {
    let (decoder, bytes, label) = if let Some(body) = buf.strip_prefix(b"\xff\xfe") {
        (UTF_16LE, body, "utf-16le")
    } else if let Some(body) = buf.strip_prefix(b"\xfe\xff") {
        (UTF_16BE, body, "utf-16be")
    } else if let Some(body) = buf.strip_prefix(b"\xef\xbb\xbf") {
        (UTF_8, body, "utf8-bom")
    } else if let Ok(text) = std::str::from_utf8(buf) {
        return (text.to_owned(), "utf8", false);
    } else {
        (GBK, buf, "gbk")
    };
    // 已经去掉文件头，正文开头的 U+FEFF 要保留。
    let (text, had_errors) = decoder.decode_without_bom_handling(bytes);
    (text.into_owned(), label, had_errors)
}

#[tauri::command]
pub async fn read_text_file(path: String, small_only: Option<bool>) -> Result<ReadFileResp, String> {
    tauri::async_runtime::spawn_blocking(move || {
        if small_only.unwrap_or(false) { read_text_file_with_options(path, true) } else { read_text_file_sync(path) }
    })
        .await
        .map_err(|e| format!("读取文件失败: {e}"))?
}

fn read_text_file_sync(path: String) -> Result<ReadFileResp, String> {
    read_text_file_with_options(path, false)
}

fn document_error(e: ReadLimitError) -> String {
    if e.missing() { "[MISSING] 原文件已不存在".into() } else { e.message("读取文件失败") }
}

fn read_text_file_with_options(path: String, small_only: bool) -> Result<ReadFileResp, String> {
    let p = PathBuf::from(&path);
    if !has_ext(&p, MD_EXTS) {
        return Err("仅支持打开 Markdown / 文本文件".to_string());
    }
    let buf = if small_only { read_small_file(&p) } else { read_path_limited(&p, MAX_FILE_BYTES) }
        .map_err(document_error)?;
    let (raw, encoding, had_errors) = decode_with_status(&buf);
    let eol = if raw.contains("\r\n") { "CRLF" } else { "LF" };
    let content = normalize_lf(raw);
    if small_only && content.len() as u64 >= LARGE_FILE_BYTES {
        return Err(document_error(ReadLimitError::LargeFile));
    }
    let name = p
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("untitled.md")
        .to_string();
    // 重新打开时以磁盘现状为新原版，不能继续沿用上次编辑的中间稿标记。
    pending_auto().remove(&normalize_doc_path_key(&path));
    Ok(ReadFileResp {
        path,
        disk_bytes: buf.len() as u64,
        fingerprint: file_fingerprint(&buf),
        name,
        content,
        encoding: encoding.to_string(),
        had_errors,
        eol: eol.to_string(),
    })
}

fn normalize_lf(text: String) -> String {
    if text.contains('\r') {
        text.replace("\r\n", "\n").replace('\r', "\n")
    } else {
        text
    }
}

// 只记尚未留档的自动保存版本；重启、重读或外部修改后都重新保护原版。
fn pending_auto() -> std::sync::MutexGuard<'static, HashMap<String, String>> {
    static PENDING: LazyLock<Mutex<HashMap<String, String>>> = LazyLock::new(Mutex::default);
    PENDING.lock().unwrap_or_else(|e| e.into_inner())
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum SaveMode {
    Manual,
    Auto,
    AutoClose,
}

struct SaveOptions<'a> {
    large_file_mode: bool,
    mode: SaveMode,
    expected: Option<&'a str>,
    allow_create: bool,
    create_only: bool,
    eol: Option<&'a str>,
}

#[tauri::command]
pub async fn write_text_file(
    app: tauri::AppHandle,
    path: String,
    content: String,
    eol: Option<String>,
    save_mode: Option<String>,
    expected_fingerprint: Option<String>,
    allow_create: Option<bool>,
    create_only: Option<bool>,
    large_file_mode: Option<bool>,
) -> Result<WriteFileResp, String> {
    let mode = match save_mode.as_deref() {
        None | Some("manual") => SaveMode::Manual,
        Some("auto") => SaveMode::Auto,
        Some("auto-close") => SaveMode::AutoClose,
        _ => return Err("未知的保存方式".into()),
    };
    tauri::async_runtime::spawn_blocking(move || {
        let opts = SaveOptions {
            mode,
            large_file_mode: large_file_mode.unwrap_or(false),
            expected: expected_fingerprint.as_deref(),
            allow_create: allow_create.unwrap_or(mode == SaveMode::Manual),
            create_only: create_only == Some(true),
            eol: eol.as_deref(),
        };
        let watcher = app.try_state::<FileWatcherState>();
        // Windows 改走公共入口，保存历史与设置、草稿、会话锁使用同一固定配置根；macOS 保持原行为
        #[cfg(windows)]
        let dir = crate::common::app_data_dir(&app)?;
        #[cfg(not(windows))]
        let dir = app.path().app_data_dir().map_err(|e| format!("无法获取应用数据目录: {e}"))?;
        write_with_history(&dir, &path, content, opts, watcher.as_deref(), now_ms)
    })
    .await
    .map_err(|e| format!("保存文件任务异常: {e}"))?
}

pub(crate) fn is_link(meta: &fs::Metadata) -> bool {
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

const CREATE_CONFLICT: &str = "[CONFLICT] 目标已存在，已取消新建，请核对磁盘文件";

fn target_bytes(p: &Path, allow_create: bool, create_only: bool) -> Result<Option<Vec<u8>>, String> {
    let meta = match fs::symlink_metadata(p) {
        Ok(_) if create_only => return Err(CREATE_CONFLICT.into()),
        Ok(meta) => meta,
        Err(e) if e.kind() == ErrorKind::NotFound => {
            return if allow_create { Ok(None) } else { Err("[MISSING] 原文件已不存在".into()) };
        }
        Err(e) => return Err(format!("检查原文件失败: {e}")),
    };
    if is_link(&meta) {
        return Err("[SYMLINK] 不能覆盖符号链接，请另存为普通文件".into());
    }
    if !meta.is_file() {
        return Err("保存目标不是普通文件".into());
    }
    if meta.permissions().readonly() {
        return Err("[READONLY] 文件为只读，请另存为或更改权限".into());
    }
    fs::File::options().write(true).open(p).map_err(|e| match e.kind() {
        ErrorKind::PermissionDenied => format!("[READONLY] 没有写入权限: {e}"),
        ErrorKind::NotFound => "[MISSING] 原文件已不存在".into(),
        _ => format!("检查写入权限失败: {e}"),
    })?;
    read_path_limited(p, MAX_FILE_BYTES).map(Some).map_err(document_error)
}

#[cfg(windows)]
fn wide_sibling_paths(path: &Path) -> io::Result<impl Fn(&Path) -> io::Result<Vec<u16>>> {
    use std::os::windows::ffi::OsStrExt;
    // 只解析一次父目录以支持长路径，不跟随正文文件本身的链接。
    let absolute = std::path::absolute(path)?;
    let parent = fs::canonicalize(absolute.parent().ok_or(ErrorKind::InvalidInput)?)?;
    Ok(move |sibling: &Path| {
        let full = parent.join(sibling.file_name().ok_or(ErrorKind::InvalidInput)?);
        let name: Vec<u16> = full.as_os_str().encode_wide().chain([0]).collect();
        if name[..name.len() - 1].contains(&0) { return Err(ErrorKind::InvalidInput.into()); }
        Ok(name)
    })
}

#[cfg(windows)]
fn move_new(src: &Path, dst: &Path) -> io::Result<()> {
    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn MoveFileExW(src: *const u16, dst: *const u16, flags: u32) -> i32;
    }
    let wide = wide_sibling_paths(src)?;
    let src = wide(src)?;
    let dst = wide(dst)?;
    // 不传 MOVEFILE_REPLACE_EXISTING，最后一刻出现的同名文件也不会被覆盖。
    if unsafe { MoveFileExW(src.as_ptr(), dst.as_ptr(), 0) } == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
fn prepare_unix_move(src: &Path, dst: &Path, swap: bool) -> io::Result<impl FnOnce() -> io::Result<()>> {
    use std::os::unix::ffi::OsStrExt;
    let src = std::ffi::CString::new(src.as_os_str().as_bytes())?;
    let dst = std::ffi::CString::new(dst.as_os_str().as_bytes())?;
    Ok(move || {
        // 两个路径在调用期间都有效。文件系统不支持时拒绝操作，避免回退到覆盖式改名。
        #[cfg(target_os = "macos")]
        let rc = unsafe {
            libc::renamex_np(src.as_ptr(), dst.as_ptr(), if swap { libc::RENAME_SWAP } else { libc::RENAME_EXCL })
        };
        #[cfg(target_os = "linux")]
        let rc = unsafe {
            libc::syscall(libc::SYS_renameat2, libc::AT_FDCWD, src.as_ptr(), libc::AT_FDCWD, dst.as_ptr(),
                if swap { libc::RENAME_EXCHANGE } else { libc::RENAME_NOREPLACE })
        };
        if rc == 0 { Ok(()) } else { Err(io::Error::last_os_error()) }
    })
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
fn move_new(src: &Path, dst: &Path) -> io::Result<()> {
    prepare_unix_move(src, dst, false)?()
}

#[cfg(not(any(windows, target_os = "macos", target_os = "linux")))]
fn move_new(src: &Path, dst: &Path) -> io::Result<()> {
    fs::hard_link(src, dst)?;
    fs::remove_file(src)
}

fn confirm_original(p: &Path, tmp: &Path, old: &[u8]) -> Result<(), String> {
    let result = match target_bytes(p, false, false) {
        Ok(Some(bytes)) if bytes == old => return Ok(()),
        Ok(_) => "[CONFLICT] 保存期间磁盘文件已变化，已取消覆盖".into(),
        Err(e) => e,
    };
    let _ = fs::remove_file(tmp);
    Err(result)
}

#[cfg(any(windows, target_os = "macos", target_os = "linux"))]
fn check_replaced(backup: &Path, old: &[u8]) -> Result<(), String> {
    let conflict = || format!("[CONFLICT] 新稿已写入，但原文件仍在使用、内容变化或无法核对，请检查外部版本备份 {}", backup.display());
    let mut options = fs::File::options();
    options.read(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        // 同时取得读取和删除权限。只共享读，已有写句柄会让打开失败。
        const GENERIC_READ_DELETE: u32 = 0x8000_0000 | 0x0001_0000;
        const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;
        options.access_mode(GENERIC_READ_DELETE).share_mode(1).custom_flags(FILE_FLAG_OPEN_REPARSE_POINT);
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    let mut file = options.open(backup).map_err(|_| conflict())?;
    let meta = file.metadata().map_err(|_| conflict())?;
    if !meta.is_file() || is_link(&meta) || meta.len() != old.len() as u64 { return Err(conflict()); }
    #[cfg(unix)]
    file.try_lock().map_err(|_| conflict())?;
    // old 已通过指纹核对，直接从受保护的句柄逐字节核对，失败时不标记删除。
    let bytes = read_handle_limited(&mut file, meta.len().min(MAX_FILE_BYTES)).map_err(|_| conflict())?;
    if bytes != old { return Err(conflict()); }
    #[cfg(windows)]
    {
        use std::os::windows::io::AsRawHandle;
        #[link(name = "kernel32")]
        unsafe extern "system" {
            fn SetFileInformationByHandle(handle: *mut std::ffi::c_void, class: i32,
                info: *const std::ffi::c_void, size: u32) -> i32;
        }
        // 只在核对成功后标记当前句柄指向的文件，关句柄时由系统删除。
        const FILE_DISPOSITION_INFO: i32 = 4;
        let delete: u8 = 1;
        let ok = unsafe { SetFileInformationByHandle(file.as_raw_handle(), FILE_DISPOSITION_INFO,
            std::ptr::from_ref(&delete).cast(), 1) };
        if ok == 0 { return Err(conflict()); }
    }
    #[cfg(unix)]
    {
        if !same_backup_metadata(backup, &meta) { return Err(conflict()); }
        // Unix 文件锁只能约束配合加锁的程序，给仍持有旧句柄的写入者留出时间。
        let path = backup.to_owned();
        let fingerprint = file_fingerprint(old);
        let _ = std::thread::Builder::new().spawn(move || {
            std::thread::sleep(std::time::Duration::from_secs(10));
            cleanup_swapped_backup(&path, &mut file, &meta, &fingerprint);
        });
    }
    Ok(())
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
fn cleanup_swapped_backup(path: &Path, file: &mut fs::File, before: &fs::Metadata, expected: &str) {
    use std::io::Seek;
    // 同一时钟刻度内等长改写可能不改变时间戳，删除前仍要从原句柄复核内容。
    if same_backup_metadata(path, before) && file.rewind().is_ok()
        && read_handle_limited(file, before.len().min(MAX_FILE_BYTES)).is_ok_and(|bytes| file_fingerprint(&bytes) == expected)
        && same_backup_metadata(path, before)
    {
        let _ = fs::remove_file(path);
    }
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
fn same_backup_metadata(path: &Path, before: &fs::Metadata) -> bool {
    use std::os::unix::fs::MetadataExt;
    let stamp = |m: &fs::Metadata| (m.dev(), m.ino(), m.len(), m.mtime(), m.mtime_nsec(), m.ctime(), m.ctime_nsec());
    fs::symlink_metadata(path).is_ok_and(|now| stamp(&now) == stamp(before))
}

#[cfg(windows)]
fn replacement_error(p: &Path, tmp: &Path, backup: &Path, old: &[u8], err: io::Error) -> String {
    // 1176/1177 时不能假设原件还在原处，也不能删除任何可能用于恢复的文件。
    if !matches!(err.raw_os_error(), Some(1176 | 1177)) {
        if fs::symlink_metadata(p).is_err_and(|e| e.kind() == ErrorKind::NotFound)
            && fs::symlink_metadata(backup).is_ok_and(|m| m.is_file() && !is_link(&m))
        {
            // 恢复也不能覆盖其他进程刚放回去的文件。
            let _ = move_new(backup, p);
        }
        if fs::symlink_metadata(p).is_ok_and(|m| m.is_file() && !is_link(&m))
            && read_path_limited(p, MAX_FILE_BYTES).is_ok_and(|bytes| bytes == old)
            && fs::symlink_metadata(backup).is_err_and(|e| e.kind() == ErrorKind::NotFound)
        {
            let _ = fs::remove_file(tmp);
            return format!("替换正文失败: {err}，原文件仍在 {}", p.display());
        }
    }
    format!("替换正文失败: {err}，请检查原文件 {}、备份路径 {} 和临时文件 {}，未清理恢复文件",
        p.display(), backup.display(), tmp.display())
}

#[cfg(windows)]
fn replace_existing(tmp: &Path, p: &Path, old: &[u8], after_check: impl FnOnce()) -> Result<(), String> {
    use std::ptr::null;
    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn ReplaceFileW(
            original: *const u16, replacement: *const u16, backup: *const u16,
            flags: u32, exclude: *const std::ffi::c_void, reserved: *const std::ffi::c_void,
        ) -> i32;
    }
    // 临时文件名已用进程号、时间和序号区分，备份沿用同一个唯一编号。
    let backup = tmp.with_extension("bak");
    let paths = (|| -> io::Result<_> {
        match fs::symlink_metadata(&backup) {
            Err(e) if e.kind() == ErrorKind::NotFound => (),
            Err(e) => return Err(e),
            Ok(_) => return Err(ErrorKind::AlreadyExists.into()),
        }
        let wide = wide_sibling_paths(p)?;
        Ok((wide(p)?, wide(tmp)?, wide(&backup)?))
    })();
    let (original, replacement, backup_name) = paths.map_err(|e| {
        let _ = fs::remove_file(tmp);
        format!("准备替换正文失败: {e}")
    })?;
    confirm_original(p, tmp, old)?;
    after_check();
    // 三个路径均以 NUL 结尾并存活到调用结束，让系统在替换时备份原件。
    let ok = unsafe { ReplaceFileW(original.as_ptr(), replacement.as_ptr(), backup_name.as_ptr(), 0, null(), null()) };
    if ok == 0 {
        let err = io::Error::last_os_error();
        return Err(replacement_error(p, tmp, &backup, old, err));
    }
    check_replaced(&backup, old)
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
fn replace_existing(tmp: &Path, p: &Path, old: &[u8], after_check: impl FnOnce()) -> Result<(), String> {
    let fail = |e| {
        let _ = fs::remove_file(tmp);
        format!("无法安全交换正文，已取消替换: {e}")
    };
    let swap = prepare_unix_move(tmp, p, true).map_err(fail)?;
    confirm_original(p, tmp, old)?;
    after_check();
    swap().map_err(fail)?;
    // 交换后临时路径指向刚被换出的版本。
    check_replaced(tmp, old)
}

#[cfg(not(any(windows, target_os = "macos", target_os = "linux")))]
fn replace_existing(tmp: &Path, _: &Path, _: &[u8], _: impl FnOnce()) -> Result<(), String> {
    let _ = fs::remove_file(tmp);
    Err("当前系统不支持安全交换正文，请另存为新文件".into())
}

const INDEX_AUTO_PAUSED: &str = "历史索引过大，自动保存已暂停，原文件未改动";
const OUTPUT_TOO_LARGE: &str = "[OUTPUT_TOO_LARGE] 保存后超过 10 MB，原文件未改动。请拆分后保存，当前内容仍在编辑器中。";
const LARGE_AUTO: &str = "[LARGE_FILE] 文件较大，请手动保存";

fn check_output(len: usize) -> Result<(), String> {
    if len as u64 > MAX_FILE_BYTES { Err(OUTPUT_TOO_LARGE.into()) } else { Ok(()) }
}

fn atomic_write_doc(
    p: &Path,
    old: Option<&[u8]>,
    out: &[u8],
    watcher: Option<&FileWatcherState>,
    fingerprint: &str,
) -> Result<(), String> {
    check_output(out.len())?;
    static NEXT: AtomicU64 = AtomicU64::new(0);
    let id = NEXT.fetch_add(1, Ordering::Relaxed);
    let tmp = p.with_file_name(format!(".blue-{}-{}-{id}.tmp", std::process::id(), now_ms()));
    let mut file = fs::File::create_new(&tmp).map_err(|e| format!("创建正文临时文件失败: {e}"))?;
    let result = (|| {
        #[cfg(unix)]
        if old.is_some() {
            let meta = fs::symlink_metadata(p).map_err(|e| format!("读取原文件权限失败: {e}"))?;
            file.set_permissions(meta.permissions()).map_err(|e| format!("保留原文件权限失败: {e}"))?;
        }
        file.write_all(out).and_then(|_| file.sync_all()).map_err(|e| format!("写入正文临时文件失败: {e}"))?;
        drop(file);
        if old.is_none() {
            target_bytes(p, true, true)?;
        }
        Ok::<(), String>(())
    })();
    if let Err(e) = result {
        let _ = fs::remove_file(tmp);
        return Err(e);
    }
    // 替换前先记下本次写入的指纹；写失败时只撤销这一次的预标记，不动更晚的写入。
    let pre_mark = watcher.and_then(|w| w.mark_internal_write_fingerprint(p, fingerprint));
    // 从这里起由替换函数决定是否清理临时文件，避免误删 Windows 恢复所需的副本。
    let replaced = if let Some(old) = old {
        replace_existing(&tmp, p, old, || {})
    } else if let Err(e) = move_new(&tmp, p) {
        let _ = fs::remove_file(tmp);
        Err(if e.kind() == ErrorKind::AlreadyExists || fs::symlink_metadata(p).is_ok() {
            CREATE_CONFLICT.into()
        } else {
            format!("新建正文失败: {e}")
        })
    } else {
        Ok(())
    };
    if let Err(e) = replaced {
        if let (Some(watcher), Some(ticket)) = (watcher, &pre_mark) {
            watcher.revoke_internal_write(ticket);
        }
        return Err(e);
    }
    if let Some(watcher) = watcher {
        watcher.mark_internal_write_fingerprint(p, fingerprint);
    }
    Ok(())
}

fn write_with_history(
    app_dir: &Path,
    path: &str,
    content: String,
    opts: SaveOptions<'_>,
    watcher: Option<&FileWatcherState>,
    clock: impl Fn() -> u64,
) -> Result<WriteFileResp, String> {
    let p = Path::new(path);
    if !has_ext(p, MD_EXTS) {
        return Err("仅支持保存 Markdown / 文本文件".to_string());
    }
    let content = normalize_lf(content);
    check_output(content.len())?;
    let crlf;
    let out = if opts.eol == Some("CRLF") {
        let extra = content.bytes().filter(|&b| b == b'\n').count();
        check_output(content.len().checked_add(extra).ok_or(OUTPUT_TOO_LARGE)?)?;
        crlf = content.replace('\n', "\r\n");
        crlf.as_bytes()
    } else {
        content.as_bytes()
    };
    check_output(out.len())?;
    let mut protected = opts.large_file_mode || out.len() as u64 >= LARGE_FILE_BYTES;
    let auto = opts.mode != SaveMode::Manual;
    if auto && protected { return Err(LARGE_AUTO.into()); }
    if auto && opts.expected.is_none_or(|fp| fp.trim().is_empty()) {
        return Err("[CONFLICT] 自动保存缺少原文件指纹，请重新核对磁盘文件".into());
    }
    // 始终先锁正文，快照内部再锁历史；两个锁都不依赖会被替换的文件。
    let deadline = lock_deadline();
    fs::create_dir_all(app_dir).map_err(|e| format!("创建应用数据目录失败: {e}"))?;
    let _lock = lock_file_until(&app_dir.join(".doc-write.lock"), deadline, "文件")?;
    let root = app_dir.join("history");
    let key = normalize_doc_path_key(path);
    let allow_create = !auto && opts.allow_create && opts.expected.is_none();
    let old = target_bytes(p, allow_create, opts.create_only)?;
    let mut snapshot_error = None;
    if let Some(raw) = &old {
        let (decoded, encoding, had_errors) = decode_with_status(raw);
        let original = normalize_lf(decoded);
        protected |= raw.len() as u64 >= LARGE_FILE_BYTES || original.len() as u64 >= LARGE_FILE_BYTES;
        if auto && protected { return Err(LARGE_AUTO.into()); }
        if auto && raw.contains(&0) {
            return Err("[ENCODING] 原文件含空字节，已取消自动保存，请确认编码后手动保存".into());
        }
        let preserve_raw = encoding != "utf8" || had_errors || raw.contains(&0);
        if auto && encoding != "utf8" {
            return Err(format!("[ENCODING] 原文件编码为 {encoding}，自动保存仅支持无 BOM 的 UTF-8，请手动保存"));
        }
        let current = file_fingerprint(raw);
        if opts.expected.is_some_and(|expected| expected != current) {
            return Err("[CONFLICT] 磁盘文件已变化，请核对后再保存".into());
        }
        if protected && preserve_raw {
            return Err("[ENCODING] 原编码需要保留，较大文件已暂停历史备份，请另存为新文件".into());
        }
        let intermediate = if !protected && pending_auto().get(&key) == Some(&current) {
            // 跳过中间版本的备份时，仍要在覆盖正文前核对新旧历史元数据大小。
            let dir = history_dir(&root, path);
            let mut has_index = false;
            for name in ["index.json", "meta.json"] {
                if let Ok(meta) = fs::metadata(dir.join(name)) {
                    if !meta.is_file() { continue; }
                    if auto && meta.len() > MAX_FILE_BYTES { return Err(INDEX_AUTO_PAUSED.into()); }
                    has_index |= name == "index.json";
                }
            }
            has_index
        } else { false };
        if !protected && (!intermediate || preserve_raw) {
            let bytes = preserve_raw.then_some(raw.as_slice());
            if let Err(e) = save_backup_until(&root, path, &original, bytes, clock(), deadline) {
                let e = if e == crate::snapshots::INDEX_TOO_LARGE {
                    if opts.mode != SaveMode::Manual {
                        return Err(INDEX_AUTO_PAUSED.into());
                    }
                    "历史索引过大".to_owned()
                } else if e.starts_with("[TOO_LARGE]") {
                    "历史备份文件过大".to_owned()
                } else { e };
                if preserve_raw {
                    return Err(format!("原始字节备份失败，已取消覆盖，请另存为新文件: {e}"));
                }
                if opts.mode != SaveMode::Manual {
                    return Err(format!("保存原版备份失败，已取消自动保存: {e}"));
                }
                snapshot_error = Some(format!("原版备份失败: {e}"));
            }
        }
    } else if let Some(parent) = p.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("创建目录失败: {e}"))?;
    }
    let fingerprint = file_fingerprint(out);
    atomic_write_doc(p, old.as_deref(), out, watcher, &fingerprint)?;
    let kind = if opts.mode == SaveMode::Auto { SnapshotKind::AutoDoc } else { SnapshotKind::Doc };
    let status = if protected {
        "skipped".into()
    } else {
        save_snapshot_until(&root, path, &content, kind, clock(), deadline).unwrap_or_else(|e| {
            snapshot_error = Some(if e == crate::snapshots::INDEX_TOO_LARGE {
                "正文已保存，但历史索引过大，本次未写入历史记录".into()
            } else { e });
            "failed".to_owned()
        })
    };
    if status == "throttled" {
        pending_auto().insert(key, fingerprint.clone());
    } else {
        pending_auto().remove(&key);
    }
    Ok(WriteFileResp {
        disk_bytes: out.len() as u64,
        fingerprint,
        snapshot_status: if snapshot_error.is_some() { "failed".into() } else { status },
        snapshot_error,
    })
}

#[tauri::command]
pub fn write_binary_file(path: String, bytes: Vec<u8>) -> Result<(), String> {
    let p = PathBuf::from(&path);
    if has_ext(&p, MD_EXTS) { return Err("导出文件不能覆盖文稿，请更换文件名".into()); }
    if let Some(parent) = p.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("创建目录失败: {e}"))?;
    }
    fs::write(&p, bytes).map_err(|e| format!("写入文件失败: {e}"))
}

#[tauri::command]
pub async fn list_dir(dir: String) -> Result<ListDirResp, String> {
    tauri::async_runtime::spawn_blocking(move || list_dir_sync(dir))
        .await
        .map_err(|e| format!("读取目录失败: {e}"))?
}

fn list_dir_sync(dir: String) -> Result<ListDirResp, String> {
    let p = PathBuf::from(&dir);
    let mut dirs = Vec::new();
    let mut files = Vec::new();
    let entries = fs::read_dir(&p).map_err(|e| format!("读取目录失败: {e}"))?;
    // 枚举中途失败或取不到类型时整目录返回错误，由前端保留上次成功的快照，不能当成条目被删除。
    for ent in entries {
        let ent = ent.map_err(|e| format!("读取目录失败: {e}"))?;
        let name = ent.file_name().to_string_lossy().to_string();
        if is_hidden_or_heavy_name(&name) {
            continue;
        }
        let full = ent.path();
        let full_str = full.to_string_lossy().to_string();
        let ft = ent.file_type().map_err(|e| format!("读取目录失败: {e}"))?;
        if ft.is_dir() && !is_assets_dir_name(&name) {
            dirs.push(DirEntryItem {
                name,
                path: full_str,
            });
        } else if ft.is_file() && has_ext(&full, MD_EXTS) {
            files.push(DirEntryItem {
                name,
                path: full_str,
            });
        }
    }
    // 先按小写比较；大小写不同但排序相同的名称再用原名区分，避免大小写敏感卷顺序随机。
    let by_name = |a: &DirEntryItem, b: &DirEntryItem| {
        a.name
            .to_lowercase()
            .cmp(&b.name.to_lowercase())
            .then_with(|| a.name.cmp(&b.name))
    };
    dirs.sort_by(by_name);
    files.sort_by(by_name);
    Ok(ListDirResp {
        path: dir,
        dirs,
        files,
    })
}

// ---------- 只读指纹核对 ----------

const FINGERPRINT_INVALID_PATH: &str = "[INVALID_PATH] 文件路径无效";
const FINGERPRINT_UNSUPPORTED: &str = "[UNSUPPORTED] 仅支持打开 Markdown / 文本文件";
const FINGERPRINT_NOT_FILE: &str = "[NOT_FILE] 只能读取普通文件";
const FINGERPRINT_READ_FAILED: &str = "[READ_FAILED] 无法核对磁盘文件";
const FINGERPRINT_CHANGED: &str = "[FILE_CHANGED] 文件正在变化，请稍后再试";
/// 指纹流式读取的分块大小
const FINGERPRINT_CHUNK_BYTES: usize = 64 * 1024;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileFingerprintResp {
    pub exists: bool,
    pub fingerprint: Option<String>,
    pub disk_bytes: u64,
    pub too_large: bool,
}

impl FileFingerprintResp {
    fn missing() -> Self {
        Self {
            exists: false,
            fingerprint: None,
            disk_bytes: 0,
            too_large: false,
        }
    }

    fn too_large(disk_bytes: u64) -> Self {
        Self {
            exists: true,
            fingerprint: None,
            disk_bytes,
            too_large: true,
        }
    }
}

#[cfg(test)]
thread_local! {
    /// 测试用：累计从磁盘句柄实际读到的字节数
    static FINGERPRINT_READ_BYTES: std::cell::Cell<u64> = const { std::cell::Cell::new(0) };
    /// 测试用：每读完一个 64 KiB 分块后回调，可模拟读取中途文件增长
    static FINGERPRINT_AFTER_CHUNK: std::cell::RefCell<Option<Box<dyn FnMut(&Path, u64)>>> =
        const { std::cell::RefCell::new(None) };
}

#[cfg(test)]
pub(crate) fn set_fingerprint_after_chunk(hook: Option<Box<dyn FnMut(&Path, u64)>>) {
    FINGERPRINT_AFTER_CHUNK.with(|h| *h.borrow_mut() = hook);
}

fn validate_fingerprint_path(path: &str) -> Result<PathBuf, String> {
    if path.is_empty() || path.contains('\0') {
        return Err(FINGERPRINT_INVALID_PATH.into());
    }
    let p = PathBuf::from(path);
    if p.file_name().is_none_or(|name| name.is_empty()) {
        return Err(FINGERPRINT_INVALID_PATH.into());
    }
    if !has_ext(&p, MD_EXTS) {
        return Err(FINGERPRINT_UNSUPPORTED.into());
    }
    Ok(p)
}

enum FingerprintSample {
    Stable { fingerprint: String, disk_bytes: u64 },
    TooLarge(u64),
    Missing,
    Unstable,
}

/// 文件唯一身份：Windows 用卷标识 + 文件 ID（NTFS 文件索引），Unix 用 (dev, ino)。
/// 同一个文件被删除替换后，即使长度与时间戳完全一致，这个身份也会变化。
#[derive(Clone, Copy, PartialEq, Eq)]
enum FileIdentity {
    #[cfg(windows)]
    Windows { volume_serial: u32, file_index: u64 },
    #[cfg(unix)]
    Unix { dev: u64, ino: u64 },
}

#[cfg(windows)]
fn file_identity(file: &fs::File) -> Option<FileIdentity> {
    let (volume_serial, file_index) = crate::common::windows_file_identity(file)?;
    Some(FileIdentity::Windows { volume_serial, file_index })
}

#[cfg(unix)]
fn file_identity(file: &fs::File) -> Option<FileIdentity> {
    use std::os::unix::fs::MetadataExt;
    let meta = file.metadata().ok()?;
    Some(FileIdentity::Unix { dev: meta.dev(), ino: meta.ino() })
}

/// 对比长度与修改时间；任何一项读不出来或对不上都按不稳定处理，绝不当作稳定结果。
fn fingerprint_metadata_stable(
    before: &fs::Metadata,
    after: &fs::Metadata,
    path_meta: &fs::Metadata,
    read_bytes: u64,
) -> bool {
    if !path_meta.is_file() {
        return false;
    }
    if after.len() != before.len() || path_meta.len() != before.len() || read_bytes != before.len() {
        return false;
    }
    let (Ok(before_mtime), Ok(after_mtime), Ok(path_mtime)) =
        (before.modified(), after.modified(), path_meta.modified())
    else {
        return false;
    };
    before_mtime == after_mtime && before_mtime == path_mtime
}

/// 重新打开路径当前指向的文件，核对它与正在读取的句柄是否仍是同一个文件，并返回当前实际长度。
/// 任何一步失败都返回 None，由调用方按不稳定处理。
fn current_path_len_if_same_file(p: &Path, handle: &fs::File) -> Option<u64> {
    let path_file = open_for_read(p).ok()?;
    let path_meta = path_file.metadata().ok()?;
    if !path_meta.is_file() {
        return None;
    }
    let handle_id = file_identity(handle)?;
    let path_id = file_identity(&path_file)?;
    if handle_id != path_id {
        return None;
    }
    Some(path_meta.len())
}

/// 只读核对一次文件内容：64 KiB 分块流式计算原始字节 SHA-1；超过上限立刻停止并回报实际长度，
/// 不解码、不统一换行、不碰自动保存与历史状态。
fn sample_fingerprint_once(p: &Path) -> Result<FingerprintSample, String> {
    let mut file = match open_for_read(p) {
        Ok(file) => file,
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(FingerprintSample::Missing),
        Err(_) => return Err(FINGERPRINT_READ_FAILED.into()),
    };
    let before = match file.metadata() {
        Ok(meta) => meta,
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(FingerprintSample::Missing),
        Err(_) => return Err(FINGERPRINT_READ_FAILED.into()),
    };
    if !before.is_file() {
        return Err(FINGERPRINT_NOT_FILE.into());
    }
    if before.len() > MAX_FILE_BYTES {
        // 初查已超限：完全不读正文，只回报元数据长度。
        return Ok(FingerprintSample::TooLarge(before.len()));
    }
    let Some(before_id) = file_identity(&file) else {
        return Ok(FingerprintSample::Unstable);
    };
    let mut hasher = Sha1::new();
    let mut buf = [0u8; FINGERPRINT_CHUNK_BYTES];
    let mut total: u64 = 0;
    while total <= MAX_FILE_BYTES {
        let remaining = MAX_FILE_BYTES + 1 - total;
        let want = (FINGERPRINT_CHUNK_BYTES as u64).min(remaining) as usize;
        let n = match file.read(&mut buf[..want]) {
            Ok(0) => break,
            Ok(n) => n,
            Err(e) if e.kind() == ErrorKind::Interrupted => continue,
            Err(_) => return Err(FINGERPRINT_READ_FAILED.into()),
        };
        hasher.update(&buf[..n]);
        total += n as u64;
        #[cfg(test)]
        {
            FINGERPRINT_READ_BYTES.with(|c| c.set(c.get() + n as u64));
            let hook = FINGERPRINT_AFTER_CHUNK.with(|h| h.borrow_mut().take());
            if let Some(mut hook) = hook {
                hook(p, total);
                FINGERPRINT_AFTER_CHUNK.with(|h| *h.borrow_mut() = Some(hook));
            }
        }
        if total > MAX_FILE_BYTES {
            // 读中累计超限：先核对路径当前是否仍指向同一个文件、当前实际长度是多少。
            // 只有仍是同一文件且当前长度确实超过上限才报超限；换件或已缩回上限内都重新打开重读一次。
            if let Some(actual_len) = current_path_len_if_same_file(p, &file) {
                if actual_len > MAX_FILE_BYTES {
                    return Ok(FingerprintSample::TooLarge(actual_len));
                }
            }
            return Ok(FingerprintSample::Unstable);
        }
    }
    let after = match file.metadata() {
        Ok(meta) => meta,
        Err(_) => return Ok(FingerprintSample::Unstable),
    };
    let Some(after_id) = file_identity(&file) else {
        return Ok(FingerprintSample::Unstable);
    };
    if after_id != before_id {
        return Ok(FingerprintSample::Unstable);
    }
    // 重新打开路径当前文件，比对卷标识 + 文件 ID；读中替换成同长度同时间戳的文件也会被拦下
    let Ok(path_file) = open_for_read(p) else {
        return Ok(FingerprintSample::Unstable);
    };
    let Ok(path_meta) = path_file.metadata() else {
        return Ok(FingerprintSample::Unstable);
    };
    let Some(path_id) = file_identity(&path_file) else {
        return Ok(FingerprintSample::Unstable);
    };
    if path_id != after_id {
        return Ok(FingerprintSample::Unstable);
    }
    if !fingerprint_metadata_stable(&before, &after, &path_meta, total) {
        return Ok(FingerprintSample::Unstable);
    }
    Ok(FingerprintSample::Stable {
        fingerprint: sha1_hex(hasher.finalize()),
        disk_bytes: total,
    })
}

/// 同步只读指纹核对；命令和监听器复核共用这一份实现。
pub(crate) fn stat_file_fingerprint_sync(path: &str) -> Result<FileFingerprintResp, String> {
    let p = validate_fingerprint_path(path)?;
    match fs::metadata(&p) {
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(FileFingerprintResp::missing()),
        Err(_) => return Err(FINGERPRINT_READ_FAILED.into()),
        Ok(meta) => {
            if !meta.is_file() {
                return Err(FINGERPRINT_NOT_FILE.into());
            }
            if meta.len() > MAX_FILE_BYTES {
                return Ok(FileFingerprintResp::too_large(meta.len()));
            }
        }
    }
    // 读取前后不一致时重新打开复核一次，仍不稳定才报文件正在变化。
    for _ in 0..2 {
        match sample_fingerprint_once(&p)? {
            FingerprintSample::Stable { fingerprint, disk_bytes } => {
                return Ok(FileFingerprintResp {
                    exists: true,
                    fingerprint: Some(fingerprint),
                    disk_bytes,
                    too_large: false,
                });
            }
            FingerprintSample::TooLarge(size) => return Ok(FileFingerprintResp::too_large(size)),
            FingerprintSample::Missing => return Ok(FileFingerprintResp::missing()),
            FingerprintSample::Unstable => {}
        }
    }
    Err(FINGERPRINT_CHANGED.into())
}

#[tauri::command]
pub async fn stat_file_fingerprint(path: String) -> Result<FileFingerprintResp, String> {
    tauri::async_runtime::spawn_blocking(move || stat_file_fingerprint_sync(&path))
        .await
        .map_err(|_| FINGERPRINT_READ_FAILED.to_string())?
}

#[tauri::command]
pub fn create_file(dir: String, name: String) -> Result<String, String> {
    let safe_name = if name.contains('.') {
        name
    } else {
        format!("{name}.md")
    };
    let p = PathBuf::from(&dir).join(&safe_name);
    fs::OpenOptions::new().write(true).create_new(true).open(&p).map_err(|e| {
        if e.kind() == ErrorKind::AlreadyExists || fs::symlink_metadata(&p).is_ok() {
            "已存在同名文件，请换个名称".to_owned()
        } else {
            format!("创建文件失败: {e}")
        }
    })?;
    Ok(p.to_string_lossy().to_string())
}

#[tauri::command]
pub fn create_dir(dir: String, name: String) -> Result<String, String> {
    let target = PathBuf::from(dir).join(name);
    // 由系统一次完成检查和创建，并发导出时只有一个实例能取得这个目录。
    fs::create_dir(&target).map_err(|e| {
        if e.kind() == ErrorKind::AlreadyExists {
            "已存在同名文件夹".to_owned()
        } else {
            format!("创建文件夹失败: {e}")
        }
    })?;
    Ok(target.to_string_lossy().to_string())
}

#[tauri::command]
pub fn rename_item(app: tauri::AppHandle, from: String, new_name: String) -> Result<String, String> {
    let (dst_str, is_dir) = rename_on_disk(&from, &new_name)?;
    if let Err(e) = history_root(&app).and_then(|root| migrate_history(&root, &from, &dst_str, is_dir)) {
        // 正文已改名，仍须把新路径交给前端，以免下次保存又写回旧位置。
        eprintln!("已重命名，但迁移历史失败: {e}");
    }
    Ok(dst_str)
}

fn rename_on_disk(from: &str, new_name: &str) -> Result<(String, bool), String> {
    let src = PathBuf::from(from);
    let Some(parent) = src.parent() else {
        return Err("无效路径".to_string());
    };
    if Path::new(new_name).file_name() != Some(std::ffi::OsStr::new(new_name)) {
        return Err("请输入有效的文件名".into());
    }
    let dst = parent.join(new_name);
    let is_dir = src.is_dir();
    move_new(&src, &dst).map_err(|e| {
        if e.kind() == ErrorKind::AlreadyExists || fs::symlink_metadata(&dst).is_ok() {
            "目标名称已存在，请换个名称".to_owned()
        } else {
            format!("重命名失败: {e}")
        }
    })?;
    // 正文和其他文档可能仍引用原图片目录，改名时保留它。
    Ok((dst.to_string_lossy().into_owned(), is_dir))
}

#[tauri::command]
pub fn delete_item(path: String) -> Result<(), String> {
    let p = PathBuf::from(&path);
    if p.is_dir() {
        fs::remove_dir_all(&p).map_err(|e| format!("删除目录失败: {e}"))
    } else {
        fs::remove_file(&p).map_err(|e| format!("删除文件失败: {e}"))
    }
}

/// 解析并准备文档对应的图片目录，沿用按文档分开或共用目录的既有校验规则。
pub(crate) fn resolve_asset_dir(
    doc: &Path,
    asset_dir_mode: Option<&str>,
    asset_dir_name: Option<&str>,
) -> Result<PathBuf, String> {
    match asset_dir_mode {
        None | Some("per-doc") => {
            let dir = assets_dir_of(doc);
            fs::create_dir_all(&dir).map_err(|e| format!("创建图片目录失败: {e}"))?;
            Ok(dir)
        }
        Some("shared") => {
            let name = validate_shared_asset_dir_name(asset_dir_name)?;
            let dir = doc.parent().ok_or("文档路径无效")?.join(name);
            match fs::create_dir(&dir) {
                Ok(()) => (),
                Err(e) if e.kind() == ErrorKind::AlreadyExists => (),
                Err(e) => return Err(format!("创建共用图片目录失败: {e}")),
            }
            let meta = fs::symlink_metadata(&dir).map_err(|e| format!("检查共用图片目录失败: {e}"))?;
            if is_link(&meta) || !meta.is_dir() {
                return Err("共用图片目录必须是普通文件夹，不能是链接或联接点".into());
            }
            Ok(dir)
        }
        _ => Err("未知的图片目录模式".into()),
    }
}

#[tauri::command]
pub fn save_asset(
    doc_path: String,
    file_name: String,
    bytes: Vec<u8>,
    asset_dir_mode: Option<String>,
    asset_dir_name: Option<String>,
) -> Result<String, String> {
    let doc = Path::new(&doc_path);
    let dir = resolve_asset_dir(doc, asset_dir_mode.as_deref(), asset_dir_name.as_deref())?;
    write_asset(&dir, &file_name, &bytes, now_ms())
}

pub(crate) fn write_asset(dir: &Path, file_name: &str, bytes: &[u8], ts: u64) -> Result<String, String> {
    let safe: String = file_name
        .chars()
        .map(|c| {
            if c.is_alphanumeric() || c == '.' || c == '-' || c == '_' || ('\u{4e00}'..='\u{9fff}').contains(&c) {
                c
            } else {
                '_'
            }
        })
        .collect();
    let safe = safe.trim_end_matches('.');
    let name = if safe.is_empty() { "img.png" } else { safe };
    let base = format!("{ts}-{name}");
    let (stem, ext) = base.rfind('.').map_or((base.as_str(), ""), |i| base.split_at(i));
    let dir_name = dir.file_name().and_then(|s| s.to_str()).ok_or("图片目录名无效")?;
    let mut seq = 0u64;
    loop {
        let final_name = if seq == 0 { base.clone() } else { format!("{stem}-{seq}{ext}") };
        let dest = dir.join(&final_name);
        match fs::File::create_new(&dest) {
            Ok(mut file) => {
                if let Err(e) = file.write_all(bytes) {
                    drop(file);
                    let _ = fs::remove_file(dest);
                    return Err(format!("保存图片失败: {e}"));
                }
                return Ok(format!("{dir_name}/{final_name}"));
            }
            Err(e) if e.kind() == ErrorKind::AlreadyExists => seq += 1,
            Err(e) => return Err(format!("创建图片文件失败: {e}")),
        }
    }
}

#[tauri::command]
pub async fn read_image_base64(path: String) -> Result<ImageBase64Resp, String> {
    let p = PathBuf::from(&path);
    if !has_ext(&p, IMG_EXTS) {
        return Err("仅允许读取图片文件".to_string());
    }
    // 大图读取与编码放到阻塞线程，避免卡住界面
    tauri::async_runtime::spawn_blocking(move || -> Result<ImageBase64Resp, String> {
        let buf = read_path_limited(&p, MAX_FILE_BYTES).map_err(|e| match e {
            ReadLimitError::TooLarge(_) | ReadLimitError::Grew => "[TOO_LARGE] 图片超过 10 MB，无法内嵌".into(),
            _ => e.message("读取图片失败"),
        })?;
        let ext = p
            .extension()
            .and_then(|e| e.to_str())
            .unwrap_or("png")
            .to_lowercase();
        let mime = match ext.as_str() {
            "jpg" | "jpeg" => "image/jpeg",
            "gif" => "image/gif",
            "webp" => "image/webp",
            "svg" => "image/svg+xml",
            "bmp" => "image/bmp",
            "ico" => "image/x-icon",
            "avif" => "image/avif",
            _ => "image/png",
        };
        Ok(ImageBase64Resp {
            mime: mime.to_string(),
            base64: base64::engine::general_purpose::STANDARD.encode(buf),
        })
    })
    .await
    .map_err(|e| format!("读取图片任务异常: {e}"))?
}

#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum DroppedPathKind {
    Markdown,
    Directory,
    Image,
    Unsupported,
    Unavailable,
}

#[derive(Serialize)]
pub struct ClassifiedDroppedPath {
    pub path: String,
    pub kind: DroppedPathKind,
}

fn classify_with_metadata(
    paths: Vec<String>,
    metadata: impl Fn(&Path) -> std::io::Result<fs::Metadata>,
) -> Vec<ClassifiedDroppedPath> {
    use DroppedPathKind::*;
    paths
        .into_iter()
        .map(|path| {
            let p = Path::new(&path);
            let kind = match metadata(p) {
                Err(_) => Unavailable,
                Ok(meta) if meta.is_dir() => Directory,
                Ok(meta) if meta.is_file() => {
                    if has_ext(p, MD_EXTS) {
                        Markdown
                    } else if has_ext(p, IMG_EXTS) {
                        Image
                    } else {
                        Unsupported
                    }
                }
                Ok(_) => Unsupported,
            };
            ClassifiedDroppedPath { path, kind }
        })
        .collect()
}

fn classify_dropped_paths_sync(paths: Vec<String>) -> Vec<ClassifiedDroppedPath> {
    classify_with_metadata(paths, |p| fs::metadata(p))
}

#[tauri::command]
pub async fn classify_dropped_paths(
    paths: Vec<String>,
) -> Result<Vec<ClassifiedDroppedPath>, String> {
    tauri::async_runtime::spawn_blocking(move || classify_dropped_paths_sync(paths))
        .await
        .map_err(|e| format!("拖放路径分类任务异常: {e}"))
}

#[cfg(test)]
mod drop_classify_tests {
    use super::*;
    use std::sync::Arc;
    use DroppedPathKind::*;

    struct TempDir(PathBuf);

    impl Drop for TempDir {
        fn drop(&mut self) {
            fs::remove_dir_all(&self.0).unwrap();
        }
    }

    impl TempDir {
        fn new() -> Self {
            static ID: AtomicU64 = AtomicU64::new(0);
            let dir = std::env::temp_dir().join(format!("blue-doc-{}-{}-{}", std::process::id(),
                now_ms(), ID.fetch_add(1, Ordering::Relaxed)));
            fs::create_dir(&dir).unwrap();
            Self(dir)
        }

        fn path(&self) -> PathBuf {
            self.0.join("文档.md")
        }

        fn history(&self, path: &Path) -> Vec<String> {
            let dir = history_dir(&self.0.join("history"), path.to_str().unwrap());
            let idx: crate::common::HistoryIndex = serde_json::from_slice(
                &fs::read(dir.join("index.json")).unwrap(),
            ).unwrap();
            idx.snaps.iter().map(|t| fs::read_to_string(dir.join(format!("{t}.md"))).unwrap()).collect()
        }

        fn save(&self, text: &str, mode: SaveMode, expected: Option<&str>, now: u64) -> Result<WriteFileResp, String> {
            let opts = SaveOptions { large_file_mode: false, mode, expected, allow_create: mode == SaveMode::Manual, create_only: false, eol: None };
            write_with_history(&self.0, self.path().to_str().unwrap(), text.into(), opts, None, || now)
        }
    }

    #[test]
    fn opening_checks_disk_and_decoded_bytes() {
        use crate::common::GROW_AFTER_STAT;
        use std::io::Seek;
        let dir = TempDir::new();
        let path = dir.path();
        let name = path.to_str().unwrap();
        for size in [1_999_999, 2_000_000, 10_000_000, 10_000_001, 15_000_000] {
            fs::File::create(&path).unwrap().set_len(size).unwrap();
            for small in [false, true] {
                let result = read_text_file_with_options(name.into(), small);
                if size > MAX_FILE_BYTES {
                    assert!(result.err().unwrap().starts_with("[TOO_LARGE]"));
                } else if small && size >= LARGE_FILE_BYTES {
                    assert!(result.err().unwrap().starts_with("[LARGE_FILE]"));
                } else {
                    let read = result.unwrap();
                    assert_eq!(read.disk_bytes, size);
                    assert_eq!(read.content.len() as u64, size);
                }
            }
        }
        fs::write(&path, [0xd6, 0xd0].repeat(700_000)).unwrap();
        assert!(read_text_file_with_options(name.into(), true).err().unwrap().starts_with("[LARGE_FILE]"));
        for small in [true, false] {
            fs::write(&path, b"abc").unwrap();
            GROW_AFTER_STAT.set(Some((path.clone(), 15_000_000)));
            let mut file = fs::File::open(&path).unwrap();
            if small {
                assert!(matches!(read_small_file(&path), Err(ReadLimitError::LargeFile)));
            } else {
                assert!(matches!(read_handle_limited(&mut file, MAX_FILE_BYTES), Err(ReadLimitError::Grew)));
                assert_eq!(file.stream_position().unwrap(), MAX_FILE_BYTES + 1);
            }
        }
        assert!(read_path_limited(&dir.0, MAX_FILE_BYTES).is_err());
        assert!(target_bytes(&path, true, false).unwrap_err().starts_with("[TOO_LARGE]"));
        let tmp = dir.0.join("check.tmp");
        fs::write(&tmp, b"new").unwrap();
        assert!(confirm_original(&path, &tmp, b"abc").unwrap_err().starts_with("[TOO_LARGE]"));
        assert!(!tmp.exists());
        #[cfg(windows)]
        {
            fs::write(&tmp, b"new").unwrap();
            let msg = replacement_error(&path, &tmp, &tmp.with_extension("bak"), b"abc", ErrorKind::Other.into());
            assert!(msg.contains("未清理") && tmp.exists());
        }
    }

    #[test]
    fn output_budget_precedes_all_writes_and_counts_crlf() {
        let dir = TempDir::new();
        let path = dir.path();
        let app = dir.0.join("data");
        let watcher = FileWatcherState::default();
        let save = |text| write_with_history(&app, path.to_str().unwrap(), text, SaveOptions {
            mode: SaveMode::Manual, expected: None, allow_create: true, create_only: false,
            large_file_mode: false, eol: Some("CRLF"),
        }, Some(&watcher), now_ms);
        let old = "a".repeat(9_950_000);
        fs::write(&path, &old).unwrap();
        let fp = file_fingerprint(old.as_bytes());
        for text in [old.clone() + &"字".repeat(16_667), "\n".repeat(5_000_001)] {
            assert!(save(text).unwrap_err().starts_with("[OUTPUT_TOO_LARGE]"));
            assert_eq!(fs::read(&path).unwrap(), old.as_bytes());
            assert_eq!(file_fingerprint(&fs::read(&path).unwrap()), fp);
        }
        assert!(atomic_write_doc(&path, None, &vec![0; 10_000_001], Some(&watcher), &file_fingerprint(&[])).unwrap_err().starts_with("[OUTPUT_TOO_LARGE]"));
        assert_eq!(fs::read_dir(&dir.0).unwrap().count(), 1);
        assert!(!watcher.has_internal_write(&path));
        let saved = save("\n".repeat(5_000_000)).unwrap();
        assert_eq!(saved.disk_bytes, MAX_FILE_BYTES);
        assert_eq!(saved.snapshot_status, "skipped");
        let read = read_text_file_sync(path.to_str().unwrap().into()).unwrap();
        assert_eq!(read.fingerprint, saved.fingerprint);
        assert_eq!(read.content.len(), 5_000_000);
        assert!(!app.join("history").exists());
    }

    #[test]
    fn large_legacy_encodings_require_a_new_destination() {
        let dir = TempDir::new();
        let path = dir.path();
        for (bom, pair) in [(&b""[..], [0xd6, 0xd0]), (b"\xff\xfe", [0x2d, 0x4e])] {
            let mut bytes = bom.to_vec();
            bytes.extend(pair.repeat(3_333_334));
            fs::write(&path, &bytes).unwrap();
            let text = read_text_file_sync(path.to_str().unwrap().into()).unwrap().content;
            assert!(dir.save(&text, SaveMode::Manual, None, 1).unwrap_err().starts_with("[OUTPUT_TOO_LARGE]"));
            assert!(dir.save("小稿", SaveMode::Manual, None, 1).unwrap_err().contains("另存为新文件"));
            assert_eq!(fs::read(&path).unwrap(), bytes);
            assert!(!dir.0.join("history").exists());
        }
    }

    #[test]
    fn protected_saves_never_add_history() {
        let dir = TempDir::new();
        let mut text = "a".repeat(3_000_000);
        let mut expected = None;
        for n in 0..101 {
            text.replace_range(..3, &format!("{n:03}"));
            let saved = dir.save(&text, SaveMode::Manual, expected.as_deref(), n).unwrap();
            assert_eq!(saved.snapshot_status, "skipped");
            assert_eq!(saved.disk_bytes, 3_000_000);
            expected = Some(saved.fingerprint);
        }
        for mode in [SaveMode::Auto, SaveMode::AutoClose] {
            assert!(dir.save("小稿", mode, expected.as_deref(), 102).unwrap_err().starts_with("[LARGE_FILE]"));
        }
        assert_eq!(fs::read(dir.path()).unwrap(), text.as_bytes());
        assert_eq!(dir.save("a", SaveMode::Manual, expected.as_deref(), 103).unwrap().snapshot_status, "skipped");
        let opts = SaveOptions { mode: SaveMode::Manual, expected: None, allow_create: true,
            create_only: false, large_file_mode: true, eol: None };
        let saved = write_with_history(&dir.0, dir.path().to_str().unwrap(), "b".into(), opts, None, now_ms).unwrap();
        assert_eq!(saved.snapshot_status, "skipped");
        assert!(!dir.0.join("history").exists());
    }

    #[test]
    fn detects_encodings_and_hashes_original_bytes() {
        let dir = TempDir::new();
        for (bytes, encoding) in [
            ("中".as_bytes(), "utf8"),
            ("\u{feff}中".as_bytes(), "utf8-bom"),
            (&[0xd6, 0xd0], "gbk"),
            (&[0xff, 0xfe, 0x2d, 0x4e], "utf-16le"),
            (&[0xfe, 0xff, 0x4e, 0x2d], "utf-16be"),
        ] {
            assert_eq!(decode_bytes(bytes), ("中".to_owned(), encoding));
            fs::write(dir.path(), bytes).unwrap();
            let read = read_text_file_sync(dir.path().to_str().unwrap().into()).unwrap();
            assert_eq!(read.encoding, encoding);
            assert_eq!(read.fingerprint, file_fingerprint(bytes));
        }
        assert_ne!(file_fingerprint(b"A"), file_fingerprint(b"a"));
        assert_ne!(file_fingerprint(b"a\n"), file_fingerprint(b"a\r\n"));
    }

    #[test]
    fn decoding_keeps_a_second_bom_and_reports_only_real_errors() {
        let dir = TempDir::new();
        for bytes in [
            &b"\xff\xfe\xff\xfeA\x00"[..], b"\xfe\xff\xfe\xff\x00A", b"\xef\xbb\xbf\xef\xbb\xbfA",
        ] {
            let (text, _, errors) = decode_with_status(bytes);
            assert_eq!(text, "\u{feff}A");
            assert!(!errors);
        }
        assert!(!decode_with_status("\u{fffd}".as_bytes()).2);
        for bytes in [&b"\xef\xbb\xbfA\xffB"[..], b"\xff\xfeA", b"\xfe\xff\xd8\x00", b"\x81"] {
            fs::write(dir.path(), bytes).unwrap();
            let read = read_text_file_sync(dir.path().to_string_lossy().into_owned()).unwrap();
            assert!(read.had_errors && read.content.contains('\u{fffd}'));
            assert_eq!(serde_json::to_value(read).unwrap()["hadErrors"], true);
        }
    }

    #[test]
    fn conversion_saves_exact_bytes_or_stops_before_overwrite() {
        for bytes in [&b"\xef\xbb\xbfA\xffB"[..], b"\xff\xfeA\x00", b"\xd6\xd0", b"\x81", b"A\x00B", b"\xef\xbb\xbfA"] {
            let dir = TempDir::new();
            fs::write(dir.path(), bytes).unwrap();
            let root = dir.0.join("history");
            fs::write(&root, "非目录").unwrap();
            assert!(dir.save("新稿", SaveMode::Manual, None, 10).unwrap_err().contains("原始字节备份失败"));
            assert_eq!(fs::read(dir.path()).unwrap(), bytes);
            fs::remove_file(&root).unwrap();
            dir.save("新稿", SaveMode::Manual, Some(&file_fingerprint(bytes)), 10).unwrap();
            let history = history_dir(&root, dir.path().to_str().unwrap());
            assert_eq!(fs::read(history.join("10.raw")).unwrap(), bytes);
            assert_eq!(dir.history(&dir.path()), [decode_bytes(bytes).0, "新稿".to_owned()]);
            assert_eq!(fs::read_to_string(dir.path()).unwrap(), "新稿");
        }
    }

    #[test]
    fn preserves_gbk_and_utf16_history_before_rewriting_utf8() {
        let dir = TempDir(std::env::temp_dir().join(format!("blue-encoding-{}-{}", std::process::id(), now_ms())));
        fs::create_dir(&dir.0).unwrap();
        let path = dir.0.join("旧稿.md");
        let old = "旧稿\r\n第二行\r末行";
        let mut le = vec![0xff, 0xfe];
        le.extend(old.encode_utf16().flat_map(u16::to_le_bytes));
        let mut be = vec![0xfe, 0xff];
        be.extend(old.encode_utf16().flat_map(u16::to_be_bytes));
        for bytes in [GBK.encode(old).0.into_owned(), le, be] {
            fs::write(&path, bytes).unwrap();
            let opts = SaveOptions { mode: SaveMode::Manual, expected: None, allow_create: true, create_only: false, large_file_mode: false, eol: Some("CRLF") };
            let result = write_with_history(&dir.0, path.to_str().unwrap(), "新稿\r\n二\r三".into(), opts, None, now_ms).unwrap();
            let saved = dir.history(&path);
            assert_eq!(&saved[saved.len() - 2..], ["旧稿\n第二行\n末行", "新稿\n二\n三"]);
            assert_eq!(result.fingerprint, file_fingerprint(&fs::read(&path).unwrap()));
            assert_eq!(fs::read_to_string(&path).unwrap(), "新稿\r\n二\r\n三");
        }
        let opts = SaveOptions { mode: SaveMode::Manual, expected: None, allow_create: true, create_only: false, large_file_mode: false, eol: Some("LF") };
        write_with_history(&dir.0, path.to_str().unwrap(), "甲\r\n乙\r丙".into(), opts, None, now_ms).unwrap();
        assert_eq!(fs::read_to_string(path).unwrap(), "甲\n乙\n丙");
    }

    #[test]
    fn create_only_never_overwrites_a_restored_file() {
        let dir = TempDir::new();
        let path = dir.path();
        let create = || {
            let opts = SaveOptions {
                large_file_mode: false, mode: SaveMode::Manual, expected: None, allow_create: true, create_only: true, eol: None,
            };
            write_with_history(&dir.0, path.to_str().unwrap(), "新稿".into(), opts, None, now_ms)
        };
        create().unwrap();
        assert_eq!(fs::read_to_string(&path).unwrap(), "新稿");
        fs::remove_file(&path).unwrap();
        fs::write(&path, "刚恢复的原文").unwrap();
        assert!(create().unwrap_err().starts_with("[CONFLICT]"));
        assert_eq!(dir.history(&path), ["新稿"]);
        // 即使文件在最后一次检查之后才出现，系统的移动操作也必须拒绝覆盖。
        let tmp = dir.0.join("new.tmp");
        fs::write(&tmp, "另一个版本").unwrap();
        assert!(move_new(&tmp, &path).is_err());
        assert_eq!(fs::read_to_string(&tmp).unwrap(), "另一个版本");
        assert_eq!(fs::read_to_string(&path).unwrap(), "刚恢复的原文");
    }

    #[test]
    fn auto_requires_fingerprint_and_cannot_create_even_with_manual_flags() {
        for mode in [SaveMode::Auto, SaveMode::AutoClose] {
            let dir = TempDir::new();
            for create_only in [false, true] {
                let opts = SaveOptions {
                    large_file_mode: false, mode, expected: Some("original"), allow_create: true, create_only, eol: None,
                };
                let err = write_with_history(&dir.0, dir.path().to_str().unwrap(), "B".into(), opts, None, now_ms).unwrap_err();
                assert!(err.starts_with("[MISSING]"), "{err}");
                assert!(!dir.path().exists());
            }
            fs::write(dir.path(), b"A").unwrap();
            for expected in [None, Some(""), Some(" \t")] {
                let err = dir.save("B", mode, expected, 1).unwrap_err();
                assert!(err.starts_with("[CONFLICT]"), "{err}");
            }
            assert_eq!(fs::read(dir.path()).unwrap(), b"A");
            assert!(!dir.0.join("history").exists());
        }
    }

    #[test]
    fn auto_rejects_non_plain_utf8_even_with_matching_fingerprint() {
        let dir = TempDir::new();
        for bytes in [
            "\u{feff}中".as_bytes(), &[0xd6, 0xd0], &[0xff, 0xfe, 45, 78], &[0xfe, 0xff, 78, 45],
            b"A\x00B\x00", // 无 BOM 的 UTF-16LE 也能通过 UTF-8 校验。
        ] {
            fs::write(dir.path(), bytes).unwrap();
            for mode in [SaveMode::Auto, SaveMode::AutoClose] {
                let err = dir.save("B", mode, Some(&file_fingerprint(bytes)), 1).unwrap_err();
                assert!(err.starts_with("[ENCODING]"), "{err}");
                assert_eq!(fs::read(dir.path()).unwrap(), bytes);
            }
        }
        assert!(!dir.0.join("history").exists());
    }

    #[test]
    fn document_lock_timeout_does_not_touch_the_original() {
        use std::time::{Duration, Instant};
        let dir = TempDir::new();
        fs::write(dir.path(), b"A").unwrap();
        let held = fs::File::create_new(dir.0.join(".doc-write.lock")).unwrap();
        held.try_lock().unwrap();
        let start = Instant::now();
        let err = dir.save("B", SaveMode::Manual, None, 1).unwrap_err();
        assert!(err.contains("文件正被另一写入占用") && err.contains("稍后重试"), "{err}");
        assert!(start.elapsed() >= Duration::from_secs(5));
        assert!(start.elapsed() < Duration::from_secs(8));
        assert_eq!(fs::read(dir.path()).unwrap(), b"A");
        assert!(!dir.0.join("history").exists());
        drop(held);
        dir.save("B", SaveMode::Manual, None, 2).unwrap();
    }

    #[test]
    fn rejects_missing_stale_and_readonly_targets() {
        use SaveMode::*;
        let dir = TempDir::new();
        for mode in [Auto, AutoClose, Manual] {
            assert!(dir.save("B", mode, Some("old"), 1).unwrap_err().starts_with("[MISSING]"));
        }
        let err = read_text_file_sync(dir.path().to_str().unwrap().into()).err().unwrap();
        assert!(err.starts_with("[MISSING]"), "{err}");
        assert!(!dir.path().exists());
        let created = dir.save("A", Manual, None, 2).unwrap();
        assert_eq!(created.fingerprint, file_fingerprint(b"A"));
        for mode in [Auto, AutoClose, Manual] {
            assert!(dir.save("B", mode, Some("stale"), 3).unwrap_err().starts_with("[CONFLICT]"));
        }
        let original = fs::metadata(dir.path()).unwrap().permissions();
        let mut readonly = original.clone();
        readonly.set_readonly(true);
        fs::set_permissions(dir.path(), readonly).unwrap();
        let err = dir.save("B", Manual, None, 4).unwrap_err();
        fs::set_permissions(dir.path(), original).unwrap();
        assert!(err.starts_with("[READONLY]"));
        assert_eq!(fs::read(dir.path()).unwrap(), b"A");
        assert_eq!(dir.history(&dir.path()), ["A"]);
    }

    #[test]
    fn external_write_after_final_check_preserves_both_versions() {
        let dir = TempDir::new();
        let path = dir.path();
        let tmp = dir.0.join("new.tmp");
        fs::write(&path, b"original").unwrap();
        fs::write(&tmp, b"mine").unwrap();
        let err = replace_existing(&tmp, &path, b"original", || {
            // 在最终检查与系统替换之间让另一写入者完成更新。
            std::thread::scope(|scope| {
                scope.spawn(|| fs::write(&path, b"external\xff").unwrap());
            });
        }).unwrap_err();
        let backup = if cfg!(windows) { tmp.with_extension("bak") } else { tmp };
        assert!(err.starts_with("[CONFLICT]") && err.contains(backup.to_str().unwrap()), "{err}");
        assert_eq!(fs::read(path).unwrap(), b"mine");
        assert_eq!(fs::read(backup).unwrap(), b"external\xff");
    }

    #[cfg(any(windows, target_os = "macos", target_os = "linux"))]
    #[test]
    fn late_write_through_original_handle_keeps_the_external_version() {
        let dir = TempDir::new();
        let path = dir.path();
        let tmp = dir.0.join("new.tmp");
        let backup = if cfg!(windows) { tmp.with_extension("bak") } else { tmp.clone() };
        fs::write(&path, b"original").unwrap();
        fs::write(&tmp, b"mine").unwrap();
        let mut writer = None;
        let result = replace_existing(&tmp, &path, b"original", || {
            // 最终检查之后打开，允许系统替换，但先不写任何字节。
            let mut options = fs::File::options();
            options.write(true);
            #[cfg(windows)]
            {
                use std::os::windows::fs::OpenOptionsExt;
                options.share_mode(1 | 2 | 4);
            }
            writer = Some(options.open(&path).unwrap());
        });
        #[cfg(windows)]
        {
            let err = result.unwrap_err();
            assert!(err.starts_with("[CONFLICT]") && err.contains(backup.to_str().unwrap()), "{err}");
        }
        #[cfg(unix)]
        result.unwrap();
        assert_eq!(fs::read(&path).unwrap(), b"mine");
        assert_eq!(fs::read(&backup).unwrap(), b"original");
        let mut writer = writer.unwrap();
        writer.write_all(b"external").unwrap();
        writer.sync_all().unwrap();
        drop(writer);
        #[cfg(unix)]
        {
            // 用写入后的时间戳模拟文件系统未能区分两次写入的情况。
            let mut file = fs::File::open(&backup).unwrap();
            let meta = file.metadata().unwrap();
            cleanup_swapped_backup(&backup, &mut file, &meta, &file_fingerprint(b"original"));
        }
        assert_eq!(fs::read(&backup).unwrap(), b"external");
        assert_eq!(fs::read(&path).unwrap(), b"mine");
    }

    #[test]
    fn atomic_write_rechecks_disk_and_cleans_temp_on_failure() {
        let dir = TempDir::new();
        fs::write(dir.path(), b"external").unwrap();
        for old in [None, Some(&b"A"[..])] {
            assert!(atomic_write_doc(&dir.path(), old, b"B", None, &file_fingerprint(b"B")).unwrap_err().starts_with("[CONFLICT]"));
        }
        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            // 允许读写但不共享删除权限，确保真正走到 ReplaceFileW 并失败。
            let held = fs::File::options().read(true).share_mode(3).open(dir.path()).unwrap();
            let err = atomic_write_doc(&dir.path(), Some(b"external"), b"B", None, &file_fingerprint(b"B")).unwrap_err();
            assert!(err.contains("替换正文失败"), "{err}");
            drop(held);
        }
        assert_eq!(fs::read(dir.path()).unwrap(), b"external");
        assert_eq!(fs::read_dir(&dir.0).unwrap().count(), 1);
    }

    #[cfg(windows)]
    #[test]
    fn windows_success_removes_backup_and_partial_failures_keep_recovery_files() {
        let dir = TempDir::new();
        let path = dir.path();
        fs::write(&path, b"old").unwrap();
        atomic_write_doc(&path, Some(b"old"), b"new", None, &file_fingerprint(b"new")).unwrap();
        assert_eq!(fs::read(&path).unwrap(), b"new");
        assert_eq!(fs::read_dir(&dir.0).unwrap().count(), 1);

        // 模拟系统移动原件后报错的目录状态，不依赖磁盘故障或系统版本。
        let backup = dir.0.join("original.bak");
        let tmp = dir.0.join("replacement.tmp");
        fs::remove_file(&path).unwrap();
        fs::write(&backup, b"old").unwrap();
        fs::write(&tmp, b"new").unwrap();
        for code in [1176, 1177] {
            let err = replacement_error(&path, &tmp, &backup, b"old", io::Error::from_raw_os_error(code));
            assert!(err.contains(backup.to_str().unwrap()) && err.contains(tmp.to_str().unwrap()), "{err}");
            assert_eq!(fs::read(&backup).unwrap(), b"old");
            assert_eq!(fs::read(&tmp).unwrap(), b"new");
        }
        let err = replacement_error(&path, &tmp, &backup, b"old", io::Error::from_raw_os_error(1175));
        assert!(err.contains(path.to_str().unwrap()), "{err}");
        assert_eq!(fs::read(&path).unwrap(), b"old");
        assert!(!tmp.exists() && !backup.exists());
    }

    #[cfg(windows)]
    #[test]
    fn windows_failed_replace_does_not_overwrite_an_external_recovery() {
        let dir = TempDir::new();
        let path = dir.path();
        let backup = dir.0.join("original.bak");
        let tmp = dir.0.join("replacement.tmp");
        fs::write(&path, b"external").unwrap();
        fs::write(&backup, b"old").unwrap();
        fs::write(&tmp, b"new").unwrap();
        let err = replacement_error(&path, &tmp, &backup, b"old", io::Error::from_raw_os_error(5));
        assert!(err.contains(backup.to_str().unwrap()) && err.contains(tmp.to_str().unwrap()), "{err}");
        assert_eq!(fs::read(&path).unwrap(), b"external");
        assert_eq!(fs::read(&backup).unwrap(), b"old");
        assert_eq!(fs::read(&tmp).unwrap(), b"new");
    }

    #[cfg(unix)]
    #[test]
    fn replacement_preserves_unix_permissions() {
        use std::os::unix::fs::PermissionsExt;
        let dir = TempDir::new();
        fs::write(dir.path(), b"A").unwrap();
        fs::set_permissions(dir.path(), fs::Permissions::from_mode(0o640)).unwrap();
        dir.save("B", SaveMode::Manual, None, 1).unwrap();
        assert_eq!(fs::metadata(dir.path()).unwrap().permissions().mode() & 0o777, 0o640);
    }

    #[test]
    fn rejects_linked_documents_and_shared_directories() {
        let dir = TempDir::new();
        let original = dir.0.join("original.md");
        let folder = dir.0.join("folder");
        let assets = dir.0.join("assets");
        fs::write(&original, b"A").unwrap();
        fs::create_dir(&folder).unwrap();
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(&original, dir.path()).unwrap();
            std::os::unix::fs::symlink(&folder, &assets).unwrap();
        }
        #[cfg(windows)]
        {
            fn junction(dir: &Path, name: &str) {
                assert!(std::process::Command::new("cmd.exe").current_dir(dir)
                    .args(["/d", "/c", "mklink", "/J", name, "folder"]).output().unwrap().status.success());
            }
            match std::os::windows::fs::symlink_file(&original, dir.path()) {
                Ok(()) => (),
                // 未启用开发者模式时，使用不需要管理员权限的真实目录联接。
                Err(e) if e.raw_os_error() == Some(1314) => junction(&dir.0, "文档.md"),
                Err(e) => panic!("创建测试链接失败: {e}"),
            }
            junction(&dir.0, "assets");
        }
        let err = dir.save("B", SaveMode::Manual, None, 1).unwrap_err();
        assert!(err.starts_with("[SYMLINK]"), "{err}");
        let opts = SaveOptions {
            large_file_mode: false, mode: SaveMode::Manual, expected: None, allow_create: true, create_only: true, eol: None,
        };
        let err = write_with_history(&dir.0, dir.path().to_str().unwrap(), "B".into(), opts, None, now_ms).unwrap_err();
        assert!(err.starts_with("[CONFLICT]"), "{err}");
        assert_eq!(fs::read(original).unwrap(), b"A");
        assert!(save_asset(dir.path().to_str().unwrap().into(), "x.png".into(), vec![1],
            Some("shared".into()), None).is_err());
        assert_eq!(fs::read_dir(folder).unwrap().count(), 0);
        assert!(is_link(&fs::symlink_metadata(assets).unwrap()));
    }

    #[test]
    fn auto_save_does_not_claim_a_case_variants_legacy_history() {
        crate::common::CASE_SENSITIVE_VOLUME.set(true);
        let dir = TempDir::new();
        let root = dir.0.join("history");
        let lower = dir.0.join("a.md").to_string_lossy().into_owned();
        #[cfg(windows)]
        let lower = lower.to_lowercase();
        let upper = Path::new(&lower).with_file_name("A.md").to_string_lossy().into_owned();
        let legacy = root.join(file_fingerprint(upper.to_lowercase().as_bytes()));
        fs::create_dir_all(&legacy).unwrap();
        fs::write(legacy.join("1.md"), b"old A").unwrap();
        fs::write(legacy.join("1.raw"), b"\xff").unwrap();
        fs::write(legacy.join("meta.json"), serde_json::json!({"file_path": upper}).to_string()).unwrap();
        fs::write(&lower, b"before").unwrap();
        let expected = file_fingerprint(b"before");
        let opts = SaveOptions { large_file_mode: false, mode: SaveMode::Auto, expected: Some(&expected), allow_create: false,
            create_only: false, eol: None };
        let result = write_with_history(&dir.0, &lower, "after".into(), opts, None, || 2).unwrap();
        assert_eq!(result.snapshot_status, "saved");
        assert_eq!(fs::read(&lower).unwrap(), b"after");
        assert_eq!(dir.history(Path::new(&lower)), ["before", "after"]);
        let original = if history_dir(&root, &lower) == legacy { history_dir(&root, &upper) } else { legacy };
        assert_eq!(fs::read(original.join("1.raw")).unwrap(), b"\xff");
        assert_eq!(fs::read(original.join("1.md")).unwrap(), b"old A");
        crate::common::CASE_SENSITIVE_VOLUME.set(false);
    }

    #[test]
    fn auto_protects_original_and_limits_intermediate_versions() {
        use SaveMode::*;
        let dir = TempDir::new();
        fs::write(dir.path(), "A").unwrap();
        let mut expected = file_fingerprint(b"A");
        for (i, text) in ["B", "C", "D", "E", "F"].iter().enumerate() {
            let result = dir.save(text, Auto, Some(&expected), 2000 + i as u64 * 2000).unwrap();
            assert_eq!(result.snapshot_status, if i == 0 { "saved" } else { "throttled" });
            assert!(result.snapshot_error.is_none());
            expected = result.fingerprint;
            assert_eq!(dir.history(&dir.path()), ["A", "B"]);
        }
        assert_eq!(fs::read(dir.path()).unwrap(), b"F");
        for (text, mode, ts) in [("G", Auto, 302001), ("H", Manual, 302002), ("I", AutoClose, 302003)] {
            let result = dir.save(text, mode, Some(&expected), ts).unwrap();
            assert_eq!(result.snapshot_status, "saved");
            expected = result.fingerprint;
        }
        assert_eq!(dir.save("I", AutoClose, Some(&expected), 302004).unwrap().snapshot_status, "unchanged");
        assert_eq!(dir.history(&dir.path()), ["A", "B", "G", "H", "I"]);
        assert!(dir.0.join(".doc-write.lock").is_file());
        assert!(dir.0.join("history/.history.lock").is_file());
    }

    #[test]
    fn external_changes_after_throttled_save_get_their_own_backup() {
        let dir = TempDir::new();
        fs::write(dir.path(), "A").unwrap();
        dir.save("B", SaveMode::Auto, Some(&file_fingerprint(b"A")), 1).unwrap();
        dir.save("C", SaveMode::Auto, Some(&file_fingerprint(b"B")), 3).unwrap();
        fs::write(dir.path(), "X").unwrap();
        dir.save("D", SaveMode::AutoClose, Some(&file_fingerprint(b"X")), 4).unwrap();
        assert_eq!(dir.history(&dir.path()), ["A", "B", "X", "D"]);
    }

    #[test]
    fn oversized_history_index_stops_auto_save_without_changing_document() {
        let dir = TempDir::new();
        let saved = dir.save("A", SaveMode::Manual, None, 1).unwrap();
        let index = history_dir(&dir.0.join("history"), dir.path().to_str().unwrap()).join("index.json");
        fs::File::create(&index).unwrap().set_len(MAX_FILE_BYTES + 1).unwrap();
        for mode in [SaveMode::Auto, SaveMode::AutoClose] {
            let err = dir.save("B", mode, Some(&saved.fingerprint), 2).unwrap_err();
            assert_eq!(err, "历史索引过大，自动保存已暂停，原文件未改动");
            assert_eq!(fs::read(dir.path()).unwrap(), b"A");
            assert_eq!(fs::metadata(&index).unwrap().len(), MAX_FILE_BYTES + 1);
        }
    }

    #[test]
    fn throttled_history_metadata_size() {
        for (name, mode) in ["index.json", "meta.json"].into_iter().flat_map(|name| {
            [SaveMode::Auto, SaveMode::AutoClose, SaveMode::Manual].map(|mode| (name, mode))
        }) {
            let dir = TempDir::new();
            fs::write(dir.path(), "A").unwrap();
            let b = dir.save("B", SaveMode::Auto, Some(&file_fingerprint(b"A")), 1).unwrap();
            let c = dir.save("C", SaveMode::Auto, Some(&b.fingerprint), 2).unwrap();
            assert_eq!(c.snapshot_status, "throttled");
            let index = history_dir(&dir.0.join("history"), dir.path().to_str().unwrap()).join(name);
            fs::File::create(&index).unwrap().set_len(MAX_FILE_BYTES + 1).unwrap();
            let result = dir.save("D", mode, Some(&c.fingerprint), 3);
            if mode == SaveMode::Manual {
                let saved = result.unwrap();
                assert_eq!(fs::read(dir.path()).unwrap(), b"D");
                assert_eq!(saved.snapshot_status, "failed");
                assert_eq!(saved.snapshot_error.as_deref(), Some("正文已保存，但历史索引过大，本次未写入历史记录"));
            } else {
                assert_eq!(result.unwrap_err(), "历史索引过大，自动保存已暂停，原文件未改动");
                assert_eq!(fs::read(dir.path()).unwrap(), b"C");
            }
            assert_eq!(fs::metadata(&index).unwrap().len(), MAX_FILE_BYTES + 1);
        }
    }

    #[test]
    fn automatic_backup_failure_aborts_but_manual_reports_history_failure() {
        let dir = TempDir::new();
        fs::write(dir.path(), "A").unwrap();
        fs::write(dir.0.join("history"), "非目录").unwrap();
        for mode in [SaveMode::Auto, SaveMode::AutoClose] {
            assert!(dir.save("B", mode, Some(&file_fingerprint(b"A")), 1).unwrap_err().contains("原版备份失败"));
            assert_eq!(fs::read(dir.path()).unwrap(), b"A");
        }
        let result = dir.save("B", SaveMode::Manual, None, 2).unwrap();
        assert_eq!(result.snapshot_status, "failed");
        assert!(result.snapshot_error.is_some());
        assert_eq!(fs::read(dir.path()).unwrap(), b"B");
    }

    #[test]
    fn parallel_document_writes_only_accept_one_matching_fingerprint() {
        let dir = TempDir::new();
        fs::write(dir.path(), "A").unwrap();
        std::thread::scope(|scope| {
            let save = |text| dir.save(text, SaveMode::Manual, Some(&file_fingerprint(b"A")), 1);
            let a = scope.spawn(move || save("B"));
            let b = scope.spawn(move || save("C"));
            let results = [a.join().unwrap(), b.join().unwrap()];
            assert_eq!(results.iter().filter(|r| r.is_ok()).count(), 1);
            assert!(results.into_iter().find_map(Result::err).unwrap().starts_with("[CONFLICT]"));
        });
    }

    #[test]
    fn concurrent_create_dir_has_exactly_one_winner() {
        let dir = TempDir::new();
        let root = dir.0.to_str().unwrap();
        let name = "同名稿-图文卡片";
        let ready = std::sync::Barrier::new(2);
        let create = || {
            ready.wait();
            create_dir(root.to_owned(), name.to_owned())
        };
        let results = std::thread::scope(|scope| {
            let first = scope.spawn(create);
            let second = scope.spawn(create);
            [first.join().unwrap(), second.join().unwrap()]
        });
        let target = dir.0.join(name);
        assert!(target.is_dir());
        assert_eq!(results.iter().filter(|r| r.is_ok()).count(), 1);
        assert_eq!(results.iter().find_map(|r| r.as_ref().ok()).unwrap(), target.to_str().unwrap());
        assert_eq!(results.into_iter().find_map(Result::err).unwrap(), "已存在同名文件夹");
        fs::write(target.join("01.png"), b"original").unwrap();
        assert_eq!(create_dir(root.to_owned(), name.into()).unwrap_err(), "已存在同名文件夹");
        assert_eq!(fs::read(target.join("01.png")).unwrap(), b"original");
    }

    #[test]
    fn competing_tree_operations_never_replace_the_winner() {
        let dir = TempDir::new();
        let root = dir.0.to_str().unwrap();
        let create = || create_file(root.to_owned(), "同名".into());
        std::thread::scope(|scope| {
            let first = scope.spawn(create);
            let second = scope.spawn(create);
            let results = [first.join().unwrap(), second.join().unwrap()];
            assert_eq!(results.iter().filter(|r| r.is_ok()).count(), 1);
            assert!(results.into_iter().find_map(Result::err).unwrap().contains("同名"));
        });
        let dest = dir.0.join("同名.md");
        fs::write(&dest, "已有正文").unwrap();
        assert!(create().is_err());
        assert_eq!(fs::read_to_string(&dest).unwrap(), "已有正文");
        for is_dir in [false, true] {
            let name = if is_dir { "目标目录" } else { "目标.md" };
            let target = dir.0.join(name);
            let sources = ["甲", "乙"].map(|text| {
                let src = dir.0.join(format!("{name}-{text}"));
                if is_dir { fs::create_dir(&src).unwrap(); }
                fs::write(if is_dir { src.join("file") } else { src.clone() }, text).unwrap();
                src
            });
            let results = std::thread::scope(|scope| {
                let handles = sources.each_ref().map(|src| scope.spawn(move || rename_on_disk(src.to_str().unwrap(), name)));
                handles.map(|h| h.join().unwrap())
            });
            let winner = results.iter().position(Result::is_ok).unwrap();
            assert!(results[1 - winner].as_ref().unwrap_err().contains("已存在"));
            for (path, i) in [(&target, winner), (&sources[1 - winner], 1 - winner)] {
                let path = if is_dir { path.join("file") } else { path.clone() };
                assert_eq!(fs::read_to_string(path).unwrap(), ["甲", "乙"][i]);
            }
        }
    }

    #[test]
    fn rename_keeps_original_image_links_and_shared_folders() {
        let dir = TempDir::new();
        let path = dir.path().to_str().unwrap().to_owned();
        let save = |mode, name| save_asset(path.clone(), "图.png".into(), vec![1], mode, name);
        let private = save(None, None).unwrap();
        let content = format!("![]({private})");
        fs::write(&path, &content).unwrap();
        let shared = save(Some("shared".into()), None).unwrap();
        let custom = save(Some("shared".into()), Some("共用 图片".into())).unwrap();
        assert!(private.starts_with("文档.assets/"));
        assert!(shared.starts_with("assets/"));
        assert!(custom.starts_with("共用 图片/"));
        assert!(save(Some("shared".into()), Some("../图库".into())).is_err());
        fs::write(dir.0.join("不是目录"), "x").unwrap();
        assert!(save(Some("shared".into()), Some("不是目录".into())).is_err());
        let (renamed, _) = rename_on_disk(&path, "新名.md").unwrap();
        let doc = read_text_file_sync(renamed).unwrap();
        assert_eq!(doc.content, content);
        let link = doc.content.strip_prefix("![](").unwrap().strip_suffix(')').unwrap();
        let parent = Path::new(&doc.path).parent().unwrap();
        assert_eq!(fs::read(parent.join(link)).unwrap(), [1]);
        assert!(!parent.join("新名.assets").exists());
        assert_eq!(fs::read(parent.join(shared)).unwrap(), [1]);
        assert_eq!(fs::read(parent.join(custom)).unwrap(), [1]);
        let list = list_dir_sync(dir.0.to_str().unwrap().into()).unwrap();
        assert!(list.dirs.iter().any(|d| d.name == "assets"));
        assert!(!list.dirs.iter().any(|d| d.name.ends_with(".assets")));
    }

    #[test]
    fn asset_collision_keeps_original_bytes_and_extension() {
        let dir = TempDir::new();
        let assets = dir.0.join("assets");
        fs::create_dir(&assets).unwrap();
        for (i, suffix) in ["", "-1", "-2"].iter().enumerate() {
            let name = write_asset(&assets, "图.png", &[i as u8], 123).unwrap();
            assert_eq!(name, format!("assets/123-图{suffix}.png"));
        }
        for (i, suffix) in ["", "-1", "-2"].iter().enumerate() {
            assert_eq!(fs::read(assets.join(format!("123-图{suffix}.png"))).unwrap(), [i as u8]);
        }
    }

    #[test]
    fn classifies_mixed_paths_in_order() {
        let root =
            std::env::temp_dir().join(format!("blue-drop-{}-{}", std::process::id(), now_ms()));
        fs::create_dir(&root).unwrap();
        let dir = TempDir(root);
        let cases = [
            ("note.md", Markdown),
            ("folder.md", Directory),
            ("missing.md", Unavailable),
            ("photo.JPG", Image),
            ("notes.MD", Markdown),
            ("README", Unsupported),
            ("docs", Directory),
            ("book.Markdown", Markdown),
            ("draft.mdown", Markdown),
            ("plain.txt", Markdown),
            ("中文%20笔记.md", Markdown),
            ("picture.png", Image),
            ("paper.pdf", Unsupported),
        ];
        let paths: Vec<_> = cases
            .iter()
            .map(|(name, kind)| {
                let path = dir.0.join(name);
                match kind {
                    Directory => fs::create_dir(&path).unwrap(),
                    Unavailable => (),
                    _ => fs::write(&path, b"").unwrap(),
                }
                path.into_os_string().into_string().unwrap()
            })
            .collect();
        let results = classify_dropped_paths_sync(paths.clone());
        assert_eq!(results.len(), cases.len());
        for ((result, path), (_, kind)) in results.iter().zip(paths).zip(cases) {
            assert_eq!(result.path, path);
            assert_eq!(result.kind, kind, "{path}");
        }
    }

    #[test]
    fn preserves_windows_paths_without_network_access() {
        let paths = [
            r"Z:\foo.md",
            r"\\server\share\a.md",
            r"\\?\UNC\server\share\a.md",
        ]
        .map(String::from);
        // 模拟网络盘离线，避免测试访问真实共享目录。
        let results =
            classify_with_metadata(paths.to_vec(), |_| Err(std::io::ErrorKind::NotFound.into()));
        assert_eq!(results.len(), paths.len());
        for (result, path) in results.iter().zip(paths) {
            assert_eq!(result.path, path);
            assert_eq!(result.kind, Unavailable);
        }
    }

    #[test]
    fn empty_input_returns_no_results() {
        assert!(classify_dropped_paths_sync(vec![]).is_empty());
    }

    #[test]
    fn fingerprint_stat_matches_reader_without_touching_pending_auto() {
        let dir = TempDir::new();
        let path = dir.path();
        let name = path.to_str().unwrap().to_owned();
        let cases: Vec<Vec<u8>> = vec![
            b"".to_vec(),
            "中".as_bytes().to_vec(),
            "\u{feff}中".as_bytes().to_vec(),
            GBK.encode("旧稿\r\n第二行").0.into_owned(),
            vec![0xff, 0xfe, 0x2d, 0x4e],
            vec![0xfe, 0xff, 0x4e, 0x2d],
            b"a\nb\n".to_vec(),
            b"a\r\nb\r\n".to_vec(),
            vec![0xef, 0xbb, 0xbf, 0x41, 0xff, 0x42],
        ];
        for bytes in cases {
            fs::write(&path, &bytes).unwrap();
            let key = normalize_doc_path_key(&name);
            pending_auto().insert(key.clone(), "keep-me".to_string());
            let stat = stat_file_fingerprint_sync(&name).unwrap();
            assert_eq!(
                pending_auto().get(&key).map(String::as_str),
                Some("keep-me"),
                "核对指纹不能清掉待留档标记"
            );
            pending_auto().remove(&key);
            assert!(stat.exists && !stat.too_large);
            assert_eq!(stat.disk_bytes, bytes.len() as u64);
            assert_eq!(stat.fingerprint, Some(file_fingerprint(&bytes)));
            let read = read_text_file_with_options(name.clone(), false).unwrap();
            assert_eq!(stat.fingerprint.as_deref(), Some(read.fingerprint.as_str()));
            assert_eq!(read.disk_bytes, bytes.len() as u64);
        }
    }

    #[test]
    fn fingerprint_response_json_keeps_null_keys_and_has_no_body() {
        let dir = TempDir::new();
        let path = dir.path();
        let name = path.to_str().unwrap().to_owned();
        fs::write(&path, b"").unwrap();
        let empty = stat_file_fingerprint_sync(&name).unwrap();
        assert_eq!(empty.fingerprint.as_deref(), Some("da39a3ee5e6b4b0d3255bfef95601890afd80709"));
        fs::write(&path, b"abc").unwrap();
        let v = serde_json::to_value(stat_file_fingerprint_sync(&name).unwrap()).unwrap();
        assert_eq!(
            v,
            serde_json::json!({
                "exists": true,
                "fingerprint": file_fingerprint(b"abc"),
                "diskBytes": 3,
                "tooLarge": false
            })
        );
        fs::remove_file(&path).unwrap();
        let v = serde_json::to_value(stat_file_fingerprint_sync(&name).unwrap()).unwrap();
        assert_eq!(
            v,
            serde_json::json!({"exists": false, "fingerprint": null, "diskBytes": 0, "tooLarge": false})
        );
        assert!(v.as_object().unwrap().contains_key("fingerprint"));
        fs::File::create(&path).unwrap().set_len(10_000_001).unwrap();
        let v = serde_json::to_value(stat_file_fingerprint_sync(&name).unwrap()).unwrap();
        assert_eq!(
            v,
            serde_json::json!({"exists": true, "fingerprint": null, "diskBytes": 10_000_001u64, "tooLarge": true})
        );
        assert_eq!(v.as_object().unwrap().len(), 4);
        assert!(!v.to_string().contains("content"));
    }

    #[test]
    fn fingerprint_thresholds_reads_zero_bytes_when_already_over_limit() {
        let dir = TempDir::new();
        let path = dir.path();
        let name = path.to_str().unwrap().to_owned();
        for (size, too_large) in [
            (0u64, false),
            (1_999_999, false),
            (2_000_000, false),
            (10_000_000, false),
            (10_000_001, true),
        ] {
            fs::File::create(&path).unwrap().set_len(size).unwrap();
            FINGERPRINT_READ_BYTES.with(|c| c.set(0));
            let r = stat_file_fingerprint_sync(&name).unwrap();
            assert!(r.exists);
            assert_eq!(r.disk_bytes, size);
            assert_eq!(r.too_large, too_large);
            if too_large {
                assert_eq!(r.fingerprint, None);
                if size > MAX_FILE_BYTES {
                    assert_eq!(FINGERPRINT_READ_BYTES.with(|c| c.get()), 0, "超限初查不得读取正文");
                }
            } else {
                assert!(r.fingerprint.is_some());
                if size <= 1_999_999 {
                    assert_eq!(FINGERPRINT_READ_BYTES.with(|c| c.get()), size, "上限内应完整读取原始字节");
                }
            }
        }
    }

    #[test]
    fn fingerprint_growth_mid_read_stops_at_limit_plus_one() {
        let dir = TempDir::new();
        let path = dir.path();
        let name = path.to_str().unwrap().to_owned();
        fs::write(&path, vec![b'x'; FINGERPRINT_CHUNK_BYTES]).unwrap();
        let target = path.clone();
        FINGERPRINT_AFTER_CHUNK.with(|h| {
            *h.borrow_mut() = Some(Box::new(move |_p: &Path, read: u64| {
                if read == FINGERPRINT_CHUNK_BYTES as u64 {
                    let _ = fs::File::options().write(true).open(&target).unwrap().set_len(15_000_000);
                }
            }))
        });
        FINGERPRINT_READ_BYTES.with(|c| c.set(0));
        let result = stat_file_fingerprint_sync(&name);
        FINGERPRINT_AFTER_CHUNK.with(|h| *h.borrow_mut() = None);
        let r = result.unwrap();
        assert!(r.exists && r.too_large);
        assert_eq!(r.fingerprint, None);
        assert!(r.disk_bytes >= 15_000_000);
        assert_eq!(FINGERPRINT_READ_BYTES.with(|c| c.get()), MAX_FILE_BYTES + 1);
    }

    #[test]
    fn fingerprint_retries_once_after_shrink_or_replace_then_reports_changed() {
        let dir = TempDir::new();
        let path = dir.path();
        let name = path.to_str().unwrap().to_owned();
        // 读取中途被截短：重开一次读新长度
        fs::write(&path, vec![b'a'; FINGERPRINT_CHUNK_BYTES * 2]).unwrap();
        let target = path.clone();
        FINGERPRINT_AFTER_CHUNK.with(|h| {
            *h.borrow_mut() = Some(Box::new(move |_p: &Path, read: u64| {
                if read == FINGERPRINT_CHUNK_BYTES as u64 {
                    let _ = fs::File::options().write(true).open(&target).unwrap().set_len(10);
                }
            }))
        });
        let r = stat_file_fingerprint_sync(&name).unwrap();
        FINGERPRINT_AFTER_CHUNK.with(|h| *h.borrow_mut() = None);
        assert!(r.exists && !r.too_large);
        assert_eq!(r.disk_bytes, 10);
        assert_eq!(r.fingerprint, Some(file_fingerprint(&vec![b'a'; 10])));
        // 读取中途被替换成另一份内容：重开一次后返回新文件指纹
        fs::write(&path, vec![b'a'; FINGERPRINT_CHUNK_BYTES]).unwrap();
        let target = path.clone();
        let once = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let once2 = once.clone();
        FINGERPRINT_AFTER_CHUNK.with(|h| {
            *h.borrow_mut() = Some(Box::new(move |_p: &Path, _read: u64| {
                if !once2.swap(true, std::sync::atomic::Ordering::SeqCst) {
                    let _ = fs::remove_file(&target);
                    let _ = fs::write(&target, b"replaced");
                }
            }))
        });
        let r = stat_file_fingerprint_sync(&name).unwrap();
        FINGERPRINT_AFTER_CHUNK.with(|h| *h.borrow_mut() = None);
        assert!(r.exists && !r.too_large);
        assert_eq!(r.disk_bytes, 8);
        assert_eq!(r.fingerprint, Some(file_fingerprint(b"replaced")));
        // 两次读取都持续变化：返回文件正在变化
        fs::write(&path, vec![b'b'; FINGERPRINT_CHUNK_BYTES * 2]).unwrap();
        let flip = std::sync::Arc::new(AtomicU64::new(0));
        let flip2 = flip.clone();
        FINGERPRINT_AFTER_CHUNK.with(|h| {
            *h.borrow_mut() = Some(Box::new(move |p: &Path, _read: u64| {
                let n = flip2.fetch_add(1, Ordering::SeqCst);
                let len = if n % 2 == 0 { 100 } else { (FINGERPRINT_CHUNK_BYTES * 2) as u64 };
                let _ = fs::File::options().write(true).open(p).unwrap().set_len(len);
            }))
        });
        let err = stat_file_fingerprint_sync(&name).unwrap_err();
        FINGERPRINT_AFTER_CHUNK.with(|h| *h.borrow_mut() = None);
        assert_eq!(err, FINGERPRINT_CHANGED);
    }

    #[test]
    fn fingerprint_rejects_invalid_unsupported_directories_and_missing() {
        let dir = TempDir::new();
        let folder = dir.0.join("folder.md");
        fs::create_dir(&folder).unwrap();
        assert_eq!(stat_file_fingerprint_sync(&folder.to_str().unwrap().to_owned()).unwrap_err(), FINGERPRINT_NOT_FILE);
        let missing_dir = dir.0.join("missing").join("a.md");
        let r = stat_file_fingerprint_sync(&missing_dir.to_str().unwrap()).unwrap();
        assert_eq!(r, FileFingerprintResp::missing());
        let image = dir.0.join("photo.png");
        fs::write(&image, b"x").unwrap();
        assert_eq!(stat_file_fingerprint_sync(&image.to_str().unwrap()).unwrap_err(), FINGERPRINT_UNSUPPORTED);
        for bad in ["", "a\0.md", "/"] {
            assert_eq!(stat_file_fingerprint_sync(bad).unwrap_err(), FINGERPRINT_INVALID_PATH, "{bad:?}");
        }
        #[cfg(windows)]
        assert_eq!(stat_file_fingerprint_sync("C:\\").unwrap_err(), FINGERPRINT_INVALID_PATH);
        // 相对路径没有扩展名同样先报不支持
        assert_eq!(stat_file_fingerprint_sync("noext").unwrap_err(), FINGERPRINT_UNSUPPORTED);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let secret = dir.0.join("secret.md");
            fs::write(&secret, b"secret").unwrap();
            fs::set_permissions(&secret, fs::Permissions::from_mode(0o000)).unwrap();
            let blocked = fs::File::open(&secret).is_err();
            let result = stat_file_fingerprint_sync(secret.to_str().unwrap());
            fs::set_permissions(&secret, fs::Permissions::from_mode(0o644)).unwrap();
            if blocked {
                assert_eq!(result.unwrap_err(), FINGERPRINT_READ_FAILED);
            }
        }
        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            // 不共享读写：模拟被其它程序独占或共享冲突，应报读取失败而不是删除。
            let locked = dir.0.join("locked.md");
            fs::write(&locked, b"locked file").unwrap();
            let held = fs::File::options()
                .read(true)
                .write(true)
                .share_mode(0)
                .open(&locked)
                .unwrap();
            let result = stat_file_fingerprint_sync(locked.to_str().unwrap());
            drop(held);
            assert_eq!(result.unwrap_err(), FINGERPRINT_READ_FAILED);
        }
    }

    #[test]
    fn list_dir_keeps_original_name_as_secondary_sort_key() {
        let dir = TempDir::new();
        let root = dir.0.to_str().unwrap();
        for name in ["b.md", "a.md", "core.md"] {
            fs::write(dir.0.join(name), b"x").unwrap();
        }
        fs::create_dir(dir.0.join("beta")).unwrap();
        fs::create_dir(dir.0.join("Alpha")).unwrap();
        fs::create_dir(dir.0.join(".hidden")).unwrap();
        fs::create_dir(dir.0.join("target")).unwrap();
        fs::create_dir(dir.0.join("图.assets")).unwrap();
        let list = list_dir_sync(root.to_owned()).unwrap();
        let names: Vec<_> = list.files.iter().map(|f| f.name.as_str()).collect();
        assert_eq!(names, ["a.md", "b.md", "core.md"]);
        let dnames: Vec<_> = list.dirs.iter().map(|d| d.name.as_str()).collect();
        assert_eq!(dnames, ["Alpha", "beta"]);
        #[cfg(unix)]
        {
            // 大小写不敏感卷上 A.md 会撞上已有的 a.md，只在实际能并存时验证第二排序键。
            let created = fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(dir.0.join("A.md"))
                .is_ok();
            if created {
                fs::write(dir.0.join("a0.md"), b"x").unwrap();
                let list = list_dir_sync(root.to_owned()).unwrap();
                let names: Vec<_> = list
                    .files
                    .iter()
                    .filter(|f| f.name.starts_with(['A', 'a']))
                    .map(|f| f.name.as_str())
                    .collect();
                assert_eq!(names, ["A.md", "a.md", "a0.md"]);
            }
        }
        assert!(list_dir_sync(dir.0.join("no-such-dir").to_str().unwrap().to_owned()).is_err());
    }

    #[test]
    fn failed_atomic_write_revokes_only_its_own_premark() {
        let dir = TempDir::new();
        let path = dir.path();
        fs::write(&path, b"A").unwrap();
        let watcher = FileWatcherState::default();
        let fp_b = file_fingerprint(b"B");
        // 替换前检查失败：已记下的预标记必须撤销
        let err = atomic_write_doc(&path, Some(b"not-A"), b"B", Some(&watcher), &fp_b).unwrap_err();
        assert!(err.starts_with("[CONFLICT]"), "{err}");
        assert!(!watcher.has_internal_write(&path), "写失败应撤销本次预标记");
        assert_eq!(fs::read(&path).unwrap(), b"A");
        // 撤销更早的标记不能清掉更晚的写入
        let old_ticket = watcher.mark_internal_write_fingerprint(&path, &fp_b).unwrap();
        let newer = file_fingerprint(b"C");
        let newer_ticket = watcher.mark_internal_write_fingerprint(&path, &newer).unwrap();
        assert_ne!(old_ticket.seq(), newer_ticket.seq());
        watcher.revoke_internal_write(&old_ticket);
        assert!(watcher.has_internal_write(&path), "撤销旧标记不能清掉更晚的写入");
        watcher.revoke_internal_write(&newer_ticket);
        assert!(!watcher.has_internal_write(&path), "按预标记凭据撤销后不应残留");
        // 成功的原子写入会用实际写出字节的 SHA-1 记下新的标记
        atomic_write_doc(&path, Some(b"A"), b"B", Some(&watcher), &fp_b).unwrap();
        assert_eq!(fs::read(&path).unwrap(), b"B");
        assert!(watcher.has_internal_write(&path));
    }

    #[test]
    fn fingerprint_grows_then_shrinks_or_replaces_returns_new_content_not_too_large() {
        use std::sync::atomic::AtomicUsize;
        let dir = TempDir::new();
        let path = dir.path();
        let name = path.to_str().unwrap().to_owned();
        // 读中先涨到 15 MB，累计读到超限那一刻立刻缩回 3 字节：应重读并返回 3 字节内容，不能误报超限
        fs::write(&path, vec![b'x'; FINGERPRINT_CHUNK_BYTES]).unwrap();
        let phase = Arc::new(AtomicUsize::new(0));
        let phase_hook = phase.clone();
        FINGERPRINT_AFTER_CHUNK.with(|h| {
            *h.borrow_mut() = Some(Box::new(move |p: &Path, read: u64| {
                if phase_hook.swap(1, Ordering::SeqCst) == 0 {
                    let _ = fs::File::options().write(true).open(p).unwrap().set_len(15_000_000);
                } else if read == MAX_FILE_BYTES + 1 {
                    fs::write(p, b"end").unwrap();
                }
            }))
        });
        let result = stat_file_fingerprint_sync(&name);
        FINGERPRINT_AFTER_CHUNK.with(|h| *h.borrow_mut() = None);
        let r = result.unwrap();
        assert!(r.exists && !r.too_large, "{r:?}");
        assert_eq!(r.disk_bytes, 3);
        assert_eq!(r.fingerprint, Some(file_fingerprint(b"end")));
        // 读中先涨到 15 MB，超限时路径已换成另一份小文件：同样重读并返回新文件内容
        fs::write(&path, vec![b'y'; FINGERPRINT_CHUNK_BYTES]).unwrap();
        let other = dir.0.join("替换稿.md");
        fs::write(&other, b"NEW").unwrap();
        let phase = Arc::new(AtomicUsize::new(0));
        let phase_hook = phase.clone();
        FINGERPRINT_AFTER_CHUNK.with(|h| {
            *h.borrow_mut() = Some(Box::new(move |p: &Path, read: u64| {
                if phase_hook.swap(1, Ordering::SeqCst) == 0 {
                    let _ = fs::File::options().write(true).open(p).unwrap().set_len(15_000_000);
                } else if read == MAX_FILE_BYTES + 1 {
                    let _ = fs::remove_file(p);
                    fs::rename(&other, p).unwrap();
                }
            }))
        });
        let result = stat_file_fingerprint_sync(&name);
        FINGERPRINT_AFTER_CHUNK.with(|h| *h.borrow_mut() = None);
        let r = result.unwrap();
        assert!(r.exists && !r.too_large, "{r:?}");
        assert_eq!(r.disk_bytes, 3);
        assert_eq!(r.fingerprint, Some(file_fingerprint(b"NEW")));
        assert_eq!(fs::read(&path).unwrap(), b"NEW");
    }

    #[cfg(windows)]
    fn copy_windows_file_times(source: &Path, dest: &Path) {
        #[repr(C)]
        #[derive(Clone, Copy, Default)]
        struct FileTime {
            low: u32,
            high: u32,
        }
        #[link(name = "kernel32")]
        unsafe extern "system" {
            fn CreateFileW(
                name: *const u16,
                access: u32,
                share: u32,
                security: *const std::ffi::c_void,
                disposition: u32,
                flags: u32,
                template: *mut std::ffi::c_void,
            ) -> *mut std::ffi::c_void;
            fn GetFileTime(
                file: *mut std::ffi::c_void,
                creation: *mut FileTime,
                access: *mut FileTime,
                write: *mut FileTime,
            ) -> i32;
            fn SetFileTime(
                file: *mut std::ffi::c_void,
                creation: *const FileTime,
                access: *const FileTime,
                write: *const FileTime,
            ) -> i32;
            fn CloseHandle(file: *mut std::ffi::c_void) -> i32;
        }
        fn wide(p: &Path) -> Vec<u16> {
            use std::os::windows::ffi::OsStrExt;
            p.as_os_str().encode_wide().chain(std::iter::once(0)).collect()
        }
        let invalid = -1isize as *mut std::ffi::c_void;
        let open = |p: &Path, access: u32| -> *mut std::ffi::c_void {
            let w = wide(p);
            // FILE_SHARE_READ | WRITE | DELETE，OPEN_EXISTING，FILE_ATTRIBUTE_NORMAL
            unsafe { CreateFileW(w.as_ptr(), access, 7, std::ptr::null(), 3, 0x80, std::ptr::null_mut()) }
        };
        let src = open(source, 0x80); // FILE_READ_ATTRIBUTES
        assert_ne!(src, invalid);
        let dst = open(dest, 0x100); // FILE_WRITE_ATTRIBUTES
        assert_ne!(dst, invalid);
        let mut creation = FileTime::default();
        let mut access = FileTime::default();
        let mut write = FileTime::default();
        unsafe {
            assert_ne!(GetFileTime(src, &mut creation, &mut access, &mut write), 0);
            assert_ne!(SetFileTime(dst, &creation, &access, &write), 0);
            CloseHandle(src);
            CloseHandle(dst);
        }
    }

    #[cfg(windows)]
    #[test]
    fn fingerprint_detects_same_size_same_mtime_replacement_on_windows() {
        use std::sync::atomic::AtomicBool;
        let dir = TempDir::new();
        let path = dir.path();
        let other = dir.0.join("同长同时间戳.md");
        let original = vec![b'A'; FINGERPRINT_CHUNK_BYTES * 2];
        let replacement = vec![b'B'; FINGERPRINT_CHUNK_BYTES * 2];
        fs::write(&path, &original).unwrap();
        fs::write(&other, &replacement).unwrap();
        // 把替换文件 B 的创建时间、访问时间与修改时间全部改成和 A 完全一致
        copy_windows_file_times(&path, &other);
        let ma = fs::metadata(&path).unwrap();
        let mb = fs::metadata(&other).unwrap();
        assert_eq!(ma.len(), mb.len());
        assert_eq!(ma.modified().unwrap(), mb.modified().unwrap());
        let target = path.clone();
        let source = other.clone();
        let once = Arc::new(AtomicBool::new(false));
        let once_hook = once.clone();
        FINGERPRINT_AFTER_CHUNK.with(|h| {
            *h.borrow_mut() = Some(Box::new(move |_p: &Path, read: u64| {
                if read == FINGERPRINT_CHUNK_BYTES as u64 && !once_hook.swap(true, Ordering::SeqCst) {
                    // 读完 A 的第一块后把路径替换为同长度、同时间戳但不同文件 ID 的 B
                    fs::remove_file(&target).unwrap();
                    fs::rename(&source, &target).unwrap();
                }
            }))
        });
        let result = stat_file_fingerprint_sync(path.to_str().unwrap());
        FINGERPRINT_AFTER_CHUNK.with(|h| *h.borrow_mut() = None);
        let r = result.unwrap();
        assert!(r.exists && !r.too_large, "{r:?}");
        assert_eq!(r.disk_bytes, replacement.len() as u64);
        assert_eq!(r.fingerprint, Some(file_fingerprint(&replacement)), "读中替换后必须返回新文件指纹，不能返回旧指纹");
    }
}
