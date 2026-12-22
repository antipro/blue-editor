// Windows 单实例窗口接管：固定配置根、目录/进程身份、本机命名管道转发、登记标记、置前与退出清理
//
// 设计要点（v1.9.6 路 1）：
// - 每个真正开窗的进程拥有独立的本机命名管道（PIPE_REJECT_REMOTE_CLIENTS + 仅当前用户 SID 的 DACL），
//   并在 `<配置根>/open-v1/` 下持有 FILE_FLAG_DELETE_ON_CLOSE 标记；短锁只保护“选择接收者 / 登记新窗口”。
// - 两端用系统给出的 PID 互验身份（存活、创建时间、会话、TokenUser SID、完整性级别、同一可执行文件身份）。
// - 协议为 4 字节小端长度前缀 + UTF-8 JSON，限制单帧 1 MiB / 单帧 8192 项，固定确认状态
//   accepted / closing / busy / rejected（status 查询另有 unknown）。
// - 关窗与接收共用 `common::OpenedFilesState` 的同一把锁：有未取走文件时拒绝进入 closing 并保持可接收。

use core::ffi::c_void;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs;
use std::io;
use std::os::windows::fs::OpenOptionsExt;
use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle, RawHandle};
use std::path::{Path, PathBuf};
use std::ptr::{null, null_mut};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use crate::common::{self, OpenedFilesState};
use crate::settings_themes;

type Handle = *mut c_void;
type Bool = i32;
const INVALID_HANDLE_VALUE: Handle = -1isize as Handle;

// ---------- Win32 常量 ----------

const FILE_SHARE_ALL: u32 = 0x1 | 0x2 | 0x4;
const OPEN_EXISTING: u32 = 3;
const FILE_READ_ATTRIBUTES: u32 = 0x0080;
const FILE_FLAG_BACKUP_SEMANTICS: u32 = 0x0200_0000;
const FILE_FLAG_OVERLAPPED: u32 = 0x4000_0000;
const FILE_FLAG_FIRST_PIPE_INSTANCE: u32 = 0x0008_0000;
const FILE_FLAG_DELETE_ON_CLOSE: u32 = 0x0400_0000;
const PIPE_ACCESS_DUPLEX: u32 = 0x0000_0003;
const PIPE_TYPE_BYTE: u32 = 0;
const PIPE_READMODE_BYTE: u32 = 0;
const PIPE_WAIT: u32 = 0;
const PIPE_REJECT_REMOTE_CLIENTS: u32 = 0x0000_0008;
const GENERIC_READ: u32 = 0x8000_0000;
const GENERIC_WRITE: u32 = 0x4000_0000;
const SECURITY_SQOS_PRESENT: u32 = 0x0010_0000;
const SECURITY_IDENTIFICATION: u32 = 0x0001_0000;
const PROCESS_QUERY_LIMITED_INFORMATION: u32 = 0x1000;
const SYNCHRONIZE: u32 = 0x0010_0000;
const TOKEN_QUERY: u32 = 0x0008;
const TOKEN_USER_CLASS: i32 = 1;
const TOKEN_STATISTICS_CLASS: i32 = 10;
const TOKEN_INTEGRITY_LEVEL_CLASS: i32 = 25;
const FILE_ID_INFO_CLASS: i32 = 18;
const SDDL_REVISION_1: u32 = 1;
const ERROR_FILE_NOT_FOUND: i32 = 2;
const ERROR_HANDLE_EOF: i32 = 38;
const ERROR_BROKEN_PIPE: i32 = 109;
const ERROR_SEM_TIMEOUT: i32 = 121;
const ERROR_INSUFFICIENT_BUFFER: i32 = 122;
const ERROR_PIPE_BUSY: i32 = 231;
const ERROR_NO_DATA: i32 = 232;
const ERROR_PIPE_NOT_CONNECTED: i32 = 233;
const ERROR_IO_PENDING: i32 = 997;
const ERROR_PIPE_CONNECTED: i32 = 535;
const ERROR_TIMEOUT: i32 = 1460;
const WAIT_OBJECT_0: u32 = 0;
const WAIT_TIMEOUT: u32 = 258;
const INFINITE: u32 = 0xFFFF_FFFF;
const MB_OK: u32 = 0;
const MB_ICONWARNING: u32 = 0x0000_0030;
const MB_SETFOREGROUND: u32 = 0x0001_0000;

const PROTOCOL_PREFIX: &str = "blue.editor.open.v1";
const MAX_FRAME_BYTES: usize = 1024 * 1024;
const MAX_PATHS_PER_FRAME: usize = 8192;
const MAX_BATCH_FRAMES: u32 = 64;
const MAX_BATCH_TOTAL_PATHS: usize = 65536;
const MAX_BATCH_BYTES: usize = 8 * 1024 * 1024;
const BATCH_STALE: Duration = Duration::from_secs(60);
const LEDGER_CAPACITY: usize = 128;
const MAX_PROCESS_IMAGE_UNITS: u32 = 32768;

// ---------- Win32 FFI（只声明实际用到的函数，不引入任何新依赖） ----------

#[repr(C)]
struct SecurityAttributes {
    n_length: u32,
    security_descriptor: *mut c_void,
    inherit_handle: Bool,
}

#[repr(C)]
struct Overlapped {
    internal: usize,
    internal_high: usize,
    offset: u32,
    offset_high: u32,
    h_event: Handle,
}

#[repr(C)]
struct FileTime {
    low: u32,
    high: u32,
}

#[repr(C)]
struct FileIdInfoRaw {
    volume_serial: u64,
    file_id: [u8; 16],
}

#[repr(C)]
struct SidAndAttributes {
    sid: *mut c_void,
    attributes: u32,
}

#[link(name = "kernel32")]
unsafe extern "system" {
    fn CreateNamedPipeW(
        name: *const u16,
        open_mode: u32,
        pipe_mode: u32,
        max_instances: u32,
        out_buf: u32,
        in_buf: u32,
        default_timeout: u32,
        security: *const SecurityAttributes,
    ) -> Handle;
    fn ConnectNamedPipe(pipe: Handle, overlapped: *mut Overlapped) -> Bool;
    fn DisconnectNamedPipe(pipe: Handle) -> Bool;
    fn CreateFileW(
        name: *const u16,
        access: u32,
        share: u32,
        security: *const c_void,
        creation: u32,
        flags: u32,
        template: Handle,
    ) -> Handle;
    fn ReadFile(
        file: Handle,
        buf: *mut c_void,
        len: u32,
        read: *mut u32,
        overlapped: *mut Overlapped,
    ) -> Bool;
    fn WriteFile(
        file: Handle,
        buf: *const c_void,
        len: u32,
        written: *mut u32,
        overlapped: *mut Overlapped,
    ) -> Bool;
    fn GetOverlappedResult(
        file: Handle,
        overlapped: *mut Overlapped,
        transferred: *mut u32,
        wait: Bool,
    ) -> Bool;
    fn CancelIoEx(file: Handle, overlapped: *mut Overlapped) -> Bool;
    fn CreateEventW(
        attrs: *const c_void,
        manual_reset: Bool,
        initial_state: Bool,
        name: *const u16,
    ) -> Handle;
    fn SetEvent(event: Handle) -> Bool;
    fn ResetEvent(event: Handle) -> Bool;
    fn WaitForSingleObject(handle: Handle, ms: u32) -> u32;
    fn WaitForMultipleObjects(
        count: u32,
        handles: *const Handle,
        wait_all: Bool,
        ms: u32,
    ) -> u32;
    fn WaitNamedPipeW(name: *const u16, timeout: u32) -> Bool;
    fn GetNamedPipeClientProcessId(pipe: Handle, pid: *mut u32) -> Bool;
    fn GetNamedPipeServerProcessId(pipe: Handle, pid: *mut u32) -> Bool;
    fn OpenProcess(access: u32, inherit: Bool, pid: u32) -> Handle;
    fn GetCurrentProcess() -> Handle;
    fn GetCurrentProcessId() -> u32;
    fn GetProcessTimes(
        process: Handle,
        creation: *mut FileTime,
        exit: *mut FileTime,
        kernel: *mut FileTime,
        user: *mut FileTime,
    ) -> Bool;
    fn QueryFullProcessImageNameW(
        process: Handle,
        flags: u32,
        name: *mut u16,
        size: *mut u32,
    ) -> Bool;
    fn ProcessIdToSessionId(pid: u32, session: *mut u32) -> Bool;
    fn GetFileInformationByHandleEx(
        file: Handle,
        class: i32,
        info: *mut c_void,
        len: u32,
    ) -> Bool;
    fn LocalFree(mem: *mut c_void) -> *mut c_void;
}

#[link(name = "advapi32")]
unsafe extern "system" {
    fn OpenProcessToken(process: Handle, access: u32, token: *mut Handle) -> Bool;
    fn GetTokenInformation(
        token: Handle,
        class: i32,
        info: *mut c_void,
        len: u32,
        ret_len: *mut u32,
    ) -> Bool;
    fn ConvertSidToStringSidW(sid: *mut c_void, string_sid: *mut *mut u16) -> Bool;
    fn ConvertStringSecurityDescriptorToSecurityDescriptorW(
        string_sd: *const u16,
        revision: u32,
        sd: *mut *mut c_void,
        size: *mut u32,
    ) -> Bool;
}

#[link(name = "user32")]
unsafe extern "system" {
    fn AllowSetForegroundWindow(pid: u32) -> Bool;
    fn SetForegroundWindow(hwnd: Handle) -> Bool;
    fn GetForegroundWindow() -> Handle;
    fn GetWindowThreadProcessId(hwnd: Handle, pid: *mut u32) -> u32;
    fn GetLastActivePopup(hwnd: Handle) -> Handle;
    fn IsWindow(hwnd: Handle) -> Bool;
    fn IsWindowVisible(hwnd: Handle) -> Bool;
    fn IsWindowEnabled(hwnd: Handle) -> Bool;
    fn MessageBoxW(hwnd: Handle, text: *const u16, caption: *const u16, utype: u32) -> i32;
}

/// 启动阶段预期内失败的温和提示（原生消息框）。调用方随即正常退出，绝不让 setup panic。
pub fn show_startup_error(message: &str) {
    let caption = wide("Blue Editor");
    let body = wide(message);
    unsafe {
        let _ = MessageBoxW(
            null_mut(),
            body.as_ptr(),
            caption.as_ptr(),
            MB_OK | MB_ICONWARNING | MB_SETFOREGROUND,
        );
    }
}

// ---------- 句柄、事件与安全描述符 RAII ----------

fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

fn wide_path(p: &Path) -> Vec<u16> {
    use std::os::windows::ffi::OsStrExt;
    p.as_os_str().encode_wide().chain(std::iter::once(0)).collect()
}

fn owned_from_raw(h: Handle) -> Option<OwnedHandle> {
    if h.is_null() || h == INVALID_HANDLE_VALUE {
        None
    } else {
        Some(unsafe { OwnedHandle::from_raw_handle(h as RawHandle) })
    }
}

fn last_error() -> io::Error {
    io::Error::last_os_error()
}

fn duration_to_ms(d: Duration) -> u32 {
    let ms = d.as_millis();
    if ms == 0 {
        0
    } else {
        ms.min(u32::MAX as u128 - 1) as u32
    }
}

/// 持有重叠 I/O 用的事件对象（手动复位），每次操作前 Reset
struct IoEvent(OwnedHandle);

impl IoEvent {
    fn new() -> Result<Self, String> {
        let h = unsafe { CreateEventW(null(), 1, 0, null()) };
        owned_from_raw(h)
            .map(Self)
            .ok_or_else(|| format!("创建重叠 I/O 事件失败: {}", last_error()))
    }

    fn raw(&self) -> Handle {
        self.0.as_raw_handle()
    }

    fn reset(&self) {
        unsafe {
            let _ = ResetEvent(self.raw());
        }
    }
}

/// 显式 DACL 安全描述符，Drop 时 LocalFree
struct LocalSecurityDescriptor(*mut c_void);

impl LocalSecurityDescriptor {
    fn from_sddl(sddl: &str) -> Result<Self, String> {
        let text = wide(sddl);
        let mut sd: *mut c_void = null_mut();
        let ok = unsafe {
            ConvertStringSecurityDescriptorToSecurityDescriptorW(
                text.as_ptr(),
                SDDL_REVISION_1,
                &mut sd,
                null_mut(),
            )
        };
        if ok == 0 || sd.is_null() {
            return Err(format!("构造命名管道访问控制失败: {}", last_error()));
        }
        Ok(Self(sd))
    }
}

impl Drop for LocalSecurityDescriptor {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe {
                let _ = LocalFree(self.0);
            }
        }
    }
}

// ---------- 重叠 I/O：短读短写循环、超时取消并等待内核完成 ----------

#[derive(Debug)]
enum OpError {
    Timeout,
    Stopped,
    Eof,
    Io,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum WaitOutcome {
    Io,
    Stop,
    Timeout,
    Failed,
}

fn wait_io_or_stop(io_event: Handle, stop_event: Option<Handle>, timeout_ms: u32) -> WaitOutcome {
    match stop_event {
        Some(stop) => {
            let handles = [io_event, stop];
            match unsafe { WaitForMultipleObjects(2, handles.as_ptr(), 0, timeout_ms) } {
                0 => WaitOutcome::Io,
                1 => WaitOutcome::Stop,
                WAIT_TIMEOUT => WaitOutcome::Timeout,
                _ => WaitOutcome::Failed,
            }
        }
        None => match unsafe { WaitForSingleObject(io_event, timeout_ms) } {
            WAIT_OBJECT_0 => WaitOutcome::Io,
            WAIT_TIMEOUT => WaitOutcome::Timeout,
            _ => WaitOutcome::Failed,
        },
    }
}

fn zeroed_overlapped(event: Handle) -> Overlapped {
    Overlapped {
        internal: 0,
        internal_high: 0,
        offset: 0,
        offset_high: 0,
        h_event: event,
    }
}

/// 等待重叠操作结束；取消/超时时调用方必须等内核完成后再释放缓冲区
fn reap_overlapped(handle: Handle, ov: &mut Overlapped) {
    let mut n = 0u32;
    // bWait = TRUE：取消请求提交后等内核把该操作标记为完成（成功或已取消）
    let _ = unsafe { GetOverlappedResult(handle, ov, &mut n, 1) };
}

fn is_pipe_gone_code(code: i32) -> bool {
    matches!(
        code,
        ERROR_BROKEN_PIPE | ERROR_NO_DATA | ERROR_PIPE_NOT_CONNECTED | ERROR_HANDLE_EOF
    )
}

/// 一次重叠读/写并等待完成；超时或停止时 CancelIoEx 并等待完成，绝不让半包永久独占线程
fn overlapped_rw(
    handle: Handle,
    buf: *mut c_void,
    len: u32,
    is_write: bool,
    io: &IoEvent,
    stop: Option<Handle>,
    timeout: Duration,
) -> Result<u32, OpError> {
    if len == 0 {
        return Ok(0);
    }
    io.reset();
    let mut ov = zeroed_overlapped(io.raw());
    let started = unsafe {
        if is_write {
            WriteFile(handle, buf, len, null_mut(), &mut ov)
        } else {
            ReadFile(handle, buf, len, null_mut(), &mut ov)
        }
    };
    if started == 0 {
        let err = last_error();
        let code = err.raw_os_error().unwrap_or(0);
        if code != ERROR_IO_PENDING {
            if is_pipe_gone_code(code) {
                return Err(OpError::Eof);
            }
            return Err(OpError::Io);
        }
        match wait_io_or_stop(io.raw(), stop, duration_to_ms(timeout)) {
            WaitOutcome::Io => {}
            WaitOutcome::Stop => {
                unsafe {
                    let _ = CancelIoEx(handle, &mut ov);
                }
                reap_overlapped(handle, &mut ov);
                return Err(OpError::Stopped);
            }
            WaitOutcome::Timeout => {
                unsafe {
                    let _ = CancelIoEx(handle, &mut ov);
                }
                reap_overlapped(handle, &mut ov);
                return Err(OpError::Timeout);
            }
            WaitOutcome::Failed => {
                unsafe {
                    let _ = CancelIoEx(handle, &mut ov);
                }
                reap_overlapped(handle, &mut ov);
                return Err(OpError::Io);
            }
        }
    }
    let mut n = 0u32;
    if unsafe { GetOverlappedResult(handle, &mut ov, &mut n, 0) } == 0 {
        let err = last_error();
        let code = err.raw_os_error().unwrap_or(0);
        if is_pipe_gone_code(code) {
            return Err(OpError::Eof);
        }
        return Err(OpError::Io);
    }
    Ok(n)
}

fn read_exact_until(
    handle: Handle,
    buf: &mut [u8],
    io: &IoEvent,
    stop: Option<Handle>,
    deadline: Instant,
) -> Result<(), OpError> {
    let mut pos = 0usize;
    while pos < buf.len() {
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return Err(OpError::Timeout);
        }
        let n = overlapped_rw(
            handle,
            buf[pos..].as_mut_ptr() as *mut c_void,
            (buf.len() - pos) as u32,
            false,
            io,
            stop,
            remaining,
        )?;
        if n == 0 {
            return Err(OpError::Eof);
        }
        pos += n as usize;
    }
    Ok(())
}

fn write_all_until(
    handle: Handle,
    data: &[u8],
    io: &IoEvent,
    stop: Option<Handle>,
    deadline: Instant,
) -> Result<(), OpError> {
    let mut pos = 0usize;
    while pos < data.len() {
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return Err(OpError::Timeout);
        }
        let n = overlapped_rw(
            handle,
            data[pos..].as_ptr() as *mut c_void,
            (data.len() - pos) as u32,
            true,
            io,
            stop,
            remaining,
        )?;
        if n == 0 {
            return Err(OpError::Eof);
        }
        pos += n as usize;
    }
    Ok(())
}

// ---------- 帧编码与读取（4 字节小端长度 + UTF-8 JSON） ----------

#[derive(Debug)]
enum FrameReadError {
    Timeout,
    Stopped,
    Eof,
    Io,
    TooLarge,
    Empty,
}

impl From<OpError> for FrameReadError {
    fn from(value: OpError) -> Self {
        match value {
            OpError::Timeout => Self::Timeout,
            OpError::Stopped => Self::Stopped,
            OpError::Eof => Self::Eof,
            OpError::Io => Self::Io,
        }
    }
}

fn encode_frame<T: Serialize>(value: &T) -> Result<Vec<u8>, String> {
    let body = serde_json::to_vec(value).map_err(|e| format!("编码报文失败: {e}"))?;
    if body.is_empty() || body.len() > MAX_FRAME_BYTES {
        return Err("报文长度超出单帧上限".into());
    }
    let mut frame = Vec::with_capacity(4 + body.len());
    frame.extend_from_slice(&(body.len() as u32).to_le_bytes());
    frame.extend_from_slice(&body);
    Ok(frame)
}

/// 读取一帧：先读长度并检查上限，再按实际长度分配并循环读满
fn read_frame_bytes(
    handle: Handle,
    io: &IoEvent,
    max_len: usize,
    deadline: Instant,
    stop: Option<Handle>,
) -> Result<Vec<u8>, FrameReadError> {
    let mut header = [0u8; 4];
    read_exact_until(handle, &mut header, io, stop, deadline)?;
    let len = u32::from_le_bytes(header) as usize;
    if len == 0 {
        return Err(FrameReadError::Empty);
    }
    if len > max_len {
        // 尚未分配缓冲区就拒绝超大长度
        return Err(FrameReadError::TooLarge);
    }
    let mut body = vec![0u8; len];
    read_exact_until(handle, &mut body, io, stop, deadline)?;
    Ok(body)
}

fn write_frame<T: Serialize>(
    handle: Handle,
    value: &T,
    io: &IoEvent,
    stop: Option<Handle>,
    deadline: Instant,
) -> Result<(), OpError> {
    let frame = encode_frame(value).map_err(|_| OpError::Eof)?;
    write_all_until(handle, &frame, io, stop, deadline)
}

// ---------- 协议类型 ----------

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct DirWire {
    volume: u64,
    file_id: String,
}

impl From<&FileId> for DirWire {
    fn from(id: &FileId) -> Self {
        let mut text = String::with_capacity(32);
        for byte in id.id {
            text.push_str(&format!("{byte:02x}"));
        }
        Self {
            volume: id.volume,
            file_id: text,
        }
    }
}

fn default_batch_total() -> u32 {
    1
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct RequestWire {
    v: u8,
    id: String,
    op: String,
    dir: DirWire,
    #[serde(default)]
    paths: Vec<String>,
    #[serde(default = "default_batch_total")]
    batch_total: u32,
    #[serde(default)]
    batch_index: u32,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct ReadyWire {
    v: u8,
    ready: bool,
    dir: DirWire,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct ResponseWire {
    v: u8,
    id: String,
    status: String,
}

fn echo_id(id: &str) -> String {
    if id.len() <= 96 && id.is_ascii() {
        id.to_string()
    } else {
        String::new()
    }
}

fn response(id: &str, status: &str) -> ResponseWire {
    ResponseWire {
        v: PROTOCOL_VERSION,
        id: echo_id(id),
        status: status.to_string(),
    }
}

fn rejected_response(id: &str) -> ResponseWire {
    response(id, "rejected")
}

const PROTOCOL_VERSION: u8 = 1;

fn request_id_for(pid: u32, creation: u64, seq: u64) -> String {
    format!("{pid}.{creation}.{seq}")
}

/// 请求号 = 发起进程 PID . 进程创建时间（原始 FILETIME） . 本次启动序号（重试不换号）
fn parse_request_id(id: &str) -> Option<(u32, u64, u64)> {
    if id.is_empty() || id.len() > 96 {
        return None;
    }
    let mut parts = id.split('.');
    let pid_text = parts.next()?;
    let created_text = parts.next()?;
    let seq_text = parts.next()?;
    if parts.next().is_some() {
        return None;
    }
    for part in [pid_text, created_text, seq_text] {
        if part.is_empty() || !part.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
    }
    let pid: u32 = pid_text.parse().ok()?;
    let created: u64 = created_text.parse().ok()?;
    let seq: u64 = seq_text.parse().ok()?;
    (pid != 0 && seq != 0).then_some((pid, created, seq))
}

// ---------- 目录 / 进程身份 ----------

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
struct FileId {
    volume: u64,
    id: [u8; 16],
}

fn file_id_from_handle(handle: Handle) -> Result<FileId, String> {
    let mut raw = FileIdInfoRaw {
        volume_serial: 0,
        file_id: [0u8; 16],
    };
    let ok = unsafe {
        GetFileInformationByHandleEx(
            handle,
            FILE_ID_INFO_CLASS,
            &mut raw as *mut FileIdInfoRaw as *mut c_void,
            std::mem::size_of::<FileIdInfoRaw>() as u32,
        )
    };
    if ok == 0 {
        return Err(format!("读取文件身份失败: {}", last_error()));
    }
    Ok(FileId {
        volume: raw.volume_serial,
        id: raw.file_id,
    })
}

/// 目录身份：卷序列号 + 文件 ID（打开目录加 FILE_FLAG_BACKUP_SEMANTICS，可识别 Junction 别名）
fn dir_file_id(path: &Path) -> Result<FileId, String> {
    let name = wide_path(path);
    let h = unsafe {
        CreateFileW(
            name.as_ptr(),
            FILE_READ_ATTRIBUTES,
            FILE_SHARE_ALL,
            null(),
            OPEN_EXISTING,
            FILE_FLAG_BACKUP_SEMANTICS,
            null_mut(),
        )
    };
    let handle = owned_from_raw(h).ok_or_else(|| format!("打开配置目录失败: {}", last_error()))?;
    file_id_from_handle(handle.as_raw_handle())
}

fn executable_file_id(path: &Path) -> Result<FileId, String> {
    let file = fs::File::open(path).map_err(|e| format!("打开可执行文件失败: {e}"))?;
    file_id_from_handle(file.as_raw_handle())
}

fn process_creation_time(process: Handle) -> Result<u64, String> {
    let mut creation = FileTime { low: 0, high: 0 };
    let mut exit = FileTime { low: 0, high: 0 };
    let mut kernel = FileTime { low: 0, high: 0 };
    let mut user = FileTime { low: 0, high: 0 };
    let ok = unsafe { GetProcessTimes(process, &mut creation, &mut exit, &mut kernel, &mut user) };
    if ok == 0 {
        return Err(format!("读取进程创建时间失败: {}", last_error()));
    }
    Ok(((creation.high as u64) << 32) | creation.low as u64)
}

fn process_session_id(pid: u32) -> Result<u32, String> {
    let mut session = 0u32;
    if unsafe { ProcessIdToSessionId(pid, &mut session) } == 0 {
        return Err(format!("读取进程会话 ID 失败: {}", last_error()));
    }
    Ok(session)
}

/// 用动态缓冲区通过 QueryFullProcessImageNameW 取进程映像路径
fn query_process_image(process: Handle) -> Result<PathBuf, String> {
    let mut size: u32 = 1024;
    loop {
        let mut buf = vec![0u16; size as usize];
        let mut len = size;
        if unsafe { QueryFullProcessImageNameW(process, 0, buf.as_mut_ptr(), &mut len) } != 0 {
            return Ok(PathBuf::from(String::from_utf16_lossy(&buf[..len as usize])));
        }
        let err = last_error();
        if err.raw_os_error() == Some(ERROR_INSUFFICIENT_BUFFER) && size < MAX_PROCESS_IMAGE_UNITS {
            size = size.saturating_mul(2).min(MAX_PROCESS_IMAGE_UNITS);
            continue;
        }
        return Err(format!("读取进程映像路径失败: {err}"));
    }
}

fn token_information(token: Handle, class: i32) -> Result<Vec<u8>, String> {
    let mut needed = 0u32;
    unsafe {
        let _ = GetTokenInformation(token, class, null_mut(), 0, &mut needed);
    }
    if needed == 0 {
        return Err(format!("读取进程令牌信息失败: {}", last_error()));
    }
    let mut buf = vec![0u8; needed as usize];
    if unsafe {
        GetTokenInformation(
            token,
            class,
            buf.as_mut_ptr() as *mut c_void,
            needed,
            &mut needed,
        )
    } == 0
    {
        return Err(format!("读取进程令牌信息失败: {}", last_error()));
    }
    Ok(buf)
}

fn sid_to_string(sid: *mut c_void) -> Result<String, String> {
    let mut raw: *mut u16 = null_mut();
    if unsafe { ConvertSidToStringSidW(sid, &mut raw) } == 0 || raw.is_null() {
        return Err(format!("转换 SID 失败: {}", last_error()));
    }
    let mut len = 0usize;
    unsafe {
        while *raw.add(len) != 0 {
            len += 1;
        }
    }
    let text = unsafe { std::slice::from_raw_parts(raw, len) };
    let sid = String::from_utf16_lossy(text);
    unsafe {
        let _ = LocalFree(raw as *mut c_void);
    }
    Ok(sid)
}

/// 取进程令牌的 TokenUser SID、TokenIntegrityLevel SID 与登录身份（TokenStatistics.AuthenticationId）
fn token_info_for(process: Handle) -> Result<(String, String, u64), String> {
    let mut token: Handle = null_mut();
    if unsafe { OpenProcessToken(process, TOKEN_QUERY, &mut token) } == 0 {
        return Err(format!("打开进程令牌失败: {}", last_error()));
    }
    let token = owned_from_raw(token).ok_or_else(|| "进程令牌句柄无效".to_string())?;
    let raw = token.as_raw_handle();
    let user_buf = token_information(raw, TOKEN_USER_CLASS)?;
    if user_buf.len() < std::mem::size_of::<SidAndAttributes>() {
        return Err("TokenUser 数据过短".into());
    }
    let user_sid_ptr =
        unsafe { std::ptr::read_unaligned(user_buf.as_ptr() as *const SidAndAttributes) }.sid;
    if user_sid_ptr.is_null() {
        return Err("进程用户 SID 为空".into());
    }
    let user_sid = sid_to_string(user_sid_ptr)?;
    let integrity_buf = token_information(raw, TOKEN_INTEGRITY_LEVEL_CLASS)?;
    if integrity_buf.len() < std::mem::size_of::<SidAndAttributes>() {
        return Err("TokenIntegrityLevel 数据过短".into());
    }
    let integrity_sid_ptr =
        unsafe { std::ptr::read_unaligned(integrity_buf.as_ptr() as *const SidAndAttributes) }.sid;
    if integrity_sid_ptr.is_null() {
        return Err("进程完整性级别为空".into());
    }
    let integrity = sid_to_string(integrity_sid_ptr)?;
    // TOKEN_STATISTICS 前两个字段是 TokenId 与 AuthenticationId（各 8 字节 LUID），
    // 后者标识本次登录会话身份，不同登录身份之间互不投递
    let stats = token_information(raw, TOKEN_STATISTICS_CLASS)?;
    if stats.len() < 16 {
        return Err("TokenStatistics 数据过短".into());
    }
    let auth_bytes: [u8; 8] = stats[8..16]
        .try_into()
        .map_err(|_| "TokenStatistics 数据格式异常".to_string())?;
    let auth_id = u64::from_ne_bytes(auth_bytes);
    Ok((user_sid, integrity, auth_id))
}

/// 本进程与配置根组成的身份组：用户 SID、登录会话、完整性级别、可执行文件身份、目录身份、协议版本
#[derive(Clone, Debug)]
struct Identity {
    dir: FileId,
    user_sid: String,
    session_id: u32,
    auth_id: u64,
    integrity: String,
    exe_file: FileId,
    pid: u32,
    creation: u64,
}

impl Identity {
    fn current(profile_root: &Path) -> Result<Self, String> {
        let dir = dir_file_id(profile_root)?;
        let process = unsafe { GetCurrentProcess() };
        let (user_sid, integrity, auth_id) = token_info_for(process)?;
        let pid = unsafe { GetCurrentProcessId() };
        let session_id = process_session_id(pid)?;
        let creation = process_creation_time(process)?;
        let image = query_process_image(process)?;
        let exe_file = executable_file_id(&image)?;
        Ok(Self {
            dir,
            user_sid,
            session_id,
            auth_id,
            integrity,
            exe_file,
            pid,
            creation,
        })
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct PeerInfo {
    pid: u32,
    creation: u64,
}

/// 核对系统给出 PID 对应的进程：存活、会话 ID、TokenUser SID、完整性级别、同一可执行文件身份。
/// 任一检查失败都拒绝，绝不跳过。
fn verify_peer(pid: u32, expected: &Identity) -> Result<PeerInfo, String> {
    if pid == 0 {
        return Err("进程 ID 无效".into());
    }
    let h = unsafe {
        OpenProcess(
            PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE,
            0,
            pid,
        )
    };
    let process =
        owned_from_raw(h).ok_or_else(|| format!("无法打开进程 {pid}: {}", last_error()))?;
    let raw = process.as_raw_handle();
    // 持有 SYNCHRONIZE 句柄：进程退出后对象立即变为有信号
    if unsafe { WaitForSingleObject(raw, 0) } != WAIT_TIMEOUT {
        return Err("进程已退出".into());
    }
    let creation = process_creation_time(raw)?;
    if process_session_id(pid)? != expected.session_id {
        return Err("登录会话不一致".into());
    }
    let (user_sid, integrity, auth_id) = token_info_for(raw)?;
    if user_sid != expected.user_sid {
        return Err("用户身份不一致".into());
    }
    if auth_id != expected.auth_id {
        return Err("登录身份不一致".into());
    }
    if integrity != expected.integrity {
        return Err("完整性级别不一致".into());
    }
    let image = query_process_image(raw)?;
    let exe_file = executable_file_id(&image)?;
    if exe_file != expected.exe_file {
        return Err("可执行文件身份不一致".into());
    }
    Ok(PeerInfo { pid, creation })
}

/// 身份分组短名称：对带长度字段的定长字节取 SHA-1，只用于命名锁/登记/管道，握手时仍核对完整身份
fn group_hash(identity: &Identity) -> String {
    let mut bytes = Vec::new();
    bytes.extend_from_slice(PROTOCOL_PREFIX.as_bytes());
    bytes.push(0);
    bytes.extend_from_slice(&identity.dir.volume.to_le_bytes());
    bytes.extend_from_slice(&identity.dir.id);
    bytes.extend_from_slice(&(identity.user_sid.len() as u32).to_le_bytes());
    bytes.extend_from_slice(identity.user_sid.as_bytes());
    bytes.extend_from_slice(&identity.session_id.to_le_bytes());
    bytes.extend_from_slice(&identity.auth_id.to_le_bytes());
    bytes.extend_from_slice(&(identity.integrity.len() as u32).to_le_bytes());
    bytes.extend_from_slice(identity.integrity.as_bytes());
    bytes.extend_from_slice(&identity.exe_file.volume.to_le_bytes());
    bytes.extend_from_slice(&identity.exe_file.id);
    common::file_fingerprint(&bytes)
}

fn pipe_name_for(group: &str, creation: u64, pid: u32) -> String {
    format!(r"\\.\pipe\{PROTOCOL_PREFIX}.{group}.{creation}.{pid}")
}

// ---------- 接收端后端与协议状态机 ----------

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct OpenAccept {
    status: &'static str,
    ready: bool,
}

trait OpenBackend: Send + Sync + 'static {
    /// 在共用锁内尝试接管一批已校验路径，返回固定状态 accepted / closing / busy
    fn accept_open(&self, paths: Vec<String>) -> OpenAccept;
    /// 在共用锁内确认窗口未关闭，返回 accepted / closing / busy
    fn accept_activate(&self) -> &'static str;
    fn is_closing(&self) -> bool;
    /// 队列已排队且前端就绪时提醒取件（不得持有队列锁）
    fn notify_open(&self, paths: &[String]);
    /// 在原生主线程显示并置前窗口
    fn perform_activate(&self);
}

struct Batch {
    total: u32,
    next_index: u32,
    paths: Vec<String>,
    bytes: usize,
    started: Instant,
}

struct SessionState {
    ledger: HashMap<(u32, String), ()>,
    order: std::collections::VecDeque<(u32, String)>,
    batches: HashMap<(u32, String), Batch>,
}

impl SessionState {
    fn new() -> Self {
        Self {
            ledger: HashMap::new(),
            order: std::collections::VecDeque::new(),
            batches: HashMap::new(),
        }
    }

    fn ledger_contains(&self, pid: u32, id: &str) -> bool {
        self.ledger.contains_key(&(pid, id.to_string()))
    }

    fn ledger_record(&mut self, pid: u32, id: &str) {
        let key = (pid, id.to_string());
        if self.ledger.insert(key.clone(), ()).is_none() {
            self.order.push_back(key);
        }
        while self.order.len() > LEDGER_CAPACITY {
            if let Some(old) = self.order.pop_front() {
                self.ledger.remove(&old);
            }
        }
    }
}

struct OpenSession<B: OpenBackend> {
    identity: Identity,
    backend: B,
    state: Mutex<SessionState>,
}

impl<B: OpenBackend> OpenSession<B> {
    fn new(identity: Identity, backend: B) -> Self {
        Self {
            identity,
            backend,
            state: Mutex::new(SessionState::new()),
        }
    }

    fn lock_state(&self) -> std::sync::MutexGuard<'_, SessionState> {
        self.state.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// 处理一条已解析的协议请求（调用方已完成传输层身份校验与帧解析）
    fn handle(&self, client: &PeerInfo, req: RequestWire) -> ResponseWire {
        if req.v != PROTOCOL_VERSION || req.dir != DirWire::from(&self.identity.dir) {
            return rejected_response(&req.id);
        }
        let Some((pid, created, _seq)) = parse_request_id(&req.id) else {
            return rejected_response(&req.id);
        };
        // 请求号必须属于本次连接已验证的同一发送进程
        if pid != client.pid || created != client.creation {
            return rejected_response(&req.id);
        }
        if req.batch_total == 0
            || req.batch_total > MAX_BATCH_FRAMES
            || req.batch_index >= req.batch_total
        {
            return rejected_response(&req.id);
        }
        match req.op.as_str() {
            "status" => {
                if !req.paths.is_empty() || req.batch_total != 1 || req.batch_index != 0 {
                    return rejected_response(&req.id);
                }
                let state = self.lock_state();
                let status = if state.ledger_contains(client.pid, &req.id) {
                    "accepted"
                } else {
                    "unknown"
                };
                response(&req.id, status)
            }
            "activate" => {
                if !req.paths.is_empty() || req.batch_total != 1 || req.batch_index != 0 {
                    return rejected_response(&req.id);
                }
                if self.lock_state().ledger_contains(client.pid, &req.id) {
                    return response(&req.id, "accepted");
                }
                let status = self.backend.accept_activate();
                if status == "accepted" {
                    self.lock_state().ledger_record(client.pid, &req.id);
                    self.backend.perform_activate();
                }
                response(&req.id, status)
            }
            "open" => {
                if req.batch_total == 1 {
                    if req.batch_index != 0 || req.paths.is_empty() {
                        return rejected_response(&req.id);
                    }
                    self.handle_open_single(client, &req)
                } else {
                    self.handle_open_batch(client, &req)
                }
            }
            _ => rejected_response(&req.id),
        }
    }

    fn handle_open_single(&self, client: &PeerInfo, req: &RequestWire) -> ResponseWire {
        if req.paths.len() > MAX_PATHS_PER_FRAME {
            return rejected_response(&req.id);
        }
        // 重复请求号只返回原结果，不再触发磁盘检查或重复入队
        if self.lock_state().ledger_contains(client.pid, &req.id) {
            return response(&req.id, "accepted");
        }
        // 慢检查放在拿锁前
        let Ok(paths) = common::validate_incoming_paths(&req.paths) else {
            return rejected_response(&req.id);
        };
        if paths.is_empty() {
            return rejected_response(&req.id);
        }
        let accept = self.backend.accept_open(paths.clone());
        if accept.status == "accepted" {
            self.lock_state().ledger_record(client.pid, &req.id);
            if accept.ready {
                self.backend.notify_open(&paths);
            }
            // 接收成功后唤起并置前一次；重复请求号在上面已提前返回，不会重复置前
            self.backend.perform_activate();
        }
        response(&req.id, accept.status)
    }

    fn handle_open_batch(&self, client: &PeerInfo, req: &RequestWire) -> ResponseWire {
        let key = (client.pid, req.id.clone());
        {
            let mut state = self.lock_state();
            state
                .batches
                .retain(|_, batch| batch.started.elapsed() < BATCH_STALE);
            if state.ledger_contains(client.pid, &req.id) {
                state.batches.remove(&key);
                return response(&req.id, "accepted");
            }
        }
        if req.paths.is_empty() || req.paths.len() > MAX_PATHS_PER_FRAME {
            self.lock_state().batches.remove(&key);
            return rejected_response(&req.id);
        }
        let Ok(chunk) = common::validate_incoming_paths(&req.paths) else {
            self.lock_state().batches.remove(&key);
            return rejected_response(&req.id);
        };
        if req.batch_index == 0 && self.backend.is_closing() {
            self.lock_state().batches.remove(&key);
            return response(&req.id, "closing");
        }
        let chunk_bytes: usize = chunk
            .iter()
            .map(|p| p.len().saturating_add(std::mem::size_of::<String>()))
            .sum();
        let mut state = self.lock_state();
        if req.batch_index == 0 {
            state.batches.remove(&key);
            state.batches.insert(
                key.clone(),
                Batch {
                    total: req.batch_total,
                    next_index: 0,
                    paths: Vec::new(),
                    bytes: 0,
                    started: Instant::now(),
                },
            );
        }
        let Some(batch) = state.batches.get_mut(&key) else {
            return rejected_response(&req.id);
        };
        // 整批完整校验后才入队：任何片段顺序不符、超限或无效都作废整批
        if batch.total != req.batch_total
            || batch.next_index != req.batch_index
            || batch.paths.len() + chunk.len() > MAX_BATCH_TOTAL_PATHS
            || batch.bytes.saturating_add(chunk_bytes) > MAX_BATCH_BYTES
        {
            state.batches.remove(&key);
            return rejected_response(&req.id);
        }
        batch.paths.extend(chunk);
        batch.bytes = batch.bytes.saturating_add(chunk_bytes);
        batch.next_index += 1;
        if req.batch_index + 1 < req.batch_total {
            // 中间片段已暂存；busy 在这里表示“继续发送下一片段”，最终片段才给出确认
            return response(&req.id, "busy");
        }
        let Some(finished) = state.batches.remove(&key) else {
            return rejected_response(&req.id);
        };
        let paths = finished.paths;
        drop(state);
        let accept = self.backend.accept_open(paths.clone());
        if accept.status == "accepted" {
            self.lock_state().ledger_record(client.pid, &req.id);
            if accept.ready {
                self.backend.notify_open(&paths);
            }
            // 整批只在最终片段汇总并接收成功后置前一次；中间片段已在上面提前返回
            self.backend.perform_activate();
        }
        response(&req.id, accept.status)
    }
}

// ---------- 命名管道服务端 ----------

struct StopSignal {
    event: OwnedHandle,
    flag: AtomicBool,
}

impl StopSignal {
    fn new() -> Result<Self, String> {
        let event = unsafe { CreateEventW(null(), 1, 0, null()) };
        let event = owned_from_raw(event).ok_or_else(|| format!("创建停止事件失败: {}", last_error()))?;
        Ok(Self {
            event,
            flag: AtomicBool::new(false),
        })
    }

    fn raw(&self) -> Handle {
        self.event.as_raw_handle()
    }

    fn signal(&self) {
        self.flag.store(true, Ordering::SeqCst);
        unsafe {
            let _ = SetEvent(self.raw());
        }
    }

    fn is_signaled(&self) -> bool {
        self.flag.load(Ordering::SeqCst)
    }
}

#[derive(Clone, Copy)]
struct Timeouts {
    connect: Duration,
    ready: Duration,
    request: Duration,
    response: Duration,
    end: Duration,
    total: Duration,
}

impl Default for Timeouts {
    fn default() -> Self {
        Self {
            connect: Duration::from_secs(2),
            ready: Duration::from_secs(2),
            request: Duration::from_secs(5),
            response: Duration::from_secs(2),
            end: Duration::from_secs(2),
            total: Duration::from_secs(5),
        }
    }
}

type RequestHandler = Arc<dyn Fn(&PeerInfo, RequestWire) -> ResponseWire + Send + Sync + 'static>;

/// 创建本机监听管道：单实例、拒绝远程、仅当前用户 SID 的显式 DACL、FILE_FLAG_FIRST_PIPE_INSTANCE
fn create_listening_pipe(pipe_name: &str, user_sid: &str) -> Result<OwnedHandle, String> {
    let sddl = format!("D:P(A;;GA;;;{user_sid})");
    let sd = LocalSecurityDescriptor::from_sddl(&sddl)?;
    let sa = SecurityAttributes {
        n_length: std::mem::size_of::<SecurityAttributes>() as u32,
        security_descriptor: sd.0,
        inherit_handle: 0,
    };
    let name = wide(pipe_name);
    let h = unsafe {
        CreateNamedPipeW(
            name.as_ptr(),
            PIPE_ACCESS_DUPLEX | FILE_FLAG_FIRST_PIPE_INSTANCE | FILE_FLAG_OVERLAPPED,
            PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT | PIPE_REJECT_REMOTE_CLIENTS,
            1,
            64 * 1024,
            64 * 1024,
            0,
            &sa,
        )
    };
    owned_from_raw(h).ok_or_else(|| format!("创建命名管道失败: {}", last_error()))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ClientWait {
    Connected,
    /// 客户端在接通/握手前提前断开：释放当前实例后继续监听，绝不退出监听线程
    Disconnected,
    Stopped,
    Failed,
}

/// `ConnectNamedPipe` 挂起后所需的重叠 I/O 操作；抽成 trait 便于单测替换等待结果
trait ConnectWaitOps {
    fn wait(&mut self, io_event: Handle, stop_event: Handle) -> WaitOutcome;
    fn cancel(&mut self, pipe: Handle, ov: &mut Overlapped);
    fn reap(&mut self, pipe: Handle, ov: &mut Overlapped);
}

struct WinConnectOps;

impl ConnectWaitOps for WinConnectOps {
    fn wait(&mut self, io_event: Handle, stop_event: Handle) -> WaitOutcome {
        wait_io_or_stop(io_event, Some(stop_event), INFINITE)
    }

    fn cancel(&mut self, pipe: Handle, ov: &mut Overlapped) {
        unsafe {
            let _ = CancelIoEx(pipe, ov);
        }
    }

    fn reap(&mut self, pipe: Handle, ov: &mut Overlapped) {
        reap_overlapped(pipe, ov);
    }
}

/// 阻塞等待连接（或停止事件）；空闲时不轮询
fn wait_for_client(pipe: Handle, io: &IoEvent, stop: &StopSignal) -> ClientWait {
    wait_for_client_with(pipe, io, stop, &mut WinConnectOps)
}

fn wait_for_client_with<O: ConnectWaitOps>(
    pipe: Handle,
    io: &IoEvent,
    stop: &StopSignal,
    ops: &mut O,
) -> ClientWait {
    if stop.is_signaled() {
        return ClientWait::Stopped;
    }
    io.reset();
    let mut ov = zeroed_overlapped(io.raw());
    let started = unsafe { ConnectNamedPipe(pipe, &mut ov) };
    if started != 0 {
        return ClientWait::Connected;
    }
    let err = last_error();
    match err.raw_os_error().unwrap_or(0) {
        ERROR_IO_PENDING => {}
        ERROR_PIPE_CONNECTED => return ClientWait::Connected,
        code if is_pipe_gone_code(code) => return ClientWait::Disconnected,
        _ => return ClientWait::Failed,
    }
    // 从这里起内核仍可能引用栈上的 OVERLAPPED 与事件对象：
    // 无论等待结果是什么（Io / Stop / Timeout / Failed），返回前都必须确保操作已由内核彻底结束
    match ops.wait(io.raw(), stop.raw()) {
        WaitOutcome::Io => {
            let mut n = 0u32;
            if unsafe { GetOverlappedResult(pipe, &mut ov, &mut n, 0) } != 0 {
                ClientWait::Connected
            } else {
                let code = last_error().raw_os_error().unwrap_or(0);
                if is_pipe_gone_code(code) {
                    ClientWait::Disconnected
                } else {
                    ClientWait::Failed
                }
            }
        }
        other => {
            // 停止事件、超时或 WAIT_FAILED 等任何异常结果都走同一套取消并等待内核完成，
            // 避免悬空操作在返回后引用已释放的栈上 OVERLAPPED 与事件句柄
            ops.cancel(pipe, &mut ov);
            ops.reap(pipe, &mut ov);
            match other {
                WaitOutcome::Stop => ClientWait::Stopped,
                _ => ClientWait::Failed,
            }
        }
    }
}

fn serve_connection(
    pipe: Handle,
    identity: &Identity,
    handler: &RequestHandler,
    io: &IoEvent,
    stop: &StopSignal,
    timeouts: &Timeouts,
) -> Result<(), ()> {
    // 1. 系统给出客户端 PID 并完成身份校验；失败立即断开，不发送任何数据
    let mut client_pid = 0u32;
    if unsafe { GetNamedPipeClientProcessId(pipe, &mut client_pid) } == 0 {
        return Err(());
    }
    let client = verify_peer(client_pid, identity).map_err(|_| ())?;
    if stop.is_signaled() {
        return Ok(());
    }
    // 2. 验证通过后才发就绪帧（含本窗口完整目录身份）
    let ready = ReadyWire {
        v: PROTOCOL_VERSION,
        ready: true,
        dir: DirWire::from(&identity.dir),
    };
    write_frame(pipe, &ready, io, Some(stop.raw()), Instant::now() + timeouts.ready)
        .map_err(|_| ())?;
    // 3. 读取请求帧：先限长再分配；超大/空/畸形数据明确拒绝
    let deadline = Instant::now() + timeouts.request;
    let body = match read_frame_bytes(pipe, io, MAX_FRAME_BYTES, deadline, Some(stop.raw())) {
        Ok(body) => body,
        Err(FrameReadError::TooLarge) | Err(FrameReadError::Empty) => {
            let _ = write_frame(
                pipe,
                &rejected_response(""),
                io,
                Some(stop.raw()),
                Instant::now() + timeouts.response,
            );
            wait_client_end(pipe, io, stop, timeouts);
            return Ok(());
        }
        Err(_) => return Err(()),
    };
    let request: RequestWire = match serde_json::from_slice(&body) {
        Ok(request) => request,
        Err(_) => {
            let _ = write_frame(
                pipe,
                &rejected_response(""),
                io,
                Some(stop.raw()),
                Instant::now() + timeouts.response,
            );
            wait_client_end(pipe, io, stop, timeouts);
            return Ok(());
        }
    };
    if stop.is_signaled() {
        return Ok(());
    }
    let reply = handler(&client, request);
    write_frame(pipe, &reply, io, Some(stop.raw()), Instant::now() + timeouts.response)
        .map_err(|_| ())?;
    // 4. 等客户端结束字节或关闭连接（最多 end 超时），避免 DisconnectNamedPipe 丢掉未读走的确认
    wait_client_end(pipe, io, stop, timeouts);
    Ok(())
}

/// 回复写完后等客户端结束字节或关闭连接，防止 DisconnectNamedPipe 丢弃尚未被客户端读走的确认
fn wait_client_end(pipe: Handle, io: &IoEvent, stop: &StopSignal, timeouts: &Timeouts) {
    let mut end = [0u8; 1];
    let _ = read_exact_until(pipe, &mut end, io, Some(stop.raw()), Instant::now() + timeouts.end);
}

fn release_marker(marker: &Mutex<Option<fs::File>>) {
    let file = marker
        .lock()
        .map(|mut guard| guard.take())
        .unwrap_or_else(|e| e.into_inner().take());
    drop(file);
}

fn server_loop(
    pipe: OwnedHandle,
    identity: Arc<Identity>,
    handler: RequestHandler,
    stop: Arc<StopSignal>,
    timeouts: Timeouts,
    marker: Arc<Mutex<Option<fs::File>>>,
) {
    let handle = pipe.as_raw_handle();
    let io = match IoEvent::new() {
        Ok(io) => io,
        Err(_) => {
            // 线程无法开始监听：同步撤销登记标记，避免留下僵尸登记
            release_marker(&marker);
            return;
        }
    };
    loop {
        match wait_for_client(handle, &io, &stop) {
            ClientWait::Connected => {
                let _ = serve_connection(handle, &identity, &handler, &io, &stop, &timeouts);
                unsafe {
                    let _ = DisconnectNamedPipe(handle);
                }
            }
            ClientWait::Disconnected => {
                // 客户端在接通/握手前提前断开：断开当前实例并复用同一监听句柄继续下一轮，绝不退出线程
                unsafe {
                    let _ = DisconnectNamedPipe(handle);
                }
            }
            ClientWait::Stopped | ClientWait::Failed => break,
        }
    }
    drop(pipe);
    // 停止信号或不可恢复错误导致监听线程退出时，同步撤销登记标记（释放 marker 句柄）
    release_marker(&marker);
}

struct PipeServer {
    stop: Arc<StopSignal>,
    thread: Option<std::thread::JoinHandle<()>>,
}

impl PipeServer {
    fn spawn(
        pipe: OwnedHandle,
        identity: Arc<Identity>,
        handler: RequestHandler,
        timeouts: Timeouts,
        marker: Arc<Mutex<Option<fs::File>>>,
    ) -> Result<Self, String> {
        let stop = Arc::new(StopSignal::new()?);
        let thread_stop = stop.clone();
        let thread = std::thread::Builder::new()
            .name("blue-open-receiver".into())
            .spawn(move || server_loop(pipe, identity, handler, thread_stop, timeouts, marker))
            .map_err(|e| format!("启动窗口接收线程失败: {e}"))?;
        Ok(Self {
            stop,
            thread: Some(thread),
        })
    }

    /// 停止并等待线程退出（仅单元测试等确认工作线程不会回调主线程的场景）
    #[cfg(test)]
    fn stop(&mut self) {
        self.stop.signal();
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
    }

    /// 停止但分离工作线程：Destroyed / Exit 在主线程上调用时不能 join，
    /// 否则工作线程若正阻塞在 `emit` 等待主线程执行脚本会互相死锁。
    /// 停止事件会唤醒所有重叠等待，线程返回后自行关闭管道句柄。
    fn shutdown_detached(&mut self) {
        self.stop.signal();
        self.thread.take();
    }
}

impl Drop for PipeServer {
    fn drop(&mut self) {
        self.shutdown_detached();
    }
}

// ---------- 命名管道客户端 ----------

#[derive(Debug)]
enum ConnectError {
    Gone,
    Timeout,
    Failed,
}

/// 客户端连接：FILE_FLAG_OVERLAPPED | SECURITY_SQOS_PRESENT | SECURITY_IDENTIFICATION 防陌生服务端冒用令牌；
/// 实例繁忙时用 WaitNamedPipeW 有限等待并重连，同一截止时间。
fn connect_pipe(pipe_name: &str, deadline: Instant) -> Result<OwnedHandle, ConnectError> {
    let name = wide(pipe_name);
    loop {
        let h = unsafe {
            CreateFileW(
                name.as_ptr(),
                GENERIC_READ | GENERIC_WRITE,
                0,
                null(),
                OPEN_EXISTING,
                FILE_FLAG_OVERLAPPED | SECURITY_SQOS_PRESENT | SECURITY_IDENTIFICATION,
                null_mut(),
            )
        };
        if let Some(handle) = owned_from_raw(h) {
            return Ok(handle);
        }
        let err = last_error();
        match err.raw_os_error().unwrap_or(0) {
            ERROR_PIPE_BUSY => {
                let remaining = deadline.saturating_duration_since(Instant::now());
                if remaining.is_zero() {
                    return Err(ConnectError::Timeout);
                }
                let wait_ms = duration_to_ms(remaining).max(1);
                let ok = unsafe { WaitNamedPipeW(name.as_ptr(), wait_ms) };
                if ok == 0 {
                    let wait_err = last_error();
                    match wait_err.raw_os_error().unwrap_or(0) {
                        ERROR_SEM_TIMEOUT | ERROR_TIMEOUT => return Err(ConnectError::Timeout),
                        ERROR_FILE_NOT_FOUND => return Err(ConnectError::Gone),
                        _ => {}
                    }
                }
                if Instant::now() >= deadline {
                    return Err(ConnectError::Timeout);
                }
            }
            ERROR_FILE_NOT_FOUND => return Err(ConnectError::Gone),
            ERROR_PIPE_NOT_CONNECTED => {
                // 服务端刚断开、尚未重新 ConnectNamedPipe 的极短窗口：有限重试到同一截止时间
                if deadline.saturating_duration_since(Instant::now()).is_zero() {
                    return Err(ConnectError::Timeout);
                }
                std::thread::sleep(Duration::from_millis(2));
            }
            _ => return Err(ConnectError::Failed),
        }
    }
}

#[derive(Debug, PartialEq, Eq)]
enum ClientOutcome {
    /// 服务端明确回复的状态（accepted / closing / busy / rejected / unknown）
    Status(String),
    /// 在发送前或连接阶段确认未投递（身份不符、对端消失等）
    Refused(&'static str),
    /// 管道已不存在
    Gone,
    /// 尚未提交请求报文（连接/等待就绪阶段）总截止时间耗尽：确定未投递
    NotSubmitted,
    /// 请求报文已发出后丢失确认，需要按请求号查询原进程
    Uncertain,
}

/// 一次完整请求：连接 → 验证服务端 → 等就绪 → （前台授权）→ 发送 → 收响应 → 结束字节。
/// 尚未发出请求报文前（连接或等待就绪）遇到超时/断开，会在同一个总截止时间内重连并提交原请求；
/// 只有已经发出请求报文后才把超时/断开归为 Uncertain，交由上层按原请求号查询 status。
fn send_request(
    pipe_name: &str,
    identity: &Identity,
    expected_pid: u32,
    expected_creation: u64,
    request: &RequestWire,
    timeouts: &Timeouts,
    total_deadline: Instant,
) -> ClientOutcome {
    loop {
        if Instant::now() >= total_deadline {
            return ClientOutcome::NotSubmitted;
        }
        // 第 1 阶段（未提交）：连接。实例繁忙/管道尚未就绪时在总截止时间内持续重连
        let connect_deadline = (Instant::now() + timeouts.connect).min(total_deadline);
        let pipe = match connect_pipe(pipe_name, connect_deadline) {
            Ok(pipe) => pipe,
            Err(ConnectError::Gone) => return ClientOutcome::Gone,
            Err(ConnectError::Timeout) => {
                if Instant::now() >= total_deadline {
                    return ClientOutcome::NotSubmitted;
                }
                continue;
            }
            Err(ConnectError::Failed) => return ClientOutcome::Gone,
        };
        let handle = pipe.as_raw_handle();

        // 发送路径和前台授权前必须先验证服务端：系统给出的 PID、登记创建时间与完整身份
        let mut server_pid = 0u32;
        if unsafe { GetNamedPipeServerProcessId(handle, &mut server_pid) } == 0 {
            // 连接在握手前被对端断开：尚未提交任何内容，在总截止时间内重连重试
            drop(pipe);
            let remaining = total_deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                return ClientOutcome::NotSubmitted;
            }
            std::thread::sleep(remaining.min(Duration::from_millis(20)));
            continue;
        }
        if server_pid != expected_pid {
            return ClientOutcome::Refused("server-pid");
        }
        let peer = match verify_peer(server_pid, identity) {
            Ok(peer) => peer,
            Err(_) => return ClientOutcome::Refused("server-identity"),
        };
        if peer.creation != expected_creation {
            return ClientOutcome::Refused("server-creation");
        }
        let Ok(io) = IoEvent::new() else {
            return ClientOutcome::Refused("local-event");
        };

        // 第 2 阶段（仍未提交）：等待服务端验证完客户端后的就绪响应，核对协议版本与完整目录身份
        let ready_deadline = (Instant::now() + timeouts.ready).min(total_deadline);
        let body = match read_frame_bytes(handle, &io, MAX_FRAME_BYTES, ready_deadline, None) {
            Ok(body) => body,
            Err(FrameReadError::TooLarge) | Err(FrameReadError::Empty) => {
                return ClientOutcome::Refused("ready-frame")
            }
            Err(FrameReadError::Timeout)
            | Err(FrameReadError::Eof)
            | Err(FrameReadError::Io)
            | Err(FrameReadError::Stopped) => {
                // 冷启动窗口还没开始接收或连接被提前断开：未提交任何内容，重连后重试原请求
                drop(pipe);
                let remaining = total_deadline.saturating_duration_since(Instant::now());
                if remaining.is_zero() {
                    return ClientOutcome::NotSubmitted;
                }
                std::thread::sleep(remaining.min(Duration::from_millis(20)));
                continue;
            }
        };
        let ready: ReadyWire = match serde_json::from_slice(&body) {
            Ok(ready) => ready,
            Err(_) => return ClientOutcome::Refused("ready-format"),
        };
        if ready.v != PROTOCOL_VERSION || !ready.ready || ready.dir != DirWire::from(&identity.dir) {
            return ClientOutcome::Refused("server-dir");
        }

        // 第 3 阶段（提交点）：对系统核验过的服务端 PID 授权前台，紧接着提交消息。
        // 从 write_all_until 开始一旦失败或丢确认，都不能假设未投递，统一按原请求号查询 status。
        if request.op == "open" || request.op == "activate" {
            unsafe {
                let _ = AllowSetForegroundWindow(server_pid);
            }
        }
        let payload = match encode_frame(request) {
            Ok(payload) => payload,
            Err(_) => return ClientOutcome::Refused("encode"),
        };
        let io_deadline = (Instant::now() + timeouts.response).min(total_deadline);
        if write_all_until(handle, &payload, &io, None, io_deadline).is_err() {
            return ClientOutcome::Uncertain;
        }

        // 第 4 阶段（已提交）：读取响应帧；超时或丢确认由上层 status 查询决定，不能盲目重发
        let resp_deadline = (Instant::now() + timeouts.response).min(total_deadline);
        let body = match read_frame_bytes(handle, &io, MAX_FRAME_BYTES, resp_deadline, None) {
            Ok(body) => body,
            Err(_) => return ClientOutcome::Uncertain,
        };
        let reply: ResponseWire = match serde_json::from_slice(&body) {
            Ok(reply) => reply,
            Err(_) => return ClientOutcome::Uncertain,
        };
        if reply.v != PROTOCOL_VERSION || reply.id != request.id {
            return ClientOutcome::Uncertain;
        }
        // 第 5 阶段：回复结束字节并关闭连接，服务端据此安全断开
        let end_deadline = (Instant::now() + timeouts.end).min(total_deadline);
        let _ = write_all_until(handle, &[0x04u8], &io, None, end_deadline);
        drop(pipe);
        return ClientOutcome::Status(reply.status);
    }
}

// ---------- 转发、登记与候选窗口 ----------

#[derive(Debug, Clone, PartialEq, Eq)]
struct Candidate {
    creation: u64,
    pid: u32,
    pipe_name: String,
}

/// 解析登记标记文件名 `<分组哈希>.<创建时间>.<pid>`；只接受严格匹配本组格式的名称
fn parse_marker_name(name: &str, group: &str) -> Option<(u64, u32)> {
    let mut parts = name.split('.');
    let g = parts.next()?;
    let created = parts.next()?;
    let pid = parts.next()?;
    if parts.next().is_some() || g != group {
        return None;
    }
    if created.is_empty()
        || pid.is_empty()
        || !created.bytes().all(|b| b.is_ascii_digit())
        || !pid.bytes().all(|b| b.is_ascii_digit())
    {
        return None;
    }
    let creation: u64 = created.parse().ok()?;
    let pid: u32 = pid.parse().ok()?;
    (creation != 0 && pid != 0).then_some((creation, pid))
}

fn list_candidates(registry_dir: &Path, group: &str) -> Vec<Candidate> {
    let mut out = Vec::new();
    let Ok(entries) = fs::read_dir(registry_dir) else {
        return out;
    };
    for entry in entries.flatten() {
        let Ok(name) = entry.file_name().into_string() else {
            continue;
        };
        let Some((creation, pid)) = parse_marker_name(&name, group) else {
            continue;
        };
        // 只认本组标记普通文件，不读取任何内容，也不信任文件里可能存在的地址
        if !entry.file_type().map(|t| t.is_file()).unwrap_or(false) {
            continue;
        }
        out.push(Candidate {
            creation,
            pid,
            pipe_name: pipe_name_for(group, creation, pid),
        });
    }
    // 按创建时间升序，再按 PID 升序
    out.sort_by_key(|c| (c.creation, c.pid));
    out
}

/// 创建登记标记：create_new、FILE_FLAG_DELETE_ON_CLOSE、允许共享删除、不继承；持有至窗口销毁
fn create_marker(
    registry_dir: &Path,
    group: &str,
    creation: u64,
    pid: u32,
) -> Result<fs::File, String> {
    let path = registry_dir.join(format!("{group}.{creation}.{pid}"));
    fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .share_mode(FILE_SHARE_ALL)
        .custom_flags(FILE_FLAG_DELETE_ON_CLOSE)
        .open(&path)
        .map_err(|e| format!("创建窗口登记标记失败: {e}"))
}

/// 把命令行文件切分为满足单帧 1 MiB / 8192 项的请求帧；整批共用同一请求号并带批次序号。
/// 只有真正零文件参数（`allow_activate == true` 且 files 为空）才生成 activate 纯唤起；
/// 传过非选项参数但全部无效/不存在时明确报错，绝不静默变成 activate。
fn build_request_frames(
    files: &[String],
    allow_activate: bool,
    request_id: &str,
    identity: &Identity,
) -> Result<Vec<RequestWire>, String> {
    let dir = DirWire::from(&identity.dir);
    if files.is_empty() {
        if !allow_activate {
            return Err("命令行传入的文件不存在或无法打开".into());
        }
        return Ok(vec![RequestWire {
            v: PROTOCOL_VERSION,
            id: request_id.to_string(),
            op: "activate".into(),
            dir,
            paths: Vec::new(),
            batch_total: 1,
            batch_index: 0,
        }]);
    }
    let mut chunks: Vec<Vec<String>> = Vec::new();
    let mut current: Vec<String> = Vec::new();
    let mut current_bytes = 0usize;
    for file in files {
        let item_bytes = serde_json::to_string(file)
            .map_err(|e| format!("编码路径失败: {e}"))?
            .len()
            + 1;
        // 为报文其它固定字段预留空间；单个路径本身无法再拆分
        if item_bytes + 1024 > MAX_FRAME_BYTES {
            return Err("个别文件路径过长，无法转发到已有窗口".into());
        }
        if !current.is_empty()
            && (current.len() >= MAX_PATHS_PER_FRAME
                || current_bytes + item_bytes + 1024 > MAX_FRAME_BYTES)
        {
            chunks.push(std::mem::take(&mut current));
            current_bytes = 0;
        }
        current_bytes += item_bytes;
        current.push(file.clone());
    }
    if !current.is_empty() {
        chunks.push(current);
    }
    if chunks.len() > MAX_BATCH_FRAMES as usize {
        return Err("一次传入的文件过多，无法转发到已有窗口".into());
    }
    let total = chunks.len() as u32;
    let mut frames = Vec::with_capacity(chunks.len());
    for (index, paths) in chunks.into_iter().enumerate() {
        let frame = RequestWire {
            v: PROTOCOL_VERSION,
            id: request_id.to_string(),
            op: "open".into(),
            dir: dir.clone(),
            paths,
            batch_total: total,
            batch_index: index as u32,
        };
        encode_frame(&frame)?;
        frames.push(frame);
    }
    Ok(frames)
}

#[derive(Debug, PartialEq, Eq)]
enum ForwardOutcome {
    Accepted,
    Refused,
    /// 目标窗口在总截止时间内始终未就绪（尚未提交任何请求，确定未投递）
    Unresponsive,
    /// 请求报文已提交但丢失确认，需要按请求号查询 status
    Uncertain,
}

fn forward_frames_to_candidate(
    candidate: &Candidate,
    identity: &Identity,
    frames: &[RequestWire],
    timeouts: &Timeouts,
    total_deadline: Instant,
) -> ForwardOutcome {
    let total = frames.len();
    for (index, frame) in frames.iter().enumerate() {
        let last = index + 1 == total;
        match send_request(
            &candidate.pipe_name,
            identity,
            candidate.pid,
            candidate.creation,
            frame,
            timeouts,
            total_deadline,
        ) {
            ClientOutcome::Status(status) => {
                if last {
                    return if status == "accepted" {
                        ForwardOutcome::Accepted
                    } else {
                        ForwardOutcome::Refused
                    };
                }
                // 中间片段被暂存（busy/accepted）才继续下一片段，closing/rejected 立即放弃
                match status.as_str() {
                    "busy" | "accepted" => continue,
                    _ => return ForwardOutcome::Refused,
                }
            }
            ClientOutcome::Refused(_) | ClientOutcome::Gone => return ForwardOutcome::Refused,
            ClientOutcome::NotSubmitted => return ForwardOutcome::Unresponsive,
            ClientOutcome::Uncertain => return ForwardOutcome::Uncertain,
        }
    }
    ForwardOutcome::Refused
}

/// 按原请求号查询已提交结果（只查，不触发打开或置前）
fn query_status(
    candidate: &Candidate,
    identity: &Identity,
    request_id: &str,
    timeouts: &Timeouts,
    total_deadline: Instant,
) -> Option<String> {
    let request = RequestWire {
        v: PROTOCOL_VERSION,
        id: request_id.to_string(),
        op: "status".into(),
        dir: DirWire::from(&identity.dir),
        paths: Vec::new(),
        batch_total: 1,
        batch_index: 0,
    };
    match send_request(
        &candidate.pipe_name,
        identity,
        candidate.pid,
        candidate.creation,
        &request,
        timeouts,
        total_deadline,
    ) {
        ClientOutcome::Status(status) => Some(status),
        _ => None,
    }
}

// ---------- 生产后端：Tauri 队列、事件提醒与置前 ----------

struct AppBackend {
    app: tauri::AppHandle,
}

impl OpenBackend for AppBackend {
    fn accept_open(&self, paths: Vec<String>) -> OpenAccept {
        use tauri::Manager;
        let state = self.app.state::<OpenedFilesState>();
        let Ok(mut inner) = state.0.lock() else {
            return OpenAccept {
                status: "busy",
                ready: false,
            };
        };
        let status = common::try_enqueue_incoming(&mut inner, &paths, common::MAX_PENDING_BYTES);
        let ready = status == "accepted" && inner.ready;
        OpenAccept { status, ready }
    }

    fn accept_activate(&self) -> &'static str {
        use tauri::Manager;
        let state = self.app.state::<OpenedFilesState>();
        let Ok(inner) = state.0.lock() else {
            return "busy";
        };
        if inner.closing {
            "closing"
        } else {
            "accepted"
        }
    }

    fn is_closing(&self) -> bool {
        use tauri::Manager;
        let state = self.app.state::<OpenedFilesState>();
        state
            .0
            .lock()
            .map(|inner| inner.closing)
            .unwrap_or(true)
    }

    fn notify_open(&self, paths: &[String]) {
        use tauri::Emitter;
        // 先入 Rust 队列，释放锁后只向 main 窗口发提醒事件；失败时有限重试，不清空队列
        for attempt in 0..3 {
            if self
                .app
                .emit_to("main", "app:open-files", paths.to_vec())
                .is_ok()
            {
                return;
            }
            if attempt < 2 {
                std::thread::sleep(Duration::from_millis(40));
            }
        }
    }

    fn perform_activate(&self) {
        let handle = self.app.clone();
        let for_main = handle.clone();
        let _ = handle.run_on_main_thread(move || activate_main_window(&for_main));
    }
}

fn current_process_owns_foreground() -> bool {
    unsafe {
        let fg = GetForegroundWindow();
        if fg.is_null() {
            return false;
        }
        let mut pid = 0u32;
        GetWindowThreadProcessId(fg, &mut pid);
        pid == std::process::id()
    }
}

/// 取本进程所属、当前可见且可用的模态子弹窗（如 MessageBox / 文件对话框）。
/// 若存在则返回该弹窗，供置前逻辑优先聚焦它，而不是对已禁用的主窗硬设焦点。
fn own_visible_popup(main_hwnd: Handle) -> Option<Handle> {
    unsafe {
        let popup = GetLastActivePopup(main_hwnd);
        if popup.is_null() || popup == main_hwnd {
            return None;
        }
        if IsWindow(popup) == 0 || IsWindowVisible(popup) == 0 || IsWindowEnabled(popup) == 0 {
            return None;
        }
        let mut pid = 0u32;
        GetWindowThreadProcessId(popup, &mut pid);
        (pid == std::process::id()).then_some(popup)
    }
}

/// 在主线程唤起并置前 main 窗口：最小化先 unminimize，再 show；不主动还原最大化。
/// 若存在本进程可见可用的原生模态弹窗则优先聚焦弹窗，避免对已禁用主窗 set_focus 盖住弹窗；
/// 否则 set_focus 主窗并对照 GetForegroundWindow 所属进程确认效果，必要时对 main HWND
/// 再尝试一次 SetForegroundWindow，仍被系统拒绝则提醒一次而不循环夺焦点。
fn activate_main_window(app: &tauri::AppHandle) {
    use tauri::Manager;
    let Some(win) = app.get_webview_window("main") else {
        return;
    };
    if win.is_minimized().unwrap_or(false) {
        let _ = win.unminimize();
    }
    let _ = win.show();
    let main_hwnd = win.hwnd().ok().map(|hwnd| hwnd.0 as Handle);
    if let Some(main_hwnd) = main_hwnd {
        if let Some(popup) = own_visible_popup(main_hwnd) {
            // 原生模态弹窗属于本进程且可见可用：聚焦弹窗本身，不触碰已禁用的主窗
            unsafe {
                let _ = SetForegroundWindow(popup);
            }
        } else {
            let _ = win.set_focus();
            if current_process_owns_foreground() {
                return;
            }
            unsafe {
                let _ = SetForegroundWindow(main_hwnd);
            }
        }
    } else {
        let _ = win.set_focus();
    }
    if !current_process_owns_foreground() {
        let _ = win.request_user_attention(Some(tauri::UserAttentionType::Informational));
    }
}

// ---------- 接收登记生命周期 ----------

/// 建窗前已创建并登记的接收管道；若建窗失败则随 Drop 关闭管道并释放标记，让等待者重试
pub struct ReceiverRegistration {
    pipe: Option<OwnedHandle>,
    marker: Option<fs::File>,
    identity: Arc<Identity>,
}

impl ReceiverRegistration {
    /// 建窗成功、原生句柄就绪后调用：启动接收线程并登记到托管状态
    pub fn start(mut self, app: &tauri::AppHandle) {
        use tauri::Manager;
        let Some(pipe) = self.pipe.take() else {
            return;
        };
        let backend = AppBackend { app: app.clone() };
        let session = Arc::new(OpenSession::new((*self.identity).clone(), backend));
        let handler_session = session.clone();
        let handler: RequestHandler =
            Arc::new(move |client, request| handler_session.handle(client, request));
        // 监听线程与窗口句柄共享同一份登记标记：线程因停止/不可恢复错误退出时同步释放标记
        let marker = Arc::new(Mutex::new(self.marker.take()));
        match PipeServer::spawn(
            pipe,
            self.identity.clone(),
            handler,
            Timeouts::default(),
            marker.clone(),
        ) {
            Ok(server) => {
                let handle = ReceiverHandle {
                    server: Mutex::new(Some(server)),
                    marker,
                };
                if !app.manage(handle) {
                    eprintln!("窗口接收状态登记失败");
                }
            }
            Err(e) => {
                // 启动线程失败：立即释放登记标记，不假装已可接收
                release_marker(&marker);
                eprintln!("启动窗口接收线程失败：{e}");
            }
        }
    }
}

struct ReceiverHandle {
    server: Mutex<Option<PipeServer>>,
    marker: Arc<Mutex<Option<fs::File>>>,
}

impl ReceiverHandle {
    fn stop(&self) {
        let server = self
            .server
            .lock()
            .map(|mut guard| guard.take())
            .unwrap_or_else(|e| e.into_inner().take());
        if let Some(mut server) = server {
            server.shutdown_detached();
        }
        // 释放登记标记句柄：FILE_FLAG_DELETE_ON_CLOSE 随即将标记删除
        release_marker(&self.marker);
    }
}

impl Drop for ReceiverHandle {
    fn drop(&mut self) {
        self.stop();
    }
}

/// 窗口销毁或进程退出时停止接收线程并释放登记标记（幂等；不要在 CloseRequested 调用，用户可能取消）
pub fn shutdown(app: &tauri::AppHandle) {
    use tauri::Manager;
    if let Some(handle) = app.try_state::<ReceiverHandle>() {
        handle.stop();
    }
}

fn create_receiver(
    identity: &Identity,
    group: &str,
    registry_dir: &Path,
) -> Result<ReceiverRegistration, String> {
    let pipe_name = pipe_name_for(group, identity.creation, identity.pid);
    let pipe = create_listening_pipe(&pipe_name, &identity.user_sid)?;
    let marker = match create_marker(registry_dir, group, identity.creation, identity.pid) {
        Ok(marker) => marker,
        Err(e) => {
            // 管道随 pipe 关闭，登记失败不假装已可接收
            drop(pipe);
            return Err(e);
        }
    };
    Ok(ReceiverRegistration {
        pipe: Some(pipe),
        marker: Some(marker),
        identity: Arc::new(identity.clone()),
    })
}

fn queue_own_startup_files(app: &tauri::AppHandle, files: &[String]) {
    use tauri::Manager;
    if files.is_empty() {
        return;
    }
    if let Some(state) = app.try_state::<OpenedFilesState>() {
        let mut inner = state.0.lock().unwrap_or_else(|e| e.into_inner());
        inner.pending.extend(files.iter().cloned());
    }
}

pub enum StartupPlan {
    /// 已转发给已有窗口：调用方应立即 `exit(0)` 并跳过后续桌面初始化
    Forwarded,
    /// 本进程负责开窗；receiver 为已登记的接收管道（身份不可用或登记失败时为 None）
    OpenOwn {
        receiver: Option<ReceiverRegistration>,
    },
}

/// Windows 启动首段（在 setup 最前面调用）：
/// 1. 确定并注册本进程固定配置根；2. 读取已提交打开模式与命令行文件；
/// 3. tab 模式持短锁按创建时间/PID 尝试转发，确认后退出；4. 否则在同一短锁内建立并登记自己的管道。
pub fn prepare_startup(app: &tauri::AppHandle) -> Result<StartupPlan, String> {
    use tauri::Manager;

    // 1. 固定配置根：正常使用 Tauri 原值，APPDATA 明确指向其他绝对目录时隔离；失败明确报错不回退
    let tauri_default = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("无法获取应用数据目录: {e}"))?;
    let identifier = app.config().identifier.clone();
    let appdata = std::env::var_os("APPDATA");
    let profile =
        common::resolve_profile_root(&tauri_default, &identifier, appdata.as_deref())?;
    let root = profile.0.clone();
    let _ = app.manage(profile);

    // 2. 本次启动读到的已提交设置决定打开方式；损坏配置只提示不写回，按 tab 兜底
    let settings = settings_themes::settings_get(app.clone()).unwrap_or_else(|e| {
        eprintln!("读取启动设置失败：{e}");
        serde_json::Value::Null
    });
    let mode = settings_themes::normalize_windows_open_mode(&settings);

    // 3. 命令行文件参数：Windows 用 args_os().skip(1)；同时保留是否传过非选项参数的标记
    let startup_args = common::startup_args_from_args(std::env::args_os().skip(1));
    let files = startup_args.files;
    let allow_activate = !startup_args.had_non_option_args;

    // 4. 身份不可得时禁用转发，留在选定目录独立开窗
    let identity = match Identity::current(&root) {
        Ok(identity) => identity,
        Err(e) => {
            eprintln!("无法取得本机目录或进程身份，已禁用窗口转发：{e}");
            queue_own_startup_files(app, &files);
            return Ok(StartupPlan::OpenOwn { receiver: None });
        }
    };
    let group = group_hash(&identity);
    let registry_dir = root.join("open-v1");
    fs::create_dir_all(&registry_dir).map_err(|e| format!("创建窗口登记目录失败: {e}"))?;
    let lock_path = root.join(format!("open-v1-{group}.lock"));

    if mode == "window" {
        // window 模式：不向其他窗口发送任何消息，只为自己登记；登记后才释放短锁
        let guard = common::lock_file_until(&lock_path, common::lock_deadline(), "窗口接管")?;
        let receiver = match create_receiver(&identity, &group, &registry_dir) {
            Ok(receiver) => Some(receiver),
            Err(e) => {
                eprintln!("建立窗口接收管道失败：{e}");
                None
            }
        };
        drop(guard);
        queue_own_startup_files(app, &files);
        return Ok(StartupPlan::OpenOwn { receiver });
    }

    // 5. tab 模式：短锁内重新枚举，按创建时间升序再按 PID 依次尝试；一次只投递一个
    let timeouts = Timeouts::default();
    let deadline = Instant::now() + timeouts.total;
    let guard = common::lock_file_until(&lock_path, common::lock_deadline().min(deadline), "窗口接管")?;
    let request_id = request_id_for(identity.pid, identity.creation, 1);
    let frames = build_request_frames(&files, allow_activate, &request_id, &identity)?;
    let candidates = list_candidates(&registry_dir, &group);
    for candidate in &candidates {
        // 明确已退出、创建时间与登记不符或身份不一致 → 换下一位
        let alive = matches!(verify_peer(candidate.pid, &identity), Ok(peer) if peer.creation == candidate.creation);
        if !alive {
            continue;
        }
        match forward_frames_to_candidate(candidate, &identity, &frames, &timeouts, deadline) {
            ForwardOutcome::Accepted => {
                drop(guard);
                // 收到接收确认：释放连接与短锁，直接退出，绝不创建 WebView、不抢会话锁
                app.exit(0);
                return Ok(StartupPlan::Forwarded);
            }
            ForwardOutcome::Refused => continue,
            ForwardOutcome::Unresponsive => {
                // 尚未提交任何内容就在总截止时间内等不到就绪：不查 status（确定未投递），
                // 存活接收者持续无响应时明确提示用户，由上层温和退出而不是 panic
                let still_alive = matches!(verify_peer(candidate.pid, &identity), Ok(peer) if peer.creation == candidate.creation);
                if still_alive {
                    return Err("已有窗口正在接收文件但暂时无响应".into());
                }
                continue;
            }
            ForwardOutcome::Uncertain => {
                // 请求报文已发出但丢失确认：按请求号查询原进程，不能无声丢单或盲发第二个窗口
                let query_deadline = Instant::now() + timeouts.total;
                let status = query_status(candidate, &identity, &request_id, &timeouts, query_deadline);
                let still_alive = matches!(verify_peer(candidate.pid, &identity), Ok(peer) if peer.creation == candidate.creation);
                match status.as_deref() {
                    Some("accepted") => {
                        drop(guard);
                        app.exit(0);
                        return Ok(StartupPlan::Forwarded);
                    }
                    Some("closing") | Some("busy") | Some("rejected") => continue,
                    _ => {
                        if still_alive {
                            return Err("已有窗口正在接收文件但暂时无响应".into());
                        }
                        // 进程已退出且状态未提交：确认未投递，继续下一位
                        continue;
                    }
                }
            }
        }
    }

    // 6. 确认无可用接收窗口：在同一把短锁内建立并登记自己的接收管道，再释放短锁
    let receiver = match create_receiver(&identity, &group, &registry_dir) {
        Ok(receiver) => Some(receiver),
        Err(e) => {
            eprintln!("建立窗口接收管道失败：{e}");
            None
        }
    };
    drop(guard);
    queue_own_startup_files(app, &files);
    Ok(StartupPlan::OpenOwn { receiver })
}

/// Windows 分支在 `.build(context)` 前调用：把 `main` 窗口的 `create` 设为 `false` 并返回其配置，
/// 供本进程确认负责开窗后通过 `WebviewWindowBuilder::from_config` 手动创建
pub fn take_main_window_config(
    context: &mut tauri::Context<tauri::Wry>,
) -> Option<tauri::utils::config::WindowConfig> {
    let main = context
        .config_mut()
        .app
        .windows
        .iter_mut()
        .find(|window| window.label == "main")?;
    main.create = false;
    Some(main.clone())
}

// ---------- 单元测试 ----------

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::AtomicU32;

    static PIPE_SEQ: AtomicU32 = AtomicU32::new(0);

    fn fresh_dir(tag: &str) -> PathBuf {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("blue-winopen-{tag}-{}-{nanos}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        fs::canonicalize(&dir).unwrap()
    }

    fn unique_pipe_name() -> String {
        let seq = PIPE_SEQ.fetch_add(1, Ordering::SeqCst);
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        format!(r"\\.\pipe\blue.editor.open.test.{}.{}.{}", std::process::id(), nanos, seq)
    }

    #[derive(Default)]
    struct TestState {
        pending: Vec<String>,
        closing: bool,
        ready: bool,
        activations: usize,
        notifications: usize,
    }

    #[derive(Clone, Default)]
    struct TestBackend {
        state: Arc<Mutex<TestState>>,
    }

    impl TestBackend {
        fn with_ready() -> Self {
            let backend = Self::default();
            backend.set_ready(true);
            backend
        }

        fn set_ready(&self, ready: bool) {
            self.state.lock().unwrap().ready = ready;
        }

        fn set_closing(&self, closing: bool) {
            self.state.lock().unwrap().closing = closing;
        }

        fn pending(&self) -> Vec<String> {
            self.state.lock().unwrap().pending.clone()
        }

        fn notifications(&self) -> usize {
            self.state.lock().unwrap().notifications
        }

        fn activations(&self) -> usize {
            self.state.lock().unwrap().activations
        }
    }

    impl OpenBackend for TestBackend {
        fn accept_open(&self, paths: Vec<String>) -> OpenAccept {
            let mut state = self.state.lock().unwrap();
            if state.closing {
                return OpenAccept {
                    status: "closing",
                    ready: false,
                };
            }
            state.pending.extend(paths);
            OpenAccept {
                status: "accepted",
                ready: state.ready,
            }
        }

        fn accept_activate(&self) -> &'static str {
            if self.state.lock().unwrap().closing {
                "closing"
            } else {
                "accepted"
            }
        }

        fn is_closing(&self) -> bool {
            self.state.lock().unwrap().closing
        }

        fn notify_open(&self, _paths: &[String]) {
            self.state.lock().unwrap().notifications += 1;
        }

        fn perform_activate(&self) {
            self.state.lock().unwrap().activations += 1;
        }
    }

    fn start_test_server(
        pipe_name: &str,
        identity: &Identity,
        backend: TestBackend,
        timeouts: Timeouts,
    ) -> PipeServer {
        let pipe = create_listening_pipe(pipe_name, &identity.user_sid).unwrap();
        let session = Arc::new(OpenSession::new(identity.clone(), backend));
        let handler_session = session.clone();
        let handler: RequestHandler =
            Arc::new(move |client, request| handler_session.handle(client, request));
        PipeServer::spawn(
            pipe,
            Arc::new(identity.clone()),
            handler,
            timeouts,
            Arc::new(Mutex::new(None)),
        )
        .unwrap()
    }

    fn open_request(id: &str, paths: &[impl AsRef<str>], identity: &Identity) -> RequestWire {
        RequestWire {
            v: PROTOCOL_VERSION,
            id: id.to_string(),
            op: "open".into(),
            dir: DirWire::from(&identity.dir),
            paths: paths.iter().map(|p| p.as_ref().to_string()).collect(),
            batch_total: 1,
            batch_index: 0,
        }
    }

    fn status_request(id: &str, identity: &Identity) -> RequestWire {
        RequestWire {
            v: PROTOCOL_VERSION,
            id: id.to_string(),
            op: "status".into(),
            dir: DirWire::from(&identity.dir),
            paths: Vec::new(),
            batch_total: 1,
            batch_index: 0,
        }
    }

    fn activate_request(id: &str, identity: &Identity) -> RequestWire {
        RequestWire {
            v: PROTOCOL_VERSION,
            id: id.to_string(),
            op: "activate".into(),
            dir: DirWire::from(&identity.dir),
            paths: Vec::new(),
            batch_total: 1,
            batch_index: 0,
        }
    }

    /// 测试客户端：用身份 A 向测试管道发一条请求并返回服务端状态
    fn send_as(pipe_name: &str, identity: &Identity, request: &RequestWire, timeouts: &Timeouts) -> Option<String> {
        let deadline = Instant::now() + timeouts.total;
        match send_request(pipe_name, identity, identity.pid, identity.creation, request, timeouts, deadline) {
            ClientOutcome::Status(status) => Some(status),
            other => panic!("unexpected client outcome: {other:?}"),
        }
    }

    fn make_md_files(dir: &Path, names: &[&str]) -> Vec<String> {
        names
            .iter()
            .map(|name| {
                let path = dir.join(name);
                fs::write(&path, "x").unwrap();
                path.to_string_lossy().into_owned()
            })
            .collect()
    }

    #[test]
    fn request_id_round_trip_and_rejects_forgery() {
        let id = request_id_for(1234, 987654321, 1);
        assert_eq!(id, "1234.987654321.1");
        assert_eq!(parse_request_id(&id), Some((1234, 987654321, 1)));
        let mut bad_ids: Vec<String> = [
            "", "1234", "1234.1", "1234.1.1.1", "0.1.1", "1234.1.0", "-1.2.3",
            "1234.1.x", "a.1.1", "1234..1", "1234.1.", ".1.1", "1234.1.+1",
        ]
        .iter()
        .map(|s| s.to_string())
        .collect();
        bad_ids.push(format!("1234.{}", "1".repeat(100)));
        for bad in &bad_ids {
            assert_eq!(parse_request_id(bad), None, "{bad:?}");
        }
    }

    #[test]
    fn frame_limits_and_request_round_trip() {
        let identity_dir = fresh_dir("frame");
        let identity = Identity::current(&identity_dir).unwrap();
        let request = open_request("1.2.3", &["C:\\a.md"], &identity);
        let frame = encode_frame(&request).unwrap();
        assert_eq!(u32::from_le_bytes(frame[..4].try_into().unwrap()) as usize, frame.len() - 4);
        let parsed: RequestWire = serde_json::from_slice(&frame[4..]).unwrap();
        assert_eq!(parsed.op, "open");
        assert_eq!(parsed.paths, vec!["C:\\a.md".to_string()]);
        // 未知字段（如命令、URL、工作目录指令）一律拒绝
        assert!(serde_json::from_str::<RequestWire>(
            r#"{"v":1,"id":"1.2.3","op":"open","dir":{"volume":1,"file_id":"00"},"paths":[],"cmd":"calc"}"#
        ).is_err());
        assert!(serde_json::from_str::<RequestWire>(
            r#"{"v":1,"id":"1.2.3","op":"open","dir":{"volume":1,"file_id":"00"},"paths":[],"shell":true}"#
        ).is_err());
        fs::remove_dir_all(identity_dir).unwrap();
    }

    #[test]
    fn peer_verification_checks_every_identity_field() {
        let dir = fresh_dir("peer");
        let identity = Identity::current(&dir).unwrap();
        let peer = verify_peer(identity.pid, &identity).unwrap();
        assert_eq!(peer.pid, identity.pid);
        assert_eq!(peer.creation, identity.creation);

        let mut forged_exe = identity.clone();
        forged_exe.exe_file.id[0] ^= 0xFF;
        assert!(verify_peer(identity.pid, &forged_exe).is_err());
        let mut forged_exe_volume = identity.clone();
        forged_exe_volume.exe_file.volume ^= 1;
        assert!(verify_peer(identity.pid, &forged_exe_volume).is_err());
        let mut other_user = identity.clone();
        other_user.user_sid.push_str("-500");
        assert!(verify_peer(identity.pid, &other_user).is_err());
        let mut other_session = identity.clone();
        other_session.session_id = other_session.session_id.wrapping_add(1);
        assert!(verify_peer(identity.pid, &other_session).is_err());
        let mut other_logon = identity.clone();
        other_logon.auth_id = other_logon.auth_id.wrapping_add(1);
        assert!(verify_peer(identity.pid, &other_logon).is_err());
        let mut other_integrity = identity.clone();
        other_integrity.integrity = "S-1-16-4096".into();
        assert!(verify_peer(identity.pid, &other_integrity).is_err());
        assert!(verify_peer(0, &identity).is_err());
        assert!(verify_peer(u32::MAX, &identity).is_err());
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn identity_group_hash_isolated_by_profile_directory() {
        let dir_a = fresh_dir("group-a");
        let dir_b = fresh_dir("group-b");
        let id_a = Identity::current(&dir_a).unwrap();
        let id_b = Identity::current(&dir_b).unwrap();
        assert_ne!(id_a.dir, id_b.dir);
        assert_ne!(group_hash(&id_a), group_hash(&id_b));
        assert_eq!(group_hash(&id_a), group_hash(&Identity::current(&dir_a).unwrap()));
        let hash = group_hash(&id_a);
        assert_eq!(hash.len(), 40);
        assert!(hash.bytes().all(|b| b.is_ascii_hexdigit()));
        // 同一目录经 Junction 别名解析后身份一致
        let alias = dir_a.parent().unwrap().join(format!(
            "blue-winopen-alias-{}",
            std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()
        ));
        let status = std::process::Command::new("cmd")
            .args(["/d", "/c", "mklink", "/J"])
            .arg(&alias)
            .arg(&dir_a)
            .output()
            .unwrap();
        if status.status.success() {
            let canonical_alias = fs::canonicalize(&alias).unwrap();
            assert_eq!(dir_file_id(&canonical_alias).unwrap(), id_a.dir);
            let _ = fs::remove_dir(alias);
        }
        fs::remove_dir_all(dir_a).unwrap();
        fs::remove_dir_all(dir_b).unwrap();
    }

    #[test]
    fn marker_names_sort_by_creation_then_pid_and_only_match_group() {
        let dir = fresh_dir("markers");
        let identity = Identity::current(&dir).unwrap();
        let group = group_hash(&identity);
        let registry = dir.join("open-v1");
        fs::create_dir_all(&registry).unwrap();
        let live = create_marker(&registry, &group, identity.creation, identity.pid).unwrap();
        fs::write(registry.join(format!("{group}.200.20")), "").unwrap();
        fs::write(registry.join(format!("{group}.100.30")), "").unwrap();
        fs::write(registry.join(format!("{group}.100.5")), "").unwrap();
        fs::write(registry.join(format!("{}.100.5", "0".repeat(40))), "").unwrap();
        fs::write(registry.join(format!("{group}.abc.5")), "").unwrap();
        fs::write(registry.join(format!("{group}.100.5.extra")), "").unwrap();
        fs::create_dir(registry.join(format!("{group}.50.1"))).unwrap();
        let candidates = list_candidates(&registry, &group);
        let keys: Vec<(u64, u32)> = candidates.iter().map(|c| (c.creation, c.pid)).collect();
        assert_eq!(keys, vec![(100, 5), (100, 30), (200, 20), (identity.creation, identity.pid)]);
        assert_eq!(
            candidates.last().unwrap().pipe_name,
            pipe_name_for(&group, identity.creation, identity.pid)
        );
        // 持有标记期间文件存在，释放后 FILE_FLAG_DELETE_ON_CLOSE 自动删除
        let live_path = registry.join(format!("{group}.{}.{}", identity.creation, identity.pid));
        assert!(live_path.exists());
        drop(live);
        assert!(!live_path.exists());
        // 格式严格：缺段、非数字、错组都不认
        assert_eq!(parse_marker_name(&format!("{group}.1.2"), &group), Some((1, 2)));
        assert_eq!(parse_marker_name(&format!("{group}.1.0"), &group), None);
        assert_eq!(parse_marker_name(&format!("{group}.0.1"), &group), None);
        assert_eq!(parse_marker_name(&format!("{group}.1"), &group), None);
        assert_eq!(parse_marker_name(&format!("{group}.1.2.3"), &group), None);
        assert_eq!(parse_marker_name(&format!("{group}.1.2"), "other"), None);
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn pipe_open_activate_status_dedupe_and_validation() {
        let dir = fresh_dir("pipe-basic");
        let identity = Identity::current(&dir).unwrap();
        let files = make_md_files(&dir, &["a.md", "b.md", "c.txt"]);
        let ignored = make_md_files(&dir, &["image.png"]);
        let backend = TestBackend::with_ready();
        let pipe_name = unique_pipe_name();
        let mut server = start_test_server(&pipe_name, &identity, backend.clone(), Timeouts::default());
        let timeouts = Timeouts::default();
        let id = request_id_for(identity.pid, identity.creation, 1);

        // open：真实双线程发送，路径校验后原子入队、提醒一次并置前一次
        let req = open_request(&id, &[&files[0], &files[1], &files[0]], &identity);
        assert_eq!(send_as(&pipe_name, &identity, &req, &timeouts).as_deref(), Some("accepted"));
        assert_eq!(backend.pending(), vec![files[0].clone(), files[1].clone()]);
        assert_eq!(backend.notifications(), 1);
        assert_eq!(backend.activations(), 1, "单帧 open 接收成功应置前一次");

        // 请求号去重：重复号只返回原结果，不重复入队、不重复提醒、不重复置前
        assert_eq!(send_as(&pipe_name, &identity, &req, &timeouts).as_deref(), Some("accepted"));
        assert_eq!(backend.pending(), vec![files[0].clone(), files[1].clone()]);
        assert_eq!(backend.notifications(), 1);
        assert_eq!(backend.activations(), 1, "重复请求号不得再次置前");
        // 去重后即使原文件已删除也返回原结果
        let extra = make_md_files(&dir, &["extra.md"]);
        let dup_missing = open_request(&id, &[&files[2]], &identity);
        assert_eq!(send_as(&pipe_name, &identity, &dup_missing, &timeouts).as_deref(), Some("accepted"));
        assert_eq!(backend.pending().len(), 2);
        assert_eq!(backend.activations(), 1, "重复请求号不得再次置前");

        // status：只查已提交结果，不触发打开或置前
        let accepted = status_request(&id, &identity);
        assert_eq!(send_as(&pipe_name, &identity, &accepted, &timeouts).as_deref(), Some("accepted"));
        let unknown_id = request_id_for(identity.pid, identity.creation, 77);
        let unknown = status_request(&unknown_id, &identity);
        assert_eq!(send_as(&pipe_name, &identity, &unknown, &timeouts).as_deref(), Some("unknown"));
        assert_eq!(backend.pending().len(), 2);
        assert_eq!(backend.activations(), 1, "status 查询不得触发置前");

        // activate：无文件纯唤起；带文件或带批次一律拒绝
        let act = activate_request(&unknown_id, &identity);
        assert_eq!(send_as(&pipe_name, &identity, &act, &timeouts).as_deref(), Some("accepted"));
        assert_eq!(backend.activations(), 2);
        assert_eq!(send_as(&pipe_name, &identity, &act, &timeouts).as_deref(), Some("accepted"));
        assert_eq!(backend.activations(), 2);
        let mut bad_activate = activate_request(&request_id_for(identity.pid, identity.creation, 78), &identity);
        bad_activate.paths = vec![files[2].clone()];
        assert_eq!(send_as(&pipe_name, &identity, &bad_activate, &timeouts).as_deref(), Some("rejected"));
        assert_eq!(backend.activations(), 2);

        // 无效路径、空文件、非白名单扩展名、目录、不存在的文件：整批 rejected，不入队不唤起
        let fresh_id = request_id_for(identity.pid, identity.creation, 2);
        let dir_text = dir.to_string_lossy().into_owned();
        let hosts = r"C:\windows\system32\drivers\etc\hosts".to_string();
        for bad_paths in [
            vec![ignored[0].as_str()],
            vec!["relative.md"],
            vec![r"\\.\pipe\evil.md"],
            vec![hosts.as_str()],
            vec![dir_text.as_str(), files[0].as_str()],
        ] {
            let bad = open_request(&fresh_id, &bad_paths, &identity);
            assert_eq!(send_as(&pipe_name, &identity, &bad, &timeouts).as_deref(), Some("rejected"), "{bad_paths:?}");
        }
        let empty_open = open_request(&fresh_id, &[] as &[&str], &identity);
        assert_eq!(send_as(&pipe_name, &identity, &empty_open, &timeouts).as_deref(), Some("rejected"));
        let bad_ext = open_request(&fresh_id, &[&ignored[0]], &identity);
        assert_eq!(send_as(&pipe_name, &identity, &bad_ext, &timeouts).as_deref(), Some("rejected"));
        let missing = open_request(&fresh_id, &[dir.join("missing.md").to_string_lossy().as_ref()], &identity);
        assert_eq!(send_as(&pipe_name, &identity, &missing, &timeouts).as_deref(), Some("rejected"));
        assert_eq!(backend.pending().len(), 2);
        assert_eq!(backend.activations(), 2);

        // 协议层：错误版本、未知操作、请求号不属于已验证发送进程、目录身份不符、路径超量
        let mut forged_id = open_request("999999.1.1", &[&extra[0]], &identity);
        assert_eq!(send_as(&pipe_name, &identity, &forged_id, &timeouts).as_deref(), Some("rejected"));
        let mut wrong_version = open_request(&fresh_id, &[&extra[0]], &identity);
        wrong_version.v = 2;
        assert_eq!(send_as(&pipe_name, &identity, &wrong_version, &timeouts).as_deref(), Some("rejected"));
        let mut unknown_op = open_request(&fresh_id, &[&extra[0]], &identity);
        unknown_op.op = "exec".into();
        assert_eq!(send_as(&pipe_name, &identity, &unknown_op, &timeouts).as_deref(), Some("rejected"));
        let other_dir = fresh_dir("pipe-other-dir");
        let other_identity = Identity::current(&other_dir).unwrap();
        let mut wrong_dir = open_request(&fresh_id, &[&extra[0]], &identity);
        wrong_dir.dir = DirWire::from(&other_identity.dir);
        assert_eq!(send_as(&pipe_name, &identity, &wrong_dir, &timeouts).as_deref(), Some("rejected"));
        forged_id.paths = vec![extra[0].clone()];
        // 超过 8192 项：用短固定路径保证编码后帧仍在 1 MiB 内，真正测到接收端项数上限拒绝
        let mut too_many = open_request(&fresh_id, &[] as &[&str], &identity);
        too_many.paths = vec!["C:\\a.md".to_string(); MAX_PATHS_PER_FRAME + 1];
        let encoded_too_many = encode_frame(&too_many).expect("超量项测试帧必须能编码");
        assert!(
            encoded_too_many.len() <= MAX_FRAME_BYTES,
            "测试帧 {} 字节超过 1 MiB 上限，会先被客户端编码挡掉",
            encoded_too_many.len()
        );
        assert_eq!(send_as(&pipe_name, &identity, &too_many, &timeouts).as_deref(), Some("rejected"));
        assert_eq!(backend.pending().len(), 2);

        // closing：关窗握手期间新请求明确回复 closing 且不入队；恢复后可接收
        backend.set_closing(true);
        let closing_id = request_id_for(identity.pid, identity.creation, 3);
        let during_close = open_request(&closing_id, &[&extra[0]], &identity);
        assert_eq!(send_as(&pipe_name, &identity, &during_close, &timeouts).as_deref(), Some("closing"));
        assert_eq!(backend.pending().len(), 2);
        let closing_status = status_request(&closing_id, &identity);
        assert_eq!(send_as(&pipe_name, &identity, &closing_status, &timeouts).as_deref(), Some("unknown"));
        assert_eq!(backend.activations(), 2, "closing/status 不得触发置前");
        backend.set_closing(false);
        assert_eq!(send_as(&pipe_name, &identity, &during_close, &timeouts).as_deref(), Some("accepted"));
        assert_eq!(backend.pending(), vec![files[0].clone(), files[1].clone(), extra[0].clone()]);
        assert_eq!(backend.activations(), 3);

        server.stop();
        fs::remove_dir_all(other_dir).unwrap();
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn closing_receiver_is_skipped_for_next_window() {
        let dir_a = fresh_dir("switch-a");
        let identity = Identity::current(&dir_a).unwrap();
        let files = make_md_files(&dir_a, &["doc.md"]);
        let backend_a = TestBackend::with_ready();
        let backend_b = TestBackend::with_ready();
        backend_a.set_closing(true);
        let pipe_a = unique_pipe_name();
        let pipe_b = unique_pipe_name();
        let mut server_a = start_test_server(&pipe_a, &identity, backend_a.clone(), Timeouts::default());
        let mut server_b = start_test_server(&pipe_b, &identity, backend_b.clone(), Timeouts::default());
        let candidates = vec![
            Candidate { creation: identity.creation, pid: identity.pid, pipe_name: pipe_a.clone() },
            Candidate { creation: identity.creation, pid: identity.pid, pipe_name: pipe_b.clone() },
        ];
        let id = request_id_for(identity.pid, identity.creation, 1);
        let frames = build_request_frames(&files, true, &id, &identity).unwrap();
        let timeouts = Timeouts::default();
        // 最早的 A 正在关闭 → 明确拒收，换下一位 B 接收
        let outcome = forward_frames_to_candidate(&candidates[0], &identity, &frames, &timeouts, Instant::now() + timeouts.total);
        assert_eq!(outcome, ForwardOutcome::Refused);
        assert_eq!(backend_a.activations(), 0);
        let outcome = forward_frames_to_candidate(&candidates[1], &identity, &frames, &timeouts, Instant::now() + timeouts.total);
        assert_eq!(outcome, ForwardOutcome::Accepted);
        assert!(backend_a.pending().is_empty());
        assert_eq!(backend_b.pending(), files);
        assert_eq!(backend_b.notifications(), 1);
        assert_eq!(backend_b.activations(), 1, "单帧 open 接收成功应置前一次");
        // A 恢复可接收后同样能接受新请求
        backend_a.set_closing(false);
        let frames2 = build_request_frames(&files, true, &request_id_for(identity.pid, identity.creation, 2), &identity).unwrap();
        let outcome = forward_frames_to_candidate(&candidates[0], &identity, &frames2, &timeouts, Instant::now() + timeouts.total);
        assert_eq!(outcome, ForwardOutcome::Accepted);
        assert_eq!(backend_a.pending(), files);
        assert_eq!(backend_a.activations(), 1);
        // 真正零文件参数才生成 activate 帧：纯唤起不发送空文件事件
        let activate_frames = build_request_frames(&[], true, &request_id_for(identity.pid, identity.creation, 3), &identity).unwrap();
        assert_eq!(activate_frames.len(), 1);
        assert_eq!(activate_frames[0].op, "activate");
        assert!(activate_frames[0].paths.is_empty());
        let outcome = forward_frames_to_candidate(&candidates[1], &identity, &activate_frames, &timeouts, Instant::now() + timeouts.total);
        assert_eq!(outcome, ForwardOutcome::Accepted);
        assert_eq!(backend_b.activations(), 2);
        // 传过非选项参数但有效文件列表为空（如不存在的 missing.md）：绝不静默变成 activate
        let missing_frames = build_request_frames(&[], false, &request_id_for(identity.pid, identity.creation, 4), &identity);
        assert!(missing_frames.is_err(), "missing.md 不应被转换成 activate 纯唤起帧");
        assert_eq!(backend_b.activations(), 2);
        // 身份组隔离：连接同进程但不同目录身份组的服务端，就绪帧目录不符在发送路径前即拒绝
        let dir_c = fresh_dir("switch-c");
        let identity_c = Identity::current(&dir_c).unwrap();
        assert_ne!(group_hash(&identity), group_hash(&identity_c));
        let deadline = Instant::now() + timeouts.total;
        let cross = send_request(&pipe_b, &identity_c, identity.pid, identity.creation, &open_request(&request_id_for(identity_c.pid, identity_c.creation, 1), &[&files[0]], &identity_c), &timeouts, deadline);
        assert!(matches!(cross, ClientOutcome::Refused("server-dir")));
        assert_eq!(backend_b.pending(), files);
        assert_eq!(backend_b.activations(), 2);
        server_a.stop();
        server_b.stop();
        fs::remove_dir_all(dir_a).unwrap();
        fs::remove_dir_all(dir_c).unwrap();
    }

    #[test]
    fn oversized_and_malformed_frames_are_rejected_without_blocking_worker() {
        let dir = fresh_dir("frames");
        let identity = Identity::current(&dir).unwrap();
        let files = make_md_files(&dir, &["ok.md"]);
        let backend = TestBackend::with_ready();
        let pipe_name = unique_pipe_name();
        let mut server = start_test_server(&pipe_name, &identity, backend.clone(), Timeouts::default());

        // 超大帧：只发 4 字节长度前缀（> 1 MiB），不分配、不读取，直接 rejected 并断开
        {
            let pipe = connect_pipe(&pipe_name, Instant::now() + Duration::from_secs(2)).unwrap();
            let handle = pipe.as_raw_handle();
            let io = IoEvent::new().unwrap();
            let body = read_frame_bytes(handle, &io, MAX_FRAME_BYTES, Instant::now() + Duration::from_secs(2), None).unwrap();
            let ready: ReadyWire = serde_json::from_slice(&body).unwrap();
            assert_eq!(ready.dir, DirWire::from(&identity.dir));
            assert!(ready.ready);
            let header = ((MAX_FRAME_BYTES + 1) as u32).to_le_bytes();
            write_all_until(handle, &header, &io, None, Instant::now() + Duration::from_secs(2)).unwrap();
            let body = read_frame_bytes(handle, &io, MAX_FRAME_BYTES, Instant::now() + Duration::from_secs(2), None).unwrap();
            let reply: ResponseWire = serde_json::from_slice(&body).unwrap();
            assert_eq!(reply.status, "rejected");
            assert!(reply.id.is_empty());
        }
        // 畸形 JSON 帧：rejected，之后服务端仍可处理正常请求
        {
            let pipe = connect_pipe(&pipe_name, Instant::now() + Duration::from_secs(2)).unwrap();
            let handle = pipe.as_raw_handle();
            let io = IoEvent::new().unwrap();
            let _ = read_frame_bytes(handle, &io, MAX_FRAME_BYTES, Instant::now() + Duration::from_secs(2), None).unwrap();
            let junk = b"not json";
            let mut frame = (junk.len() as u32).to_le_bytes().to_vec();
            frame.extend_from_slice(junk);
            write_all_until(handle, &frame, &io, None, Instant::now() + Duration::from_secs(2)).unwrap();
            let body = read_frame_bytes(handle, &io, MAX_FRAME_BYTES, Instant::now() + Duration::from_secs(2), None).unwrap();
            let reply: ResponseWire = serde_json::from_slice(&body).unwrap();
            assert_eq!(reply.status, "rejected");
        }
        // 半包后对端关闭：工作线程收到 EOF 立即放弃，不永久等待
        {
            let pipe = connect_pipe(&pipe_name, Instant::now() + Duration::from_secs(2)).unwrap();
            let handle = pipe.as_raw_handle();
            let io = IoEvent::new().unwrap();
            let _ = read_frame_bytes(handle, &io, MAX_FRAME_BYTES, Instant::now() + Duration::from_secs(2), None).unwrap();
            let mut partial = 100u32.to_le_bytes().to_vec();
            partial.extend_from_slice(b"{\"v\":");
            write_all_until(handle, &partial, &io, None, Instant::now() + Duration::from_secs(2)).unwrap();
            drop(pipe);
        }
        // 正常请求仍被处理
        let timeouts = Timeouts::default();
        let id = request_id_for(identity.pid, identity.creation, 1);
        let req = open_request(&id, &[&files[0]], &identity);
        assert_eq!(send_as(&pipe_name, &identity, &req, &timeouts).as_deref(), Some("accepted"));
        assert_eq!(backend.pending(), files);
        server.stop();
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn half_packet_stalls_time_out_and_release_worker() {
        let dir = fresh_dir("stall");
        let identity = Identity::current(&dir).unwrap();
        let files = make_md_files(&dir, &["ok.md"]);
        let backend = TestBackend::with_ready();
        let pipe_name = unique_pipe_name();
        let short = Timeouts {
            request: Duration::from_millis(250),
            end: Duration::from_millis(250),
            ..Timeouts::default()
        };
        let mut server = start_test_server(&pipe_name, &identity, backend.clone(), short);
        // 停滞客户端只发长度和部分正文后不再写：服务端超时取消重叠 I/O 并释放连接
        let stalled = connect_pipe(&pipe_name, Instant::now() + Duration::from_secs(2)).unwrap();
        let handle = stalled.as_raw_handle();
        let io = IoEvent::new().unwrap();
        let _ = read_frame_bytes(handle, &io, MAX_FRAME_BYTES, Instant::now() + Duration::from_secs(2), None).unwrap();
        let mut partial = 200u32.to_le_bytes().to_vec();
        partial.extend_from_slice(b"{\"v\":1,");
        write_all_until(handle, &partial, &io, None, Instant::now() + Duration::from_secs(2)).unwrap();
        std::thread::sleep(Duration::from_millis(450));
        // 半包连接已被超时断开，新请求可正常进入并收到确认
        let id = request_id_for(identity.pid, identity.creation, 1);
        let req = open_request(&id, &[&files[0]], &identity);
        assert_eq!(send_as(&pipe_name, &identity, &req, &Timeouts::default()).as_deref(), Some("accepted"));
        assert_eq!(backend.pending(), files);
        drop(stalled);
        server.stop();
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn batching_splits_by_limits_and_accepts_all_or_nothing() {
        let dir = fresh_dir("batch");
        let identity = Identity::current(&dir).unwrap();
        let many = make_md_files(&dir, &["one.md", "two.md", "three.md"]);
        let backend = TestBackend::with_ready();
        let pipe_name = unique_pipe_name();
        let mut server = start_test_server(&pipe_name, &identity, backend.clone(), Timeouts::default());
        let timeouts = Timeouts::default();
        let id = request_id_for(identity.pid, identity.creation, 1);
        // 手工拆成 3 个片段：前两片只暂存（busy），汇总完整校验后才一次性入队
        let total = 3u32;
        for (index, file) in many.iter().enumerate() {
            let frame = RequestWire {
                v: PROTOCOL_VERSION,
                id: id.clone(),
                op: "open".into(),
                dir: DirWire::from(&identity.dir),
                paths: vec![file.clone()],
                batch_total: total,
                batch_index: index as u32,
            };
            let expected = if index + 1 < total as usize { "busy" } else { "accepted" };
            assert_eq!(send_as(&pipe_name, &identity, &frame, &timeouts).as_deref(), Some(expected));
            if index + 1 < total as usize {
                assert!(backend.pending().is_empty(), "整批完整前不得入队");
                assert_eq!(backend.activations(), 0, "多帧中间片段不得触发置前");
            }
        }
        assert_eq!(backend.pending(), many);
        assert_eq!(backend.notifications(), 1);
        assert_eq!(backend.activations(), 1, "多帧分片整批接收成功只置前一次");
        // 乱序片段 / 重复最终片段：拒绝或返回原结果，不重复入队、不重复置前
        let out_of_order = RequestWire {
            v: PROTOCOL_VERSION,
            id: request_id_for(identity.pid, identity.creation, 9),
            op: "open".into(),
            dir: DirWire::from(&identity.dir),
            paths: vec![many[0].clone()],
            batch_total: 2,
            batch_index: 1,
        };
        assert_eq!(send_as(&pipe_name, &identity, &out_of_order, &timeouts).as_deref(), Some("rejected"));
        assert_eq!(backend.activations(), 1);
        let dup = RequestWire {
            v: PROTOCOL_VERSION,
            id: id.clone(),
            op: "open".into(),
            dir: DirWire::from(&identity.dir),
            paths: vec![many[0].clone()],
            batch_total: total,
            batch_index: 0,
        };
        assert_eq!(send_as(&pipe_name, &identity, &dup, &timeouts).as_deref(), Some("accepted"));
        assert_eq!(backend.pending(), many);
        assert_eq!(backend.activations(), 1);
        // 单路径超过单帧上限：发送端提前报错，不生成超限帧
        let huge = vec![format!("C:\\{}.md", "a".repeat(MAX_FRAME_BYTES))];
        assert!(build_request_frames(&huge, true, &id, &identity).is_err());
        server.stop();
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn session_ledger_keeps_only_recent_128_request_ids() {
        let dir = fresh_dir("ledger");
        let identity = Identity::current(&dir).unwrap();
        let files = make_md_files(&dir, &["a.md"]);
        let backend = TestBackend::with_ready();
        let session = OpenSession::new(identity.clone(), backend.clone());
        let client = PeerInfo { pid: 4242, creation: 777 };
        for seq in 1..=(LEDGER_CAPACITY as u64 + 5) {
            let id = request_id_for(client.pid, client.creation, seq);
            let req = open_request(&id, &[&files[0]], &identity);
            let reply = session.handle(&client, req);
            assert_eq!(reply.status, "accepted");
        }
        // 最近的请求号可查到 accepted，最早的 5 个已被淘汰为 unknown
        for seq in 1..=(LEDGER_CAPACITY as u64 + 5) {
            let id = request_id_for(client.pid, client.creation, seq);
            let reply = session.handle(&client, status_request(&id, &identity));
            let expected = if seq <= 5 { "unknown" } else { "accepted" };
            assert_eq!(reply.status, expected, "seq {seq}");
        }
        assert_eq!(session.lock_state().ledger.len(), LEDGER_CAPACITY);
        // 其他进程不能用同一请求号查询（请求号必须属于本次连接验证的发送进程）
        let other_client = PeerInfo { pid: 4243, creation: 777 };
        let id = request_id_for(client.pid, client.creation, 130);
        let reply = session.handle(&other_client, status_request(&id, &identity));
        assert_eq!(reply.status, "rejected");
        // 目录身份不符直接拒绝
        let other_dir = fresh_dir("ledger-other");
        let other_identity = Identity::current(&other_dir).unwrap();
        let mut wrong = open_request(&request_id_for(client.pid, client.creation, 999), &[&files[0]], &identity);
        wrong.dir = DirWire::from(&other_identity.dir);
        assert_eq!(session.handle(&client, wrong).status, "rejected");
        // 发送进程创建时间与请求号不符拒绝
        let forged = open_request(&request_id_for(client.pid, client.creation + 1, 998), &[&files[0]], &identity);
        assert_eq!(session.handle(&client, forged).status, "rejected");
        assert_eq!(backend.pending(), vec![files[0].clone(); LEDGER_CAPACITY + 5]);
        fs::remove_dir_all(other_dir).unwrap();
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn server_stop_is_prompt_even_while_idle() {
        let dir = fresh_dir("stop");
        let identity = Identity::current(&dir).unwrap();
        let backend = TestBackend::with_ready();
        let pipe_name = unique_pipe_name();
        let mut server = start_test_server(&pipe_name, &identity, backend, Timeouts::default());
        let started = Instant::now();
        server.stop();
        assert!(started.elapsed() < Duration::from_secs(2), "空闲时不轮询且停止事件立即唤醒");
        fs::remove_dir_all(dir).unwrap();
    }

    struct ReleaseProbe(Arc<Mutex<Vec<&'static str>>>);

    impl Drop for ReleaseProbe {
        fn drop(&mut self) {
            self.0.lock().unwrap().push("release");
        }
    }

    struct RecordingConnectOps {
        log: Arc<Mutex<Vec<&'static str>>>,
        outcome: WaitOutcome,
    }

    impl ConnectWaitOps for RecordingConnectOps {
        fn wait(&mut self, _io_event: Handle, _stop_event: Handle) -> WaitOutcome {
            self.log.lock().unwrap().push("wait");
            self.outcome
        }

        fn cancel(&mut self, pipe: Handle, ov: &mut Overlapped) {
            self.log.lock().unwrap().push("cancel");
            let mut real = WinConnectOps;
            real.cancel(pipe, ov);
        }

        fn reap(&mut self, pipe: Handle, ov: &mut Overlapped) {
            self.log.lock().unwrap().push("reap");
            let mut real = WinConnectOps;
            real.reap(pipe, ov);
        }
    }

    #[test]
    fn connect_wait_failure_cancels_and_reaps_before_releasing_resources() {
        for outcome in [WaitOutcome::Failed, WaitOutcome::Stop] {
            let dir = fresh_dir("connect-cancel");
            let identity = Identity::current(&dir).unwrap();
            let pipe_name = unique_pipe_name();
            let pipe = create_listening_pipe(&pipe_name, &identity.user_sid).unwrap();
            let io = IoEvent::new().unwrap();
            let stop = StopSignal::new().unwrap();
            let log = Arc::new(Mutex::new(Vec::new()));
            let result = {
                let _probe = ReleaseProbe(log.clone());
                let mut ops = RecordingConnectOps {
                    log: log.clone(),
                    outcome,
                };
                wait_for_client_with(pipe.as_raw_handle(), &io, &stop, &mut ops)
            };
            let expected = if outcome == WaitOutcome::Stop {
                ClientWait::Stopped
            } else {
                ClientWait::Failed
            };
            assert_eq!(result, expected);
            assert_eq!(
                *log.lock().unwrap(),
                vec!["wait", "cancel", "reap", "release"],
                "等待 {outcome:?} 后必须先取消并等待内核完成，再释放重叠 I/O 资源"
            );
            drop(stop);
            drop(io);
            drop(pipe);
            fs::remove_dir_all(dir).unwrap();
        }
    }

    #[test]
    fn server_exit_releases_registration_marker() {
        let dir = fresh_dir("marker-release");
        let identity = Identity::current(&dir).unwrap();
        let group = group_hash(&identity);
        let registry = dir.join("open-v1");
        fs::create_dir_all(&registry).unwrap();
        let marker_file = create_marker(&registry, &group, identity.creation, identity.pid).unwrap();
        let marker_path = registry.join(format!("{group}.{}.{}", identity.creation, identity.pid));
        assert!(marker_path.exists());
        let marker = Arc::new(Mutex::new(Some(marker_file)));
        let pipe_name = unique_pipe_name();
        let pipe = create_listening_pipe(&pipe_name, &identity.user_sid).unwrap();
        let backend = TestBackend::with_ready();
        let session = Arc::new(OpenSession::new(identity.clone(), backend));
        let handler_session = session.clone();
        let handler: RequestHandler =
            Arc::new(move |client, request| handler_session.handle(client, request));
        let mut server = PipeServer::spawn(
            pipe,
            Arc::new(identity.clone()),
            handler,
            Timeouts::default(),
            marker.clone(),
        )
        .unwrap();
        assert!(marker.lock().unwrap().is_some());
        server.stop();
        assert!(marker.lock().unwrap().is_none(), "监听线程退出必须同步释放共享标记槽");
        assert!(!marker_path.exists(), "FILE_FLAG_DELETE_ON_CLOSE 标记必须随线程退出被删除");
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn early_client_disconnect_does_not_kill_listener() {
        let dir = fresh_dir("early-drop");
        let identity = Identity::current(&dir).unwrap();
        let files = make_md_files(&dir, &["doc.md"]);
        let backend = TestBackend::with_ready();
        let pipe_name = unique_pipe_name();
        let mut server = start_test_server(&pipe_name, &identity, backend.clone(), Timeouts::default());
        // 客户端接通后立即断开（早于服务端握手）：监听线程必须复用句柄继续监听
        for _ in 0..3 {
            let pipe = connect_pipe(&pipe_name, Instant::now() + Duration::from_secs(2)).unwrap();
            drop(pipe);
        }
        std::thread::sleep(Duration::from_millis(30));
        let timeouts = Timeouts::default();
        let req = open_request(
            &request_id_for(identity.pid, identity.creation, 1),
            &[&files[0]],
            &identity,
        );
        assert_eq!(
            send_as(&pipe_name, &identity, &req, &timeouts).as_deref(),
            Some("accepted")
        );
        assert_eq!(backend.pending(), files);
        server.stop();
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn cold_start_slow_receiver_within_total_deadline_succeeds_and_stays_alive() {
        let dir = fresh_dir("cold-start");
        let identity = Identity::current(&dir).unwrap();
        let files = make_md_files(&dir, &["first.md", "second.md"]);
        let backend = TestBackend::with_ready();
        let pipe_name = unique_pipe_name();
        let pipe = create_listening_pipe(&pipe_name, &identity.user_sid).unwrap();
        let server_identity = identity.clone();
        let server_backend = backend.clone();
        let (tx, rx) = std::sync::mpsc::channel();
        let spawner = std::thread::spawn(move || {
            // 模拟冷启动：管道已创建，但监听线程延迟 2,400ms 才开始接收
            std::thread::sleep(Duration::from_millis(2400));
            let session = Arc::new(OpenSession::new(server_identity.clone(), server_backend));
            let handler_session = session.clone();
            let handler: RequestHandler =
                Arc::new(move |client, request| handler_session.handle(client, request));
            let server = PipeServer::spawn(
                pipe,
                Arc::new(server_identity),
                handler,
                Timeouts::default(),
                Arc::new(Mutex::new(None)),
            )
            .unwrap();
            tx.send(server).unwrap();
        });
        let candidate = Candidate {
            creation: identity.creation,
            pid: identity.pid,
            pipe_name: pipe_name.clone(),
        };
        let timeouts = Timeouts::default();
        let frames = build_request_frames(
            &files[..1],
            true,
            &request_id_for(identity.pid, identity.creation, 1),
            &identity,
        )
        .unwrap();
        let outcome = forward_frames_to_candidate(
            &candidate,
            &identity,
            &frames,
            &timeouts,
            Instant::now() + timeouts.total,
        );
        assert_eq!(
            outcome,
            ForwardOutcome::Accepted,
            "冷启动超过 2 秒也必须等到就绪并提交原请求，而不是当成 Uncertain"
        );
        let mut server = rx.recv_timeout(Duration::from_secs(3)).unwrap();
        spawner.join().unwrap();
        assert_eq!(backend.pending(), vec![files[0].clone()]);
        // 服务端线程仍存活：紧接着第二份文件继续正常接收
        let frames2 = build_request_frames(
            &files[1..],
            true,
            &request_id_for(identity.pid, identity.creation, 2),
            &identity,
        )
        .unwrap();
        let outcome2 = forward_frames_to_candidate(
            &candidate,
            &identity,
            &frames2,
            &timeouts,
            Instant::now() + timeouts.total,
        );
        assert_eq!(outcome2, ForwardOutcome::Accepted);
        assert_eq!(backend.pending(), vec![files[0].clone(), files[1].clone()]);
        server.stop();
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn pre_submit_timeout_is_not_treated_as_uncertain() {
        let dir = fresh_dir("pre-submit");
        let identity = Identity::current(&dir).unwrap();
        let files = make_md_files(&dir, &["slow.md"]);
        let backend = TestBackend::with_ready();
        let pipe_name = unique_pipe_name();
        let _pipe = create_listening_pipe(&pipe_name, &identity.user_sid).unwrap();
        let candidate = Candidate {
            creation: identity.creation,
            pid: identity.pid,
            pipe_name,
        };
        let timeouts = Timeouts {
            ready: Duration::from_millis(120),
            total: Duration::from_millis(400),
            ..Timeouts::default()
        };
        let frames = build_request_frames(
            &files,
            true,
            &request_id_for(identity.pid, identity.creation, 1),
            &identity,
        )
        .unwrap();
        let outcome = forward_frames_to_candidate(
            &candidate,
            &identity,
            &frames,
            &timeouts,
            Instant::now() + timeouts.total,
        );
        assert_eq!(
            outcome,
            ForwardOutcome::Unresponsive,
            "尚未发出请求报文前的超时确定未投递，不能当成 Uncertain"
        );
        assert!(backend.pending().is_empty());
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn lost_ack_after_submit_is_resolved_by_status_query() {
        let dir = fresh_dir("lost-ack");
        let identity = Identity::current(&dir).unwrap();
        let files = make_md_files(&dir, &["doc.md"]);
        let backend = TestBackend::with_ready();
        let pipe_name = unique_pipe_name();
        let pipe = create_listening_pipe(&pipe_name, &identity.user_sid).unwrap();
        let session = Arc::new(OpenSession::new(identity.clone(), backend.clone()));
        let handler_session = session.clone();
        let handler: RequestHandler = Arc::new(move |client, request| {
            let is_open = request.op == "open";
            let reply = handler_session.handle(client, request);
            if is_open {
                // 请求已提交成功，但响应晚于客户端超时，模拟“发出请求后丢失确认”
                std::thread::sleep(Duration::from_millis(350));
            }
            reply
        });
        let mut server = PipeServer::spawn(
            pipe,
            Arc::new(identity.clone()),
            handler,
            Timeouts::default(),
            Arc::new(Mutex::new(None)),
        )
        .unwrap();
        let candidate = Candidate {
            creation: identity.creation,
            pid: identity.pid,
            pipe_name: pipe_name.clone(),
        };
        let timeouts = Timeouts {
            response: Duration::from_millis(150),
            ..Timeouts::default()
        };
        let id = request_id_for(identity.pid, identity.creation, 1);
        let frames = build_request_frames(&files, true, &id, &identity).unwrap();
        let outcome = forward_frames_to_candidate(
            &candidate,
            &identity,
            &frames,
            &timeouts,
            Instant::now() + timeouts.total,
        );
        assert_eq!(outcome, ForwardOutcome::Uncertain, "已发出请求报文后丢确认才归为 Uncertain");
        assert_eq!(backend.pending(), files);
        // 按原请求号查询原进程：确认已接收且不重复入队
        let status = query_status(
            &candidate,
            &identity,
            &id,
            &timeouts,
            Instant::now() + Duration::from_secs(5),
        );
        assert_eq!(status.as_deref(), Some("accepted"));
        assert_eq!(backend.pending(), files);
        server.stop();
        fs::remove_dir_all(dir).unwrap();
    }
}
