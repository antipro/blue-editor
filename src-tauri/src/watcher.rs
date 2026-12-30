// 外部文件变更监听：单文件与目录树共用父目录表、底层监听登记表和分发线程

use notify::event::{CreateKind, ModifyKind, RemoveKind};
use notify::{Event, EventKind, RecommendedWatcher, RecursiveMode, Watcher};
use serde::Serialize;
use std::collections::{HashMap, HashSet};
use std::ffi::{OsStr, OsString};
use std::fs;
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{sync_channel, Receiver, RecvTimeoutError, SyncSender};
use std::sync::{Arc, Mutex, MutexGuard, Weak};
use std::time::{Duration, Instant};

use crate::common::{
    file_fingerprint, has_ext, is_blue_temp_name, is_excluded_tree_segment, now_ms, MD_EXTS,
};
use crate::fs_ops::{stat_file_fingerprint_sync, FileFingerprintResp};

/// 单个文件路径的防抖窗口
const FILE_DEBOUNCE_MS: u64 = 250;
/// 单个目录树的防抖窗口
const TREE_DEBOUNCE_MS: u64 = 400;
/// 连续事件从第一条起最迟多久处理一次
const MAX_BATCH_DELAY_MS: u64 = 1200;
/// 原子替换间隙首次读到缺失时，延后多久再查一次
const MISSING_RECHECK_MS: u64 = 100;
/// 自己写盘后抑制事件的时间窗口
const INTERNAL_WRITE_SUPPRESS_MS: u64 = 1500;
/// 系统回调到分发线程之间有界通道的容量
const CHANNEL_CAPACITY: usize = 1024;
/// 目录树同时监听的物理目录上限（含根）
const MAX_TREE_DIRS: usize = 32;
/// 目录树实时监听的深度上限（根为 0）
const MAX_TREE_DEPTH: usize = 2;

const INVALID_TREE_PATH: &str = "[INVALID_PATH] 目录路径无效";
const WATCH_FAILED: &str = "[WATCH_FAILED] 无法更新目录监听";

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExternalFileChangedEvent {
    /// 前端调用 watch_file 时传入的原始路径，便于直接匹配已打开的标签页
    pub path: String,
    /// "modified" 或 "removed"
    pub kind: String,
    /// 毫秒时间戳
    pub timestamp: u64,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WatchDirsResp {
    /// 本次实际生效的目录显示路径
    pub watched: Vec<String>,
    /// 符合规则却临时无法解析、访问或注册的路径
    pub failed: Vec<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceDirsChangedEvent {
    /// 当前有效订阅的根目录显示路径（只在有根订阅时发送，这里收紧为必填字符串）
    pub root: String,
    /// 需要重新读取的已订阅目录显示路径
    pub dirs: Vec<String>,
    /// 毫秒时间戳
    pub timestamp: u64,
}

/// 统一事件出口：单文件与目录树共用同一个接收端，谁先注册都能收到两种事件。
pub trait EventSink: Send + Sync {
    fn file_changed(&self, event: ExternalFileChangedEvent);
    fn dirs_changed(&self, event: WorkspaceDirsChangedEvent);
}

struct TauriSink {
    app: tauri::AppHandle,
}

impl EventSink for TauriSink {
    fn file_changed(&self, event: ExternalFileChangedEvent) {
        use tauri::Emitter;
        let _ = self.app.emit("file-external-changed", event);
    }

    fn dirs_changed(&self, event: WorkspaceDirsChangedEvent) {
        use tauri::Emitter;
        let _ = self.app.emit("workspace-dirs-changed", event);
    }
}

// ---------- 路径比较键与目录身份 ----------

#[cfg(windows)]
type PathKey = String;
#[cfg(not(windows))]
type PathKey = PathBuf;

#[cfg(windows)]
fn path_key(p: &Path) -> PathKey {
    normalize_path_text(p)
}

#[cfg(not(windows))]
fn path_key(p: &Path) -> PathKey {
    p.to_path_buf()
}

#[cfg(windows)]
fn name_key(name: &OsStr) -> OsString {
    OsString::from(name.to_string_lossy().to_lowercase())
}

#[cfg(not(windows))]
fn name_key(name: &OsStr) -> OsString {
    name.to_os_string()
}

/// 只用于比较，不改动前端显示或实际访问的路径。
/// Windows 统一分隔符、去掉 `\\?\` 前缀并折叠大小写；其他平台仅用于既有测试和路径文本展示。
#[cfg_attr(not(any(windows, test)), allow(dead_code))]
fn normalize_path_text(p: &Path) -> String {
    let mut unified = p.to_string_lossy().replace('\\', "/");
    if let Some(rest) = unified.strip_prefix("//?/") {
        if rest.get(..4).is_some_and(|s| s.eq_ignore_ascii_case("UNC/")) {
            unified.replace_range(..8, "//");
        } else if matches!(rest.as_bytes(), [drive, b':', ..] if drive.is_ascii_alphabetic()) {
            unified.drain(..4);
        }
    }
    // 路径键会另加一个分隔符，根目录也不例外。
    unified.truncate(unified.trim_end_matches('/').len());
    if cfg!(windows) {
        unified.to_lowercase()
    } else {
        unified
    }
}

#[cfg(windows)]
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
enum DirId {
    // 改名后即使物理编号不变，也要为新路径单独注册监听。
    Physical { key: String, volume_serial: u32, file_index: u64 },
    Fallback { key: String, created: u64 },
}

#[cfg(not(windows))]
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
struct DirId {
    #[cfg(unix)]
    dev: u64,
    #[cfg(unix)]
    ino: u64,
    #[cfg(not(unix))]
    key: String,
}

fn dir_id_of(meta: &fs::Metadata, real: &Path) -> DirId {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        let _ = real;
        DirId { dev: meta.dev(), ino: meta.ino() }
    }
    #[cfg(not(unix))]
    {
        #[cfg(windows)]
        {
            use std::os::windows::fs::{MetadataExt, OpenOptionsExt};
            const FILE_FLAG_BACKUP_SEMANTICS: u32 = 0x0200_0000;
            // NTFS 可能让重建的同名目录继承旧创建时间。只查询属性，允许并发读写和删除。
            let identity = fs::OpenOptions::new()
                .access_mode(0)
                .share_mode(0x1 | 0x2 | 0x4)
                .custom_flags(FILE_FLAG_BACKUP_SEMANTICS)
                .open(real).ok()
                .and_then(|file| crate::common::windows_file_identity(&file));
            match identity {
                Some((volume_serial, file_index)) => DirId::Physical {
                    key: path_key(real), volume_serial, file_index,
                },
                None => DirId::Fallback { key: path_key(real), created: meta.creation_time() },
            }
        }
        #[cfg(not(windows))]
        {
            let _ = meta;
            DirId { key: path_key(real) }
        }
    }
}

fn is_link_meta(meta: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        // 目录联接等重解析点也可能不是普通符号链接。
        if meta.file_attributes() & 0x400 != 0 {
            return true;
        }
    }
    meta.file_type().is_symlink()
}

fn components_of(p: &Path) -> Vec<Component<'_>> {
    p.components().collect()
}

fn has_parent_component(p: &Path) -> bool {
    p.components().any(|c| matches!(c, Component::ParentDir))
}

fn same_component(a: &Component<'_>, b: &Component<'_>) -> bool {
    #[cfg(windows)]
    {
        a.as_os_str().to_string_lossy().to_lowercase() == b.as_os_str().to_string_lossy().to_lowercase()
    }
    #[cfg(not(windows))]
    {
        a.as_os_str() == b.as_os_str()
    }
}

fn components_start_with(long: &[Component<'_>], short: &[Component<'_>]) -> bool {
    long.len() >= short.len()
        && long.iter().zip(short.iter()).all(|(a, b)| same_component(a, b))
}

fn relative_segments(path: &Path, base: &[Component<'_>]) -> Vec<OsString> {
    path.components()
        .skip(base.len())
        .filter_map(|c| match c {
            Component::Normal(name) => Some(name.to_os_string()),
            _ => None,
        })
        .collect()
}

/// 解析目录的真实路径：canonicalize 失败时逐级找最近能解析的祖先，再把原后缀接回去。
fn resolve_dir_resilient(dir: &Path) -> PathBuf {
    if let Ok(real) = fs::canonicalize(dir) {
        return real;
    }
    let absolute = std::path::absolute(dir).unwrap_or_else(|_| dir.to_path_buf());
    let mut cur: &Path = &absolute;
    let mut suffix: Vec<OsString> = Vec::new();
    loop {
        if let Ok(real) = fs::canonicalize(cur) {
            let mut out = real;
            for seg in suffix.iter().rev() {
                out.push(seg);
            }
            return out;
        }
        let Some(parent) = cur.parent() else { break };
        if parent == cur {
            break;
        }
        let Some(name) = cur.file_name() else { break };
        suffix.push(name.to_os_string());
        cur = parent;
    }
    absolute
}

#[derive(Clone)]
struct ResolvedDir {
    logical: PathBuf,
    real: PathBuf,
    id: DirId,
}

fn resolve_existing_dir(path: &Path) -> Option<ResolvedDir> {
    let meta = fs::metadata(path).ok()?;
    if !meta.is_dir() {
        return None;
    }
    let logical = std::path::absolute(path).unwrap_or_else(|_| path.to_path_buf());
    let real = resolve_dir_resilient(&logical);
    let id = dir_id_of(&meta, &real);
    Some(ResolvedDir { logical, real, id })
}

// ---------- 文件注册解析 ----------

struct FileRegistration {
    abs_path: PathBuf,
    logical_parent: PathBuf,
    logical_name: OsString,
    parent: ResolvedDir,
    disk_name: Option<OsString>,
    /// 文件本身是符号链接时解析出的目标父目录与目标名
    target: Option<(ResolvedDir, OsString)>,
}

fn resolve_file_registration(path: &str) -> Result<FileRegistration, String> {
    let p = PathBuf::from(path);
    let raw_parent = p
        .parent()
        .filter(|d| !d.as_os_str().is_empty())
        .ok_or_else(|| "无效文件路径".to_string())?;
    p.file_name().ok_or_else(|| "无效文件路径".to_string())?;
    let abs = std::path::absolute(&p).unwrap_or_else(|_| p.clone());
    let logical_parent = abs
        .parent()
        .ok_or_else(|| "无效文件路径".to_string())?
        .to_path_buf();
    let logical_name = abs
        .file_name()
        .ok_or_else(|| "无效文件路径".to_string())?
        .to_os_string();
    if !raw_parent.is_dir() && !logical_parent.is_dir() {
        return Err("文件所在目录不存在".to_string());
    }
    let parent = resolve_existing_dir(&logical_parent)
        .ok_or_else(|| "解析文件目录失败: 目录不存在或无法访问".to_string())?;
    // 对存在的完整文件尝试 canonicalize，把磁盘上的拼写记为别名。
    let real_file = fs::canonicalize(&abs).ok();
    let disk_name = real_file
        .as_ref()
        .and_then(|f| f.file_name())
        .map(|n| n.to_os_string());
    let mut target = None;
    if let Ok(sm) = fs::symlink_metadata(&abs) {
        if is_link_meta(&sm) {
            if let Some(real_target) = real_file.as_ref() {
                if let (Some(target_parent), Some(target_name)) =
                    (real_target.parent(), real_target.file_name())
                {
                    if let Some(target_dir) = resolve_existing_dir(target_parent) {
                        target = Some((target_dir, target_name.to_os_string()));
                    }
                }
            }
        }
    }
    Ok(FileRegistration {
        abs_path: abs,
        logical_parent,
        logical_name,
        parent,
        disk_name,
        target,
    })
}

// ---------- 事件表 ----------

/// 自身写入抑制的物理位置：逻辑父目录身份 + 文件名键
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
struct FileLocator {
    dir: DirId,
    name: OsString,
}

#[derive(Clone)]
struct FileAlias {
    name_key: OsString,
    reg_id: u64,
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct VerifiedState {
    exists: bool,
    fingerprint: Option<String>,
    too_large: bool,
}

impl VerifiedState {
    fn from_resp(resp: &FileFingerprintResp) -> Self {
        Self {
            exists: resp.exists,
            fingerprint: resp.fingerprint.clone(),
            too_large: resp.too_large,
        }
    }

    fn kind(&self) -> &'static str {
        if self.exists {
            "modified"
        } else {
            "removed"
        }
    }
}

/// 一个逻辑文件入口，对应前端打开的一个显示路径。
/// 每个入口独立保存读取路径、已核实状态与登记号；注销重开一定分配新的 reg_id。
struct FileEntry {
    reg_id: u64,
    display: String,
    name: OsString,
    /// 读内容和查状态都走原逻辑入口；符号链接本身也由系统跟随。
    fs_path: PathBuf,
    logical_parent: PathBuf,
    disk_name: Option<OsString>,
    /// 逻辑父目录当前的物理身份
    parent: DirId,
    /// 文件本身是符号链接时的目标父目录身份与目标名
    target: Option<(DirId, OsString)>,
    verified: Option<VerifiedState>,
    /// 读取任务代号：入口迁移到新的父目录或链接目标时递增，让旧的排队项与在途读盘失效
    epoch: u64,
}

impl FileEntry {
    fn locator(&self) -> FileLocator {
        FileLocator { dir: self.parent.clone(), name: name_key(&self.name) }
    }
}

#[derive(Clone, PartialEq, Eq)]
struct TreeRef {
    display: String,
    logical: PathBuf,
}

struct DirEntry {
    id: DirId,
    real_path: PathBuf,
    aliases: Vec<PathBuf>,
    active: bool,
    /// 首次成功注册时传给底层监听器的真实目录路径
    watch_path: PathBuf,
    /// 当前占用该物理目录底层监听的登记号（未激活为 0）
    watch_reg: u64,
    /// 以本目录作为逻辑父目录的文件登记：规范化文件名 -> 登记号列表
    files: HashMap<OsString, Vec<u64>>,
    /// 以本目录作为符号链接目标父目录的别名
    file_aliases: Vec<FileAlias>,
    tree_refs: Vec<TreeRef>,
    generation: u64,
}

impl DirEntry {
    fn new(id: DirId, real_path: &Path) -> Self {
        Self {
            id,
            real_path: real_path.to_path_buf(),
            aliases: vec![real_path.to_path_buf()],
            active: false,
            watch_path: real_path.to_path_buf(),
            watch_reg: 0,
            files: HashMap::new(),
            file_aliases: Vec::new(),
            tree_refs: Vec::new(),
            generation: 0,
        }
    }

    fn add_alias(&mut self, p: &Path) {
        if !self.aliases.iter().any(|a| a == p) {
            self.aliases.push(p.to_path_buf());
        }
    }

    fn has_docs(&self) -> bool {
        !self.files.is_empty() || !self.file_aliases.is_empty()
    }

    fn has_tree(&self) -> bool {
        !self.tree_refs.is_empty()
    }

    fn is_empty(&self) -> bool {
        self.files.is_empty() && self.file_aliases.is_empty() && self.tree_refs.is_empty()
    }
}

fn add_dir_file(entry: &mut DirEntry, name_k: &OsString, reg_id: u64) {
    let list = entry.files.entry(name_k.clone()).or_default();
    if !list.contains(&reg_id) {
        list.push(reg_id);
    }
}

fn remove_dir_file(entry: &mut DirEntry, name_k: &OsString, reg_id: u64) {
    if let Some(list) = entry.files.get_mut(name_k) {
        list.retain(|x| *x != reg_id);
        if list.is_empty() {
            entry.files.remove(name_k);
        }
    }
}

#[derive(Clone)]
struct InternalWrite {
    until: Instant,
    fingerprint: String,
    seq: u64,
}

/// 自身写入预标记凭据：写失败时按预标记时的定位与序号精确撤销，不再重新解析路径。
#[derive(Clone, Debug)]
pub struct InternalWriteTicket {
    locator: FileLocator,
    seq: u64,
}

impl InternalWriteTicket {
    #[cfg(test)]
    pub(crate) fn seq(&self) -> u64 {
        self.seq
    }
}

#[derive(Clone, Copy)]
struct DebounceState {
    first: Instant,
    last: Instant,
}

impl DebounceState {
    fn new(now: Instant) -> Self {
        Self { first: now, last: now }
    }

    fn touch(&mut self, now: Instant) {
        self.last = now;
    }

    fn deadline(&self, window: Duration) -> Instant {
        (self.last + window).min(self.first + Duration::from_millis(MAX_BATCH_DELAY_MS))
    }
}

#[derive(Clone)]
struct FilePending {
    display: String,
    debounce: DebounceState,
}

#[derive(Clone)]
struct MissingPending {
    display: String,
    at: Instant,
    exact: bool,
}

#[derive(Default)]
struct Shared {
    generation: u64,
    /// 所有逻辑文件登记，按永不重复的登记号索引
    files: HashMap<u64, FileEntry>,
    next_reg_id: u64,
    dirs: HashMap<DirId, DirEntry>,
    /// 树工作区代号：树引用集合或活动状态每次实际变化都换新号
    tree_epoch: u64,
    suppress: HashMap<FileLocator, InternalWrite>,
    next_seq: u64,
    exact_pending: HashMap<u64, FilePending>,
    dir_pending: HashMap<DirId, DebounceState>,
    missing_pending: HashMap<u64, MissingPending>,
    tree_pending: HashMap<DirId, DebounceState>,
    root_display: Option<String>,
}

fn lock_shared(shared: &Arc<Mutex<Shared>>) -> MutexGuard<'_, Shared> {
    shared.lock().unwrap_or_else(|e| e.into_inner())
}

impl Shared {
    fn file_by_display(&self, display: &str) -> Option<&FileEntry> {
        self.files.values().find(|f| f.display == display)
    }

    fn touch_exact(&mut self, reg_id: u64, display: &str, now: Instant) {
        // 只有仍是同一条登记且显示路径一致才排队
        if !self.files.get(&reg_id).is_some_and(|f| f.display == display) {
            return;
        }
        self.missing_pending.remove(&reg_id);
        match self.exact_pending.get_mut(&reg_id) {
            Some(p) if p.display == display => p.debounce.touch(now),
            Some(p) => {
                p.display = display.to_string();
                p.debounce = DebounceState::new(now);
            }
            None => {
                self.exact_pending
                    .insert(reg_id, FilePending { display: display.to_string(), debounce: DebounceState::new(now) });
            }
        }
    }

    fn touch_dir_pending(&mut self, id: &DirId, now: Instant) {
        match self.dir_pending.get_mut(id) {
            Some(d) => d.touch(now),
            None => {
                self.dir_pending.insert(id.clone(), DebounceState::new(now));
            }
        }
    }

    fn touch_tree_pending(&mut self, id: &DirId, now: Instant) {
        match self.tree_pending.get_mut(id) {
            Some(d) => d.touch(now),
            None => {
                self.tree_pending.insert(id.clone(), DebounceState::new(now));
            }
        }
    }

    fn snapshot(&self) -> Vec<DirSnapshot> {
        let mut out = Vec::with_capacity(self.dirs.len());
        for (id, entry) in &self.dirs {
            let mut path_keys: Vec<PathKey> = Vec::new();
            let mut push_key = |p: &Path| {
                let key = path_key(p);
                if !path_keys.contains(&key) {
                    path_keys.push(key);
                }
            };
            push_key(&entry.real_path);
            for alias in &entry.aliases {
                push_key(alias);
            }
            let mut files: Vec<FileMatch> = Vec::new();
            for (stored_key, ids) in &entry.files {
                for reg_id in ids {
                    let Some(f) = self.files.get(reg_id) else { continue };
                    files.push(FileMatch {
                        reg_id: *reg_id,
                        display: f.display.clone(),
                        name_key: stored_key.clone(),
                        disk_key: f.disk_name.as_ref().map(|d| name_key(d)),
                        #[cfg(target_os = "macos")]
                        fs_path: f.fs_path.clone(),
                        is_blue_temp: is_blue_temp_name(&f.name.to_string_lossy()),
                    });
                }
            }
            let aliases: Vec<AliasMatch> = entry
                .file_aliases
                .iter()
                .filter_map(|a| {
                    let f = self.files.get(&a.reg_id)?;
                    Some(AliasMatch {
                        name_key: a.name_key.clone(),
                        reg_id: a.reg_id,
                        display: f.display.clone(),
                        #[cfg(target_os = "macos")]
                        owner_path: f.fs_path.clone(),
                    })
                })
                .collect();
            // 只有 active 的树目录才参与事件匹配、补查与推送
            let is_tree = entry.active && entry.has_tree();
            out.push(DirSnapshot {
                id: id.clone(),
                path_keys,
                has_docs: !files.is_empty() || !aliases.is_empty(),
                is_tree,
                files,
                aliases,
            });
        }
        out
    }
}

#[derive(Clone)]
struct FileMatch {
    reg_id: u64,
    display: String,
    name_key: OsString,
    disk_key: Option<OsString>,
    #[cfg(target_os = "macos")]
    fs_path: PathBuf,
    is_blue_temp: bool,
}

#[derive(Clone)]
struct AliasMatch {
    name_key: OsString,
    reg_id: u64,
    display: String,
    #[cfg(target_os = "macos")]
    owner_path: PathBuf,
}

#[derive(Clone)]
struct DirSnapshot {
    id: DirId,
    /// 第一项固定是真实路径键
    path_keys: Vec<PathKey>,
    has_docs: bool,
    is_tree: bool,
    files: Vec<FileMatch>,
    aliases: Vec<AliasMatch>,
}

impl DirSnapshot {
    #[cfg(unix)]
    fn matches_unix_id(&self, dev: u64, ino: u64) -> bool {
        self.id.dev == dev && self.id.ino == ino
    }

    #[cfg(not(unix))]
    fn matches_real_key(&self, real_key: &str) -> bool {
        self.path_keys.first().is_some_and(|k| k.as_str() == real_key)
    }

    /// 返回命中的逻辑登记号与显示路径
    fn match_files(&self, abs: &Path, name: &OsStr) -> Vec<(u64, String)> {
        fn push_unique(found: &mut Vec<(u64, String)>, reg_id: u64, display: &str) {
            if !found.iter().any(|(id, _)| *id == reg_id) {
                found.push((reg_id, display.to_string()));
            }
        }
        let nk = name_key(name);
        let mut found: Vec<(u64, String)> = Vec::new();
        for f in &self.files {
            if f.name_key == nk || f.disk_key.as_ref().is_some_and(|d| d == &nk) {
                push_unique(&mut found, f.reg_id, &f.display);
            }
        }
        for a in &self.aliases {
            if a.name_key == nk {
                push_unique(&mut found, a.reg_id, &a.display);
            }
        }
        #[cfg(target_os = "macos")]
        if found.is_empty() {
            // macOS：同一父目录按名字没命中时，用事件路径与当前原注册路径的 metadata 比 (dev, ino)。
            // 已有 common::ignores_case 仅在卷明确忽略大小写时作为候选排序提示，最终仍以物理身份为准。
            if let Ok(event_meta) = fs::metadata(abs) {
                use std::os::unix::fs::MetadataExt;
                let target = (event_meta.dev(), event_meta.ino());
                let folded = crate::common::ignores_case(&abs.to_string_lossy());
                let lowered = name.to_string_lossy().to_lowercase();
                let mut candidates: Vec<(bool, u64, String, &Path)> = Vec::new();
                for f in &self.files {
                    let hint = folded && f.name_key.to_string_lossy().to_lowercase() == lowered;
                    candidates.push((hint, f.reg_id, f.display.clone(), f.fs_path.as_path()));
                }
                for a in &self.aliases {
                    candidates.push((false, a.reg_id, a.display.clone(), a.owner_path.as_path()));
                }
                candidates.sort_by(|x, y| y.0.cmp(&x.0));
                for (_, reg_id, display, path) in candidates {
                    if fs::metadata(path).is_ok_and(|m| (m.dev(), m.ino()) == target) {
                        push_unique(&mut found, reg_id, &display);
                    }
                }
            }
        }
        #[cfg(not(target_os = "macos"))]
        let _ = abs;
        found
    }
}

/// 同一批事件分发内对每个不同的事件路径最多做一次物理身份解析，结果复用
struct PathLookup {
    #[cfg(unix)]
    unix_ids: HashMap<PathBuf, Option<(u64, u64)>>,
    #[cfg(not(unix))]
    real_keys: HashMap<PathKey, String>,
    #[cfg(test)]
    resolves: usize,
}

impl PathLookup {
    fn new() -> Self {
        Self {
            #[cfg(unix)]
            unix_ids: HashMap::new(),
            #[cfg(not(unix))]
            real_keys: HashMap::new(),
            #[cfg(test)]
            resolves: 0,
        }
    }

    #[cfg(unix)]
    fn identity_for(&mut self, p: &Path) -> Option<(u64, u64)> {
        let key = p.to_path_buf();
        if let Some(v) = self.unix_ids.get(&key) {
            return *v;
        }
        #[cfg(test)]
        {
            self.resolves += 1;
        }
        let id = fs::metadata(p).ok().map(|m| {
            use std::os::unix::fs::MetadataExt;
            (m.dev(), m.ino())
        });
        self.unix_ids.insert(key, id);
        id
    }

    #[cfg(not(unix))]
    fn identity_for(&mut self, p: &Path) -> Option<String> {
        let key = path_key(p);
        if !self.real_keys.contains_key(&key) {
            #[cfg(test)]
            {
                self.resolves += 1;
            }
            let real = resolve_dir_resilient(p);
            let rk = normalize_path_text(&real);
            self.real_keys.insert(key.clone(), rk);
        }
        self.real_keys.get(&key).cloned()
    }
}

fn match_dir_ids(snapshot: &[DirSnapshot], p: &Path, lookup: &mut PathLookup) -> Vec<DirId> {
    let key = path_key(p);
    let mut found: Vec<DirId> = snapshot
        .iter()
        .filter(|d| d.path_keys.iter().any(|k| k == &key))
        .map(|d| d.id.clone())
        .collect();
    if !found.is_empty() {
        return found;
    }
    // 文本写法没命中时，每个不同的事件路径最多解析一次物理身份
    #[cfg(unix)]
    {
        if let Some((dev, ino)) = lookup.identity_for(p) {
            for d in snapshot {
                if d.matches_unix_id(dev, ino) && !found.contains(&d.id) {
                    found.push(d.id.clone());
                }
            }
        }
    }
    #[cfg(not(unix))]
    {
        if let Some(real_key) = lookup.identity_for(p) {
            for d in snapshot {
                if d.matches_real_key(&real_key) && !found.contains(&d.id) {
                    found.push(d.id.clone());
                }
            }
        }
    }
    found
}

// ---------- 事件分类 ----------

fn file_event_applies(kind: &EventKind) -> bool {
    matches!(
        kind,
        EventKind::Create(_)
            | EventKind::Remove(_)
            | EventKind::Any
            | EventKind::Modify(ModifyKind::Data(_) | ModifyKind::Name(_) | ModifyKind::Any)
    )
}

fn tree_parent_event_applies(kind: &EventKind) -> bool {
    matches!(
        kind,
        EventKind::Create(_)
            | EventKind::Remove(_)
            | EventKind::Any
            | EventKind::Modify(ModifyKind::Name(_))
    )
}

fn tree_self_event_applies(kind: &EventKind) -> bool {
    !matches!(kind, EventKind::Access(_))
}

fn is_tree_noise_name(name: &str) -> bool {
    is_excluded_tree_segment(name) || is_blue_temp_name(name)
}

fn looks_like_temp_name(name: &str) -> bool {
    if is_blue_temp_name(name) {
        return true;
    }
    if name.starts_with('.') || name.ends_with('~') {
        return true;
    }
    let lower = name.to_ascii_lowercase();
    [".tmp", ".temp", ".bak", ".swp", ".swx", ".part", ".crdownload", ".download", ".lock"]
        .iter()
        .any(|ext| lower.ends_with(ext))
}

/// 目录树条目类型判断：已知是文件且扩展不在文稿白名单里就省去树刷新；类型未知的删除或旧名不按扩展过滤。
fn tree_entry_is_doc_or_dir(kind: &EventKind, abs: &Path) -> bool {
    match kind {
        EventKind::Create(CreateKind::File) => has_ext(abs, MD_EXTS),
        EventKind::Create(CreateKind::Folder) => true,
        EventKind::Remove(RemoveKind::File) => has_ext(abs, MD_EXTS),
        EventKind::Remove(RemoveKind::Folder) => true,
        _ => match fs::metadata(abs) {
            Ok(meta) if meta.is_file() => has_ext(abs, MD_EXTS),
            _ => true,
        },
    }
}

#[cfg(test)]
fn change_kind(result: std::io::Result<fs::Metadata>) -> Option<&'static str> {
    match result {
        Ok(_) => Some("modified"),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Some("removed"),
        Err(_) => None,
    }
}

fn schedule_global_recheck(shared: &Arc<Mutex<Shared>>, generation: u64, now: Instant) {
    let mut sh = lock_shared(shared);
    if sh.generation != generation {
        return;
    }
    let mut tree_ids: Vec<DirId> = Vec::new();
    let mut doc_ids: Vec<DirId> = Vec::new();
    for (id, d) in &sh.dirs {
        // 只有 active 的树目录才进入补查
        if d.active && d.has_tree() {
            tree_ids.push(id.clone());
        }
        if d.has_docs() {
            doc_ids.push(id.clone());
        }
    }
    for id in tree_ids {
        sh.touch_tree_pending(&id, now);
    }
    for id in doc_ids {
        sh.touch_dir_pending(&id, now);
    }
}

fn apply_event(shared: &Arc<Mutex<Shared>>, event: &Event, generation: u64, now: Instant) {
    // 先处理需重扫、错误和缺路径，再忽略普通 Access。
    if event.need_rescan() || event.paths.is_empty() {
        schedule_global_recheck(shared, generation, now);
        return;
    }
    if matches!(event.kind, EventKind::Access(_)) {
        return;
    }
    let snapshot = {
        let sh = lock_shared(shared);
        if sh.generation != generation {
            return;
        }
        sh.snapshot()
    };
    let kind = &event.kind;
    let file_ok = file_event_applies(kind);
    let tree_parent_ok = tree_parent_event_applies(kind);
    let rename_single =
        matches!(kind, EventKind::Modify(ModifyKind::Name(_))) && event.paths.len() < 2;
    let mut exact: Vec<(u64, String)> = Vec::new();
    let mut dir_rechecks: Vec<DirId> = Vec::new();
    let mut tree_marks: Vec<DirId> = Vec::new();
    let mut lookup = PathLookup::new();
    for raw in &event.paths {
        let abs = std::path::absolute(raw).unwrap_or_else(|_| raw.clone());
        let parent_opt = abs.parent().map(|p| p.to_path_buf());
        let name_opt = abs.file_name().map(|n| n.to_os_string());
        // 1. 事件路径就是已监听目录本身：目录自身的变化（同时仍按父目录检查它作为条目的一面）。
        for id in match_dir_ids(&snapshot, &abs, &mut lookup) {
            if let Some(d) = snapshot.iter().find(|d| d.id == id) {
                if d.has_docs {
                    dir_rechecks.push(id.clone());
                }
                if d.is_tree && tree_self_event_applies(kind) {
                    tree_marks.push(id.clone());
                }
            }
        }
        let (Some(parent), Some(name)) = (parent_opt, name_opt) else {
            continue;
        };
        // 2. 事件路径的直接父目录命中已监听目录。
        for pid in match_dir_ids(&snapshot, &parent, &mut lookup) {
            let Some(d) = snapshot.iter().find(|d| d.id == pid) else {
                continue;
            };
            let matches = d.match_files(&abs, &name);
            let name_str = name.to_string_lossy();
            if !matches.is_empty() {
                if rename_single {
                    if d.has_docs {
                        dir_rechecks.push(pid.clone());
                    }
                } else if file_ok {
                    for (reg_id, display) in &matches {
                        let blue_target = d
                            .files
                            .iter()
                            .find(|f| f.reg_id == *reg_id)
                            .is_some_and(|f| f.is_blue_temp);
                        if blue_target || is_blue_temp_name(&name_str) {
                            if d.has_docs {
                                dir_rechecks.push(pid.clone());
                            }
                        } else {
                            exact.push((*reg_id, display.clone()));
                        }
                    }
                }
            } else if d.has_docs {
                if rename_single {
                    dir_rechecks.push(pid.clone());
                } else if file_ok {
                    if is_blue_temp_name(&name_str) {
                        dir_rechecks.push(pid.clone());
                    } else {
                        let sibling_change = match kind {
                            EventKind::Create(_)
                            | EventKind::Remove(_)
                            | EventKind::Modify(ModifyKind::Name(_))
                            | EventKind::Any => true,
                            EventKind::Modify(ModifyKind::Data(_))
                            | EventKind::Modify(ModifyKind::Any) => looks_like_temp_name(&name_str),
                            _ => false,
                        };
                        if sibling_change {
                            dir_rechecks.push(pid.clone());
                        }
                    }
                }
            }
            // 3. 目录树：只通知登记目录自身或变化条目的直接父目录。
            if d.is_tree
                && tree_parent_ok
                && !is_tree_noise_name(&name_str)
                && tree_entry_is_doc_or_dir(kind, &abs)
            {
                tree_marks.push(pid.clone());
            }
        }
    }
    let mut sh = lock_shared(shared);
    if sh.generation != generation {
        return;
    }
    for (reg_id, display) in exact {
        sh.touch_exact(reg_id, &display, now);
    }
    for id in dir_rechecks {
        if sh.dirs.contains_key(&id) {
            sh.touch_dir_pending(&id, now);
        }
    }
    for id in tree_marks {
        if sh.dirs.get(&id).is_some_and(|d| d.active && d.has_tree()) {
            sh.touch_tree_pending(&id, now);
        }
    }
}

// ---------- 防抖调度与事件出口 ----------

#[derive(Debug)]
enum Emission {
    File { event: ExternalFileChangedEvent, reg_id: u64, epoch: u64 },
    Dirs { event: WorkspaceDirsChangedEvent, epoch: u64 },
}

enum EmitOutcome {
    Emit { reg_id: u64, display: String, epoch: u64, kind: &'static str },
    DeferredMissing,
    Nothing,
}

/// 事件复核发现某个入口的父目录身份或链接目标变了：交给串行管理入口只迁移这一个入口
struct RepairRequest {
    reg_id: u64,
    display: String,
    epoch: u64,
    reg: FileRegistration,
}

fn file_emission(reg_id: u64, display: String, epoch: u64, kind: &str) -> Emission {
    Emission::File {
        event: ExternalFileChangedEvent { path: display, kind: kind.to_string(), timestamp: now_ms() },
        reg_id,
        epoch,
    }
}

/// 每条事件真正发送前核对登记号、显示路径（树事件核对树代号与活动树目录）
fn emission_is_current(sh: &Shared, generation: u64, emission: &Emission) -> bool {
    if sh.generation != generation {
        return false;
    }
    match emission {
        Emission::File { event, reg_id, epoch } => {
            sh.files.get(reg_id).is_some_and(|f| f.display == event.path && f.epoch == *epoch)
        }
        Emission::Dirs { event, epoch } => {
            sh.tree_epoch == *epoch
                && sh.root_display.as_deref() == Some(event.root.as_str())
                && event
                    .dirs
                    .iter()
                    .all(|d| sh.dirs.values().any(|e| e.active && e.tree_refs.iter().any(|r| &r.display == d)))
        }
    }
}

fn emit_emission(sink: &Arc<dyn EventSink>, emission: Emission) {
    match emission {
        Emission::File { event, .. } => sink.file_changed(event),
        Emission::Dirs { event, .. } => sink.dirs_changed(event),
    }
}

fn generation_is_current(shared: &Arc<Mutex<Shared>>, generation: u64) -> bool {
    lock_shared(shared).generation == generation
}

fn next_deadline(shared: &Arc<Mutex<Shared>>, generation: u64) -> Option<Instant> {
    let sh = lock_shared(shared);
    if sh.generation != generation {
        return None;
    }
    let file_window = Duration::from_millis(FILE_DEBOUNCE_MS);
    let tree_window = Duration::from_millis(TREE_DEBOUNCE_MS);
    let mut next: Option<Instant> = None;
    let mut bump = |at: Instant| {
        next = Some(match next {
            Some(cur) => cur.min(at),
            None => at,
        });
    };
    for p in sh.exact_pending.values() {
        bump(p.debounce.deadline(file_window));
    }
    for d in sh.dir_pending.values() {
        bump(d.deadline(file_window));
    }
    for d in sh.tree_pending.values() {
        bump(d.deadline(tree_window));
    }
    for m in sh.missing_pending.values() {
        bump(m.at);
    }
    next
}

fn schedule_missing(
    shared: &Arc<Mutex<Shared>>,
    generation: u64,
    reg_id: u64,
    display: &str,
    exact: bool,
    now: Instant,
) {
    let mut sh = lock_shared(shared);
    if sh.generation == generation && sh.files.get(&reg_id).is_some_and(|f| f.display == display) {
        sh.missing_pending.insert(
            reg_id,
            MissingPending {
                display: display.to_string(),
                at: now + Duration::from_millis(MISSING_RECHECK_MS),
                exact,
            },
        );
    }
}

struct CheckSnapshot {
    epoch: u64,
    display: String,
    fs_path: PathBuf,
    parent: DirId,
    target: Option<(DirId, OsString)>,
    locator: FileLocator,
    last: Option<VerifiedState>,
    suppress: Option<InternalWrite>,
    generation: u64,
}

/// 精确复核与目录级模糊复核共用同一份读盘、抑制、写回与发送前核对逻辑。
/// 读盘前、写回前、发送前都核对 (reg_id, display, epoch)，读盘期间不持任何管理锁。
fn check_file(
    shared: &Arc<Mutex<Shared>>,
    reg_id: u64,
    expected_display: &str,
    allow_removed: bool,
    exact: bool,
    now: Instant,
    mut repairs: Option<&mut Vec<RepairRequest>>,
) -> EmitOutcome {
    let snap = {
        let sh = lock_shared(shared);
        let Some(entry) = sh.files.get(&reg_id) else {
            return EmitOutcome::Nothing;
        };
        if entry.display != expected_display {
            return EmitOutcome::Nothing;
        }
        if !exact && is_blue_temp_name(&entry.name.to_string_lossy()) {
            return EmitOutcome::Nothing;
        }
        let locator = entry.locator();
        let suppress = sh.suppress.get(&locator).filter(|w| w.until > now).cloned();
        CheckSnapshot {
            epoch: entry.epoch,
            display: entry.display.clone(),
            fs_path: entry.fs_path.clone(),
            parent: entry.parent.clone(),
            target: entry.target.clone(),
            locator,
            last: entry.verified.clone(),
            suppress,
            generation: sh.generation,
        }
    };
    let CheckSnapshot {
        epoch,
        display,
        fs_path,
        parent,
        target,
        locator,
        last,
        suppress,
        generation,
    } = snap;
    let resp = stat_file_fingerprint_sync(&fs_path.to_string_lossy());
    // 事件复核顺便核对这个入口的父目录身份与链接目标是否变化；变了交给串行管理入口迁移
    if let Ok(fresh) = resolve_file_registration(&display) {
        let fresh_target = fresh.target.as_ref().map(|(d, n)| (d.id.clone(), name_key(n)));
        if fresh.parent.id != parent || fresh_target != target {
            if let Some(list) = repairs.as_deref_mut() {
                list.push(RepairRequest { reg_id, display: display.clone(), epoch, reg: fresh });
            }
        }
    }
    match resp {
        Ok(resp) => {
            let state = VerifiedState::from_resp(&resp);
            if resp.exists {
                if let Some(original) = &suppress {
                    // 只在窗口内且当前目标原始字节 SHA-1 相同才压掉自身通知，并更新模糊候选基准。
                    if !resp.too_large && resp.fingerprint.as_deref() == Some(original.fingerprint.as_str()) {
                        let mut sh = lock_shared(shared);
                        if sh.generation == generation {
                            // 读盘期间标记可能被撤销、替换或过期：写回前复核当前标记序号与截止时间
                            let still_marked = sh.suppress.get(&locator).is_some_and(|w| {
                                w.seq == original.seq
                                    && w.until > now.max(Instant::now())
                                    && w.fingerprint == original.fingerprint
                            });
                            if still_marked {
                                if let Some(entry) = sh.files.get_mut(&reg_id) {
                                    if entry.display == display && entry.epoch == epoch {
                                        entry.verified = Some(state);
                                    }
                                }
                                return EmitOutcome::Nothing;
                            }
                        }
                    }
                }
            }
            if !exact && last.as_ref() == Some(&state) {
                return EmitOutcome::Nothing;
            }
            if !resp.exists && !allow_removed {
                return EmitOutcome::DeferredMissing;
            }
            let kind = state.kind();
            let mut sh = lock_shared(shared);
            if sh.generation != generation {
                return EmitOutcome::Nothing;
            }
            let Some(entry) = sh.files.get(&reg_id) else {
                return EmitOutcome::Nothing;
            };
            if entry.display != display || entry.epoch != epoch {
                return EmitOutcome::Nothing;
            }
            if !state.exists {
                // 外部删除一旦确认，旧的自身保存标记马上作废，重建同名文件要重新通知。
                if let Some(write) = sh.suppress.get_mut(&locator) {
                    write.until = Instant::now();
                }
            }
            if let Some(entry) = sh.files.get_mut(&reg_id) {
                entry.verified = Some(state);
            }
            EmitOutcome::Emit { reg_id, display, epoch, kind }
        }
        Err(_) => {
            if !exact {
                // 模糊复核读失败不前移状态；初始值未知时保守通知一次，由前端再核对。
                if last.is_none() {
                    return EmitOutcome::Emit { reg_id, display, epoch, kind: "modified" };
                }
                return EmitOutcome::Nothing;
            }
            // 读不到正文时退回元数据判断存在性；读失败不前移已核实状态。
            match fs::metadata(&fs_path) {
                Ok(_) => EmitOutcome::Emit { reg_id, display, epoch, kind: "modified" },
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                    if !allow_removed {
                        return EmitOutcome::DeferredMissing;
                    }
                    let mut sh = lock_shared(shared);
                    if sh.generation == generation {
                        let current = sh
                            .files
                            .get(&reg_id)
                            .is_some_and(|f| f.display == display && f.epoch == epoch);
                        if current {
                            if let Some(write) = sh.suppress.get_mut(&locator) {
                                write.until = Instant::now();
                            }
                            if let Some(entry) = sh.files.get_mut(&reg_id) {
                                entry.verified = Some(VerifiedState {
                                    exists: false,
                                    fingerprint: None,
                                    too_large: false,
                                });
                            }
                            return EmitOutcome::Emit { reg_id, display, epoch, kind: "removed" };
                        }
                    }
                    EmitOutcome::Nothing
                }
                Err(_) => EmitOutcome::Nothing,
            }
        }
    }
}

fn process_due_impl(
    shared: &Arc<Mutex<Shared>>,
    generation: u64,
    now: Instant,
    mut repairs: Option<&mut Vec<RepairRequest>>,
) -> Vec<Emission> {
    let file_window = Duration::from_millis(FILE_DEBOUNCE_MS);
    let tree_window = Duration::from_millis(TREE_DEBOUNCE_MS);
    let (due_exact, due_missing, due_dirs, due_trees) = {
        let mut sh = lock_shared(shared);
        if sh.generation != generation {
            return Vec::new();
        }
        let due_exact: Vec<(u64, String)> = sh
            .exact_pending
            .iter()
            .filter(|(_, p)| p.debounce.deadline(file_window) <= now)
            .map(|(k, p)| (*k, p.display.clone()))
            .collect();
        for (k, _) in &due_exact {
            sh.exact_pending.remove(k);
        }
        let due_missing: Vec<(u64, MissingPending)> = sh
            .missing_pending
            .iter()
            .filter(|(_, m)| m.at <= now)
            .map(|(k, m)| (*k, m.clone()))
            .collect();
        for (k, _) in &due_missing {
            sh.missing_pending.remove(k);
        }
        let due_dirs: Vec<DirId> = sh
            .dir_pending
            .iter()
            .filter(|(_, d)| d.deadline(file_window) <= now)
            .map(|(k, _)| k.clone())
            .collect();
        for k in &due_dirs {
            sh.dir_pending.remove(k);
        }
        let due_trees: Vec<DirId> = sh
            .tree_pending
            .iter()
            .filter(|(_, d)| d.deadline(tree_window) <= now)
            .map(|(k, _)| k.clone())
            .collect();
        for k in &due_trees {
            sh.tree_pending.remove(k);
        }
        (due_exact, due_missing, due_dirs, due_trees)
    };
    let mut emissions = Vec::new();
    for (reg_id, display) in due_exact {
        match check_file(shared, reg_id, &display, false, true, now, repairs.as_deref_mut()) {
            EmitOutcome::Emit { reg_id, display, epoch, kind } => {
                emissions.push(file_emission(reg_id, display, epoch, kind));
            }
            EmitOutcome::DeferredMissing => schedule_missing(shared, generation, reg_id, &display, true, now),
            EmitOutcome::Nothing => {}
        }
    }
    for (reg_id, pending) in due_missing {
        let outcome = check_file(
            shared,
            reg_id,
            &pending.display,
            true,
            pending.exact,
            now,
            repairs.as_deref_mut(),
        );
        if let EmitOutcome::Emit { reg_id, display, epoch, kind } = outcome {
            emissions.push(file_emission(reg_id, display, epoch, kind));
        }
    }
    for id in due_dirs {
        let targets: Vec<(u64, String)> = {
            let sh = lock_shared(shared);
            if sh.generation != generation {
                return emissions;
            }
            match sh.dirs.get(&id) {
                Some(entry) => {
                    let mut ids: Vec<u64> = Vec::new();
                    for list in entry.files.values() {
                        for reg_id in list {
                            if !ids.contains(reg_id) {
                                ids.push(*reg_id);
                            }
                        }
                    }
                    for a in &entry.file_aliases {
                        if !ids.contains(&a.reg_id) {
                            ids.push(a.reg_id);
                        }
                    }
                    ids.into_iter()
                        .filter_map(|reg_id| sh.files.get(&reg_id).map(|f| (reg_id, f.display.clone())))
                        .collect()
                }
                None => Vec::new(),
            }
        };
        for (reg_id, display) in targets {
            let has_exact = { lock_shared(shared).exact_pending.contains_key(&reg_id) };
            if has_exact {
                continue;
            }
            match check_file(shared, reg_id, &display, false, false, now, repairs.as_deref_mut()) {
                EmitOutcome::Emit { reg_id, display, epoch, kind } => {
                    emissions.push(file_emission(reg_id, display, epoch, kind));
                }
                EmitOutcome::DeferredMissing => schedule_missing(shared, generation, reg_id, &display, false, now),
                EmitOutcome::Nothing => {}
            }
        }
    }
    if !due_trees.is_empty() {
        let sh = lock_shared(shared);
        if sh.generation == generation {
            if let Some(root) = sh.root_display.clone() {
                let mut dirs: Vec<String> = Vec::new();
                for id in &due_trees {
                    if let Some(entry) = sh.dirs.get(id) {
                        if !entry.active || !entry.has_tree() {
                            continue;
                        }
                        for tref in &entry.tree_refs {
                            if !dirs.contains(&tref.display) {
                                dirs.push(tref.display.clone());
                            }
                        }
                    }
                }
                dirs.sort();
                if !dirs.is_empty() {
                    let epoch = sh.tree_epoch;
                    emissions.push(Emission::Dirs {
                        event: WorkspaceDirsChangedEvent { root, dirs, timestamp: now_ms() },
                        epoch,
                    });
                }
            }
        }
    }
    // 读盘与拼装期间可能已经注销、重开、迁移或换代：返回前逐条核对登记号、显示路径与树代号
    {
        let sh = lock_shared(shared);
        emissions.retain(|e| emission_is_current(&sh, generation, e));
    }
    emissions
}

#[cfg(test)]
fn process_due(shared: &Arc<Mutex<Shared>>, generation: u64, now: Instant) -> Vec<Emission> {
    process_due_impl(shared, generation, now, None)
}

/// 测试用：立即核对并发送一次精确命中的文件事件（缺失直接按 removed，不走 100 ms 延迟）。
#[cfg(test)]
fn emit_for_key(sink: &Arc<dyn EventSink>, shared: &Arc<Mutex<Shared>>, reg_id: u64) {
    let Some(display) = lock_shared(shared).files.get(&reg_id).map(|f| f.display.clone()) else {
        return;
    };
    if let EmitOutcome::Emit { reg_id, display, epoch, kind } =
        check_file(shared, reg_id, &display, true, true, Instant::now(), None)
    {
        let emission = file_emission(reg_id, display, epoch, kind);
        let current = {
            let sh = lock_shared(shared);
            emission_is_current(&sh, sh.generation, &emission)
        };
        if current {
            emit_emission(sink, emission);
        }
    }
}

struct AliveGuard(Arc<AtomicBool>);

impl Drop for AliveGuard {
    fn drop(&mut self) {
        self.0.store(false, Ordering::Release);
    }
}

fn dispatcher_loop(
    shared: Arc<Mutex<Shared>>,
    inner_weak: Weak<Mutex<Inner>>,
    rx: Receiver<Message>,
    rescan: Arc<AtomicBool>,
    stop: Arc<AtomicBool>,
    sink: Arc<dyn EventSink>,
    generation: u64,
    alive: Arc<AtomicBool>,
    wait_gate: Option<Arc<dyn Fn() + Send + Sync>>,
) {
    alive.store(true, Ordering::Release);
    let _alive_guard = AliveGuard(alive);
    let mut repairs: Vec<RepairRequest> = Vec::new();
    loop {
        if let Some(gate) = &wait_gate {
            #[cfg(test)]
            gate();
            #[cfg(not(test))]
            let _ = gate;
        }
        if stop.load(Ordering::Acquire) || !generation_is_current(&shared, generation) {
            break;
        }
        // 每批先读取并清掉溢出重扫位；回调线程只投递消息与非阻塞置位。
        if rescan.swap(false, Ordering::AcqRel) {
            schedule_global_recheck(&shared, generation, Instant::now());
        }
        let now = Instant::now();
        repairs.clear();
        let emissions = process_due_impl(&shared, generation, now, Some(&mut repairs));
        for emission in emissions {
            // 每条事件真正发送前再核对一次登记号、显示路径与树代号
            let current = {
                let sh = lock_shared(&shared);
                emission_is_current(&sh, generation, &emission)
            };
            if current {
                emit_emission(&sink, emission);
            }
        }
        if !repairs.is_empty() {
            // 事件复核发现链接目标或父目录身份变化：走串行管理入口只迁移对应入口
            if let Some(inner_arc) = inner_weak.upgrade() {
                let mut guard = inner_arc.lock().unwrap_or_else(|e| e.into_inner());
                for req in repairs.drain(..) {
                    guard.repair_registration(req, &sink);
                }
                guard.finish_watch_changes();
                let retired = std::mem::take(&mut guard.retired);
                drop(guard);
                retired.finish();
            }
        }
        if stop.load(Ordering::Acquire) || !generation_is_current(&shared, generation) {
            break;
        }
        // 无待办时 recv() 阻塞，有待办才按最近截止时间 recv_timeout，不做固定频率轮询。
        let wait = next_deadline(&shared, generation)
            .map(|deadline| deadline.saturating_duration_since(Instant::now()));
        let message = match wait {
            Some(dur) => match rx.recv_timeout(dur) {
                Ok(msg) => Some(msg),
                Err(RecvTimeoutError::Timeout) => None,
                Err(RecvTimeoutError::Disconnected) => break,
            },
            None => match rx.recv() {
                Ok(msg) => Some(msg),
                Err(_) => break,
            },
        };
        if stop.load(Ordering::Acquire) || !generation_is_current(&shared, generation) {
            break;
        }
        match message {
            Some(Message::Event(Ok(event))) => apply_event(&shared, &event, generation, Instant::now()),
            // 系统报错：合并一次当前已登记目录和已开文档的复查。
            Some(Message::Event(Err(_))) => schedule_global_recheck(&shared, generation, Instant::now()),
            Some(Message::Stop) => break,
            // 补查唤醒与超时一样回到循环顶部重新计算待办和截止时间
            Some(Message::Wake) | None => {}
        }
    }
}

// ---------- 底层监听器抽象与资源管理 ----------

/// 系统回调到分发线程的消息：普通事件、集合变动后的显式补查唤醒、停止旧代线程
enum Message {
    Event(notify::Result<Event>),
    Wake,
    Stop,
}

trait DirWatcher: Send {
    fn watch(&mut self, path: &Path, mode: RecursiveMode) -> notify::Result<()>;
    fn unwatch(&mut self, path: &Path) -> notify::Result<()>;
}

impl DirWatcher for RecommendedWatcher {
    fn watch(&mut self, path: &Path, mode: RecursiveMode) -> notify::Result<()> {
        Watcher::watch(self, path, mode)
    }

    fn unwatch(&mut self, path: &Path) -> notify::Result<()> {
        Watcher::unwatch(self, path)
    }
}

type EventSender = SyncSender<Message>;
type WatcherFactory =
    Box<dyn FnMut(EventSender, Arc<AtomicBool>) -> Result<Box<dyn DirWatcher>, String> + Send>;

fn real_watcher_factory() -> WatcherFactory {
    Box::new(|tx, rescan| {
        let watcher = RecommendedWatcher::new(
            move |res: notify::Result<Event>| {
                // 有界通道满了不阻塞系统回调，只置重扫位，由分发线程合并复查。
                if tx.try_send(Message::Event(res)).is_err() {
                    rescan.store(true, Ordering::Release);
                }
            },
            notify::Config::default(),
        )
        .map_err(|e| format!("初始化文件监听失败: {e}"))?;
        Ok(Box::new(watcher))
    })
}

struct WatcherHandle {
    watcher: Option<Box<dyn DirWatcher>>,
    tx: EventSender,
    rescan: Arc<AtomicBool>,
    stop: Arc<AtomicBool>,
    join: Option<std::thread::JoinHandle<()>>,
    #[allow(dead_code)]
    generation: u64,
    #[allow(dead_code)]
    alive: Arc<AtomicBool>,
}

/// 底层监听槽位：按传给 notify 的路径（规范键）去重，一个路径同一时刻最多一次 watch
#[derive(Clone)]
struct WatchSlot {
    path: PathBuf,
    owner: DirId,
    reg: u64,
}

/// 需要在释放管理锁后再执行的收尾动作：销毁底层 watcher、等待分发线程退出
#[derive(Default)]
struct Retired {
    watchers: Vec<Box<dyn DirWatcher>>,
    joins: Vec<std::thread::JoinHandle<()>>,
}

impl Retired {
    fn finish(self) {
        // 先销毁 watcher（断开系统句柄与残留发送端），再等待分发线程退出
        drop(self.watchers);
        let me = std::thread::current().id();
        for join in self.joins {
            if join.thread().id() == me {
                drop(join);
            } else {
                let _ = join.join();
            }
        }
    }
}

struct Inner {
    shared: Arc<Mutex<Shared>>,
    handle: Option<WatcherHandle>,
    factory: WatcherFactory,
    next_generation: u64,
    shutdown: bool,
    /// 底层监听登记表：键是 watch_path 的规范键，值为当前占用该槽位的目录身份与登记号
    watches: HashMap<PathKey, WatchSlot>,
    next_watch_reg: u64,
    retired: Retired,
    /// 系统增删监听时可能重启整条事件流，即使调用失败也要补查。
    fsevents: bool,
    dirty_watch_set: bool,
    /// 本次目录树同步后需要补查文档的目录
    sync_doc_rechecks: Vec<DirId>,
    /// 本次目录树同步后需要补查树的目录
    tree_rechecks: Vec<DirId>,
    self_weak: Weak<Mutex<Inner>>,
    #[cfg(test)]
    last_thread_alive: Option<Arc<AtomicBool>>,
    wait_gate: Option<Arc<dyn Fn() + Send + Sync>>,
    #[cfg(all(test, windows))]
    before_watch: Option<Box<dyn FnOnce() + Send>>,
}

struct RemovedDir {
    id: DirId,
    watch_key: PathKey,
    was_active: bool,
    watch_reg: u64,
}

/// 注册进 tauri::Builder::manage 的全局监听状态
pub struct FileWatcherState {
    /// 与 Inner.shared 指向同一张表；保存预标记等只碰这把锁，不经过管理锁 inner
    shared: Arc<Mutex<Shared>>,
    stopped: Arc<AtomicBool>,
    inner: Arc<Mutex<Inner>>,
}

impl Default for FileWatcherState {
    fn default() -> Self {
        Self::with_factory(real_watcher_factory())
    }
}

impl FileWatcherState {
    fn with_factory(factory: WatcherFactory) -> Self {
        let shared = Arc::new(Mutex::new(Shared::default()));
        let inner = Arc::new(Mutex::new(Inner::new(shared.clone(), factory)));
        inner.lock().unwrap_or_else(|e| e.into_inner()).self_weak = Arc::downgrade(&inner);
        Self { shared, stopped: Arc::new(AtomicBool::new(false)), inner }
    }

    fn lock_inner(&self) -> MutexGuard<'_, Inner> {
        self.inner.lock().unwrap_or_else(|e| e.into_inner())
    }

    #[cfg(test)]
    fn shared_arc(&self) -> Arc<Mutex<Shared>> {
        self.shared.clone()
    }

    /// 使用保存时的原始字节，不回读可能已经被其他程序修改的文件。
    #[cfg_attr(not(test), allow(dead_code))]
    pub fn mark_internal_write(&self, path: &Path, bytes: &[u8]) {
        let _ = self.mark_internal_write_fingerprint(path, &file_fingerprint(bytes));
    }

    /// 用已经算好的原始字节 SHA-1 记录自身写入，返回预标记凭据（定位 + 序号）供失败撤销。
    /// 只碰共享表锁，不经过管理锁 inner，也不会读取磁盘。
    pub fn mark_internal_write_fingerprint(&self, path: &Path, fingerprint: &str) -> Option<InternalWriteTicket> {
        if self.stopped.load(Ordering::Acquire) {
            return None;
        }
        let reg = resolve_file_registration(&path.to_string_lossy()).ok()?;
        let locator = FileLocator { dir: reg.parent.id, name: name_key(&reg.logical_name) };
        let mut sh = lock_shared(&self.shared);
        let now = Instant::now();
        sh.suppress.retain(|_, write| write.until > now);
        sh.next_seq += 1;
        let seq = sh.next_seq;
        sh.suppress.insert(
            locator.clone(),
            InternalWrite {
                until: now + Duration::from_millis(INTERNAL_WRITE_SUPPRESS_MS),
                fingerprint: fingerprint.to_string(),
                seq,
            },
        );
        Some(InternalWriteTicket { locator, seq })
    }

    /// 按预标记时的定位与序号精确撤销；不会清掉更晚的写入，也不再重新解析父目录。
    pub fn revoke_internal_write(&self, ticket: &InternalWriteTicket) {
        let mut sh = lock_shared(&self.shared);
        if sh.suppress.get(&ticket.locator).is_some_and(|w| w.seq == ticket.seq) {
            sh.suppress.remove(&ticket.locator);
        }
    }

    #[cfg(test)]
    pub(crate) fn has_internal_write(&self, path: &Path) -> bool {
        let Ok(reg) = resolve_file_registration(&path.to_string_lossy()) else {
            return false;
        };
        let locator = FileLocator { dir: reg.parent.id, name: name_key(&reg.logical_name) };
        lock_shared(&self.shared).suppress.contains_key(&locator)
    }

    #[cfg(test)]
    fn set_wait_gate(&self, gate: Option<Arc<dyn Fn() + Send + Sync>>) {
        self.lock_inner().wait_gate = gate;
    }

    fn watch_impl(&self, path: &str, sink: Arc<dyn EventSink>) -> Result<(), String> {
        if self.stopped.load(Ordering::Acquire) {
            return Err("文件监听已停止".to_string());
        }
        // 路径解析在管理锁之外完成
        let reg = resolve_file_registration(path)?;
        let mut capture: Option<InitialCapture> = None;
        let (result, retired) = {
            let mut guard = self.lock_inner();
            let result = guard.watch_locked(path, &reg, &sink, &mut capture);
            guard.finish_watch_changes();
            (result, std::mem::take(&mut guard.retired))
        };
        retired.finish();
        result?;
        // 首次指纹读取（最多 10 MB）同样在锁外进行
        if let Some(cap) = capture {
            capture_initial_state(&self.shared, cap);
        }
        Ok(())
    }

    fn unwatch_impl(&self, path: &str) -> Result<(), String> {
        let (result, retired) = {
            let mut guard = self.lock_inner();
            let result = guard.unwatch_locked(path);
            guard.finish_watch_changes();
            (result, std::mem::take(&mut guard.retired))
        };
        retired.finish();
        result
    }

    fn sync_watched_dirs_inner(
        &self,
        root: Option<String>,
        dirs: Vec<String>,
        sink: Arc<dyn EventSink>,
    ) -> Result<WatchDirsResp, String> {
        if self.stopped.load(Ordering::Acquire) {
            return Err(WATCH_FAILED.to_string());
        }
        // 目录校验、逐级祖先检查与真实路径解析全部在管理锁之外完成
        let plan = plan_tree_sync(root.as_deref(), &dirs)?;
        let (result, retired) = {
            let mut guard = self.lock_inner();
            let result = guard.apply_tree_plan(plan, &sink);
            guard.finish_watch_changes();
            (result, std::mem::take(&mut guard.retired))
        };
        retired.finish();
        result
    }

    /// 幂等退出清理：换代并停止旧分发线程，销毁 watcher 并等线程退出；清空目录、登记、抑制表和待办。
    /// 释放管理锁之后才 drop(watcher) 与 join()；退出后才到达的命令不会再次启动线程。
    pub fn shutdown(&self) {
        self.stopped.store(true, Ordering::Release);
        let retired = {
            let mut guard = self.lock_inner();
            guard.shutdown = true;
            {
                let mut sh = lock_shared(&self.shared);
                sh.dirs.clear();
                sh.files.clear();
                clear_runtime_state(&mut sh);
            }
            guard.stop_handle();
            std::mem::take(&mut guard.retired)
        };
        retired.finish();
    }
}

struct InitialCapture {
    reg_id: u64,
    display: String,
    epoch: u64,
    fs_path: PathBuf,
}

/// 锁外读取首次指纹，回来只在登记号、显示路径、代号与读取路径都未变时写入基准。
fn capture_initial_state(shared: &Arc<Mutex<Shared>>, cap: InitialCapture) {
    let Ok(resp) = stat_file_fingerprint_sync(&cap.fs_path.to_string_lossy()) else {
        return;
    };
    let state = VerifiedState::from_resp(&resp);
    let mut sh = lock_shared(shared);
    if let Some(entry) = sh.files.get_mut(&cap.reg_id) {
        if entry.display == cap.display
            && entry.epoch == cap.epoch
            && entry.fs_path == cap.fs_path
            && entry.verified.is_none()
        {
            entry.verified = Some(state);
        }
    }
}

impl Inner {
    fn new(shared: Arc<Mutex<Shared>>, factory: WatcherFactory) -> Self {
        Self {
            shared,
            handle: None,
            factory,
            next_generation: 1,
            shutdown: false,
            watches: HashMap::new(),
            next_watch_reg: 0,
            retired: Retired::default(),
            dirty_watch_set: false,
            fsevents: cfg!(target_os = "macos"),
            sync_doc_rechecks: Vec::new(),
            tree_rechecks: Vec::new(),
            self_weak: Weak::new(),
            #[cfg(test)]
            last_thread_alive: None,
            wait_gate: None,
            #[cfg(all(test, windows))]
            before_watch: None,
        }
    }

    fn ensure_watcher_ready(&mut self, sink: &Arc<dyn EventSink>) -> Result<(), String> {
        if self.shutdown {
            return Err("文件监听已停止".to_string());
        }
        if self.handle.is_none() {
            let generation = self.next_generation;
            self.next_generation += 1;
            {
                let mut sh = lock_shared(&self.shared);
                sh.generation = generation;
                sh.exact_pending.clear();
                sh.dir_pending.clear();
                sh.missing_pending.clear();
                sh.tree_pending.clear();
            }
            let (tx, rx): (EventSender, Receiver<Message>) = sync_channel(CHANNEL_CAPACITY);
            let rescan = Arc::new(AtomicBool::new(false));
            let stop = Arc::new(AtomicBool::new(false));
            let watcher = (self.factory)(tx.clone(), rescan.clone())?;
            let shared = self.shared.clone();
            let inner_weak = self.self_weak.clone();
            let sink_thread = sink.clone();
            let rescan_thread = rescan.clone();
            let stop_thread = stop.clone();
            let alive = Arc::new(AtomicBool::new(false));
            let alive_thread = alive.clone();
            let gate = self.wait_gate.clone();
            let join = std::thread::Builder::new()
                .name("blue-file-watcher".to_string())
                .spawn(move || {
                    dispatcher_loop(
                        shared,
                        inner_weak,
                        rx,
                        rescan_thread,
                        stop_thread,
                        sink_thread,
                        generation,
                        alive_thread,
                        gate,
                    )
                })
                .map_err(|e| format!("初始化文件监听失败: {e}"))?;
            #[cfg(test)]
            {
                self.last_thread_alive = Some(alive.clone());
            }
            self.watches.clear();
            self.handle = Some(WatcherHandle {
                watcher: Some(watcher),
                tx,
                rescan,
                stop,
                join: Some(join),
                generation,
                alive,
            });
            return Ok(());
        }
        let needs_watcher = self.handle.as_ref().is_some_and(|h| h.watcher.is_none());
        if needs_watcher {
            let Inner { handle, factory, watches, .. } = self;
            let handle = handle.as_mut().expect("上面已检查 handle 存在");
            let watcher = factory(handle.tx.clone(), handle.rescan.clone())?;
            handle.watcher = Some(watcher);
            watches.clear();
        }
        Ok(())
    }

    /// 销毁 watcher、断开全部发送端并等待分发线程退出；保留目录表与抑制表（供重试）。
    /// 先换代并设停止标志，再发一条非阻塞停止消息；watcher 与线程句柄交给 retired，出锁后再销毁和等待。
    fn stop_handle(&mut self) {
        {
            let mut sh = lock_shared(&self.shared);
            // 标记旧代停止并清掉待办，防止旧线程继续处理。
            sh.generation = self.next_generation;
            self.next_generation += 1;
            sh.exact_pending.clear();
            sh.dir_pending.clear();
            sh.missing_pending.clear();
            sh.tree_pending.clear();
        }
        self.watches.clear();
        self.dirty_watch_set = false;
        self.sync_doc_rechecks.clear();
        self.tree_rechecks.clear();
        if let Some(handle) = self.handle.take() {
            handle.stop.store(true, Ordering::Release);
            // 队列满时本身就有可读消息，recv() 会立刻返回；这里只需非阻塞补一条显式停止消息
            let _ = handle.tx.try_send(Message::Stop);
            let WatcherHandle { watcher, tx, join, rescan: _, stop: _, generation: _, alive: _ } = handle;
            if let Some(w) = watcher {
                self.retired.watchers.push(w);
            }
            if let Some(j) = join {
                self.retired.joins.push(j);
            }
            drop(tx);
        }
    }

    fn rebuild_for_case(&self, path: &Path) -> bool {
        self.fsevents && !crate::common::ignores_case(&path.to_string_lossy())
    }

    /// 确保目录对应的底层监听已就位（调用方已持 inner 锁）。
    /// 同一路径换身份时先释放旧监听，敏感卷上改用替代实例。
    fn activate_dir(&mut self, id: &DirId, sink: &Arc<dyn EventSink>) -> Result<bool, String> {
        if self.shutdown {
            return Err("文件监听已停止".to_string());
        }
        let (exists, active, real_path) = {
            let sh = lock_shared(&self.shared);
            match sh.dirs.get(id) {
                Some(d) => (true, d.active, d.real_path.clone()),
                None => (false, true, PathBuf::new()),
            }
        };
        if !exists || active {
            return Ok(false);
        }
        self.ensure_watcher_ready(sink)?;
        let key = path_key(&real_path);
        if let Some(slot) = self.watches.get(&key).cloned() {
            if slot.owner == *id {
                // 槽位已经登记在本目录名下：只同步内存状态，绝不重复调用底层 watch
                let mut sh = lock_shared(&self.shared);
                if let Some(d) = sh.dirs.get_mut(id) {
                    if d.real_path == real_path {
                        d.active = true;
                        d.watch_path = real_path;
                        d.watch_reg = slot.reg;
                        d.generation += 1;
                    }
                }
                return Ok(false);
            }
            self.dirty_watch_set |= self.fsevents;
            if self.watches.len() > 1 && self.rebuild_for_case(&slot.path) {
                // 先在新实例上恢复其他目录，随后只给新身份登记一次当前路径。
                self.watches.remove(&key);
                self.rebuild_watcher();
            } else {
                if let Some(watcher) = self.handle.as_mut().and_then(|h| h.watcher.as_mut()) {
                    watcher.unwatch(&slot.path).map_err(|e| format!("监听目录失败: {e}"))?;
                }
                self.watches.remove(&key);
            }
            self.dirty_watch_set = true;
            let mut sh = lock_shared(&self.shared);
            // 注册成功前保留旧引用，失败后仍能按路径找回它们。
            if let Some(oe) = sh.dirs.get_mut(&slot.owner) {
                oe.active = false;
                oe.watch_reg = 0;
                if oe.has_tree() {
                    sh.tree_epoch = sh.tree_epoch.wrapping_add(1);
                }
            }
            sh.dir_pending.remove(&slot.owner);
            sh.tree_pending.remove(&slot.owner);
        }
        self.dirty_watch_set |= self.fsevents;
        #[cfg(all(test, windows))]
        if let Some(before_watch) = self.before_watch.take() {
            before_watch();
        }
        let watch_result = match self.handle.as_mut().and_then(|h| h.watcher.as_mut()) {
            Some(watcher) => watcher.watch(&real_path, RecursiveMode::NonRecursive),
            None => Err(notify::Error::generic("监听器未初始化")),
        };
        watch_result.map_err(|e| format!("监听目录失败: {e}"))?;
        self.next_watch_reg += 1;
        let reg = self.next_watch_reg;
        self.watches.insert(key.clone(), WatchSlot { path: real_path.clone(), owner: id.clone(), reg });
        self.dirty_watch_set = true;
        // 重试时旧槽位可能早已释放。按路径找出所有失活的旧登记，锁外再解析逻辑入口。
        let (entries, mut trees) = {
            let mut sh = lock_shared(&self.shared);
            let d = sh.dirs.get_mut(id).expect("待激活的目录已登记");
            d.active = true;
            d.watch_path = real_path;
            d.watch_reg = reg;
            d.generation += 1;
            let mut docs = HashSet::new();
            let mut trees = Vec::new();
            for old in sh.dirs.values().filter(|d| !d.active) {
                if path_key(&old.watch_path) != key && !old.aliases.iter().any(|p| path_key(p) == key) {
                    continue;
                }
                docs.extend(old.files.values().flatten().copied());
                docs.extend(old.file_aliases.iter().map(|a| a.reg_id));
                trees.extend(old.tree_refs.iter().map(|r| (old.id.clone(), r.clone())));
            }
            let entries = docs.into_iter().filter_map(|number| sh.files.get(&number))
                .map(|f| (f.reg_id, f.display.clone(), f.epoch)).collect::<Vec<_>>();
            (entries, trees)
        };
        trees.retain(|(_, r)| resolve_existing_dir(&r.logical).is_some_and(|dir| dir.id == *id));
        {
            let mut sh = lock_shared(&self.shared);
            let mut owners = Vec::new();
            for (owner, r) in trees {
                if let Some(old) = sh.dirs.get_mut(&owner) {
                    old.tree_refs.retain(|t| t != &r);
                    owners.push(owner);
                }
                let d = sh.dirs.get_mut(id).expect("新目录已激活");
                d.add_alias(&r.logical);
                if !d.tree_refs.iter().any(|t| t.display == r.display) {
                    d.tree_refs.push(r);
                }
            }
            // 旧目录均已失活，只需清理空登记，不会释放新监听。
            cleanup_empty_dirs(&mut sh, &owners);
            if sh.dirs[id].has_tree() {
                sh.tree_epoch = sh.tree_epoch.wrapping_add(1);
                if !self.tree_rechecks.contains(id) {
                    self.tree_rechecks.push(id.clone());
                }
            }
        }
        for (reg_id, display, epoch) in entries {
            let Ok(reg) = resolve_file_registration(&display) else { continue };
            if reg.parent.id == *id || reg.target.as_ref().is_some_and(|(d, _)| d.id == *id) {
                self.repair_registration(RepairRequest { reg_id, display, epoch, reg }, sink);
                if !self.sync_doc_rechecks.contains(id) {
                    self.sync_doc_rechecks.push(id.clone());
                }
            }
        }
        Ok(true)
    }

    fn activate_dirs(&mut self, ids: &[DirId], sink: &Arc<dyn EventSink>) -> Result<(), String> {
        for id in ids {
            self.activate_dir(id, sink)?;
        }
        Ok(())
    }

    /// 底层监听集合实际变化后的统一收尾：
    /// - macOS：FSEvents 流每次增删都会重启，补查所有存活的活动文档目录与活动树目录；
    /// - 其他平台：只补新增项（本次新激活且含文档的目录、本次新增树引用或新激活的树目录）。
    /// 然后向分发通道发送一条显式的非阻塞唤醒消息，唤醒可能阻塞在 recv() 的空闲分发线程。
    fn finish_watch_changes(&mut self) {
        let doc_rechecks = std::mem::take(&mut self.sync_doc_rechecks);
        let tree_rechecks = std::mem::take(&mut self.tree_rechecks);
        let dirty = self.dirty_watch_set;
        self.dirty_watch_set = false;
        if !dirty && doc_rechecks.is_empty() && tree_rechecks.is_empty() {
            return;
        }
        let Some(handle) = self.handle.as_ref() else { return };
        let now = Instant::now();
        if self.fsevents && dirty {
            schedule_global_recheck(&self.shared, handle.generation, now);
        } else if handle.watcher.is_some() {
            let mut sh = lock_shared(&self.shared);
            for id in &doc_rechecks {
                if sh.dirs.get(id).is_some_and(|d| d.active && d.has_docs()) {
                    sh.touch_dir_pending(id, now);
                }
            }
            for id in &tree_rechecks {
                if sh.dirs.get(id).is_some_and(|d| d.active && d.has_tree()) {
                    sh.touch_tree_pending(id, now);
                }
            }
        }
        let _ = handle.tx.try_send(Message::Wake);
    }

    fn watch_locked(
        &mut self,
        path: &str,
        reg: &FileRegistration,
        sink: &Arc<dyn EventSink>,
        capture: &mut Option<InitialCapture>,
    ) -> Result<(), String> {
        if self.shutdown {
            return Err("文件监听已停止".to_string());
        }
        let existing = { lock_shared(&self.shared).file_by_display(path).map(|f| f.reg_id) };
        if let Some(reg_id) = existing {
            return self.recheck_registered(reg_id, path, reg, sink, capture);
        }
        let (reg_id, needed) = {
            let mut sh = lock_shared(&self.shared);
            register_new_file_in(&mut sh, path, reg)
        };
        let result = self
            .ensure_watcher_ready(sink)
            .and_then(|_| self.activate_dirs(&needed, sink));
        if let Err(e) = result {
            // 注册失败：把这次新建的登记完整回滚，空目录与底层监听一并回收
            self.remove_registration(reg_id);
            return Err(e);
        }
        if let Some(f) = lock_shared(&self.shared).files.get(&reg_id) {
            if f.display == path && f.verified.is_none() {
                *capture = Some(InitialCapture {
                    reg_id,
                    display: f.display.clone(),
                    epoch: f.epoch,
                    fs_path: f.fs_path.clone(),
                });
            }
        }
        Ok(())
    }

    fn recheck_registered(
        &mut self,
        reg_id: u64,
        display: &str,
        reg: &FileRegistration,
        sink: &Arc<dyn EventSink>,
        capture: &mut Option<InitialCapture>,
    ) -> Result<(), String> {
        // 先核对登记号与显示路径；期间已注销或重开则按最新表状态补回
        let snapshot = {
            let sh = lock_shared(&self.shared);
            match sh.files.get(&reg_id) {
                Some(f) if f.display == display => {
                    Some((f.parent.clone(), name_key(&f.name), f.target.clone(), f.epoch))
                }
                _ => None,
            }
        };
        let Some((old_parent, old_name_key, old_target, old_epoch)) = snapshot else {
            let (new_id, needed) = {
                let mut sh = lock_shared(&self.shared);
                register_new_file_in(&mut sh, display, reg)
            };
            let result = self
                .ensure_watcher_ready(sink)
                .and_then(|_| self.activate_dirs(&needed, sink));
            if let Err(e) = result {
                self.remove_registration(new_id);
                return Err(e);
            }
            if let Some(f) = lock_shared(&self.shared).files.get(&new_id) {
                if f.display == display && f.verified.is_none() {
                    *capture = Some(InitialCapture {
                        reg_id: new_id,
                        display: f.display.clone(),
                        epoch: f.epoch,
                        fs_path: f.fs_path.clone(),
                    });
                }
            }
            return Ok(());
        };
        let new_name_key = name_key(&reg.logical_name);
        let new_target = reg.target.as_ref().map(|(d, n)| (d.id.clone(), name_key(n)));
        let same_identity =
            reg.parent.id == old_parent && new_name_key == old_name_key && new_target == old_target;
        if same_identity {
            // 身份未变：只刷新别名与磁盘拼写，必要时补激活之前失联的目录，正常情况下零系统注册调用。
            let needed = {
                let mut sh = lock_shared(&self.shared);
                if let Some(d) = sh.dirs.get_mut(&reg.parent.id) {
                    d.add_alias(&reg.parent.logical);
                    d.add_alias(&reg.parent.real);
                    if !d.files.get(&new_name_key).is_some_and(|v| v.contains(&reg_id)) {
                        add_dir_file(d, &new_name_key, reg_id);
                    }
                }
                let mut needed: Vec<DirId> = Vec::new();
                if sh.dirs.get(&reg.parent.id).is_some_and(|d| !d.active) {
                    needed.push(reg.parent.id.clone());
                }
                if let Some((target_dir, target_name)) = &reg.target {
                    let tid = target_dir.id.clone();
                    let tkey = name_key(target_name);
                    if let Some(d) = sh.dirs.get_mut(&tid) {
                        d.add_alias(&target_dir.logical);
                        d.add_alias(&target_dir.real);
                        if !d.file_aliases.iter().any(|a| a.reg_id == reg_id && a.name_key == tkey) {
                            d.file_aliases.push(FileAlias { name_key: tkey.clone(), reg_id });
                        }
                    }
                    if let Some(f) = sh.files.get_mut(&reg_id) {
                        if f.display == display {
                            if reg.disk_name.is_some() {
                                f.disk_name = reg.disk_name.clone();
                            }
                            f.target = Some((tid.clone(), tkey));
                        }
                    }
                    if sh.dirs.get(&tid).is_some_and(|d| !d.active) && !needed.contains(&tid) {
                        needed.push(tid);
                    }
                } else if let Some(f) = sh.files.get_mut(&reg_id) {
                    if f.display == display && reg.disk_name.is_some() {
                        f.disk_name = reg.disk_name.clone();
                    }
                }
                needed
            };
            if !needed.is_empty() {
                self.ensure_watcher_ready(sink)?;
                self.activate_dirs(&needed, sink)?;
            }
            if let Some(f) = lock_shared(&self.shared).files.get(&reg_id) {
                if f.display == display && f.epoch == old_epoch && f.verified.is_none() {
                    *capture = Some(InitialCapture {
                        reg_id,
                        display: f.display.clone(),
                        epoch: f.epoch,
                        fs_path: f.fs_path.clone(),
                    });
                }
            }
            return Ok(());
        }
        // 父目录身份、逻辑文件名或链接目标变化：只迁移这一个入口，先加新目录引用再退旧目录引用
        self.migrate_registration(reg_id, display, Some(old_epoch), reg, false, sink, capture)
    }

    /// 把一个逻辑入口迁到新的父目录 / 链接目标。登记号保持不变，读取代号递增，
    /// 旧的排队项与在途读盘随之作废；其他指向同一物理目录的入口完全不受影响。
    fn migrate_registration(
        &mut self,
        reg_id: u64,
        display: &str,
        expected_epoch: Option<u64>,
        reg: &FileRegistration,
        keep_verified: bool,
        sink: &Arc<dyn EventSink>,
        capture: &mut Option<InitialCapture>,
    ) -> Result<(), String> {
        // 1. 先定位新位置需要的物理目录，并激活尚未监听的目录（先加新目录引用）
        let needed = {
            let mut sh = lock_shared(&self.shared);
            let pid = ensure_dir_for(&mut sh, &reg.parent);
            let mut needed: Vec<DirId> = Vec::new();
            if sh.dirs.get(&pid).is_some_and(|d| !d.active) {
                needed.push(pid);
            }
            if let Some((target_dir, _)) = &reg.target {
                let tid = ensure_dir_for(&mut sh, target_dir);
                if sh.dirs.get(&tid).is_some_and(|d| !d.active) && !needed.contains(&tid) {
                    needed.push(tid);
                }
            }
            needed
        };
        if !needed.is_empty() {
            let result = self
                .ensure_watcher_ready(sink)
                .and_then(|_| self.activate_dirs(&needed, sink));
            if let Err(e) = result {
                // 新目录没能挂上监听：回收本次新建的空目录，原登记保持不动
                let removed = {
                    let mut sh = lock_shared(&self.shared);
                    cleanup_empty_dirs(&mut sh, &needed)
                };
                self.reconcile_after_table_change(&removed);
                return Err(e);
            }
        }
        let missing_now = matches!(reg.abs_path.try_exists(), Ok(false));
        // 2. 在共享表锁内先加新位置引用，再退旧位置引用
        let (removed, epoch_after, recheck_missing) = {
            let mut sh = lock_shared(&self.shared);
            let Some(old) = sh.files.get(&reg_id) else {
                return Ok(());
            };
            if old.display != display {
                return Ok(());
            }
            if let Some(expected) = expected_epoch {
                if old.epoch != expected {
                    return Ok(());
                }
            }
            let old_parent = old.parent.clone();
            let old_name_key = name_key(&old.name);
            let old_target = old.target.clone();
            let old_verified = old.verified.clone();
            let recheck_missing = old_verified.as_ref().is_some_and(|v| v.exists)
                && (missing_now || sh.missing_pending.contains_key(&reg_id));
            let old_locator = FileLocator { dir: old_parent.clone(), name: old_name_key.clone() };
            let new_name_key = name_key(&reg.logical_name);
            let parent_id = ensure_dir_for(&mut sh, &reg.parent);
            let new_target = reg
                .target
                .as_ref()
                .map(|(td, tn)| (ensure_dir_for(&mut sh, td), name_key(tn)));
            let epoch_after = {
                let Some(entry) = sh.files.get_mut(&reg_id) else {
                    return Ok(());
                };
                entry.epoch += 1;
                entry.fs_path = reg.abs_path.clone();
                entry.logical_parent = reg.logical_parent.clone();
                entry.disk_name = reg.disk_name.clone();
                entry.parent = parent_id.clone();
                entry.target = new_target.clone();
                entry.name = reg.logical_name.clone();
                entry.verified = if keep_verified || recheck_missing { old_verified } else { None };
                entry.epoch
            };
            if let Some(pdir) = sh.dirs.get_mut(&parent_id) {
                add_dir_file(pdir, &new_name_key, reg_id);
            }
            if let Some((tid, tname)) = &new_target {
                if let Some(tdir) = sh.dirs.get_mut(tid) {
                    if !tdir.file_aliases.iter().any(|a| a.reg_id == reg_id && a.name_key == *tname) {
                        tdir.file_aliases.push(FileAlias { name_key: tname.clone(), reg_id });
                    }
                }
            }
            // 退掉旧位置的索引（新旧位置相同则跳过，避免删掉刚加上的引用）
            if old_parent != parent_id {
                if let Some(pdir) = sh.dirs.get_mut(&old_parent) {
                    remove_dir_file(pdir, &old_name_key, reg_id);
                }
            } else if old_name_key != new_name_key {
                if let Some(pdir) = sh.dirs.get_mut(&old_parent) {
                    remove_dir_file(pdir, &old_name_key, reg_id);
                }
            }
            if old_target != new_target {
                if let Some((tid, old_name)) = &old_target {
                    if let Some(tdir) = sh.dirs.get_mut(tid) {
                        tdir.file_aliases.retain(|a| a.reg_id != reg_id || a.name_key != *old_name);
                    }
                }
            }
            sh.exact_pending.remove(&reg_id);
            sh.missing_pending.remove(&reg_id);
            if recheck_missing {
                // 旧代号的复查已取消。按新路径再等一次，恢复原内容时不发删除通知。
                sh.missing_pending.insert(reg_id, MissingPending {
                    display: display.to_owned(),
                    at: Instant::now() + Duration::from_millis(MISSING_RECHECK_MS),
                    exact: false,
                });
            }
            let moved_locator = sh.files.get(&reg_id).is_some_and(|f| f.locator() != old_locator);
            if moved_locator
                && !sh.files.values().any(|f| f.parent == old_locator.dir && name_key(&f.name) == old_locator.name)
            {
                sh.suppress.remove(&old_locator);
            }
            let mut candidates = vec![old_parent];
            if let Some((tid, _)) = &old_target {
                if !candidates.contains(tid) {
                    candidates.push(tid.clone());
                }
            }
            let removed = cleanup_empty_dirs(&mut sh, &candidates);
            if sh.dirs.is_empty() {
                clear_runtime_state(&mut sh);
            }
            (removed, epoch_after, recheck_missing)
        };
        if recheck_missing {
            if let Some(h) = &self.handle {
                let _ = h.tx.try_send(Message::Wake);
            }
        }
        // 3. 旧目录若已空，按登记号释放对应底层监听
        self.reconcile_after_table_change(&removed);
        if !keep_verified {
            if let Some(f) = lock_shared(&self.shared).files.get(&reg_id) {
                if f.display == display && f.epoch == epoch_after && f.verified.is_none() {
                    *capture = Some(InitialCapture {
                        reg_id,
                        display: f.display.clone(),
                        epoch: f.epoch,
                        fs_path: f.fs_path.clone(),
                    });
                }
            }
        }
        Ok(())
    }

    /// 事件复核触发的修复入口：再次核对登记号、显示路径与读取代号后只迁移对应入口
    fn repair_registration(&mut self, req: RepairRequest, sink: &Arc<dyn EventSink>) {
        if self.shutdown {
            return;
        }
        let current = {
            let sh = lock_shared(&self.shared);
            sh.files
                .get(&req.reg_id)
                .is_some_and(|f| f.display == req.display && f.epoch == req.epoch)
        };
        if !current {
            return;
        }
        let mut capture: Option<InitialCapture> = None;
        let _ = self.migrate_registration(
            req.reg_id,
            &req.display,
            Some(req.epoch),
            &req.reg,
            true,
            sink,
            &mut capture,
        );
    }

    fn remove_registration(&mut self, reg_id: u64) {
        let removed = {
            let mut sh = lock_shared(&self.shared);
            let Some(entry) = sh.files.get(&reg_id) else {
                return;
            };
            let parent = entry.parent.clone();
            let target = entry.target.clone();
            detach_file(&mut sh, reg_id);
            let mut candidates = vec![parent];
            if let Some((tid, _)) = target {
                if !candidates.contains(&tid) {
                    candidates.push(tid);
                }
            }
            let removed = cleanup_empty_dirs(&mut sh, &candidates);
            if sh.dirs.is_empty() {
                clear_runtime_state(&mut sh);
            }
            removed
        };
        self.reconcile_after_table_change(&removed);
    }

    fn unwatch_locked(&mut self, path: &str) -> Result<(), String> {
        let reg_id = { lock_shared(&self.shared).file_by_display(path).map(|f| f.reg_id) };
        if let Some(reg_id) = reg_id {
            self.remove_registration(reg_id);
        }
        Ok(())
    }

    /// 按最终剩余槽位新建替代 watcher 并交换，再销毁旧实例；返回时旧实例已进入 retired。
    fn rebuild_watcher(&mut self) {
        self.dirty_watch_set = true;
        let Inner { handle, factory, watches, next_watch_reg, shared, retired, .. } = self;
        let Some(handle) = handle.as_mut() else {
            watches.clear();
            return;
        };
        if let Some(old) = handle.watcher.take() {
            retired.watchers.push(old);
        }
        let slots: Vec<WatchSlot> = watches.drain().map(|(_, s)| s).collect();
        let mut created = factory(handle.tx.clone(), handle.rescan.clone()).ok();
        let mut failed_owners: Vec<DirId> = Vec::new();
        let mut fresh: HashMap<PathKey, WatchSlot> = HashMap::new();
        let mut success: Vec<(DirId, u64)> = Vec::new();
        match created.as_mut() {
            Some(watcher) => {
                for slot in slots {
                    if watcher.watch(&slot.path, RecursiveMode::NonRecursive).is_ok() {
                        *next_watch_reg += 1;
                        let reg = *next_watch_reg;
                        success.push((slot.owner.clone(), reg));
                        fresh.insert(
                            path_key(&slot.path),
                            WatchSlot { path: slot.path, owner: slot.owner, reg },
                        );
                    } else {
                        failed_owners.push(slot.owner);
                    }
                }
            }
            None => {
                // 替代实例完全不能创建：也要释放旧实例，未撤销的条目等下次重试。
                failed_owners.extend(slots.into_iter().map(|s| s.owner));
            }
        }
        handle.watcher = created;
        *watches = fresh;
        let mut sh = lock_shared(shared);
        let mut failed_ids: Vec<DirId> = Vec::new();
        for entry in sh.dirs.values_mut() {
            if !entry.active {
                continue;
            }
            if failed_owners.contains(&entry.id) {
                entry.active = false;
                entry.watch_reg = 0;
                failed_ids.push(entry.id.clone());
            } else if let Some((_, reg)) = success.iter().find(|(owner, _)| owner == &entry.id) {
                // 替代实例上的底层注册编号变了，同步更新到目录条目
                entry.watch_reg = *reg;
                entry.generation += 1;
            } else {
                entry.active = false;
                entry.watch_reg = 0;
                failed_ids.push(entry.id.clone());
            }
        }
        let mut tree_changed = false;
        for id in failed_ids {
            sh.dir_pending.remove(&id);
            sh.tree_pending.remove(&id);
            if sh.dirs.get(&id).is_some_and(|d| d.has_tree()) {
                tree_changed = true;
            }
        }
        if tree_changed {
            sh.tree_epoch = sh.tree_epoch.wrapping_add(1);
        }
    }

    fn reconcile_after_table_change(&mut self, removed: &[RemovedDir]) {
        let has_entries = !lock_shared(&self.shared).dirs.is_empty();
        if !has_entries {
            {
                let mut sh = lock_shared(&self.shared);
                clear_runtime_state(&mut sh);
            }
            self.stop_handle();
            return;
        }
        let mut need_rebuild = false;
        let mut released = false;
        for rem in removed.iter().filter(|r| r.was_active) {
            // 只释放由这个目录身份占用的槽位；路径已被新目录接管时，迟到的旧释放按登记号失效
            let owned = self
                .watches
                .get(&rem.watch_key)
                .is_some_and(|s| s.owner == rem.id && s.reg == rem.watch_reg);
            if !owned {
                continue;
            }
            let Some(slot) = self.watches.remove(&rem.watch_key) else {
                continue;
            };
            // macOS 上库按不区分大小写移除路径，大小写敏感或属性未知的卷改为新建替代实例。
            if self.rebuild_for_case(&slot.path) {
                need_rebuild = true;
                continue;
            }
            let unwatched = match self.handle.as_mut().and_then(|h| h.watcher.as_mut()) {
                Some(watcher) => watcher.unwatch(&slot.path).is_ok(),
                None => true,
            };
            if unwatched {
                released = true;
            } else {
                need_rebuild = true;
            }
        }
        if need_rebuild {
            if self.watches.is_empty() {
                self.stop_handle();
            } else {
                self.rebuild_watcher();
            }
            return;
        }
        if !released {
            return;
        }
        self.dirty_watch_set = true;
        if self.watches.is_empty() {
            // 没有活跃目录但有未激活的逻辑引用：销毁 watcher，等聚焦或下一次同步重试。
            self.stop_handle();
        }
    }

    fn release_all_tree_refs(&mut self) {
        let mut removed: Vec<RemovedDir> = Vec::new();
        {
            let mut sh = lock_shared(&self.shared);
            let ids: Vec<DirId> = sh.dirs.keys().cloned().collect();
            let mut tree_changed = false;
            for id in ids {
                let mut lost_refs = false;
                let mut became_empty = false;
                if let Some(entry) = sh.dirs.get_mut(&id) {
                    if entry.tree_refs.is_empty() {
                        continue;
                    }
                    entry.tree_refs.clear();
                    lost_refs = true;
                    became_empty = entry.is_empty();
                }
                if !lost_refs {
                    continue;
                }
                tree_changed = true;
                sh.tree_pending.remove(&id);
                if became_empty {
                    if let Some(entry) = sh.dirs.remove(&id) {
                        sh.dir_pending.remove(&id);
                        removed.push(RemovedDir {
                            id: id.clone(),
                            watch_key: path_key(&entry.real_path),
                            was_active: entry.active,
                            watch_reg: entry.watch_reg,
                        });
                    }
                }
            }
            if sh.root_display.take().is_some() {
                tree_changed = true;
            }
            if sh.dirs.is_empty() {
                clear_runtime_state(&mut sh);
            } else if tree_changed {
                sh.tree_epoch = sh.tree_epoch.wrapping_add(1);
            }
        }
        self.reconcile_after_table_change(&removed);
    }

    fn apply_tree_plan(&mut self, plan: TreePlan, sink: &Arc<dyn EventSink>) -> Result<WatchDirsResp, String> {
        if self.shutdown {
            return Err(WATCH_FAILED.to_string());
        }
        let (root_display, root_id, accepted, failed) = match plan {
            TreePlan::Release(resp) => {
                self.release_all_tree_refs();
                return Ok(resp);
            }
            TreePlan::Target { root_display, root_id, accepted, failed } => {
                (root_display, root_id, accepted, failed)
            }
        };
        let root_was_subscribed = {
            let sh = lock_shared(&self.shared);
            sh.dirs.get(&root_id).is_some_and(|d| d.has_tree())
        };
        // 按物理目录汇总目标树引用，保持排列顺序。
        let mut target: Vec<(DirId, PathBuf, Vec<TreeRef>)> = Vec::new();
        for cand in &accepted {
            match target.iter_mut().find(|(id, _, _)| id == &cand.id) {
                Some((_, _, refs)) => {
                    if !refs.iter().any(|r| r.display == cand.display) {
                        refs.push(TreeRef { display: cand.display.clone(), logical: cand.logical.clone() });
                    }
                }
                None => target.push((
                    cand.id.clone(),
                    cand.real.clone(),
                    vec![TreeRef { display: cand.display.clone(), logical: cand.logical.clone() }],
                )),
            }
        }
        // 第一阶段：先退掉不再需要的纯树旧项，释放旧目录句柄。
        let mut removed: Vec<RemovedDir> = Vec::new();
        {
            let mut sh = lock_shared(&self.shared);
            let ids: Vec<DirId> = sh.dirs.keys().cloned().collect();
            let mut tree_changed = false;
            for id in ids {
                let keep: Vec<TreeRef> = target
                    .iter()
                    .find(|(tid, _, _)| tid == &id)
                    .map(|(_, _, refs)| refs.clone())
                    .unwrap_or_default();
                let mut lost_all_tree = false;
                let mut became_empty = false;
                if let Some(entry) = sh.dirs.get_mut(&id) {
                    if !entry.tree_refs.is_empty() {
                        let before = entry.tree_refs.len();
                        entry.tree_refs.retain(|r| keep.iter().any(|k| k.display == r.display));
                        if entry.tree_refs.len() != before {
                            tree_changed = true;
                            lost_all_tree = entry.tree_refs.is_empty();
                            became_empty = entry.is_empty();
                        }
                    }
                }
                if lost_all_tree {
                    sh.tree_pending.remove(&id);
                }
                if became_empty {
                    if let Some(entry) = sh.dirs.remove(&id) {
                        sh.dir_pending.remove(&id);
                        removed.push(RemovedDir {
                            id: id.clone(),
                            watch_key: path_key(&entry.real_path),
                            was_active: entry.active,
                            watch_reg: entry.watch_reg,
                        });
                    }
                }
            }
            if sh.dirs.is_empty() {
                clear_runtime_state(&mut sh);
            } else if tree_changed {
                sh.tree_epoch = sh.tree_epoch.wrapping_add(1);
            }
        }
        if !removed.is_empty() {
            self.reconcile_after_table_change(&removed);
        }
        // 第二阶段：保住交集后加上新树引用。
        let mut need_activation: Vec<DirId> = Vec::new();
        let mut refs_added: Vec<DirId> = Vec::new();
        {
            let mut sh = lock_shared(&self.shared);
            let mut root_changed = false;
            if sh.root_display.as_deref() != Some(root_display.as_str()) {
                sh.root_display = Some(root_display.clone());
                root_changed = true;
            }
            let mut tree_changed = false;
            for (id, real, refs) in &target {
                if !sh.dirs.contains_key(id) {
                    sh.dirs.insert(id.clone(), DirEntry::new(id.clone(), real));
                }
                let entry = sh.dirs.get_mut(id).expect("目录条目刚确保存在");
                entry.add_alias(real);
                let mut added_here = false;
                for r in refs {
                    entry.add_alias(&r.logical);
                    if !entry.tree_refs.iter().any(|t| t.display == r.display) {
                        entry.tree_refs.push(r.clone());
                        entry.generation += 1;
                        added_here = true;
                    }
                }
                if added_here {
                    tree_changed = true;
                    refs_added.push(id.clone());
                }
                if !entry.active && !need_activation.contains(id) {
                    need_activation.push(id.clone());
                }
            }
            if root_changed || tree_changed {
                sh.tree_epoch = sh.tree_epoch.wrapping_add(1);
            }
        }
        let mut activation_unavailable = false;
        if !need_activation.is_empty() && self.handle.as_ref().is_none_or(|h| h.watcher.is_none()) {
            let had_handle = self.handle.is_some();
            match self.ensure_watcher_ready(sink) {
                Ok(()) => {}
                Err(_) if had_handle => {
                    // 替代实例创建失败：旧实例已释放，未撤销的逻辑引用保留为待重试并登记失败。
                    activation_unavailable = true;
                }
                Err(_) => return Err(WATCH_FAILED.to_string()),
            }
        }
        let mut watch_failed: Vec<DirId> = Vec::new();
        let mut activated: Vec<DirId> = Vec::new();
        if activation_unavailable {
            watch_failed.extend(need_activation.iter().cloned());
        } else {
            for id in &need_activation {
                if self.shutdown {
                    return Err(WATCH_FAILED.to_string());
                }
                match self.activate_dir(id, sink) {
                    Ok(true) => activated.push(id.clone()),
                    Ok(false) => {}
                    Err(_) => watch_failed.push(id.clone()),
                }
            }
        }
        for id in &watch_failed {
            let mut sh = lock_shared(&self.shared);
            sh.dir_pending.remove(id);
            sh.tree_pending.remove(id);
        }
        // 记录需要补查的新增项（是否真的安排由 finish_watch_changes 按平台决定）
        let (doc_rechecks, tree_rechecks) = {
            let sh = lock_shared(&self.shared);
            let mut recheck_ids: Vec<DirId> = refs_added;
            for id in activated {
                if !recheck_ids.contains(&id) {
                    recheck_ids.push(id);
                }
            }
            let mut docs: Vec<DirId> = Vec::new();
            let mut trees: Vec<DirId> = Vec::new();
            for id in recheck_ids {
                let flags = sh
                    .dirs
                    .get(&id)
                    .map(|d| (d.active && d.has_docs(), d.active && d.has_tree()))
                    .unwrap_or((false, false));
                if flags.0 {
                    docs.push(id.clone());
                }
                if flags.1 {
                    trees.push(id);
                }
            }
            (docs, trees)
        };
        for id in doc_rechecks {
            if !self.sync_doc_rechecks.contains(&id) {
                self.sync_doc_rechecks.push(id);
            }
        }
        for id in tree_rechecks {
            if !self.tree_rechecks.contains(&id) {
                self.tree_rechecks.push(id);
            }
        }
        let root_active_now = {
            let sh = lock_shared(&self.shared);
            sh.dirs.get(&root_id).is_some_and(|d| d.active)
        };
        if !root_active_now && !root_was_subscribed {
            // 根目录新订阅就注册失败：释放本次树引用，返回根失败，等下一次聚焦或同步重试。
            self.release_all_tree_refs();
            return Ok(WatchDirsResp {
                watched: Vec::new(),
                failed: vec![root_display],
            });
        }
        let mut watched = Vec::new();
        let mut failed_final = failed;
        let any_active = {
            let sh = lock_shared(&self.shared);
            for cand in &accepted {
                let active = sh.dirs.get(&cand.id).is_some_and(|d| d.active) && !watch_failed.contains(&cand.id);
                if active {
                    watched.push(cand.display.clone());
                } else if !failed_final.contains(&cand.display) {
                    failed_final.push(cand.display.clone());
                }
            }
            sh.dirs.values().any(|d| d.active)
        };
        if !any_active {
            // 首次注册全部失败且没有任何活跃目录：立刻回收 watcher，逻辑引用留待重试。
            self.stop_handle();
        }
        Ok(WatchDirsResp { watched, failed: failed_final })
    }
}

fn ensure_dir_for(sh: &mut Shared, dir: &ResolvedDir) -> DirId {
    let id = dir.id.clone();
    let entry = sh
        .dirs
        .entry(id.clone())
        .or_insert_with(|| DirEntry::new(id.clone(), &dir.real));
    entry.add_alias(&dir.logical);
    entry.add_alias(&dir.real);
    id
}

fn clear_runtime_state(sh: &mut Shared) {
    sh.suppress.clear();
    sh.exact_pending.clear();
    sh.dir_pending.clear();
    sh.missing_pending.clear();
    sh.tree_pending.clear();
    sh.root_display = None;
    // 换新树代号，让在途的旧树事件在发送前失效
    sh.tree_epoch = sh.tree_epoch.wrapping_add(1);
}

fn cleanup_empty_dirs(sh: &mut Shared, ids: &[DirId]) -> Vec<RemovedDir> {
    let mut removed = Vec::new();
    for id in ids {
        let empty = sh.dirs.get(id).is_some_and(|d| d.is_empty());
        if !empty {
            continue;
        }
        if let Some(entry) = sh.dirs.remove(id) {
            sh.dir_pending.remove(id);
            sh.tree_pending.remove(id);
            removed.push(RemovedDir {
                id: id.clone(),
                watch_key: path_key(&entry.real_path),
                was_active: entry.active,
                watch_reg: entry.watch_reg,
            });
        }
    }
    removed
}

/// 把逻辑入口挂进内存表的新位置索引（files 表 + 父目录名索引 + 目标目录别名）
fn attach_file(sh: &mut Shared, entry: FileEntry) {
    let reg_id = entry.reg_id;
    let parent = entry.parent.clone();
    let name_k = name_key(&entry.name);
    let target = entry.target.clone();
    sh.files.insert(reg_id, entry);
    if let Some(pdir) = sh.dirs.get_mut(&parent) {
        add_dir_file(pdir, &name_k, reg_id);
    }
    if let Some((tid, tname)) = target {
        if let Some(tdir) = sh.dirs.get_mut(&tid) {
            if !tdir.file_aliases.iter().any(|a| a.reg_id == reg_id && a.name_key == tname) {
                tdir.file_aliases.push(FileAlias { name_key: tname, reg_id });
            }
        }
    }
}

/// 从内存表摘掉逻辑入口及其索引、待办与无人使用的抑制标记，返回被摘下的登记
fn detach_file(sh: &mut Shared, reg_id: u64) -> Option<FileEntry> {
    let entry = sh.files.remove(&reg_id)?;
    let name_k = name_key(&entry.name);
    if let Some(pdir) = sh.dirs.get_mut(&entry.parent) {
        remove_dir_file(pdir, &name_k, reg_id);
    }
    if let Some((tid, _)) = &entry.target {
        if let Some(tdir) = sh.dirs.get_mut(tid) {
            tdir.file_aliases.retain(|a| a.reg_id != reg_id);
        }
    }
    sh.exact_pending.remove(&reg_id);
    sh.missing_pending.remove(&reg_id);
    let locator = FileLocator { dir: entry.parent.clone(), name: name_k };
    if !sh.files.values().any(|f| f.parent == locator.dir && name_key(&f.name) == locator.name) {
        sh.suppress.remove(&locator);
    }
    Some(entry)
}

/// 新建一条逻辑文件登记（只动内存表与空目录条目，不改底层监听）
fn register_new_file_in(sh: &mut Shared, display: &str, reg: &FileRegistration) -> (u64, Vec<DirId>) {
    let parent_id = ensure_dir_for(sh, &reg.parent);
    let mut needed: Vec<DirId> = Vec::new();
    if sh.dirs.get(&parent_id).is_some_and(|d| !d.active) {
        needed.push(parent_id.clone());
    }
    let target = reg.target.as_ref().map(|(td, tn)| {
        let tid = ensure_dir_for(sh, td);
        if sh.dirs.get(&tid).is_some_and(|d| !d.active) && !needed.contains(&tid) {
            needed.push(tid.clone());
        }
        (tid, name_key(tn))
    });
    let reg_id = sh.next_reg_id + 1;
    sh.next_reg_id = reg_id;
    let entry = FileEntry {
        reg_id,
        display: display.to_string(),
        name: reg.logical_name.clone(),
        fs_path: reg.abs_path.clone(),
        logical_parent: reg.logical_parent.clone(),
        disk_name: reg.disk_name.clone(),
        parent: parent_id,
        target,
        verified: None,
        epoch: 1,
    };
    attach_file(sh, entry);
    (reg_id, needed)
}

// ---------- 目录同步输入校验与目录树名称过滤 ----------

fn validate_watch_target(
    root: Option<&str>,
    dirs: &[String],
) -> Result<Option<(String, Vec<String>)>, String> {
    let root = root.filter(|r| !r.is_empty());
    let Some(root_str) = root else {
        if dirs.is_empty() {
            return Ok(None);
        }
        return Err(INVALID_TREE_PATH.to_string());
    };
    if root_str.contains('\0') || dirs.iter().any(|d| d.contains('\0')) {
        return Err(INVALID_TREE_PATH.to_string());
    }
    let root_path = Path::new(root_str);
    if !root_path.is_absolute() || has_parent_component(root_path) {
        return Err(INVALID_TREE_PATH.to_string());
    }
    let root_comps = components_of(root_path);
    let mut has_root_item = false;
    let mut unique: Vec<String> = Vec::new();
    for raw in dirs {
        if raw.is_empty() {
            return Err(INVALID_TREE_PATH.to_string());
        }
        let p = Path::new(raw);
        if !p.is_absolute() || has_parent_component(p) {
            return Err(INVALID_TREE_PATH.to_string());
        }
        let comps = components_of(p);
        if !components_start_with(&comps, &root_comps) {
            return Err(INVALID_TREE_PATH.to_string());
        }
        if comps.len() == root_comps.len()
            && comps.iter().zip(root_comps.iter()).all(|(a, b)| same_component(a, b))
        {
            has_root_item = true;
        }
        if !unique.iter().any(|u| u == raw) {
            unique.push(raw.to_string());
        }
    }
    if !has_root_item {
        return Err(INVALID_TREE_PATH.to_string());
    }
    Ok(Some((root_str.to_string(), unique)))
}

fn own_name_segments(path: &Path) -> Vec<String> {
    match path.components().last() {
        Some(Component::Normal(name)) => vec![name.to_string_lossy().into_owned()],
        _ => Vec::new(),
    }
}

fn root_name_excluded(logical: &Path, real: &Path) -> bool {
    own_name_segments(logical)
        .iter()
        .chain(own_name_segments(real).iter())
        .any(|name| is_excluded_tree_segment(name))
}

struct TreeCandidate {
    display: String,
    logical: PathBuf,
    real: PathBuf,
    id: DirId,
}

enum TreePlan {
    Release(WatchDirsResp),
    Target {
        root_display: String,
        root_id: DirId,
        accepted: Vec<TreeCandidate>,
        failed: Vec<String>,
    },
}

/// 在管理锁之外完成目录同步的校验、逐级祖先检查、链接排除与真实路径解析
fn plan_tree_sync(root: Option<&str>, dirs: &[String]) -> Result<TreePlan, String> {
    let Some((root_display, valid_dirs)) = validate_watch_target(root, dirs)? else {
        return Ok(TreePlan::Release(WatchDirsResp { watched: Vec::new(), failed: Vec::new() }));
    };
    let root_path = Path::new(&root_display);
    let Some(root_dir) = resolve_existing_dir(root_path) else {
        // 根暂不可用：释放旧工作区的树引用，返回根失败。
        return Ok(TreePlan::Release(WatchDirsResp { watched: Vec::new(), failed: vec![root_display] }));
    };
    if root_name_excluded(&root_dir.logical, &root_dir.real) {
        return Ok(TreePlan::Release(WatchDirsResp { watched: Vec::new(), failed: Vec::new() }));
    }
    let root_comps = components_of(&root_dir.logical);
    let real_root_comps = components_of(&root_dir.real);
    let mut items: Vec<(usize, String, PathBuf)> = Vec::new();
    for raw in &valid_dirs {
        let p = PathBuf::from(raw);
        let depth = components_of(&p).len().saturating_sub(root_comps.len());
        items.push((depth, raw.clone(), p));
    }
    // 深度优先，同层按原始路径 UTF-8 字节序稳定排列，根第一。
    items.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.as_bytes().cmp(b.1.as_bytes())));
    let mut accepted: Vec<TreeCandidate> = Vec::new();
    let mut seen_display: HashSet<String> = HashSet::new();
    let mut seen_physical: HashSet<DirId> = HashSet::new();
    // 已通过校验的目录（按规范化路径键）：子目录的每一级祖先都必须在这里，且中间没有链接/联接
    let mut accepted_ancestors: HashSet<PathKey> = HashSet::new();
    accepted_ancestors.insert(path_key(Path::new(root_display.trim_end_matches(['/', '\\']))));
    accepted_ancestors.insert(path_key(&root_dir.logical));
    let mut physical_count = 0usize;
    let mut failed: Vec<String> = Vec::new();
    for (depth, raw, p) in items {
        if depth > MAX_TREE_DEPTH {
            // 更深目录由前端在展开或窗口回到前台时补查，不算失败。
            continue;
        }
        if !seen_display.insert(raw.clone()) {
            continue;
        }
        let p_key = path_key(&p);
        let cand = if depth == 0 {
            TreeCandidate {
                display: raw,
                logical: root_dir.logical.clone(),
                real: root_dir.real.clone(),
                id: root_dir.id.clone(),
            }
        } else {
            let logical_rel = relative_segments(&p, &root_comps);
            if logical_rel.iter().any(|seg| is_excluded_tree_segment(&seg.to_string_lossy())) {
                continue;
            }
            // 逐级验证：直接父目录必须在本次提交集合内且已经通过校验（不是缺父项分支）
            let parent_ok = p.parent().is_some_and(|parent| accepted_ancestors.contains(&path_key(parent)));
            if !parent_ok {
                continue;
            }
            let meta = match fs::symlink_metadata(&p) {
                Ok(meta) => meta,
                Err(_) => {
                    failed.push(raw);
                    continue;
                }
            };
            // 选中的根可以是目录别名，根以下不跟随链接、联接点进入别的目录。
            if is_link_meta(&meta) {
                continue;
            }
            if !meta.is_dir() {
                failed.push(raw);
                continue;
            }
            let real = match fs::canonicalize(&p) {
                Ok(real) => real,
                Err(_) => {
                    failed.push(raw);
                    continue;
                }
            };
            let real_comps = components_of(&real);
            if !components_start_with(&real_comps, &real_root_comps) {
                // 解析后越出根目录：明确排除，不列失败。
                continue;
            }
            let real_rel = relative_segments(&real, &real_root_comps);
            // 真实目录相对根真实目录的深度也不能超过实时监听上限
            if real_rel.len() > MAX_TREE_DEPTH {
                continue;
            }
            if real_rel.iter().any(|seg| is_excluded_tree_segment(&seg.to_string_lossy())) {
                continue;
            }
            let Ok(meta_follow) = fs::metadata(&p) else {
                failed.push(raw);
                continue;
            };
            let id = dir_id_of(&meta_follow, &real);
            TreeCandidate { display: raw, logical: p, real, id }
        };
        if seen_physical.contains(&cand.id) {
            // 同一物理目录的不同写法只占一个名额，显示路径仍生效。
            accepted.push(cand);
            accepted_ancestors.insert(p_key);
        } else if physical_count < MAX_TREE_DIRS {
            physical_count += 1;
            seen_physical.insert(cand.id.clone());
            accepted.push(cand);
            accepted_ancestors.insert(p_key);
        }
        // 排名超过 32 个物理目录：不列 failed，直接略过，其后代也不再纳入
    }
    Ok(TreePlan::Target { root_display, root_id: root_dir.id, accepted, failed })
}

// ---------- Tauri 命令 ----------

#[tauri::command]
pub async fn watch_file(app: tauri::AppHandle, path: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        use tauri::Manager;
        let sink: Arc<dyn EventSink> = Arc::new(TauriSink { app: app.clone() });
        let state = app.state::<FileWatcherState>();
        state.watch_impl(&path, sink)
    })
    .await
    .map_err(|_| "文件监听已停止".to_string())?
}

#[tauri::command]
pub async fn unwatch_file(app: tauri::AppHandle, path: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        use tauri::Manager;
        app.state::<FileWatcherState>().unwatch_impl(&path)
    })
    .await
    .map_err(|_| "文件监听已停止".to_string())?
}

#[tauri::command]
pub async fn sync_watched_dirs(
    app: tauri::AppHandle,
    root: Option<String>,
    dirs: Vec<String>,
) -> Result<WatchDirsResp, String> {
    tauri::async_runtime::spawn_blocking(move || {
        use tauri::Manager;
        let sink: Arc<dyn EventSink> = Arc::new(TauriSink { app: app.clone() });
        let state = app.state::<FileWatcherState>();
        state.sync_watched_dirs_inner(root, dirs, sink)
    })
    .await
    .map_err(|_| WATCH_FAILED.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;
    use notify::event::{AccessKind, AccessMode, DataChange, Flag, MetadataKind, RenameMode};
    use std::sync::atomic::{AtomicU64, AtomicUsize};
    use std::sync::Condvar;

    static SEQ: AtomicU64 = AtomicU64::new(0);

    struct TempDir(PathBuf);

    impl TempDir {
        fn new() -> Self {
            let n = SEQ.fetch_add(1, Ordering::Relaxed);
            let path = std::env::temp_dir().join(format!(
                "blue-editor-watcher-test-{}-{}-{}",
                std::process::id(),
                now_ms(),
                n
            ));
            fs::create_dir_all(&path).unwrap();
            TempDir(path)
        }

        fn path(&self) -> &Path {
            &self.0
        }

        fn join(&self, rel: &str) -> PathBuf {
            let p = self.0.join(rel);
            if let Some(parent) = p.parent() {
                fs::create_dir_all(parent).unwrap();
            }
            p
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[derive(Default)]
    struct TestSink {
        files: Mutex<Vec<ExternalFileChangedEvent>>,
        dirs: Mutex<Vec<WorkspaceDirsChangedEvent>>,
    }

    impl TestSink {
        fn new() -> Arc<Self> {
            Arc::new(Self::default())
        }

        fn take_files(&self) -> Vec<ExternalFileChangedEvent> {
            std::mem::take(&mut *self.files.lock().unwrap())
        }

        fn take_dirs(&self) -> Vec<WorkspaceDirsChangedEvent> {
            std::mem::take(&mut *self.dirs.lock().unwrap())
        }

        fn files(&self) -> Vec<ExternalFileChangedEvent> {
            self.files.lock().unwrap().clone()
        }

        fn wait_dirs(&self, timeout: Duration) -> Vec<WorkspaceDirsChangedEvent> {
            let deadline = Instant::now() + timeout;
            loop {
                let got = self.take_dirs();
                if !got.is_empty() || Instant::now() >= deadline {
                    return got;
                }
                std::thread::sleep(Duration::from_millis(15));
            }
        }

        fn wait_initial_tree_recheck(&self, path: &str) {
            assert!(
                wait_until(Duration::from_secs(3), || {
                    self.take_dirs().iter().any(|e| e.dirs.iter().any(|d| d == path))
                }),
                "未收到订阅后的目录补查：{path}"
            );
        }

        fn wait_files(&self, count: usize, timeout: Duration) -> Vec<ExternalFileChangedEvent> {
            let deadline = Instant::now() + timeout;
            loop {
                let got = self.files();
                if got.len() >= count || Instant::now() >= deadline {
                    return got;
                }
                std::thread::sleep(Duration::from_millis(15));
            }
        }
    }

    impl EventSink for TestSink {
        fn file_changed(&self, event: ExternalFileChangedEvent) {
            self.files.lock().unwrap().push(event);
        }

        fn dirs_changed(&self, event: WorkspaceDirsChangedEvent) {
            self.dirs.lock().unwrap().push(event);
        }
    }

    fn pure_shared() -> Arc<Mutex<Shared>> {
        Arc::new(Mutex::new(Shared { generation: 1, ..Default::default() }))
    }

    fn sh_gen(shared: &Arc<Mutex<Shared>>) -> u64 {
        lock_shared(shared).generation
    }

    /// 在纯内存表里登记一个文档入口，返回登记号
    fn register_doc(shared: &Arc<Mutex<Shared>>, path: &Path) -> u64 {
        let display = path.to_string_lossy().into_owned();
        let reg = resolve_file_registration(&display).unwrap();
        let mut sh = lock_shared(shared);
        register_new_file_in(&mut sh, &display, &reg).0
    }

    fn reg_id_of(shared: &Arc<Mutex<Shared>>, display: &str) -> u64 {
        lock_shared(shared)
            .file_by_display(display)
            .map(|f| f.reg_id)
            .expect("应存在该显示路径的登记")
    }

    fn seed_verified(shared: &Arc<Mutex<Shared>>, reg_id: u64) {
        let fs_path = {
            let sh = lock_shared(shared);
            sh.files.get(&reg_id).expect("登记应存在").fs_path.clone()
        };
        if let Ok(resp) = stat_file_fingerprint_sync(&fs_path.to_string_lossy()) {
            let mut sh = lock_shared(shared);
            if let Some(entry) = sh.files.get_mut(&reg_id) {
                entry.verified = Some(VerifiedState::from_resp(&resp));
            }
        }
    }

    fn register_tree(
        shared: &Arc<Mutex<Shared>>,
        root_display: &str,
        _root: &Path,
        tree_dirs: &[&Path],
    ) {
        let mut sh = lock_shared(shared);
        sh.root_display = Some(root_display.to_string());
        sh.tree_epoch = sh.tree_epoch.wrapping_add(1);
        for d in tree_dirs {
            let meta = fs::metadata(d).unwrap();
            let real = fs::canonicalize(d).unwrap();
            let id = dir_id_of(&meta, &real);
            let entry = sh
                .dirs
                .entry(id.clone())
                .or_insert_with(|| DirEntry::new(id.clone(), &real));
            entry.active = true;
            entry.add_alias(d);
            let display = d.to_string_lossy().into_owned();
            if !entry.tree_refs.iter().any(|r| r.display == display) {
                entry.tree_refs.push(TreeRef {
                    display,
                    logical: d.to_path_buf(),
                });
            }
        }
    }

    fn dir_id_for(sh: &Shared, path: &Path) -> DirId {
        let real = resolve_dir_resilient(path);
        let real_key = path_key(&real);
        let key = path_key(path);
        sh.dirs
            .iter()
            .find(|(_, d)| {
                path_key(&d.real_path) == real_key || d.aliases.iter().any(|a| path_key(a) == key)
            })
            .map(|(id, _)| id.clone())
            .expect("应存在目录条目")
    }

    fn ev(kind: EventKind, paths: &[&Path]) -> Event {
        let mut e = Event::new(kind);
        for p in paths {
            e = e.add_path((*p).to_path_buf());
        }
        e
    }

    fn file_due(shared: &Arc<Mutex<Shared>>, now: Instant) -> Vec<ExternalFileChangedEvent> {
        process_due(shared, 1, now)
            .into_iter()
            .filter_map(|e| match e {
                Emission::File { event, .. } => Some(event),
                Emission::Dirs { .. } => None,
            })
            .collect()
    }

    fn tree_due(shared: &Arc<Mutex<Shared>>, now: Instant) -> Vec<WorkspaceDirsChangedEvent> {
        process_due(shared, 1, now)
            .into_iter()
            .filter_map(|e| match e {
                Emission::File { .. } => None,
                Emission::Dirs { event, .. } => Some(event),
            })
            .collect()
    }

    fn clear_shared_pending(shared: &Arc<Mutex<Shared>>) {
        let mut sh = lock_shared(shared);
        sh.exact_pending.clear();
        sh.dir_pending.clear();
        sh.missing_pending.clear();
        sh.tree_pending.clear();
    }

    fn assert_no_pending(shared: &Arc<Mutex<Shared>>) {
        let sh = lock_shared(shared);
        assert!(
            sh.exact_pending.is_empty()
                && sh.dir_pending.is_empty()
                && sh.missing_pending.is_empty()
                && sh.tree_pending.is_empty(),
            "不应留下任何待办：exact={} dir={} missing={} tree={}",
            sh.exact_pending.len(),
            sh.dir_pending.len(),
            sh.missing_pending.len(),
            sh.tree_pending.len()
        );
    }

    fn wait_until(timeout: Duration, mut cond: impl FnMut() -> bool) -> bool {
        let deadline = Instant::now() + timeout;
        loop {
            if cond() {
                return true;
            }
            if Instant::now() >= deadline {
                return false;
            }
            std::thread::sleep(Duration::from_millis(15));
        }
    }

    struct FakeInstance {
        paths: Vec<PathBuf>,
        tx: EventSender,
    }

    #[derive(Default)]
    struct FakeInner {
        instances: HashMap<usize, FakeInstance>,
        next_id: usize,
        watch_attempts: usize,
        unwatch_attempts: usize,
        fail_watch: Vec<PathBuf>,
        change_on_failure: Option<PathBuf>,
        fail_unwatch: Vec<PathBuf>,
        fail_create: bool,
        create_count: usize,
        alive: usize,
        all_non_recursive: bool,
    }

    #[derive(Clone)]
    struct FakeControl(Arc<Mutex<FakeInner>>);

    impl FakeControl {
        fn new() -> Self {
            Self(Arc::new(Mutex::new(FakeInner {
                all_non_recursive: true,
                ..Default::default()
            })))
        }

        fn factory(&self) -> WatcherFactory {
            let ctrl = self.0.clone();
            Box::new(move |tx, _rescan| {
                let mut inner = ctrl.lock().unwrap();
                inner.create_count += 1;
                if inner.fail_create {
                    return Err("初始化文件监听失败: 模拟创建失败".to_string());
                }
                inner.next_id += 1;
                let id = inner.next_id;
                inner.alive += 1;
                inner.instances.insert(id, FakeInstance { paths: Vec::new(), tx });
                Ok(Box::new(FakeWatcher {
                    ctrl: ctrl.clone(),
                    id,
                    paths: Vec::new(),
                }))
            })
        }

        fn set_fail_watch(&self, paths: &[&Path]) {
            self.0.lock().unwrap().fail_watch = paths.iter().map(|p| p.to_path_buf()).collect();
        }

        fn set_fail_unwatch(&self, paths: &[&Path]) {
            self.0.lock().unwrap().fail_unwatch = paths.iter().map(|p| p.to_path_buf()).collect();
        }

        fn set_fail_create(&self, fail: bool) {
            self.0.lock().unwrap().fail_create = fail;
        }

        fn watched(&self) -> Vec<PathBuf> {
            let inner = self.0.lock().unwrap();
            let mut out: Vec<PathBuf> = Vec::new();
            for instance in inner.instances.values() {
                for p in &instance.paths {
                    if !out.contains(p) {
                        out.push(p.clone());
                    }
                }
            }
            out
        }

        fn watch_attempts(&self) -> usize {
            self.0.lock().unwrap().watch_attempts
        }

        fn unwatch_attempts(&self) -> usize {
            self.0.lock().unwrap().unwatch_attempts
        }

        fn create_count(&self) -> usize {
            self.0.lock().unwrap().create_count
        }

        fn alive(&self) -> usize {
            self.0.lock().unwrap().alive
        }

        fn all_non_recursive(&self) -> bool {
            self.0.lock().unwrap().all_non_recursive
        }

        fn tx(&self) -> Option<EventSender> {
            let inner = self.0.lock().unwrap();
            inner.instances.values().next().map(|i| i.tx.clone())
        }

        fn send_result(&self, result: notify::Result<Event>) -> bool {
            match self.tx() {
                Some(tx) => tx.try_send(Message::Event(result)).is_ok(),
                None => false,
            }
        }

        fn send(&self, event: Event) {
            let _ = self.send_result(Ok(event));
        }
    }

    struct FakeWatcher {
        ctrl: Arc<Mutex<FakeInner>>,
        id: usize,
        paths: Vec<PathBuf>,
    }

    impl Drop for FakeWatcher {
        fn drop(&mut self) {
            let mut inner = self.ctrl.lock().unwrap();
            if inner.instances.remove(&self.id).is_some() {
                inner.alive = inner.alive.saturating_sub(1);
            }
        }
    }

    impl DirWatcher for FakeWatcher {
        fn watch(&mut self, path: &Path, mode: RecursiveMode) -> notify::Result<()> {
            let mut inner = self.ctrl.lock().unwrap();
            if inner.fail_watch.iter().any(|p| p == path) {
                if let Some(file) = inner.change_on_failure.take() {
                    fs::write(file, "changed").unwrap();
                }
                return Err(notify::Error::generic("模拟监听失败"));
            }
            inner.watch_attempts += 1;
            if matches!(mode, RecursiveMode::Recursive) {
                inner.all_non_recursive = false;
            }
            if !self.paths.iter().any(|p| p == path) {
                self.paths.push(path.to_path_buf());
            }
            if let Some(instance) = inner.instances.get_mut(&self.id) {
                instance.paths = self.paths.clone();
            }
            Ok(())
        }

        fn unwatch(&mut self, path: &Path) -> notify::Result<()> {
            let mut inner = self.ctrl.lock().unwrap();
            if inner.fail_unwatch.iter().any(|p| p == path) {
                return Err(notify::Error::generic("模拟解绑失败"));
            }
            inner.unwatch_attempts += 1;
            self.paths.retain(|p| p != path);
            if let Some(instance) = inner.instances.get_mut(&self.id) {
                instance.paths = self.paths.clone();
            }
            Ok(())
        }
    }

    fn fake_state() -> (FileWatcherState, FakeControl) {
        let ctrl = FakeControl::new();
        let state = FileWatcherState::with_factory(ctrl.factory());
        (state, ctrl)
    }

    // 在首次订阅前暂停分发，避免后台线程提前消费测试要检查的待办。释放锁后恢复分发。
    fn pause_dispatcher(state: &FileWatcherState) -> Arc<Mutex<()>> {
        let gate = Arc::new(Mutex::new(()));
        let worker = gate.clone();
        state.set_wait_gate(Some(Arc::new(move || {
            drop(worker.lock().unwrap_or_else(|e| e.into_inner()));
        })));
        gate
    }

    #[cfg(windows)]
    fn make_dir_link(link: &Path, target: &Path) -> bool {
        std::process::Command::new("cmd")
            .args(["/C", "mklink", "/J"])
            .arg(link)
            .arg(target)
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status()
            .is_ok_and(|s| s.success())
    }

    #[cfg(unix)]
    fn make_dir_link(link: &Path, target: &Path) -> bool {
        std::os::unix::fs::symlink(target, link).is_ok()
    }

    #[cfg(windows)]
    fn remove_dir_link(link: &Path) {
        let _ = fs::remove_dir(link);
    }

    #[cfg(unix)]
    fn remove_dir_link(link: &Path) {
        let _ = fs::remove_file(link);
    }

    fn check_rebuilt_docs(tree: bool) {
        let dir = TempDir::new();
        let old = dir.join("docs/old.md");
        let docs = old.parent().unwrap();
        let new = docs.join("new.md");
        let name = old.to_str().unwrap();
        fs::write(&old, "v0").unwrap();
        let st = FileWatcherState::default();
        let sink = TestSink::new();
        st.watch_impl(name, sink.clone()).unwrap();
        let original = reg_id_of(&st.shared, name);
        fs::rename(docs, dir.path().join("saved")).unwrap();
        std::thread::sleep(Duration::from_millis(100));
        fs::create_dir(docs).unwrap();
        fs::write(&old, "v1").unwrap();
        if tree {
            let root = docs.to_str().unwrap().to_owned();
            let result = st.sync_watched_dirs_inner(Some(root.clone()), vec![root.clone()], sink.clone()).unwrap();
            assert_eq!(result.watched, vec![root]);
            st.sync_watched_dirs_inner(None, vec![], sink.clone()).unwrap();
        } else {
            fs::write(&new, "new").unwrap();
            st.watch_impl(new.to_str().unwrap(), sink.clone()).unwrap();
            st.unwatch_impl(new.to_str().unwrap()).unwrap();
        }
        assert_eq!(st.lock_inner().watches.len(), 1);
        let current = resolve_existing_dir(docs).unwrap().id;
        assert_eq!(lock_shared(&st.shared).files[&original].parent, current);
        std::thread::sleep(Duration::from_millis(700));
        sink.take_files();
        fs::write(&old, "external edit").unwrap();
        assert!(wait_until(Duration::from_secs(3), || sink.files().iter()
            .any(|e| e.path == name && e.kind == "modified")));
        st.unwatch_impl(name).unwrap();
        assert!(st.lock_inner().watches.is_empty());
        st.shutdown();
    }

    #[cfg(windows)]
    fn check_retry_after_rebuild(busy: bool) {
        use std::os::windows::fs::OpenOptionsExt;

        let dir = TempDir::new();
        let old = dir.join("docs/old.md");
        let docs = old.parent().unwrap();
        let new = docs.join("new.md");
        let name = old.to_str().unwrap();
        let new_name = new.to_str().unwrap();
        fs::write(&old, "initial").unwrap();
        let st = FileWatcherState::default();
        let sink = TestSink::new();
        st.watch_impl(name, sink.clone()).unwrap();
        let original = reg_id_of(&st.shared, name);
        fs::rename(docs, dir.path().join("saved")).unwrap();
        fs::create_dir(docs).unwrap();
        fs::write(&old, "initial").unwrap();
        fs::write(&new, "new").unwrap();
        let temporary = dir.path().join("temporary");
        let (tx, rx) = std::sync::mpsc::channel();
        let path = docs.to_path_buf();
        let away = temporary.clone();
        // 路径解析完成、旧监听解除后，再让真实的系统注册失败。
        st.lock_inner().before_watch = Some(Box::new(move || {
            if busy {
                const FILE_FLAG_BACKUP_SEMANTICS: u32 = 0x0200_0000;
                let handle = fs::OpenOptions::new().read(true).share_mode(0)
                    .custom_flags(FILE_FLAG_BACKUP_SEMANTICS).open(path).unwrap();
                tx.send(handle).unwrap();
            } else {
                fs::rename(path, away).unwrap();
            }
        }));
        let err = st.watch_impl(new_name, sink.clone()).unwrap_err();
        assert!(err.starts_with("监听目录失败"), "{err}");
        assert!(st.lock_inner().watches.is_empty());
        if busy {
            drop(rx.recv().unwrap());
        } else {
            fs::rename(temporary, docs).unwrap();
        }
        st.watch_impl(new_name, sink.clone()).unwrap();
        st.unwatch_impl(new_name).unwrap();
        assert_eq!(st.lock_inner().watches.len(), 1);
        let current = resolve_existing_dir(docs).unwrap().id;
        assert_eq!(lock_shared(&st.shared).files[&original].parent, current);
        std::thread::sleep(Duration::from_millis(700));
        for text in ["external one", "external two"] {
            sink.take_files();
            fs::write(&old, text).unwrap();
            assert!(wait_until(Duration::from_secs(3), || sink.files().iter()
                .any(|e| e.path == name && e.kind == "modified")), "{text}");
        }
        st.unwatch_impl(name).unwrap();
        assert!(st.lock_inner().watches.is_empty());
        st.shutdown();
    }

    #[cfg(windows)]
    #[test]
    fn r3_retry_after_directory_disappears() {
        check_retry_after_rebuild(false);
    }

    #[cfg(windows)]
    fn recreate_with_same_creation_time(docs: &Path, before: &fs::Metadata) {
        use std::os::windows::fs::{FileTimesExt, MetadataExt, OpenOptionsExt};

        fs::create_dir(docs).unwrap();
        // 主动复制创建时间，即使本机关闭了 NTFS 隧道机制也能覆盖这个场景。
        const FILE_WRITE_ATTRIBUTES: u32 = 0x100;
        const FILE_FLAG_BACKUP_SEMANTICS: u32 = 0x0200_0000;
        fs::OpenOptions::new().access_mode(FILE_WRITE_ATTRIBUTES)
            .custom_flags(FILE_FLAG_BACKUP_SEMANTICS).open(docs).unwrap()
            .set_times(fs::FileTimes::new().set_created(before.created().unwrap())).unwrap();
        assert_eq!(before.creation_time(), fs::metadata(docs).unwrap().creation_time());
    }

    #[cfg(windows)]
    #[test]
    fn r3_ntfs_same_creation_time_rebinds() {
        let dir = TempDir::new();
        let old = dir.join("docs/old.md");
        let docs = old.parent().unwrap();
        let name = old.to_str().unwrap();
        fs::write(&old, "initial").unwrap();
        let st = FileWatcherState::default();
        let sink = TestSink::new();
        st.watch_impl(name, sink.clone()).unwrap();
        let original = reg_id_of(&st.shared, name);
        let before = fs::metadata(docs).unwrap();
        let old_id = resolve_existing_dir(docs).unwrap().id;
        let saved = dir.path().join("saved");
        fs::rename(docs, &saved).unwrap();
        recreate_with_same_creation_time(docs, &before);
        let moved = resolve_existing_dir(&saved).unwrap();
        assert_ne!(old_id, moved.id);
        let current = resolve_existing_dir(docs).unwrap().id;
        assert_ne!(old_id, current);
        let DirId::Physical { key, volume_serial, file_index } = old_id else {
            panic!("应取得 NTFS 目录的物理编号");
        };
        assert_eq!(moved.id, DirId::Physical { key: path_key(&moved.real), volume_serial, file_index });
        assert!(matches!(current, DirId::Physical { key: ref k, file_index: i, .. }
            if *k == key && i != file_index));
        fs::write(&old, "initial").unwrap();
        let new = docs.join("new.md");
        fs::write(&new, "new").unwrap();
        st.watch_impl(new.to_str().unwrap(), sink.clone()).unwrap();
        assert_eq!(lock_shared(&st.shared).files[&original].parent, current);
        assert_eq!(st.lock_inner().watches.len(), 1);
        st.unwatch_impl(new.to_str().unwrap()).unwrap();
        st.unwatch_impl(name).unwrap();
        st.shutdown();
    }

    #[cfg(windows)]
    #[test]
    fn r3_renamed_and_recreated_dirs_watch_independently() {
        let dir = TempDir::new();
        let old = dir.join("docs/old.md");
        let docs = old.parent().unwrap();
        let saved = dir.path().join("saved");
        let other = saved.join("other.md");
        let new = docs.join("new.md");
        let old_name = old.to_str().unwrap();
        let other_name = other.to_str().unwrap();
        let new_name = new.to_str().unwrap();
        let st = FileWatcherState::default();
        let sink = TestSink::new();
        fs::write(&old, "initial").unwrap();
        st.watch_impl(old_name, sink.clone()).unwrap();
        let original = reg_id_of(&st.shared, old_name);
        let before = fs::metadata(docs).unwrap();
        fs::rename(docs, &saved).unwrap();
        fs::write(&other, "other").unwrap();
        st.watch_impl(other_name, sink.clone()).unwrap();
        recreate_with_same_creation_time(docs, &before);
        fs::write(&old, "initial").unwrap();
        fs::write(&new, "new").unwrap();
        st.watch_impl(new_name, sink.clone()).unwrap();

        let current = resolve_existing_dir(docs).unwrap().id;
        let moved = resolve_existing_dir(&saved).unwrap().id;
        assert_ne!(current, moved);
        assert_eq!(st.lock_inner().watches.len(), 2);
        let other_reg = reg_id_of(&st.shared, other_name);
        let new_reg = reg_id_of(&st.shared, new_name);
        {
            let sh = lock_shared(&st.shared);
            assert!(sh.dirs[&current].active && sh.dirs[&moved].active);
            assert_eq!(sh.files[&original].parent, current);
            assert_eq!(sh.files[&new_reg].parent, current);
            assert_eq!(sh.files[&other_reg].parent, moved);
        }
        // 等注册时的复查结束，再逐个写入，避免把复查通知当作外部修改。
        std::thread::sleep(Duration::from_millis(700));
        let check_edit = |name: &str, text: &str| {
            sink.take_files();
            fs::write(name, text).unwrap();
            assert!(wait_until(Duration::from_secs(3), || sink.files().iter()
                .any(|e| e.path == name && e.kind == "modified")), "{name} 未收到 {text} 的修改通知");
        };
        for name in [other_name, new_name, old_name] {
            check_edit(name, "external one");
            st.watch_impl(name, sink.clone()).unwrap();
        }
        assert_eq!(st.lock_inner().watches.len(), 2);
        st.unwatch_impl(new_name).unwrap();
        check_edit(other_name, "external two");
        check_edit(old_name, "external two");
        st.unwatch_impl(old_name).unwrap();
        assert_eq!(st.lock_inner().watches.len(), 1);
        check_edit(other_name, "external three");
        for name in [new_name, old_name] {
            st.watch_impl(name, sink.clone()).unwrap();
        }
        st.unwatch_impl(other_name).unwrap();
        assert_eq!(st.lock_inner().watches.len(), 1);
        for name in [new_name, old_name] {
            check_edit(name, "external four");
            st.unwatch_impl(name).unwrap();
        }
        assert!(st.lock_inner().watches.is_empty());
        st.shutdown();
        assert!(st.lock_inner().handle.is_none());
        assert!(lock_shared(&st.shared).dirs.is_empty());
    }

    #[cfg(windows)]
    #[test]
    fn r3_retry_while_directory_busy() {
        check_retry_after_rebuild(true);
    }

    #[cfg(windows)]
    #[test]
    fn r3_rebuilt_tree_via_new_doc() {
        let dir = TempDir::new();
        let new = dir.join("docs/new.md");
        let docs = new.parent().unwrap();
        let root = docs.to_str().unwrap().to_owned();
        let st = FileWatcherState::default();
        let sink = TestSink::new();
        let result = st.sync_watched_dirs_inner(Some(root.clone()), vec![root.clone()], sink.clone()).unwrap();
        assert_eq!(result.watched, vec![root.clone()]);
        assert!(sink.wait_dirs(Duration::from_secs(2)).iter()
            .any(|e| e.root == root && e.dirs.contains(&root)));
        fs::rename(docs, dir.path().join("saved")).unwrap();
        fs::create_dir(docs).unwrap();
        fs::write(&new, "new").unwrap();
        sink.take_dirs();
        st.watch_impl(new.to_str().unwrap(), sink.clone()).unwrap();
        assert!(sink.wait_dirs(Duration::from_secs(2)).iter()
            .any(|e| e.root == root && e.dirs.contains(&root)));
        st.shutdown();
    }

    #[test]
    fn r4_tree_reuses_active_doc_watch_still_emits_initial_recheck() {
        let dir = TempDir::new();
        let old = dir.join("docs/old.md");
        let docs = old.parent().unwrap();
        let root = docs.to_str().unwrap().to_owned();
        fs::write(&old, "old").unwrap();
        let (st, _ctrl) = fake_state();
        let sink = TestSink::new();
        // 先只打开 docs/old.md：docs 目录已处于监听中，但尚未订阅目录树
        st.watch_impl(old.to_str().unwrap(), sink.clone()).unwrap();
        fs::write(docs.join("between.md"), "between").unwrap();
        assert!(lock_shared(&st.shared).dirs.values().any(|d| d.active && d.has_docs() && !d.has_tree()));
        // 再订阅 docs 目录树：底层监听集合没变（复用已有监听），仍须补查并发出首次目录树刷新
        let result = st.sync_watched_dirs_inner(Some(root.clone()), vec![root.clone()], sink.clone()).unwrap();
        assert_eq!(result.watched, vec![root.clone()]);
        assert!(
            sink.wait_dirs(Duration::from_secs(2)).iter().any(|e| e.root == root && e.dirs.contains(&root)),
            "复用已有文档监听时，首次订阅目录树也应在 2 秒内收到 docs 的目录树刷新事件"
        );
        st.shutdown();
    }

    #[test]
    fn r2_c1_reverse() {
        check_rebuilt_docs(false);
    }

    #[test]
    fn r2_tree_takeover() {
        check_rebuilt_docs(true);
    }

    #[test]
    fn r2_junction_missing() {
        let dir = TempDir::new();
        let first = dir.join("first/a.md");
        let second = dir.join("second/a.md");
        let alias = dir.path().join("alias");
        fs::write(&first, "first").unwrap();
        assert!(make_dir_link(&alias, first.parent().unwrap()));
        let entry = alias.join("a.md");
        let name = entry.to_str().unwrap();
        let st = FileWatcherState::default();
        let sink = TestSink::new();
        st.watch_impl(first.to_str().unwrap(), sink.clone()).unwrap();
        st.watch_impl(name, sink.clone()).unwrap();
        let id = resolve_existing_dir(second.parent().unwrap()).unwrap().id;
        remove_dir_link(&alias);
        assert!(make_dir_link(&alias, second.parent().unwrap()));
        fs::write(&first, "new first").unwrap();
        assert!(wait_until(Duration::from_secs(3), || sink.files().iter()
            .any(|e| e.path == name && e.kind == "removed")));
        assert_eq!(lock_shared(&st.shared).file_by_display(name).unwrap().parent, id);
        std::thread::sleep(Duration::from_millis(550));
        let events = sink.take_files();
        assert_eq!(events.iter().filter(|e| e.path == name && e.kind == "removed").count(), 1);
        assert!(events.iter().any(|e| e.path == first.to_str().unwrap() && e.kind == "modified"));
        fs::write(&second, "restored").unwrap();
        assert!(wait_until(Duration::from_secs(3), || sink.files().iter()
            .any(|e| e.path == name && e.kind == "modified")));
        st.shutdown();
        remove_dir_link(&alias);
    }

    #[test]
    fn r2_rebuilt_docs_leave_retargeted_alias_alone_and_recheck_restored_file() {
        let dir = TempDir::new();
        let old = dir.join("docs/old.md");
        let docs = old.parent().unwrap();
        let alias = dir.path().join("alias");
        let other = dir.join("other/old.md");
        let linked = alias.join("old.md");
        fs::write(&old, "original").unwrap();
        assert!(make_dir_link(&alias, docs));
        let (st, _) = fake_state();
        let sink = TestSink::new();
        let gate = pause_dispatcher(&st);
        let paused = gate.lock().unwrap();
        st.watch_impl(old.to_str().unwrap(), sink.clone()).unwrap();
        st.watch_impl(linked.to_str().unwrap(), sink.clone()).unwrap();
        let doc = reg_id_of(&st.shared, old.to_str().unwrap());
        let link = reg_id_of(&st.shared, linked.to_str().unwrap());
        let old_id = resolve_existing_dir(docs).unwrap().id;
        remove_dir_link(&alias);
        assert!(make_dir_link(&alias, other.parent().unwrap()));
        fs::rename(docs, dir.path().join("saved")).unwrap();
        fs::create_dir(docs).unwrap();
        let new_id = resolve_existing_dir(docs).unwrap().id;
        st.watch_impl(docs.join("new.md").to_str().unwrap(), sink.clone()).unwrap();
        {
            let sh = lock_shared(&st.shared);
            assert_eq!(sh.files[&link].parent, old_id);
            assert_eq!(sh.files[&doc].parent, new_id);
            assert!(sh.missing_pending.contains_key(&doc));
        }
        fs::write(&old, "restored").unwrap();
        drop(paused);
        assert!(wait_until(Duration::from_secs(2), || sink.files().iter()
            .any(|e| e.path == old.to_str().unwrap() && e.kind == "modified")));
        assert!(!sink.files().iter().any(|e| e.path == old.to_str().unwrap() && e.kind == "removed"));
        st.shutdown();
        remove_dir_link(&alias);
    }

    #[test]
    fn r2_same_parent_link_index() {
        let dir = TempDir::new();
        let link = dir.join("entry/doc.md");
        let a = dir.join("storage/a.txt");
        let b = dir.join("storage/b.txt");
        fs::write(&link, "b").unwrap();
        fs::write(&a, "a").unwrap();
        fs::write(&b, "b").unwrap();
        let display = link.to_str().unwrap();
        let (st, ctrl) = fake_state();
        let sink: Arc<dyn EventSink> = TestSink::new();
        let gate = pause_dispatcher(&st);
        let paused = gate.lock().unwrap();
        let mut reg = resolve_file_registration(display).unwrap();
        let storage = resolve_existing_dir(a.parent().unwrap()).unwrap();
        for name in ["a.txt", "b.txt"] {
            reg.disk_name = Some(name.into());
            reg.target = Some((storage.clone(), name.into()));
            let mut inner = st.lock_inner();
            inner.watch_locked(display, &reg, &sink, &mut None).unwrap();
            inner.finish_watch_changes();
        }
        assert_eq!(ctrl.watched().len(), 2);
        assert_eq!(lock_shared(&st.shared).dirs[&storage.id].file_aliases.len(), 1);
        let generation = sh_gen(&st.shared);
        for (path, count) in [(&a, 0), (&b, 1)] {
            apply_event(&st.shared, &ev(EventKind::Modify(ModifyKind::Any), &[path]), generation, Instant::now());
            assert_eq!(lock_shared(&st.shared).exact_pending.len(), count);
        }
        drop(paused);
        st.shutdown();
    }

    #[test]
    fn r2_real_expiry() {
        let dir = TempDir::new();
        let p = dir.join("x.md");
        fs::write(&p, "echo").unwrap();
        let name = p.to_str().unwrap();
        let (st, _) = fake_state();
        st.watch_impl(name, TestSink::new()).unwrap();
        let id = reg_id_of(&st.shared, name);
        st.mark_internal_write(&p, b"echo");
        let deadline = lock_shared(&st.shared).suppress.values().next().unwrap().until;
        crate::fs_ops::set_fingerprint_after_chunk(Some(Box::new(move |_, _| {
            std::thread::sleep(deadline.saturating_duration_since(Instant::now()) + Duration::from_millis(100));
        })));
        let result = check_file(&st.shared, id, name, true, true, Instant::now(), None);
        crate::fs_ops::set_fingerprint_after_chunk(None);
        assert!(matches!(result, EmitOutcome::Emit { .. }));
        st.shutdown();
    }

    #[test]
    fn r2_fsevents_watch_failure_rechecks_docs_and_tree() {
        let dir = TempDir::new();
        let a = dir.join("a/doc.md");
        let b = dir.join("b/new.md");
        fs::write(&a, "before").unwrap();
        let root = a.parent().unwrap().to_str().unwrap().to_owned();
        let (st, ctrl) = fake_state();
        st.lock_inner().fsevents = true;
        let sink = TestSink::new();
        st.sync_watched_dirs_inner(Some(root.clone()), vec![root.clone()], sink.clone()).unwrap();
        st.watch_impl(a.to_str().unwrap(), sink.clone()).unwrap();
        assert!(!sink.wait_dirs(Duration::from_secs(2)).is_empty());
        assert_eq!(next_deadline(&st.shared, sh_gen(&st.shared)), None);
        ctrl.set_fail_watch(&[&fs::canonicalize(b.parent().unwrap()).unwrap()]);
        ctrl.0.lock().unwrap().change_on_failure = Some(a.clone());
        assert!(st.watch_impl(b.to_str().unwrap(), sink.clone()).is_err());
        assert!(sink.wait_files(1, Duration::from_secs(2)).iter()
            .any(|e| e.path == a.to_str().unwrap() && e.kind == "modified"));
        assert_eq!(sink.wait_dirs(Duration::from_secs(2))[0].dirs, vec![root]);
        st.shutdown();
    }

    #[test]
    fn r2_fsevents_reactivated_document_gets_rechecked() {
        let dir = TempDir::new();
        let file = dir.join("docs/a.md");
        let path = file.to_str().unwrap();
        fs::write(&file, "old").unwrap();
        let (st, ctrl) = fake_state();
        let sink = TestSink::new();
        st.watch_impl(path, sink.clone()).unwrap();
        ctrl.set_fail_watch(&[&fs::canonicalize(file.parent().unwrap()).unwrap()]);
        {
            let mut inner = st.lock_inner();
            inner.fsevents = true;
            inner.rebuild_watcher();
            assert!(inner.watches.is_empty());
            inner.finish_watch_changes();
            clear_shared_pending(&st.shared);
        }
        ctrl.set_fail_watch(&[]);
        fs::write(&file, "changed during restart").unwrap();
        st.watch_impl(path, sink.clone()).unwrap();
        assert!(sink.wait_files(1, Duration::from_secs(2)).iter()
            .any(|e| e.path == path && e.kind == "modified"));
        st.shutdown();
    }

    #[test]
    fn r2_sensitive_volume_rebuilds_on_identity_change() {
        let dir = TempDir::new();
        let a = dir.join("Case/doc.md");
        let b = dir.join("other/keep.md");
        fs::write(&a, "old").unwrap();
        fs::write(&b, "keep").unwrap();
        let (st, ctrl) = fake_state();
        st.lock_inner().fsevents = true;
        let sink = TestSink::new();
        st.watch_impl(a.to_str().unwrap(), sink.clone()).unwrap();
        st.watch_impl(b.to_str().unwrap(), sink.clone()).unwrap();
        fs::rename(a.parent().unwrap(), dir.path().join("saved")).unwrap();
        fs::create_dir(a.parent().unwrap()).unwrap();
        fs::write(&a, "new").unwrap();
        crate::common::CASE_SENSITIVE_VOLUME.set(true);
        let result = st.watch_impl(a.to_str().unwrap(), sink.clone());
        crate::common::CASE_SENSITIVE_VOLUME.set(false);
        result.unwrap();
        assert_eq!(ctrl.unwatch_attempts(), 0);
        assert_eq!(ctrl.create_count(), 2);
        assert_eq!(ctrl.alive(), 1);
        assert_eq!(ctrl.watched().len(), 2);
        assert!(ctrl.watched().contains(&fs::canonicalize(b.parent().unwrap()).unwrap()));
        assert!(sink.wait_files(1, Duration::from_secs(2)).iter()
            .any(|e| e.path == a.to_str().unwrap() && e.kind == "modified"));
        st.shutdown();
    }

    // ---------- 1. 路径和别名 ----------

    #[test]
    fn windows_comparison_keys() {
        let key = |s: &str| normalize_path_text(Path::new(s));
        let unc = key(r"\\server\share\dir");
        assert_eq!(unc, "//server/share/dir");
        assert_eq!(key(r"\\?\UNC\server\share\dir"), unc);
        assert_eq!(key(r"\\?\unc\server\share\dir\"), unc);
        assert_eq!(key(r"\\?\Z:\"), key(r"Z:\"));
        assert!(key(r"\\?\Volume{1234}\dir").starts_with("//?/"));
        assert_eq!(
            key(r"\\?\Volume{12345678-1234-1234-1234-123456789abc}\docs"),
            key(r"\\?\Volume{12345678-1234-1234-1234-123456789abc}\docs\")
        );
        assert_eq!(key(r"\\?\UNC\server\share\"), key(r"\\server\share"));
        #[cfg(windows)]
        {
            assert_eq!(key(r"Z:\"), "z:");
            assert_eq!(format!("{}/foo.md", key(r"Z:\")), "z:/foo.md");
            assert_eq!(key(r"\\?\C:\Notes\a.md"), "c:/notes/a.md");
            assert_eq!(key(r"C:/Notes/A.md/"), "c:/notes/a.md");
            assert_eq!(key(r"\\?\C:\dir\"), "c:/dir");
        }
    }

    #[test]
    fn only_not_found_means_removed() {
        use std::io::ErrorKind;
        assert_eq!(change_kind(Err(ErrorKind::NotFound.into())), Some("removed"));
        for kind in [ErrorKind::PermissionDenied, ErrorKind::TimedOut, ErrorKind::NotConnected] {
            assert_eq!(change_kind(Err(kind.into())), None);
        }
        let dir = TempDir::new();
        assert_eq!(change_kind(fs::metadata(dir.path())), Some("modified"));
    }

    #[test]
    fn aliases_share_events_until_individually_removed() {
        let dir = TempDir::new();
        let file = dir.path().join("a.md");
        fs::write(&file, "a").unwrap();
        let a = file.to_str().unwrap().to_string();
        let alias = dir.path().join(".").join("a.md");
        let b = alias.to_str().unwrap().to_string();
        assert_ne!(a, b);
        let state = FileWatcherState::default();
        let sink = TestSink::new();
        let sink_arc: Arc<dyn EventSink> = sink.clone();
        for path in [&a, &b, &a] {
            state.watch_impl(path, sink_arc.clone()).unwrap();
        }
        let shared = state.shared_arc();
        let ra = reg_id_of(&shared, &a);
        let rb = reg_id_of(&shared, &b);
        assert_ne!(ra, rb, "每个逻辑显示路径各有独立登记号");
        {
            let sh = lock_shared(&shared);
            assert_eq!(sh.dirs.len(), 1, "同一物理父目录只监听一次");
            assert_eq!(sh.dirs.values().next().unwrap().files[&name_key(OsStr::new("a.md"))].len(), 2);
            assert_eq!(sh.files[&ra].fs_path, PathBuf::from(&a));
            assert_eq!(sh.files[&rb].fs_path, PathBuf::from(&b));
        }
        emit_for_key(&sink_arc, &shared, ra);
        emit_for_key(&sink_arc, &shared, rb);
        let paths: Vec<String> = sink.take_files().into_iter().map(|e| e.path).collect();
        assert_eq!(paths, vec![a.clone(), b.clone()]);
        state.unwatch_impl(&a).unwrap();
        state.unwatch_impl(&a).unwrap();
        emit_for_key(&sink_arc, &shared, ra);
        emit_for_key(&sink_arc, &shared, rb);
        let files = sink.take_files();
        assert_eq!(files.len(), 1);
        assert_eq!(files[0].path, b);
        state.unwatch_impl(&b).unwrap();
        {
            let guard = state.lock_inner();
            let sh = lock_shared(&guard.shared);
            assert!(sh.dirs.is_empty());
            assert!(sh.files.is_empty());
            assert!(guard.handle.is_none());
            assert!(sh.suppress.is_empty());
            assert!(sh.exact_pending.is_empty() && sh.dir_pending.is_empty() && sh.tree_pending.is_empty());
        }
        assert!(!state
            .lock_inner()
            .last_thread_alive
            .as_ref()
            .unwrap()
            .load(Ordering::Acquire));
    }

    #[test]
    fn parent_dir_spellings_and_combined_dir_file_events_are_all_checked() {
        let dir = TempDir::new();
        let sub = dir.join("sub");
        fs::create_dir_all(&sub).unwrap();
        let file = sub.join("a.md");
        fs::write(&file, "a").unwrap();
        let dot_display = sub.join(".").join("a.md").to_string_lossy().into_owned();
        let shared = pure_shared();
        let display = file.to_string_lossy().into_owned();
        let loc = register_doc(&shared, &file);
        {
            let reg = resolve_file_registration(&dot_display).unwrap();
            let mut sh = lock_shared(&shared);
            let inserted = register_new_file_in(&mut sh, &dot_display, &reg);
            assert_ne!(inserted.0, loc, "另一个显示路径是独立登记");
            assert_eq!(sh.dirs.len(), 1, "同一物理父目录");
            assert_eq!(sh.files.len(), 2);
        }
        let root_s = dir.path().to_string_lossy().into_owned();
        register_tree(&shared, &root_s, dir.path(), &[dir.path(), sub.as_path()]);
        let gen = sh_gen(&shared);
        let t0 = Instant::now();
        // 目录本身事件与目录内文件事件同时到达：目录自身、上一级父目录、文件分支都处理。
        apply_event(
            &shared,
            &ev(EventKind::Create(CreateKind::Any), &[sub.as_path(), file.as_path()]),
            gen,
            t0,
        );
        {
            let sh = lock_shared(&shared);
            let ra = sh.file_by_display(&display).unwrap().reg_id;
            let rb = sh.file_by_display(&dot_display).unwrap().reg_id;
            assert!(sh.exact_pending.contains_key(&ra));
            assert!(sh.exact_pending.contains_key(&rb));
            assert!(sh.tree_pending.contains_key(&dir_id_for(&sh, dir.path())));
            assert!(sh.tree_pending.contains_key(&dir_id_for(&sh, &sub)));
            assert!(sh.dir_pending.contains_key(&dir_id_for(&sh, &sub)));
        }
        let emissions = process_due(&shared, gen, t0 + Duration::from_millis(400));
        let files: Vec<_> = emissions
            .iter()
            .filter_map(|e| match e {
                Emission::File { event, .. } => Some(event.clone()),
                _ => None,
            })
            .collect();
        let mut paths: Vec<String> = files.iter().map(|e| e.path.clone()).collect();
        paths.sort();
        let mut expected = vec![display.clone(), dot_display.clone()];
        expected.sort();
        assert_eq!(paths, expected, "两个显示路径各发一次");
        let dirs: Vec<_> = emissions
            .iter()
            .filter_map(|e| match e {
                Emission::Dirs { event, .. } => Some(event.clone()),
                _ => None,
            })
            .collect();
        assert_eq!(dirs.len(), 1);
        assert_eq!(dirs[0].root, root_s);
        assert_eq!(dirs[0].dirs.len(), 2);
    }

    #[cfg(unix)]
    #[test]
    fn unix_symlinked_parent_and_file_targets_match_events_and_keep_display() {
        use std::os::unix::fs::symlink;
        let dir = TempDir::new();
        let real_dir = dir.join("real");
        let link_dir = dir.path().join("alias");
        fs::create_dir_all(&real_dir).unwrap();
        symlink(&real_dir, &link_dir).unwrap();
        let target_dir = dir.join("storage");
        fs::create_dir_all(&target_dir).unwrap();
        let target = target_dir.join("note.data");
        fs::write(&target, "v1").unwrap();
        let link_file = real_dir.join("entry.md");
        symlink(&target, &link_file).unwrap();
        let display = link_dir.join("entry.md").to_string_lossy().into_owned();
        let shared = pure_shared();
        let loc = register_doc(&shared, Path::new(&display));
        {
            let sh = lock_shared(&shared);
            assert_eq!(sh.dirs.len(), 2, "逻辑父目录与符号链接目标父目录各一个引用");
            assert_eq!(sh.files.len(), 1);
            let entry = &sh.files[&loc];
            assert_eq!(entry.fs_path, PathBuf::from(&display));
            assert_eq!(sh.dirs[&entry.parent].files[&name_key(OsStr::new("entry.md"))], vec![loc]);
            assert_eq!(sh.dirs.values().filter(|d| !d.file_aliases.is_empty()).count(), 1);
        }
        let gen = sh_gen(&shared);
        let t0 = Instant::now();
        let real_event = real_dir.join("entry.md");
        apply_event(
            &shared,
            &ev(EventKind::Modify(ModifyKind::Data(DataChange::Content)), &[real_event.as_path()]),
            gen,
            t0,
        );
        assert!(lock_shared(&shared).exact_pending.contains_key(&loc));
        let files = file_due(&shared, t0 + Duration::from_millis(250));
        assert_eq!(files.len(), 1);
        assert_eq!(files[0].path, display, "事件必须返回注册时的原始显示路径");
        // 目标名没有 .md 后缀也能作为事件别名
        let t1 = t0 + Duration::from_secs(1);
        apply_event(
            &shared,
            &ev(EventKind::Modify(ModifyKind::Data(DataChange::Content)), &[target.as_path()]),
            gen,
            t1,
        );
        assert!(lock_shared(&shared).exact_pending.contains_key(&loc));
        let files = file_due(&shared, t1 + Duration::from_millis(250));
        assert_eq!(files.len(), 1);
        assert_eq!(files[0].path, display);
        // 同目录另一个无关文件不命中
        let other = target_dir.join("other.data");
        fs::write(&other, "x").unwrap();
        let t2 = t1 + Duration::from_secs(1);
        apply_event(
            &shared,
            &ev(EventKind::Modify(ModifyKind::Data(DataChange::Content)), &[other.as_path()]),
            gen,
            t2,
        );
        assert!(lock_shared(&shared).exact_pending.is_empty());
    }

    #[cfg(unix)]
    #[test]
    fn unix_symlink_retarget_and_broken_link_recovery_update_references() {
        use std::os::unix::fs::symlink;
        let dir = TempDir::new();
        let entry_dir = dir.join("entry");
        let first_dir = dir.join("first");
        let second_dir = dir.join("second");
        fs::create_dir_all(&first_dir).unwrap();
        fs::create_dir_all(&second_dir).unwrap();
        fs::create_dir_all(&entry_dir).unwrap();
        let first = first_dir.join("a.txt");
        let second = second_dir.join("b.txt");
        fs::write(&first, "one").unwrap();
        fs::write(&second, "two").unwrap();
        let link = entry_dir.join("doc.md");
        symlink(&first, &link).unwrap();
        let display = link.to_string_lossy().into_owned();
        // 只检查手动投递的目标事件，隔离系统延迟送达的链接改建通知。
        let (state, _) = fake_state();
        let gate = pause_dispatcher(&state);
        let paused = gate.lock().unwrap();
        let sink = TestSink::new();
        let sink_arc: Arc<dyn EventSink> = sink.clone();
        state.watch_impl(&display, sink_arc.clone()).unwrap();
        let shared = state.shared_arc();
        let loc = reg_id_of(&shared, &display);
        // 改指向另一个目标：重新复核先加新目标引用，再退旧目标引用。
        fs::remove_file(&link).unwrap();
        symlink(&second, &link).unwrap();
        state.watch_impl(&display, sink_arc.clone()).unwrap();
        {
            let sh = lock_shared(&shared);
            assert_eq!(sh.file_by_display(&display).unwrap().reg_id, loc, "同一入口迁移后登记号保持不变");
            assert!(sh.dirs.values().any(|d| d
                .file_aliases
                .iter()
                .any(|a| a.name_key == name_key(OsStr::new("b.txt")) && a.reg_id == loc)));
            assert!(!sh.dirs.values().any(|d| d
                .file_aliases
                .iter()
                .any(|a| a.name_key == name_key(OsStr::new("a.txt")) && a.reg_id == loc)));
            assert_eq!(sh.dirs.len(), 2, "入口父目录与当前目标父目录");
        }
        let gen = {
            let guard = state.lock_inner();
            assert!(guard.handle.as_ref().unwrap().watcher.is_some());
            let value = lock_shared(&guard.shared).generation;
            value
        };
        apply_event(
            &shared,
            &ev(EventKind::Modify(ModifyKind::Data(DataChange::Content)), &[first.as_path()]),
            gen,
            Instant::now(),
        );
        assert!(lock_shared(&shared).exact_pending.is_empty(), "旧目标名不再命中");
        apply_event(
            &shared,
            &ev(EventKind::Modify(ModifyKind::Data(DataChange::Content)), &[second.as_path()]),
            gen,
            Instant::now(),
        );
        assert!(lock_shared(&shared).exact_pending.contains_key(&loc));
        clear_shared_pending(&shared);
        drop(paused);
        // 链接断开：逻辑入口保留，目标别名先退掉；重建目标后复核恢复。
        fs::remove_file(&link).unwrap();
        state.watch_impl(&display, sink_arc.clone()).unwrap();
        {
            let sh = lock_shared(&shared);
            let entry = sh.files.get(&loc).expect("断链后逻辑入口仍保留");
            assert!(entry.target.is_none());
            assert!(!sh.dirs.values().any(|d| d
                .file_aliases
                .iter()
                .any(|a| a.name_key == name_key(OsStr::new("b.txt")) && a.reg_id == loc)));
        }
        symlink(&first, &link).unwrap();
        state.watch_impl(&display, sink_arc.clone()).unwrap();
        {
            let sh = lock_shared(&shared);
            assert!(sh.dirs.values().any(|d| d
                .file_aliases
                .iter()
                .any(|a| a.name_key == name_key(OsStr::new("a.txt")) && a.reg_id == loc)));
        }
        state.unwatch_impl(&display).unwrap();
        {
            let guard = state.lock_inner();
            assert!(guard.handle.is_none());
            assert!(lock_shared(&guard.shared).dirs.is_empty());
        }
    }

    #[cfg(unix)]
    #[test]
    fn unix_hardlink_atomic_replace_keeps_each_path_independent() {
        let dir = TempDir::new();
        let a = dir.join("a.md");
        let b = dir.join("b.md");
        fs::write(&a, "old").unwrap();
        fs::hard_link(&a, &b).unwrap();
        let shared = pure_shared();
        let loc_a = register_doc(&shared, &a);
        let loc_b = register_doc(&shared, &b);
        assert_ne!(loc_a, loc_b, "硬链接不能按 inode 合并两个文件名");
        seed_verified(&shared, loc_a);
        seed_verified(&shared, loc_b);
        let tmp = dir.join("new.tmp");
        fs::write(&tmp, "replaced").unwrap();
        fs::rename(&tmp, &a).unwrap();
        let gen = sh_gen(&shared);
        let t0 = Instant::now();
        apply_event(
            &shared,
            &ev(EventKind::Modify(ModifyKind::Name(RenameMode::Both)), &[tmp.as_path(), a.as_path()]),
            gen,
            t0,
        );
        {
            let sh = lock_shared(&shared);
            assert!(sh.exact_pending.contains_key(&loc_a));
            assert!(!sh.exact_pending.contains_key(&loc_b));
        }
        let files = file_due(&shared, t0 + Duration::from_millis(250));
        assert_eq!(files.len(), 1);
        assert_eq!(files[0].path, a.to_string_lossy());
        assert_eq!(files[0].kind, "modified");
        assert_eq!(fs::read_to_string(&a).unwrap(), "replaced");
        assert_eq!(fs::read_to_string(&b).unwrap(), "old");
        let sh = lock_shared(&shared);
        assert_ne!(
            sh.files[&loc_a].verified,
            sh.files[&loc_b].verified
        );
    }

    // ---------- 2. macOS 真实卷 ----------

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_volume_case_and_unicode_identity_follow_filesystem() {
        use std::os::unix::fs::MetadataExt;
        let dir = TempDir::new();
        let root = dir.path();
        // 能同时用 create_new 建出两个大小写变体，说明卷区分大小写；
        // 只有 AlreadyExists 才算大小写不敏感，其他创建错误直接让测试失败。
        let can_coexist = |a: &str, b: &str| -> bool {
            let pa = root.join(a);
            let pb = root.join(b);
            fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&pa)
                .expect("创建第一个大小写测试文件失败");
            let second = match fs::OpenOptions::new().write(true).create_new(true).open(&pb) {
                Ok(_) => true,
                Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => false,
                Err(e) => panic!("创建大小写变体失败: {e}"),
            };
            let _ = fs::remove_file(&pa);
            if second {
                let _ = fs::remove_file(&pb);
            }
            second
        };
        let case_sensitive = can_coexist("Coexist.md", "coexist.md");
        crate::common::CASE_SENSITIVE_VOLUME.set(case_sensitive);
        let base = root.join("卷测试");
        fs::create_dir(&base).unwrap();
        let composed = base.join("Résumé.md");
        fs::write(&composed, "composed").unwrap();
        let decomposed = base.join("Re\u{0301}sume\u{0301}.md");
        let comp_meta = fs::metadata(&composed).unwrap();
        let equivalent = fs::metadata(&decomposed)
            .is_ok_and(|m| m.dev() == comp_meta.dev() && m.ino() == comp_meta.ino());
        let shared = pure_shared();
        let disp = composed.to_string_lossy().into_owned();
        let loc = register_doc(&shared, &composed);
        seed_verified(&shared, loc);
        let gen = sh_gen(&shared);
        if equivalent {
            fs::write(&decomposed, "changed via decomposed").unwrap();
            let t0 = Instant::now();
            apply_event(
                &shared,
                &ev(EventKind::Modify(ModifyKind::Data(DataChange::Content)), &[decomposed.as_path()]),
                gen,
                t0,
            );
            let files = file_due(&shared, t0 + Duration::from_millis(250));
            assert_eq!(files.len(), 1);
            assert_eq!(files[0].path, disp);
        } else {
            // 卷能区分组合/分解拼写：各自是独立文件，互不串号。
            fs::write(&decomposed, "decomposed").unwrap();
            let loc2 = register_doc(&shared, &decomposed);
            seed_verified(&shared, loc2);
            assert_ne!(loc, loc2);
            let t0 = Instant::now();
            apply_event(
                &shared,
                &ev(EventKind::Modify(ModifyKind::Data(DataChange::Content)), &[composed.as_path()]),
                gen,
                t0,
            );
            let sh = lock_shared(&shared);
            assert!(sh.exact_pending.contains_key(&loc));
            assert!(!sh.exact_pending.contains_key(&loc2));
            drop(sh);
            clear_shared_pending(&shared);
        }
        // 大小写：不敏感卷事件走大小写变体仍命中原注册路径；敏感卷各自独立。
        let upper = base.join("Case.md");
        fs::write(&upper, "upper").unwrap();
        let upper_disp = upper.to_string_lossy().into_owned();
        let loc_u = register_doc(&shared, &upper);
        seed_verified(&shared, loc_u);
        if !case_sensitive {
            let lower = base.join("case.md");
            let lower_meta = fs::metadata(&lower).unwrap();
            assert_eq!(lower_meta.ino(), fs::metadata(&upper).unwrap().ino(), "不敏感卷上两个写法应是同一个文件");
            fs::write(&lower, "lower changed").unwrap();
            let t0 = Instant::now();
            apply_event(
                &shared,
                &ev(EventKind::Modify(ModifyKind::Data(DataChange::Content)), &[lower.as_path()]),
                gen,
                t0,
            );
            let files = file_due(&shared, t0 + Duration::from_millis(250));
            assert!(files.iter().any(|f| f.path == upper_disp), "{files:?}");
        } else {
            let lower = base.join("case.md");
            fs::write(&lower, "lower").unwrap();
            assert_ne!(fs::metadata(&lower).unwrap().ino(), fs::metadata(&upper).unwrap().ino(), "敏感卷上两个写法应是独立文件");
            let lower_disp = lower.to_string_lossy().into_owned();
            let loc_l = register_doc(&shared, &lower);
            seed_verified(&shared, loc_l);
            let t0 = Instant::now();
            apply_event(
                &shared,
                &ev(EventKind::Modify(ModifyKind::Data(DataChange::Content)), &[lower.as_path()]),
                gen,
                t0,
            );
            let files = file_due(&shared, t0 + Duration::from_millis(250));
            assert_eq!(files.len(), 1);
            assert_eq!(files[0].path, lower_disp);
            assert_ne!(upper_disp, lower_disp);
        }
        // 父目录同样包含组合字符：用分解拼写拼出的路径也能命中同一条目。
        let dir_composed = base.join("Café");
        fs::create_dir(&dir_composed).unwrap();
        let parent_file = dir_composed.join("note.md");
        fs::write(&parent_file, "p").unwrap();
        let dir_decomposed = base.join("Cafe\u{0301}");
        let dir_same = fs::metadata(&dir_composed).is_ok_and(|m| {
            fs::metadata(&dir_decomposed).is_ok_and(|n| (m.dev(), m.ino()) == (n.dev(), n.ino()))
        });
        let loc_p = register_doc(&shared, &parent_file);
        seed_verified(&shared, loc_p);
        if dir_same {
            let alt_file = base.join("Cafe\u{0301}").join("note.md");
            fs::write(&parent_file, "p2").unwrap();
            let t0 = Instant::now();
            apply_event(
                &shared,
                &ev(EventKind::Modify(ModifyKind::Data(DataChange::Content)), &[alt_file.as_path()]),
                gen,
                t0,
            );
            let sh = lock_shared(&shared);
            assert!(sh.exact_pending.contains_key(&loc_p));
        }
        crate::common::CASE_SENSITIVE_VOLUME.set(false);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_case_variant_dirs_subscribe_and_unsubscribe_one() {
        let dir = TempDir::new();
        let root = dir.path();
        let root_s = root.to_string_lossy().into_owned();
        let upper = root.join("CaseDir");
        fs::create_dir(&upper).unwrap();
        let lower = root.join("casedir");
        // 大小写敏感卷才能建出物理独立的小写目录；默认不敏感卷上两个写法指向同一目录
        let sensitive = fs::create_dir(&lower).is_ok();
        let upper_s = upper.to_string_lossy().into_owned();
        let lower_s = lower.to_string_lossy().into_owned();
        let state = FileWatcherState::default();
        // 先完成两次订阅变更，再让分发线程处理保留目录的首次补查。
        let gate = pause_dispatcher(&state);
        let paused = gate.lock().unwrap();
        let sink = TestSink::new();
        let sink_arc: Arc<dyn EventSink> = sink.clone();
        let resp = state
            .sync_watched_dirs_inner(
                Some(root_s.clone()),
                vec![root_s.clone(), upper_s.clone(), lower_s.clone()],
                sink_arc.clone(),
            )
            .unwrap();
        assert!(resp.failed.is_empty(), "{:?}", resp.failed);
        assert!(resp.watched.contains(&upper_s) && resp.watched.contains(&lower_s), "{:?}", resp.watched);
        // 注销小写写法，仅保留大写路径
        let resp2 = state
            .sync_watched_dirs_inner(Some(root_s.clone()), vec![root_s.clone(), upper_s.clone()], sink_arc.clone())
            .unwrap();
        assert_eq!(resp2.watched, vec![root_s.clone(), upper_s.clone()]);
        assert!(resp2.failed.is_empty(), "{:?}", resp2.failed);
        drop(paused);
        sink.wait_initial_tree_recheck(&upper_s);
        let mut got = Vec::new();
        for round in 0..12 {
            std::thread::sleep(Duration::from_millis(120));
            let p = upper.join(format!("新稿{round}.md"));
            let _ = fs::write(&p, "x");
            got = sink.wait_dirs(Duration::from_millis(700));
            if got.iter().any(|e| e.dirs.contains(&upper_s)) {
                break;
            }
        }
        assert!(got.iter().any(|e| e.dirs.contains(&upper_s)), "注销其一后剩余目录仍应收到真实通知: {got:?}");
        for ev in &got {
            assert_ne!(ev.root, lower_s);
        }
        if sensitive {
            // 敏感卷上小写目录已真正退订：写它不应再推送小写路径
            std::thread::sleep(Duration::from_millis(500));
            let _ = sink.take_dirs();
            for round in 0..4 {
                std::thread::sleep(Duration::from_millis(120));
                let _ = fs::write(lower.join(format!("另稿{round}.md")), "x");
            }
            std::thread::sleep(Duration::from_millis(700));
            let late = sink.take_dirs();
            assert!(!late.iter().any(|e| e.dirs.contains(&lower_s)), "已注销的小写目录不应再收到树通知: {late:?}");
        }
        state.shutdown();
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_var_alias_and_real_notify_end_to_end() {
        if let (Ok(var_meta), Ok(private_meta)) = (fs::metadata("/var"), fs::metadata("/private/var")) {
            use std::os::unix::fs::MetadataExt;
            if (var_meta.dev(), var_meta.ino()) == (private_meta.dev(), private_meta.ino()) {
                let dir = TempDir::new();
                let a = dir.path().join("var.md");
                fs::write(&a, "v").unwrap();
                let real_dir = fs::canonicalize(dir.path()).unwrap();
                let shared = pure_shared();
                let loc = register_doc(&shared, &a);
                let real_event = real_dir.join("var.md");
                let t0 = Instant::now();
                apply_event(
                    &shared,
                    &ev(EventKind::Modify(ModifyKind::Data(DataChange::Content)), &[real_event.as_path()]),
                    sh_gen(&shared),
                    t0,
                );
                assert!(lock_shared(&shared).exact_pending.contains_key(&loc));
                let files = file_due(&shared, t0 + Duration::from_millis(250));
                assert_eq!(files.len(), 1);
                assert_eq!(files[0].path, a.to_string_lossy());
            }
        }
        // 真实 notify 端到端：根目录新增文件后应收到 workspace-dirs-changed。
        let dir = TempDir::new();
        let root_s = dir.path().to_string_lossy().into_owned();
        let state = FileWatcherState::default();
        let sink = TestSink::new();
        let sink_arc: Arc<dyn EventSink> = sink.clone();
        let resp = state
            .sync_watched_dirs_inner(Some(root_s.clone()), vec![root_s.clone()], sink_arc)
            .unwrap();
        assert_eq!(resp.watched, vec![root_s.clone()]);
        sink.wait_initial_tree_recheck(&root_s);
        let mut got = Vec::new();
        for round in 0..8 {
            std::thread::sleep(Duration::from_millis(150));
            let p = dir.path().join(format!("新文件{round}.md"));
            let _ = fs::write(&p, "x");
            got = sink.wait_dirs(Duration::from_millis(900));
            if !got.is_empty() {
                break;
            }
        }
        assert!(!got.is_empty(), "真实目录事件应触发 workspace-dirs-changed");
        assert_eq!(got[0].root, root_s);
        assert!(got[0].dirs.contains(&root_s));
        state.shutdown();
    }

    // ---------- 3. 系统事件组合 ----------

    #[test]
    fn event_kinds_filter_file_and_tree_branches() {
        let dir = TempDir::new();
        let root = dir.path().to_path_buf();
        let sub = root.join("sub");
        fs::create_dir_all(&sub).unwrap();
        let a = root.join("a.md");
        fs::write(&a, "a").unwrap();
        let shared = pure_shared();
        let loc = register_doc(&shared, &a);
        seed_verified(&shared, loc);
        let root_s = root.to_string_lossy().into_owned();
        register_tree(&shared, &root_s, &root, &[root.as_path(), sub.as_path()]);
        let gen = sh_gen(&shared);
        let t0 = Instant::now();
        // 1. 普通 Access 忽略
        apply_event(
            &shared,
            &ev(EventKind::Access(AccessKind::Open(AccessMode::Read)), &[a.as_path()]),
            gen,
            t0,
        );
        assert_no_pending(&shared);
        // 2. 文件数据写入：只进文件精确防抖，不触发树刷新
        apply_event(
            &shared,
            &ev(EventKind::Modify(ModifyKind::Data(DataChange::Content)), &[a.as_path()]),
            gen,
            t0,
        );
        {
            let sh = lock_shared(&shared);
            assert!(sh.exact_pending.contains_key(&loc));
            assert!(sh.tree_pending.is_empty());
            assert!(sh.dir_pending.is_empty());
        }
        clear_shared_pending(&shared);
        // 3. 元数据变化：文件与树都忽略
        apply_event(
            &shared,
            &ev(EventKind::Modify(ModifyKind::Metadata(MetadataKind::WriteTime)), &[a.as_path()]),
            gen,
            t0,
        );
        assert_no_pending(&shared);
        // 4. Windows 风格的不可细分修改 Modify(Any)：文件分支接受，树分支忽略普通文件
        apply_event(&shared, &ev(EventKind::Modify(ModifyKind::Any), &[a.as_path()]), gen, t0);
        {
            let sh = lock_shared(&shared);
            assert!(sh.exact_pending.contains_key(&loc));
            assert!(sh.tree_pending.is_empty());
        }
        clear_shared_pending(&shared);
        // 5. 普通无关文档的单纯写入：确认无别名关系时跳过
        let other = root.join("other.md");
        fs::write(&other, "x").unwrap();
        apply_event(
            &shared,
            &ev(EventKind::Modify(ModifyKind::Data(DataChange::Content)), &[other.as_path()]),
            gen,
            t0,
        );
        assert_no_pending(&shared);
        // 6. 新文稿创建：树刷新 + 目录级文件复核
        let new_doc = root.join("new.md");
        fs::write(&new_doc, "n").unwrap();
        apply_event(&shared, &ev(EventKind::Create(CreateKind::File), &[new_doc.as_path()]), gen, t0);
        {
            let sh = lock_shared(&shared);
            let root_id = dir_id_for(&sh, &root);
            assert!(sh.tree_pending.contains_key(&root_id));
            assert!(sh.dir_pending.contains_key(&root_id));
            assert!(sh.exact_pending.is_empty());
        }
        clear_shared_pending(&shared);
        // 7. 非文稿文件创建/删除：树按扩展过滤跳过
        let photo = root.join("photo.png");
        fs::write(&photo, "p").unwrap();
        apply_event(&shared, &ev(EventKind::Create(CreateKind::File), &[photo.as_path()]), gen, t0);
        assert!(lock_shared(&shared).tree_pending.is_empty());
        clear_shared_pending(&shared);
        fs::remove_file(&photo).unwrap();
        apply_event(&shared, &ev(EventKind::Remove(RemoveKind::File), &[photo.as_path()]), gen, t0);
        assert!(lock_shared(&shared).tree_pending.is_empty());
        clear_shared_pending(&shared);
        // 8. 类型未知的删除不能按扩展过滤
        apply_event(&shared, &ev(EventKind::Remove(RemoveKind::Any), &[photo.as_path()]), gen, t0);
        {
            let sh = lock_shared(&shared);
            let root_id = dir_id_for(&sh, &root);
            assert!(sh.tree_pending.contains_key(&root_id));
        }
        clear_shared_pending(&shared);
        // 9. 文件夹创建：树刷新
        let newdir = root.join("folder.md");
        fs::create_dir(&newdir).unwrap();
        apply_event(&shared, &ev(EventKind::Create(CreateKind::Folder), &[newdir.as_path()]), gen, t0);
        {
            let sh = lock_shared(&shared);
            let root_id = dir_id_for(&sh, &root);
            assert!(sh.tree_pending.contains_key(&root_id));
        }
        clear_shared_pending(&shared);
        // 10. Access 即使路径是目录也忽略
        apply_event(&shared, &ev(EventKind::Access(AccessKind::Any), &[sub.as_path()]), gen, t0);
        assert_no_pending(&shared);
    }

    #[test]
    fn rename_ends_filter_separately_and_single_end_defers_to_parent_recheck() {
        let dir = TempDir::new();
        let root = dir.path().to_path_buf();
        let sub = root.join("sub");
        fs::create_dir_all(&sub).unwrap();
        let a = root.join("a.md");
        fs::write(&a, "a").unwrap();
        let shared = pure_shared();
        let loc_a = register_doc(&shared, &a);
        seed_verified(&shared, loc_a);
        let root_s = root.to_string_lossy().into_owned();
        register_tree(&shared, &root_s, &root, &[root.as_path(), sub.as_path()]);
        let gen = sh_gen(&shared);
        let t0 = Instant::now();
        // 两端改名：两个端各自刷新一次，只合成一批。
        let old = root.join("old.md");
        let new = root.join("new.md");
        fs::write(&old, "x").unwrap();
        fs::write(&new, "y").unwrap();
        apply_event(
            &shared,
            &ev(EventKind::Modify(ModifyKind::Name(RenameMode::Both)), &[old.as_path(), new.as_path()]),
            gen,
            t0,
        );
        let dirs = tree_due(&shared, t0 + Duration::from_millis(400));
        assert_eq!(dirs.len(), 1);
        assert_eq!(dirs[0].root, root_s);
        assert_eq!(dirs[0].dirs, vec![root_s.clone()]);
        // 隐藏 → 可见：旧端隐藏被过滤，新端仍刷新。
        let hidden = root.join(".hidden.md");
        let visible = root.join("visible.md");
        apply_event(
            &shared,
            &ev(EventKind::Modify(ModifyKind::Name(RenameMode::To)), &[hidden.as_path(), visible.as_path()]),
            gen,
            t0,
        );
        let root_id = dir_id_for(&lock_shared(&shared), &root);
        assert!(lock_shared(&shared).tree_pending.contains_key(&root_id));
        clear_shared_pending(&shared);
        // 可见 → 隐藏：旧端可见仍刷新。
        apply_event(
            &shared,
            &ev(EventKind::Modify(ModifyKind::Name(RenameMode::From)), &[visible.as_path(), hidden.as_path()]),
            gen,
            t0,
        );
        let root_id = dir_id_for(&lock_shared(&shared), &root);
        assert!(lock_shared(&shared).tree_pending.contains_key(&root_id));
        clear_shared_pending(&shared);
        // 跨目录移动：两端分别通知各自父目录。
        let moved_from = sub.join("doc.md");
        let moved_to = root.join("doc.md");
        apply_event(
            &shared,
            &ev(EventKind::Modify(ModifyKind::Name(RenameMode::Both)), &[moved_from.as_path(), moved_to.as_path()]),
            gen,
            t0,
        );
        {
            let sh = lock_shared(&shared);
            let root_id = dir_id_for(&sh, &root);
            let sub_id = dir_id_for(&sh, &sub);
            assert!(sh.tree_pending.contains_key(&root_id));
            assert!(sh.tree_pending.contains_key(&sub_id));
        }
        clear_shared_pending(&shared);
        // 只报改名一端：文件分支改为父目录待复核标记，不直接排精确防抖。
        fs::write(&a, "changed").unwrap();
        apply_event(
            &shared,
            &ev(EventKind::Modify(ModifyKind::Name(RenameMode::From)), &[a.as_path()]),
            gen,
            t0,
        );
        {
            let sh = lock_shared(&shared);
            let root_id = dir_id_for(&sh, &root);
            assert!(sh.exact_pending.is_empty());
            assert!(sh.dir_pending.contains_key(&root_id));
            assert!(sh.tree_pending.contains_key(&root_id));
        }
        clear_shared_pending(&shared);
        apply_event(
            &shared,
            &ev(EventKind::Modify(ModifyKind::Name(RenameMode::To)), &[a.as_path()]),
            gen,
            t0,
        );
        {
            let sh = lock_shared(&shared);
            let root_id = dir_id_for(&sh, &root);
            assert!(sh.exact_pending.is_empty());
            assert!(sh.dir_pending.contains_key(&root_id));
        }
        clear_shared_pending(&shared);
        // 只有临时名：树不刷新，但允许内部复核原目标。
        let blue_tmp = root.join(".blue-1-2-3.tmp");
        apply_event(&shared, &ev(EventKind::Create(CreateKind::File), &[blue_tmp.as_path()]), gen, t0);
        {
            let sh = lock_shared(&shared);
            let root_id = dir_id_for(&sh, &root);
            assert!(sh.tree_pending.is_empty());
            assert!(sh.dir_pending.contains_key(&root_id));
        }
        clear_shared_pending(&shared);
        let blue_bak = root.join(".blue-1-2-3.bak");
        apply_event(&shared, &ev(EventKind::Remove(RemoveKind::Any), &[blue_bak.as_path()]), gen, t0);
        {
            let sh = lock_shared(&shared);
            let root_id = dir_id_for(&sh, &root);
            assert!(sh.tree_pending.is_empty());
            assert!(sh.dir_pending.contains_key(&root_id));
        }
        clear_shared_pending(&shared);
        // 改名一端是临时名，一端是正常文稿：可见新端照常刷新树。
        let tmp2 = root.join(".blue-9-9-9.tmp");
        let real2 = root.join("real2.md");
        apply_event(
            &shared,
            &ev(EventKind::Modify(ModifyKind::Name(RenameMode::Both)), &[tmp2.as_path(), real2.as_path()]),
            gen,
            t0,
        );
        let dirs = tree_due(&shared, t0 + Duration::from_millis(400));
        assert_eq!(dirs.len(), 1);
        assert_eq!(dirs[0].dirs, vec![root_s.clone()]);
    }

    #[test]
    fn temp_names_only_recheck_and_notify_when_target_state_changed() {
        let dir = TempDir::new();
        let root = dir.path().to_path_buf();
        let a = root.join("a.md");
        fs::write(&a, "v1").unwrap();
        let shared = pure_shared();
        let loc = register_doc(&shared, &a);
        seed_verified(&shared, loc);
        let gen = sh_gen(&shared);
        let t0 = Instant::now();
        let tmp1 = root.join(".blue-1-2-3.tmp");
        apply_event(
            &shared,
            &ev(EventKind::Modify(ModifyKind::Data(DataChange::Content)), &[tmp1.as_path()]),
            gen,
            t0,
        );
        assert!(file_due(&shared, t0 + Duration::from_millis(250)).is_empty());
        // 目标真的变了：临时名事件经防抖只通知原显示路径一次。
        fs::write(&a, "v2").unwrap();
        let t1 = t0 + Duration::from_secs(1);
        apply_event(&shared, &ev(EventKind::Create(CreateKind::File), &[tmp1.as_path()]), gen, t1);
        let files = file_due(&shared, t1 + Duration::from_millis(250));
        assert_eq!(files.len(), 1);
        assert_eq!(files[0].path, a.to_string_lossy());
        assert_eq!(files[0].kind, "modified");
        // 目标没再变：重复的临时名事件不再通知。
        let tmp2 = root.join(".blue-9-9-9.tmp");
        let t2 = t1 + Duration::from_secs(1);
        apply_event(&shared, &ev(EventKind::Create(CreateKind::File), &[tmp2.as_path()]), gen, t2);
        assert!(file_due(&shared, t2 + Duration::from_millis(250)).is_empty());
        // 其它编辑器风格的临时文件写入：不制造冲突。
        let swp = root.join("a.md.swp");
        let t3 = t2 + Duration::from_secs(1);
        apply_event(
            &shared,
            &ev(EventKind::Modify(ModifyKind::Data(DataChange::Content)), &[swp.as_path()]),
            gen,
            t3,
        );
        assert!(file_due(&shared, t3 + Duration::from_millis(250)).is_empty());
        // 临时文件改名成已登记文稿：新端精确命中原路径。
        let swap = root.join("swap.md");
        fs::write(&swap, "v3").unwrap();
        let t4 = t3 + Duration::from_secs(1);
        apply_event(
            &shared,
            &ev(EventKind::Modify(ModifyKind::Name(RenameMode::Both)), &[swap.as_path(), a.as_path()]),
            gen,
            t4,
        );
        let files = file_due(&shared, t4 + Duration::from_millis(250));
        assert_eq!(files.len(), 1);
        assert_eq!(files[0].path, a.to_string_lossy());
        assert_eq!(files[0].kind, "modified");
    }

    #[test]
    fn tree_noise_names_are_ignored_but_explicit_docs_in_heavy_dirs_still_work() {
        let dir = TempDir::new();
        let root = dir.path().to_path_buf();
        let root_s = root.to_string_lossy().into_owned();
        let shared = pure_shared();
        register_tree(&shared, &root_s, &root, &[root.as_path()]);
        let gen = sh_gen(&shared);
        let t0 = Instant::now();
        for name in [
            ".git",
            ".cache",
            "node_modules",
            "target",
            "dist",
            "x.assets",
            ".blue-1-2-3.tmp",
            ".blue-1-2-3.bak",
            ".hidden.md",
        ] {
            let p = root.join(name);
            apply_event(&shared, &ev(EventKind::Create(CreateKind::Any), &[p.as_path()]), gen, t0);
        }
        assert!(lock_shared(&shared).tree_pending.is_empty(), "树噪声不能触发刷新");
        let heavy_dir = root.join("node_modules");
        fs::create_dir_all(&heavy_dir).unwrap();
        let doc = heavy_dir.join("pkg.md");
        fs::write(&doc, "package").unwrap();
        let loc = register_doc(&shared, &doc);
        seed_verified(&shared, loc);
        let t1 = t0 + Duration::from_secs(1);
        fs::write(&doc, "changed").unwrap();
        apply_event(
            &shared,
            &ev(EventKind::Modify(ModifyKind::Data(DataChange::Content)), &[doc.as_path()]),
            gen,
            t1,
        );
        assert!(lock_shared(&shared).exact_pending.contains_key(&loc));
        let files = file_due(&shared, t1 + Duration::from_millis(250));
        assert_eq!(files.len(), 1);
        assert_eq!(files[0].path, doc.to_string_lossy());
        // 点开头文稿显式打开后同样能收到通知。
        let dotdoc = root.join(".notes.md");
        fs::write(&dotdoc, "n").unwrap();
        let dotloc = register_doc(&shared, &dotdoc);
        seed_verified(&shared, dotloc);
        let t2 = t1 + Duration::from_secs(1);
        fs::write(&dotdoc, "n2").unwrap();
        apply_event(
            &shared,
            &ev(EventKind::Modify(ModifyKind::Data(DataChange::Content)), &[dotdoc.as_path()]),
            gen,
            t2,
        );
        assert!(lock_shared(&shared).exact_pending.contains_key(&dotloc));
        let files = file_due(&shared, t2 + Duration::from_millis(250));
        assert_eq!(files.len(), 1);
        assert_eq!(files[0].path, dotdoc.to_string_lossy());
    }

    #[test]
    fn rescan_flag_error_and_missing_paths_schedule_global_recheck_once() {
        let dir = TempDir::new();
        let root = dir.path().to_path_buf();
        let a = root.join("a.md");
        fs::write(&a, "a").unwrap();
        let shared = pure_shared();
        let loc = register_doc(&shared, &a);
        let root_s = root.to_string_lossy().into_owned();
        register_tree(&shared, &root_s, &root, &[root.as_path()]);
        let gen = sh_gen(&shared);
        let t0 = Instant::now();
        // need_rescan 标志：合并一次全量复查，不重复安排。
        let flagged = Event::new(EventKind::Any).add_path(a.clone()).set_flag(Flag::Rescan);
        apply_event(&shared, &flagged, gen, t0);
        {
            let sh = lock_shared(&shared);
            let root_id = dir_id_for(&sh, &root);
            assert!(sh.dir_pending.contains_key(&root_id));
            assert!(sh.tree_pending.contains_key(&root_id));
        }
        clear_shared_pending(&shared);
        // 缺路径的非访问事件同样合并复查。
        apply_event(&shared, &Event::new(EventKind::Any), gen, t0);
        {
            let sh = lock_shared(&shared);
            assert_eq!(sh.dir_pending.len(), 1);
            assert_eq!(sh.tree_pending.len(), 1);
        }
        clear_shared_pending(&shared);
        // 与任何已登记目录无关的路径不触发全量扫描。
        let outside = TempDir::new();
        let stranger = outside.join("x.md");
        fs::write(&stranger, "x").unwrap();
        apply_event(&shared, &ev(EventKind::Create(CreateKind::File), &[stranger.as_path()]), gen, t0);
        assert_no_pending(&shared);
        // 正常精确事件仍只排自己的防抖。
        apply_event(
            &shared,
            &ev(EventKind::Modify(ModifyKind::Data(DataChange::Content)), &[a.as_path()]),
            gen,
            t0,
        );
        assert!(lock_shared(&shared).exact_pending.contains_key(&loc));
    }

    // ---------- 4. 防抖边界（可控时钟） ----------

    #[test]
    fn debounce_windows_tail_merge_and_continuous_write_cap_use_fixed_boundaries() {
        let dir = TempDir::new();
        let root = dir.path().to_path_buf();
        let a = root.join("a.md");
        fs::write(&a, "v").unwrap();
        let shared = pure_shared();
        let loc = register_doc(&shared, &a);
        seed_verified(&shared, loc);
        let root_s = root.to_string_lossy().into_owned();
        register_tree(&shared, &root_s, &root, &[root.as_path()]);
        let gen = sh_gen(&shared);
        let t0 = Instant::now();
        assert_eq!(next_deadline(&shared, gen), None, "无待办时不应有定时唤醒");
        // 文件：250 ms 边界前后。
        apply_event(
            &shared,
            &ev(EventKind::Modify(ModifyKind::Data(DataChange::Content)), &[a.as_path()]),
            gen,
            t0,
        );
        assert_eq!(next_deadline(&shared, gen), Some(t0 + Duration::from_millis(250)));
        assert!(file_due(&shared, t0 + Duration::from_millis(249)).is_empty());
        assert_eq!(file_due(&shared, t0 + Duration::from_millis(250)).len(), 1);
        assert_eq!(next_deadline(&shared, gen), None);
        assert!(lock_shared(&shared).exact_pending.is_empty());
        // 文件连续写入：尾部合并，从第一条起最迟 1,200 ms 处理一次。
        let first = t0 + Duration::from_secs(5);
        apply_event(
            &shared,
            &ev(EventKind::Modify(ModifyKind::Data(DataChange::Content)), &[a.as_path()]),
            gen,
            first,
        );
        for step in [300u64, 600, 900, 1100] {
            let at = first + Duration::from_millis(step);
            apply_event(
                &shared,
                &ev(EventKind::Modify(ModifyKind::Data(DataChange::Content)), &[a.as_path()]),
                gen,
                at,
            );
        }
        assert_eq!(next_deadline(&shared, gen), Some(first + Duration::from_millis(1200)));
        assert!(file_due(&shared, first + Duration::from_millis(1199)).is_empty());
        let emitted = file_due(&shared, first + Duration::from_millis(1200));
        assert_eq!(emitted.len(), 1, "连续写入只处理一次");
        // 树：400 ms 边界前后；同级创建也会排目录级文件复核（250 ms），先到期的先处理。
        let tree_t0 = first + Duration::from_secs(5);
        let new_file = root.join("b.md");
        fs::write(&new_file, "b").unwrap();
        apply_event(&shared, &ev(EventKind::Create(CreateKind::File), &[new_file.as_path()]), gen, tree_t0);
        assert_eq!(next_deadline(&shared, gen), Some(tree_t0 + Duration::from_millis(250)));
        let early = process_due(&shared, gen, tree_t0 + Duration::from_millis(250));
        assert!(early.is_empty(), "未变化的文档复核不产生通知");
        assert_eq!(next_deadline(&shared, gen), Some(tree_t0 + Duration::from_millis(400)));
        assert!(tree_due(&shared, tree_t0 + Duration::from_millis(399)).is_empty());
        let dirs = tree_due(&shared, tree_t0 + Duration::from_millis(400));
        assert_eq!(dirs.len(), 1);
        assert_eq!(dirs[0].root, root_s);
        assert_eq!(dirs[0].dirs, vec![root_s.clone()]);
        // 连续树事件：首条后 1,200 ms 封顶。
        let tree_t1 = tree_t0 + Duration::from_secs(5);
        for step in [0u64, 350, 700, 1000, 1150] {
            let at = tree_t1 + Duration::from_millis(step);
            apply_event(&shared, &ev(EventKind::Create(CreateKind::File), &[new_file.as_path()]), gen, at);
        }
        assert_eq!(next_deadline(&shared, gen), Some(tree_t1 + Duration::from_millis(1200)));
        assert!(tree_due(&shared, tree_t1 + Duration::from_millis(1199)).is_empty());
        assert_eq!(tree_due(&shared, tree_t1 + Duration::from_millis(1200)).len(), 1);
        assert_eq!(next_deadline(&shared, gen), None);
        assert_no_pending(&shared);
        // 目录级文件复核：250 ms 边界，内容没变不通知。
        let dir_t0 = tree_t1 + Duration::from_secs(5);
        let tmp = root.join(".blue-1-2-3.tmp");
        apply_event(
            &shared,
            &ev(EventKind::Modify(ModifyKind::Data(DataChange::Content)), &[tmp.as_path()]),
            gen,
            dir_t0,
        );
        let root_id = dir_id_for(&lock_shared(&shared), &root);
        assert!(lock_shared(&shared).dir_pending.contains_key(&root_id));
        assert!(file_due(&shared, dir_t0 + Duration::from_millis(249)).is_empty());
        assert!(file_due(&shared, dir_t0 + Duration::from_millis(250)).is_empty());
        assert_no_pending(&shared);
    }

    // ---------- 4. 目录名额、资源生命周期与退出 ----------

    #[test]
    fn tree_sync_keeps_32_physical_dirs_and_skips_depth_noise_and_links() {
        let dir = TempDir::new();
        let root = dir.path().to_path_buf();
        let root_s = root.to_string_lossy().into_owned();
        let mut dirs_input = vec![root_s.clone()];
        for i in 0..40 {
            let p = root.join(format!("d{i:02}"));
            fs::create_dir(&p).unwrap();
            dirs_input.push(p.to_string_lossy().into_owned());
        }
        let deep = root.join("d00").join("d00a").join("d00a1");
        fs::create_dir_all(&deep).unwrap();
        dirs_input.push(deep.to_string_lossy().into_owned());
        for name in [".git", ".cache", "node_modules", "target", "dist", "x.assets"] {
            let p = root.join(name);
            fs::create_dir(&p).unwrap();
            dirs_input.push(p.to_string_lossy().into_owned());
        }
        let (state, ctrl) = fake_state();
        let sink: Arc<dyn EventSink> = TestSink::new();
        let resp = state
            .sync_watched_dirs_inner(Some(root_s.clone()), dirs_input.clone(), sink.clone())
            .unwrap();
        assert!(resp.failed.is_empty(), "{:?}", resp.failed);
        assert_eq!(resp.watched.len(), 32);
        assert_eq!(resp.watched[0], root_s);
        assert_eq!(resp.watched[1], root.join("d00").to_string_lossy());
        assert_eq!(resp.watched[31], root.join("d30").to_string_lossy());
        assert_eq!(ctrl.watched().len(), 32);
        assert!(ctrl.all_non_recursive(), "底层只做非递归监听");
        for hidden in ["d31", ".git", ".cache", "node_modules", "target", "dist", "x.assets"] {
            assert!(
                !resp.watched.iter().any(|w| w.ends_with(hidden)),
                "{hidden} 不应生效"
            );
        }
        assert!(!resp.watched.iter().any(|w| w.ends_with("d00a1")), "深度 3 不实时监听");
        // 相同集合重复提交（换序）：不新增底层注册调用，结果一致。
        let calls_before = ctrl.watch_attempts();
        let mut reversed = dirs_input.clone();
        reversed.reverse();
        let again = state
            .sync_watched_dirs_inner(Some(root_s.clone()), reversed, sink.clone())
            .unwrap();
        assert_eq!(again.watched, resp.watched);
        assert!(again.failed.is_empty());
        assert_eq!(ctrl.watch_attempts(), calls_before, "同目标成功不重发底层注册");
        // 同一物理目录的另一种写法：只占一个名额，仍列入生效清单。
        let alt_root = format!("{root_s}/.");
        let alt_resp = state
            .sync_watched_dirs_inner(Some(root_s.clone()), vec![root_s.clone(), alt_root.clone()], sink.clone())
            .unwrap();
        assert_eq!(alt_resp.watched, vec![root_s.clone(), alt_root]);
        assert!(alt_resp.failed.is_empty());
        assert_eq!(ctrl.watched().len(), 1, "另一种根写法合并到同一物理目录");
        let _unwatch_attempts = ctrl.unwatch_attempts();
        #[cfg(not(target_os = "macos"))]
        assert_eq!(_unwatch_attempts, 31, "退掉不再需要的 31 个旧树目录");
        // 清理：空集合关闭，末次释放销毁 watcher 与分发线程。
        let closed = state.sync_watched_dirs_inner(None, Vec::new(), sink).unwrap();
        assert!(closed.watched.is_empty() && closed.failed.is_empty());
        assert!(ctrl.watched().is_empty());
        assert_eq!(ctrl.alive(), 0);
        assert!(!state
            .lock_inner()
            .last_thread_alive
            .as_ref()
            .unwrap()
            .load(Ordering::Acquire));
    }

    #[cfg(unix)]
    #[test]
    fn tree_sync_excludes_symlinked_child_directories_and_outside_root() {
        use std::os::unix::fs::symlink;
        let dir = TempDir::new();
        let root = dir.path().to_path_buf();
        let root_s = root.to_string_lossy().into_owned();
        let sub = root.join("sub");
        fs::create_dir(&sub).unwrap();
        let outside = TempDir::new();
        let escape = root.join("escape");
        symlink(outside.path(), &escape).unwrap();
        let (state, ctrl) = fake_state();
        let sink: Arc<dyn EventSink> = TestSink::new();
        let resp = state
            .sync_watched_dirs_inner(
                Some(root_s.clone()),
                vec![root_s.clone(), sub.to_string_lossy().into_owned(), escape.to_string_lossy().into_owned()],
                sink.clone(),
            )
            .unwrap();
        assert_eq!(resp.watched, vec![root_s.clone(), sub.to_string_lossy().into_owned()]);
        assert!(resp.failed.is_empty(), "链接与越界属于明确排除项，不列失败");
        assert_eq!(ctrl.watched().len(), 2);
        // 根目录自身是点开头目录：整支不监听。
        let hidden_root = root.join(".hidden-root");
        fs::create_dir(&hidden_root).unwrap();
        let hidden_s = hidden_root.to_string_lossy().into_owned();
        let resp = state
            .sync_watched_dirs_inner(Some(hidden_s.clone()), vec![hidden_s.clone()], sink.clone())
            .unwrap();
        assert!(resp.watched.is_empty() && resp.failed.is_empty());
        assert_eq!(ctrl.watched().len(), 0, "旧树引用应被释放");
        state.shutdown();
        assert_eq!(ctrl.alive(), 0);
    }

    #[test]
    fn sync_validation_rejects_invalid_targets_without_changing_state() {
        let dir = TempDir::new();
        let root = dir.path().to_path_buf();
        let root_s = root.to_string_lossy().into_owned();
        let sub = root.join("sub");
        fs::create_dir(&sub).unwrap();
        let sub_s = sub.to_string_lossy().into_owned();
        let (state, ctrl) = fake_state();
        let sink: Arc<dyn EventSink> = TestSink::new();
        let ok = state
            .sync_watched_dirs_inner(Some(root_s.clone()), vec![root_s.clone(), sub_s.clone()], sink.clone())
            .unwrap();
        assert_eq!(ok.watched, vec![root_s.clone(), sub_s.clone()]);
        let calls_before = ctrl.watch_attempts();
        let outside = TempDir::new();
        let outside_s = outside.path().to_string_lossy().into_owned();
        let sibling = format!("{root_s}-other");
        let cases: Vec<(Option<String>, Vec<String>)> = vec![
            (None, vec![root_s.clone()]),
            (Some(String::new()), vec![root_s.clone()]),
            (Some("relative/dir".into()), vec!["relative/dir".into()]),
            (Some(root_s.clone()), vec![sub_s.clone()]),
            (Some(root_s.clone()), vec![root_s.clone(), format!("{root_s}\0bad")]),
            (Some(format!("{root_s}\0")), vec![root_s.clone()]),
            (Some(root_s.clone()), vec![root_s.clone(), "relative.md".into()]),
            (Some(root_s.clone()), vec![root_s.clone(), outside_s.clone()]),
            (Some(root_s.clone()), vec![root_s.clone(), format!("{root_s}/../escape")]),
            (Some(format!("{root_s}/../root")), vec![root_s.clone()]),
            (Some(root_s.clone()), vec![root_s.clone(), String::new()]),
            (Some(root_s.clone()), vec![root_s.clone(), sibling]),
        ];
        for (r, d) in cases {
            let err = state.sync_watched_dirs_inner(r, d.clone(), sink.clone()).unwrap_err();
            assert_eq!(err, INVALID_TREE_PATH, "输入 {d:?} 应整次拒绝");
        }
        // 旧集合原样保留，未多调用底层注册
        let still = state
            .sync_watched_dirs_inner(Some(root_s.clone()), vec![sub_s.clone(), root_s.clone()], sink.clone())
            .unwrap();
        assert_eq!(still.watched, vec![root_s.clone(), sub_s.clone()]);
        assert!(still.failed.is_empty());
        assert_eq!(ctrl.watch_attempts(), calls_before);
        // 根目录实际不存在：释放旧树引用，返回根失败
        let missing_root = root.join("missing-root");
        let missing_s = missing_root.to_string_lossy().into_owned();
        let resp = state
            .sync_watched_dirs_inner(Some(missing_s.clone()), vec![missing_s.clone()], sink.clone())
            .unwrap();
        assert!(resp.watched.is_empty());
        assert_eq!(resp.failed, vec![missing_s]);
        assert!(ctrl.watched().is_empty());
        assert_eq!(ctrl.alive(), 0);
        state.shutdown();
    }

    #[test]
    fn close_releases_resources_and_shutdown_blocks_late_commands() {
        let dir = TempDir::new();
        let root = dir.path().to_path_buf();
        let root_s = root.to_string_lossy().into_owned();
        let a = root.join("a.md");
        fs::write(&a, "a").unwrap();
        let a_s = a.to_string_lossy().into_owned();
        let (state, ctrl) = fake_state();
        let sink: Arc<dyn EventSink> = TestSink::new();
        state.watch_impl(&a_s, sink.clone()).unwrap();
        let resp = state
            .sync_watched_dirs_inner(Some(root_s.clone()), vec![root_s.clone()], sink.clone())
            .unwrap();
        assert_eq!(resp.watched, vec![root_s.clone()]);
        assert_eq!(ctrl.watched().len(), 1, "文件父目录与树根是同一物理目录，只注册一次");
        assert_eq!(ctrl.alive(), 1);
        // 分发线程可能刚创建，稍等它真正跑起来再确认存活标记。
        let alive_deadline = Instant::now() + Duration::from_secs(2);
        loop {
            let alive = state
                .lock_inner()
                .last_thread_alive
                .as_ref()
                .is_some_and(|flag| flag.load(Ordering::Acquire));
            if alive || Instant::now() >= alive_deadline {
                assert!(alive, "分发线程应已启动");
                break;
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        // 关闭工作区只退树引用，文档仍监听
        let closed = state.sync_watched_dirs_inner(None, Vec::new(), sink.clone()).unwrap();
        assert!(closed.watched.is_empty() && closed.failed.is_empty());
        assert_eq!(ctrl.watched().len(), 1);
        assert_eq!(ctrl.alive(), 1);
        assert!(lock_shared(&state.shared_arc()).root_display.is_none());
        // 再注销文档：表清空，watcher 与分发线程一并销毁
        state.unwatch_impl(&a_s).unwrap();
        {
            let guard = state.lock_inner();
            assert!(guard.handle.is_none());
            let sh = lock_shared(&guard.shared);
            assert!(sh.dirs.is_empty());
            assert!(sh.suppress.is_empty());
            assert!(sh.exact_pending.is_empty() && sh.dir_pending.is_empty() && sh.tree_pending.is_empty());
        }
        assert_eq!(ctrl.alive(), 0);
        assert!(!state
            .lock_inner()
            .last_thread_alive
            .as_ref()
            .unwrap()
            .load(Ordering::Acquire));
        assert!(ctrl.watched().is_empty());
        // 退出幂等；退出后迟到命令不得再次启动线程或 watcher
        let created = ctrl.create_count();
        state.shutdown();
        state.shutdown();
        assert!(state.watch_impl(&a_s, sink.clone()).is_err());
        assert_eq!(
            state
                .sync_watched_dirs_inner(Some(root_s.clone()), vec![root_s.clone()], sink.clone())
                .unwrap_err(),
            WATCH_FAILED
        );
        state.unwatch_impl(&a_s).unwrap();
        assert!(state.mark_internal_write_fingerprint(&a, "x").is_none());
        assert_eq!(ctrl.create_count(), created);
        assert_eq!(ctrl.alive(), 0);
        assert!(state.lock_inner().handle.is_none());
    }

    #[test]
    fn file_and_tree_share_parent_watcher_in_either_order_and_retry_partial_failures() {
        let dir = TempDir::new();
        let root = dir.path().to_path_buf();
        let root_s = root.to_string_lossy().into_owned();
        let root_real = fs::canonicalize(&root).unwrap();
        let sub = root.join("sub");
        fs::create_dir(&sub).unwrap();
        let sub_s = sub.to_string_lossy().into_owned();
        let sub_real = fs::canonicalize(&sub).unwrap();
        let a = root.join("a.md");
        fs::write(&a, "a").unwrap();
        let a_s = a.to_string_lossy().into_owned();
        // 顺序一：树先启动，再登记同一父目录里的文档 → 文档不新增注册
        let (state, ctrl) = fake_state();
        let sink: Arc<dyn EventSink> = TestSink::new();
        let resp = state
            .sync_watched_dirs_inner(Some(root_s.clone()), vec![root_s.clone()], sink.clone())
            .unwrap();
        assert_eq!(resp.watched, vec![root_s.clone()]);
        assert_eq!(ctrl.watch_attempts(), 1);
        assert_eq!(ctrl.watched(), vec![root_real.clone()]);
        state.watch_impl(&a_s, sink.clone()).unwrap();
        assert_eq!(ctrl.watch_attempts(), 1, "同一父目录文件与树共用一次注册");
        // 单文件已登记时重复登记：幂等且零系统注册调用
        state.watch_impl(&a_s, sink.clone()).unwrap();
        assert_eq!(ctrl.watch_attempts(), 1);
        // 退树引用后文件仍在监听
        let closed = state.sync_watched_dirs_inner(None, Vec::new(), sink.clone()).unwrap();
        assert!(closed.watched.is_empty() && closed.failed.is_empty());
        assert_eq!(ctrl.watched(), vec![root_real.clone()]);
        assert_eq!(ctrl.alive(), 1);
        state.unwatch_impl(&a_s).unwrap();
        assert!(ctrl.watched().is_empty());
        assert_eq!(ctrl.alive(), 0);
        assert!(state.lock_inner().handle.is_none());
        // 顺序二：单文件先启动，再加树 → 同一父目录不重复注册
        state.watch_impl(&a_s, sink.clone()).unwrap();
        let attempts = ctrl.watch_attempts();
        assert_eq!(attempts, 2);
        let resp = state
            .sync_watched_dirs_inner(Some(root_s.clone()), vec![root_s.clone()], sink.clone())
            .unwrap();
        assert_eq!(resp.watched, vec![root_s.clone()]);
        assert_eq!(ctrl.watch_attempts(), attempts);
        // 部分失败：子目录临时注册失败，根继续生效；重试同一集合只补失败项
        ctrl.set_fail_watch(&[sub_real.as_path()]);
        let resp = state
            .sync_watched_dirs_inner(Some(root_s.clone()), vec![root_s.clone(), sub_s.clone()], sink.clone())
            .unwrap();
        assert_eq!(resp.watched, vec![root_s.clone()]);
        assert_eq!(resp.failed, vec![sub_s.clone()]);
        let calls = ctrl.watch_attempts();
        ctrl.set_fail_watch(&[]);
        let retry = state
            .sync_watched_dirs_inner(Some(root_s.clone()), vec![root_s.clone(), sub_s.clone()], sink.clone())
            .unwrap();
        assert_eq!(retry.watched, vec![root_s.clone(), sub_s.clone()]);
        assert!(retry.failed.is_empty());
        assert_eq!(ctrl.watch_attempts(), calls + 1, "只重试之前失败的目录");
        // 清理：先关树再注销文档
        state.sync_watched_dirs_inner(None, Vec::new(), sink.clone()).unwrap();
        state.unwatch_impl(&a_s).unwrap();
        assert!(ctrl.watched().is_empty());
        assert_eq!(ctrl.alive(), 0);
    }

    #[test]
    fn unwatch_failure_rebuilds_and_recovers_after_partial_and_total_creation_failures() {
        let dir = TempDir::new();
        let root = dir.path().to_path_buf();
        let root_s = root.to_string_lossy().into_owned();
        let root_real = fs::canonicalize(&root).unwrap();
        let sub = root.join("sub");
        let sub2 = root.join("sub2");
        fs::create_dir(&sub).unwrap();
        fs::create_dir(&sub2).unwrap();
        let sub_s = sub.to_string_lossy().into_owned();
        let sub_real = fs::canonicalize(&sub).unwrap();
        let sub2_s = sub2.to_string_lossy().into_owned();
        let sub2_real = fs::canonicalize(&sub2).unwrap();
        let (state, ctrl) = fake_state();
        let sink: Arc<dyn EventSink> = TestSink::new();
        let resp = state
            .sync_watched_dirs_inner(Some(root_s.clone()), vec![root_s.clone(), sub_s.clone()], sink.clone())
            .unwrap();
        assert_eq!(resp.watched.len(), 2);
        assert_eq!(ctrl.alive(), 1);
        assert_eq!(ctrl.watch_attempts(), 2);
        // 解绑失败：按最终物理集合新建替代 watcher，注册剩余根目录后交换并释放旧实例。
        ctrl.set_fail_unwatch(&[sub_real.as_path()]);
        let resp = state
            .sync_watched_dirs_inner(Some(root_s.clone()), vec![root_s.clone()], sink.clone())
            .unwrap();
        assert_eq!(resp.watched, vec![root_s.clone()]);
        assert!(resp.failed.is_empty());
        assert_eq!(ctrl.create_count(), 2, "只走一次替代 watcher 重建");
        assert_eq!(ctrl.alive(), 1, "旧实例已销毁");
        assert_eq!(ctrl.watched(), vec![root_real.clone()]);
        assert_eq!(ctrl.watch_attempts(), 3, "替代实例只注册剩余的根目录");
        ctrl.set_fail_unwatch(&[]);
        // 替代实例部分注册失败：成功项保留，失败项标为待重试并保留逻辑引用。
        let resp = state
            .sync_watched_dirs_inner(Some(root_s.clone()), vec![root_s.clone(), sub_s.clone()], sink.clone())
            .unwrap();
        assert_eq!(resp.watched.len(), 2);
        let resp = state
            .sync_watched_dirs_inner(
                Some(root_s.clone()),
                vec![root_s.clone(), sub_s.clone(), sub2_s.clone()],
                sink.clone(),
            )
            .unwrap();
        assert_eq!(resp.watched.len(), 3);
        ctrl.set_fail_unwatch(&[sub2_real.as_path()]);
        ctrl.set_fail_watch(&[root_real.as_path()]);
        let resp = state
            .sync_watched_dirs_inner(Some(root_s.clone()), vec![root_s.clone(), sub_s.clone()], sink.clone())
            .unwrap();
        assert_eq!(resp.watched, vec![sub_s.clone()]);
        assert_eq!(resp.failed, vec![root_s.clone()]);
        assert_eq!(ctrl.create_count(), 3);
        assert_eq!(ctrl.alive(), 1);
        {
            let guard = state.lock_inner();
            let sh = lock_shared(&guard.shared);
            let root_id = dir_id_for(&sh, &root);
            let entry = sh.dirs.get(&root_id).unwrap();
            assert!(entry.tree_refs.iter().any(|r| r.display == root_s));
            assert!(!entry.active, "注册失败的目录保留逻辑引用，等待重试");
        }
        // 清除失败后重试同一集合：在现有替代实例上补注册，不再新建实例。
        ctrl.set_fail_watch(&[]);
        let attempts = ctrl.watch_attempts();
        let resp = state
            .sync_watched_dirs_inner(Some(root_s.clone()), vec![root_s.clone(), sub_s.clone()], sink.clone())
            .unwrap();
        assert_eq!(resp.watched, vec![root_s.clone(), sub_s.clone()]);
        assert!(resp.failed.is_empty());
        assert_eq!(ctrl.create_count(), 3);
        assert_eq!(ctrl.watch_attempts(), attempts + 1);
        // 替代实例完全不能创建：释放包含已撤销目录的旧实例，保留未撤销的逻辑引用并登记失败。
        ctrl.set_fail_create(true);
        ctrl.set_fail_unwatch(&[sub_real.as_path()]);
        let before = ctrl.create_count();
        let resp = state
            .sync_watched_dirs_inner(Some(root_s.clone()), vec![root_s.clone()], sink.clone())
            .unwrap();
        assert!(resp.watched.is_empty());
        assert_eq!(resp.failed, vec![root_s.clone()]);
        assert!(ctrl.create_count() > before);
        assert_eq!(ctrl.alive(), 0, "旧实例必须释放，不能继续保留已撤销目录的句柄");
        {
            let guard = state.lock_inner();
            assert!(guard.handle.is_none());
            let sh = lock_shared(&guard.shared);
            let root_id = dir_id_for(&sh, &root);
            let entry = sh.dirs.get(&root_id).unwrap();
            assert!(entry.tree_refs.iter().any(|r| r.display == root_s));
            assert!(!entry.active);
        }
        // 恢复后下一次同步重新挂载
        ctrl.set_fail_create(false);
        ctrl.set_fail_unwatch(&[]);
        let before = ctrl.create_count();
        let resp = state
            .sync_watched_dirs_inner(Some(root_s.clone()), vec![root_s.clone()], sink.clone())
            .unwrap();
        assert_eq!(resp.watched, vec![root_s.clone()]);
        assert!(resp.failed.is_empty());
        assert_eq!(ctrl.create_count(), before + 1);
        assert_eq!(ctrl.alive(), 1);
        let closed = state.sync_watched_dirs_inner(None, Vec::new(), sink).unwrap();
        assert!(closed.watched.is_empty());
        assert_eq!(ctrl.alive(), 0);
    }

    #[test]
    fn first_watch_failure_is_recycled_and_channel_overflow_sets_rescan() {
        let dir = TempDir::new();
        let root = dir.path().to_path_buf();
        let root_real = fs::canonicalize(&root).unwrap();
        let root_s = root.to_string_lossy().into_owned();
        let a = root.join("a.md");
        fs::write(&a, "a").unwrap();
        let a_s = a.to_string_lossy().into_owned();
        let (state, ctrl) = fake_state();
        let sink: Arc<dyn EventSink> = TestSink::new();
        ctrl.set_fail_watch(&[root_real.as_path()]);
        let err = state.watch_impl(&a_s, sink.clone()).unwrap_err();
        assert!(err.contains("监听目录失败"), "{err}");
        {
            let guard = state.lock_inner();
            assert!(guard.handle.is_none(), "首次失败且无其他登记应立即回收 watcher");
            assert!(lock_shared(&guard.shared).dirs.is_empty());
        }
        assert_eq!(ctrl.alive(), 0);
        assert_eq!(ctrl.watched().len(), 0);
        // 重试同一路径可恢复
        ctrl.set_fail_watch(&[]);
        state.watch_impl(&a_s, sink.clone()).unwrap();
        assert_eq!(ctrl.alive(), 1);
        assert_eq!(ctrl.watched(), vec![root_real.clone()]);
        state.unwatch_impl(&a_s).unwrap();
        assert_eq!(ctrl.alive(), 0);
        // 初始化失败返回原有错误文案且不留残留
        let (state2, ctrl2) = fake_state();
        ctrl2.set_fail_create(true);
        let err = state2.watch_impl(&a_s, sink.clone()).unwrap_err();
        assert!(err.starts_with("初始化文件监听失败"), "{err}");
        assert!(state2.lock_inner().handle.is_none());
        assert!(lock_shared(&state2.shared_arc()).dirs.is_empty());
        assert_eq!(ctrl2.alive(), 0);
        // 树首次注册整体初始化失败：拒绝 WATCH_FAILED
        let resp = state2
            .sync_watched_dirs_inner(Some(root_s.clone()), vec![root_s.clone()], sink.clone())
            .unwrap_err();
        assert_eq!(resp, WATCH_FAILED);
        // 根目录首次注册监听失败：释放本次树引用并回收 watcher，返回根失败
        let (state_root_fail, ctrl_root_fail) = fake_state();
        ctrl_root_fail.set_fail_watch(&[root_real.as_path()]);
        let resp = state_root_fail
            .sync_watched_dirs_inner(Some(root_s.clone()), vec![root_s.clone()], sink.clone())
            .unwrap();
        assert!(resp.watched.is_empty());
        assert_eq!(resp.failed, vec![root_s.clone()]);
        assert!(lock_shared(&state_root_fail.shared_arc()).dirs.is_empty());
        assert_eq!(ctrl_root_fail.alive(), 0);
        assert!(state_root_fail.lock_inner().handle.is_none());
        // 通道满：用闸门固定接收时机。分发线程先消费掉同步时排下的补查唤醒，
        // 第 2 次进入闸门时停在原地不读通道，等测试把有界通道灌满再放行，结果稳定。
        let (state3, ctrl3) = fake_state();
        let gate = TestGate::new();
        state3.set_wait_gate(Some(gate.hook()));
        let sink3 = TestSink::new();
        let sink3_arc: Arc<dyn EventSink> = sink3.clone();
        let resp = state3
            .sync_watched_dirs_inner(Some(root_s.clone()), vec![root_s.clone()], sink3_arc.clone())
            .unwrap();
        assert_eq!(resp.watched, vec![root_s.clone()]);
        assert!(gate.wait_entered(Duration::from_secs(3)), "分发线程应停在闸门处");
        let tx = ctrl3.tx().unwrap();
        let rescan = state3.lock_inner().handle.as_ref().unwrap().rescan.clone();
        let filler = Event::new(EventKind::Access(AccessKind::Any)).add_path(a.clone());
        let mut accepted = 0usize;
        let mut overflowed = 0usize;
        for _ in 0..1100 {
            if tx.try_send(Message::Event(Ok(filler.clone()))).is_ok() {
                accepted += 1;
            } else {
                overflowed += 1;
                rescan.store(true, Ordering::Release);
            }
        }
        assert_eq!(accepted, CHANNEL_CAPACITY, "有界通道容量应为 1024");
        assert_eq!(overflowed, 1100 - CHANNEL_CAPACITY);
        gate.release();
        drop(tx);
        let got = sink3.wait_dirs(Duration::from_secs(4));
        assert!(!got.is_empty(), "通道溢出后应合并一次全量复查并通知已订阅目录");
        assert_eq!(got[0].root, root_s);
        assert_eq!(got[0].dirs, vec![root_s.clone()]);
        state3.shutdown();
        assert_eq!(ctrl3.alive(), 0);
    }

    #[test]
    fn reopen_same_name_does_not_reuse_old_pending_or_generation() {
        for fsevents in [false, true] {
            check_reopen_same_name(fsevents);
        }
    }

    fn check_reopen_same_name(fsevents: bool) {
        let dir = TempDir::new();
        let a = dir.join("a.md");
        fs::write(&a, "v1").unwrap();
        let a_s = a.to_string_lossy().into_owned();
        let (state, ctrl) = fake_state();
        state.lock_inner().fsevents = fsevents;
        let sink: Arc<dyn EventSink> = TestSink::new();
        state.watch_impl(&a_s, sink.clone()).unwrap();
        let shared = state.shared_arc();
        let loc = reg_id_of(&shared, &a_s);
        let gen1 = sh_gen(&shared);
        ctrl.send(ev(EventKind::Modify(ModifyKind::Data(DataChange::Content)), &[a.as_path()]));
        assert!(
            wait_until(Duration::from_secs(2), || lock_shared(&shared).exact_pending.contains_key(&loc)),
            "事件应已排入待办"
        );
        state.unwatch_impl(&a_s).unwrap();
        {
            let guard = state.lock_inner();
            assert!(guard.handle.is_none());
            let sh = lock_shared(&guard.shared);
            assert!(sh.dirs.is_empty());
            assert!(sh.suppress.is_empty());
            assert!(sh.exact_pending.is_empty()
                && sh.dir_pending.is_empty()
                && sh.tree_pending.is_empty()
                && sh.missing_pending.is_empty());
        }
        assert_eq!(ctrl.alive(), 0);
        // 同名重新打开：新一代、新登记号，不复用旧待办，重新取初值
        let gate = pause_dispatcher(&state);
        let paused = gate.lock().unwrap();
        let reopened_at = Instant::now();
        state.watch_impl(&a_s, sink.clone()).unwrap();
        let gen2 = {
            let guard = state.lock_inner();
            let handle_gen = guard.handle.as_ref().unwrap().generation;
            assert_eq!(handle_gen, lock_shared(&guard.shared).generation);
            handle_gen
        };
        assert_ne!(gen1, gen2);
        let loc2 = reg_id_of(&shared, &a_s);
        assert_ne!(loc, loc2, "重开同名文件必须换新登记号");
        {
            let sh = lock_shared(&shared);
            assert!(sh.exact_pending.is_empty(), "新一代不复用旧待办");
            assert!(sh.tree_pending.is_empty() && sh.missing_pending.is_empty());
            assert_eq!(sh.dirs.len(), 1);
            let entry = &sh.files[&loc2];
            assert!(entry.verified.is_some(), "新登记应重新取初值");
            if fsevents {
                assert_eq!(sh.dir_pending.len(), 1, "建流后只补查新登记的父目录");
                assert!(sh.dir_pending[&entry.parent].first >= reopened_at, "不能沿用旧补查时间");
            } else {
                assert!(sh.dir_pending.is_empty());
            }
            assert!(!sh.files.contains_key(&loc));
        }
        drop(paused);
        state.unwatch_impl(&a_s).unwrap();
        assert_eq!(ctrl.alive(), 0);
    }

    #[test]
    fn dispatcher_thread_emits_both_event_kinds_and_exits_on_shutdown() {
        let dir = TempDir::new();
        let root = dir.path().to_path_buf();
        let root_s = root.to_string_lossy().into_owned();
        let a = root.join("a.md");
        fs::write(&a, "v1").unwrap();
        let a_s = a.to_string_lossy().into_owned();
        let (state, ctrl) = fake_state();
        let sink = TestSink::new();
        let sink_arc: Arc<dyn EventSink> = sink.clone();
        state.watch_impl(&a_s, sink_arc.clone()).unwrap();
        // 文件事件走真实分发线程 + 250 ms 防抖
        fs::write(&a, "v2").unwrap();
        ctrl.send(ev(EventKind::Modify(ModifyKind::Data(DataChange::Content)), &[a.as_path()]));
        let files = sink.wait_files(1, Duration::from_secs(3));
        assert_eq!(files.len(), 1);
        assert_eq!(files[0].path, a_s);
        assert_eq!(files[0].kind, "modified");
        assert!(files[0].timestamp > 0);
        // 同一个接收端也能分发目录树事件
        let resp = state
            .sync_watched_dirs_inner(Some(root_s.clone()), vec![root_s.clone()], sink_arc.clone())
            .unwrap();
        assert_eq!(resp.watched, vec![root_s.clone()]);
        sink.wait_initial_tree_recheck(&root_s);
        let new_doc = root.join("new.md");
        fs::write(&new_doc, "n").unwrap();
        ctrl.send(ev(EventKind::Create(CreateKind::File), &[new_doc.as_path()]));
        let dirs = sink.wait_dirs(Duration::from_secs(3));
        assert_eq!(dirs.len(), 1);
        assert_eq!(dirs[0].root, root_s);
        assert_eq!(dirs[0].dirs, vec![root_s.clone()]);
        assert!(dirs[0].timestamp > 0);
        // 空闲后没有待办；退出两次幂等并等分发线程结束
        let shared = state.shared_arc();
        let gen = sh_gen(&shared);
        assert_eq!(next_deadline(&shared, gen), None);
        state.shutdown();
        state.shutdown();
        assert!(state.lock_inner().handle.is_none());
        assert!(!state
            .lock_inner()
            .last_thread_alive
            .as_ref()
            .unwrap()
            .load(Ordering::Acquire));
        assert_eq!(ctrl.alive(), 0);
    }

    // ---------- 5. 自存抑制与指纹 ----------

    #[test]
    fn parent_dir_is_shared_and_released() {
        let dir = TempDir::new();
        let a = dir.path().join("a.md");
        let b = dir.path().join("b.md");
        fs::write(&a, "a").unwrap();
        fs::write(&b, "b").unwrap();
        let a_str = a.to_string_lossy().to_string();
        let b_str = b.to_string_lossy().to_string();
        let state = FileWatcherState::default();
        let sink: Arc<dyn EventSink> = TestSink::new();
        state.watch_impl(&a_str, sink.clone()).unwrap();
        state.watch_impl(&b_str, sink.clone()).unwrap();
        // 同一文件重复注册不应增加计数
        state.watch_impl(&a_str, sink).unwrap();
        {
            let guard = state.lock_inner();
            let shared = lock_shared(&guard.shared);
            assert_eq!(shared.dirs.len(), 1, "同一父目录只监听一次");
            assert_eq!(shared.files.len(), 2);
            assert_eq!(shared.dirs.values().next().unwrap().files.len(), 2);
            assert!(guard.handle.as_ref().unwrap().watcher.is_some());
        }
        state.unwatch_impl(&a_str).unwrap();
        {
            let guard = state.lock_inner();
            let shared = lock_shared(&guard.shared);
            assert_eq!(shared.dirs.len(), 1, "目录下仍有文件时保持监听");
        }
        state.unwatch_impl(&b_str).unwrap();
        {
            let guard = state.lock_inner();
            let shared = lock_shared(&guard.shared);
            assert!(shared.dirs.is_empty(), "最后一个文件移除后应清理目录");
            assert!(shared.files.is_empty());
            assert!(guard.handle.is_none(), "无监听文件时释放底层 watcher");
        }
        assert!(!state
            .lock_inner()
            .last_thread_alive
            .as_ref()
            .unwrap()
            .load(Ordering::Acquire));
    }

    #[test]
    fn internal_write_is_suppressed_temporarily() {
        let dir = TempDir::new();
        let file = dir.path().join("self-save.md");
        fs::write(&file, "v1").unwrap();
        let state = FileWatcherState::default();
        let sink = TestSink::new();
        let sink_arc: Arc<dyn EventSink> = sink.clone();
        let file_str = file.to_string_lossy().into_owned();
        state.watch_impl(&file_str, sink_arc.clone()).unwrap();
        let shared = state.shared_arc();
        let loc = reg_id_of(&shared, &file_str);
        let locator = lock_shared(&shared).files[&loc].locator();
        state.mark_internal_write(&file, b"v1");
        emit_for_key(&sink_arc, &shared, loc);
        assert!(sink.take_files().is_empty(), "内容一致时应忽略自身事件");
        fs::write(&file, "v2").unwrap();
        emit_for_key(&sink_arc, &shared, loc);
        let got = sink.take_files();
        assert_eq!(got.len(), 1);
        assert_eq!(got[0].kind, "modified");
        fs::File::options().write(true).open(&file).unwrap().set_len(15_000_000).unwrap();
        emit_for_key(&sink_arc, &shared, loc);
        let got = sink.take_files();
        assert_eq!(got.len(), 1);
        assert_eq!(got[0].kind, "modified");
        assert!(lock_shared(&shared).suppress[&locator].until > Instant::now());
        fs::remove_file(&file).unwrap();
        emit_for_key(&sink_arc, &shared, loc);
        let got = sink.take_files();
        assert_eq!(got.len(), 1);
        assert_eq!(got[0].kind, "removed");
        fs::write(&file, "v1").unwrap();
        lock_shared(&shared).suppress.get_mut(&locator).unwrap().until = Instant::now();
        emit_for_key(&sink_arc, &shared, loc);
        let got = sink.take_files();
        assert_eq!(got.len(), 1);
        assert_eq!(got[0].kind, "modified", "过期后应恢复通知");
        state.unwatch_impl(&file_str).unwrap();
    }

    #[test]
    fn self_write_uses_sha1_never_swallows_different_content_or_removal() {
        let dir = TempDir::new();
        let a = dir.join("a.md");
        fs::write(&a, "hello").unwrap();
        let shared = pure_shared();
        let loc = register_doc(&shared, &a);
        seed_verified(&shared, loc);
        let locator = lock_shared(&shared).files[&loc].locator();
        let gen = sh_gen(&shared);
        let install = |fingerprint: &str| {
            let mut sh = lock_shared(&shared);
            sh.next_seq += 1;
            let seq = sh.next_seq;
            sh.suppress.insert(
                locator.clone(),
                InternalWrite {
                    until: Instant::now() + Duration::from_secs(10),
                    fingerprint: fingerprint.to_string(),
                    seq,
                },
            );
        };
        // 1,500 ms 窗内同长度异文：指纹不同，绝不按时间吞掉。
        install(&file_fingerprint(b"HELLO"));
        let t0 = Instant::now();
        apply_event(
            &shared,
            &ev(EventKind::Modify(ModifyKind::Data(DataChange::Content)), &[a.as_path()]),
            gen,
            t0,
        );
        let files = file_due(&shared, t0 + Duration::from_millis(250));
        assert_eq!(files.len(), 1);
        assert_eq!(files[0].kind, "modified");
        assert!(lock_shared(&shared).suppress[&locator].until > Instant::now());
        // 当前内容与保存时完全一致且在窗口内：压掉自身回声并更新基准。
        fs::write(&a, "HELLO").unwrap();
        install(&file_fingerprint(b"HELLO"));
        let t1 = t0 + Duration::from_secs(1);
        apply_event(
            &shared,
            &ev(EventKind::Modify(ModifyKind::Data(DataChange::Content)), &[a.as_path()]),
            gen,
            t1,
        );
        assert!(file_due(&shared, t1 + Duration::from_millis(250)).is_empty());
        assert_eq!(
            lock_shared(&shared).files[&loc].verified.as_ref().unwrap().fingerprint,
            Some(file_fingerprint(b"HELLO"))
        );
        // 删除绝不吞，而且删除确认后清掉旧标记，重建同名同内容要重新通知。
        let t2 = t1 + Duration::from_secs(1);
        fs::remove_file(&a).unwrap();
        apply_event(
            &shared,
            &ev(EventKind::Modify(ModifyKind::Data(DataChange::Content)), &[a.as_path()]),
            gen,
            t2,
        );
        assert!(file_due(&shared, t2 + Duration::from_millis(250)).is_empty(), "首次缺失延后 100 ms");
        let files = file_due(&shared, t2 + Duration::from_millis(350));
        assert_eq!(files.len(), 1);
        assert_eq!(files[0].kind, "removed");
        fs::write(&a, "HELLO").unwrap();
        let t3 = t2 + Duration::from_secs(2);
        apply_event(
            &shared,
            &ev(EventKind::Modify(ModifyKind::Data(DataChange::Content)), &[a.as_path()]),
            gen,
            t3,
        );
        let files = file_due(&shared, t3 + Duration::from_millis(250));
        assert_eq!(files.len(), 1);
        assert_eq!(files[0].kind, "modified", "删除确认后重建要重新通知");
    }

    #[test]
    fn suppressed_echo_updates_fuzzy_baseline_and_missing_check_waits_100ms() {
        let dir = TempDir::new();
        let root = dir.path().to_path_buf();
        let a = root.join("a.md");
        let tmp = root.join(".blue-1-2-3.tmp");
        fs::write(&a, "v1").unwrap();
        let shared = pure_shared();
        let loc = register_doc(&shared, &a);
        seed_verified(&shared, loc);
        let locator = lock_shared(&shared).files[&loc].locator();
        let gen = sh_gen(&shared);
        // 自身保存回声压掉后，基准随之更新，随后的目录级复核不会误报冲突。
        fs::write(&a, "v2").unwrap();
        {
            let mut sh = lock_shared(&shared);
            sh.next_seq += 1;
            let seq = sh.next_seq;
            sh.suppress.insert(
                locator.clone(),
                InternalWrite {
                    until: Instant::now() + Duration::from_secs(10),
                    fingerprint: file_fingerprint(b"v2"),
                    seq,
                },
            );
        }
        let t0 = Instant::now();
        apply_event(
            &shared,
            &ev(EventKind::Modify(ModifyKind::Data(DataChange::Content)), &[a.as_path()]),
            gen,
            t0,
        );
        assert!(file_due(&shared, t0 + Duration::from_millis(250)).is_empty());
        assert_eq!(
            lock_shared(&shared).files[&loc].verified.as_ref().unwrap().fingerprint,
            Some(file_fingerprint(b"v2"))
        );
        let t1 = t0 + Duration::from_secs(1);
        apply_event(&shared, &ev(EventKind::Create(CreateKind::File), &[tmp.as_path()]), gen, t1);
        assert!(file_due(&shared, t1 + Duration::from_millis(250)).is_empty(), "基准已更新，不应误报");
        // 外部真的改了内容：目录级复核只通知原路径一次。
        fs::write(&a, "v3").unwrap();
        let t2 = t1 + Duration::from_secs(1);
        apply_event(&shared, &ev(EventKind::Create(CreateKind::File), &[tmp.as_path()]), gen, t2);
        let files = file_due(&shared, t2 + Duration::from_millis(250));
        assert_eq!(files.len(), 1);
        assert_eq!(files[0].path, a.to_string_lossy());
        assert_eq!(files[0].kind, "modified");
        // 目录级复核首次读到缺失：延后 100 ms 再查，仍缺失才报 removed。
        fs::remove_file(&a).unwrap();
        let t3 = t2 + Duration::from_secs(1);
        apply_event(&shared, &ev(EventKind::Create(CreateKind::File), &[tmp.as_path()]), gen, t3);
        assert!(file_due(&shared, t3 + Duration::from_millis(250)).is_empty());
        assert!(file_due(&shared, t3 + Duration::from_millis(349)).is_empty());
        let files = file_due(&shared, t3 + Duration::from_millis(350));
        assert_eq!(files.len(), 1);
        assert_eq!(files[0].kind, "removed");
        // 精确命中的原子替换间隙：首次缺失延后 100 ms；期间新事件让旧判断失效。
        let t4 = t3 + Duration::from_secs(1);
        fs::write(&a, "v4").unwrap();
        apply_event(
            &shared,
            &ev(EventKind::Modify(ModifyKind::Data(DataChange::Content)), &[a.as_path()]),
            gen,
            t4,
        );
        assert_eq!(file_due(&shared, t4 + Duration::from_millis(250)).len(), 1);
        fs::remove_file(&a).unwrap();
        let t5 = t4 + Duration::from_secs(1);
        apply_event(
            &shared,
            &ev(EventKind::Modify(ModifyKind::Data(DataChange::Content)), &[a.as_path()]),
            gen,
            t5,
        );
        assert!(file_due(&shared, t5 + Duration::from_millis(250)).is_empty());
        assert!(lock_shared(&shared).missing_pending.contains_key(&loc));
        fs::write(&a, "v5").unwrap();
        let t6 = t5 + Duration::from_millis(300);
        apply_event(
            &shared,
            &ev(EventKind::Modify(ModifyKind::Data(DataChange::Content)), &[a.as_path()]),
            gen,
            t6,
        );
        assert!(!lock_shared(&shared).missing_pending.contains_key(&loc), "新事件使旧缺失判断失效");
        assert!(file_due(&shared, t6 + Duration::from_millis(249)).is_empty());
        let files = file_due(&shared, t6 + Duration::from_millis(250));
        assert_eq!(files.len(), 1);
        assert_eq!(files[0].kind, "modified");
    }

    #[test]
    fn external_write_emits_change_event() {
        let dir = TempDir::new();
        let file = dir.path().join("watched.md");
        fs::write(&file, "v0").unwrap();
        let registered = file.to_string_lossy().to_string();
        let state = FileWatcherState::default();
        let sink = TestSink::new();
        let sink_arc: Arc<dyn EventSink> = sink.clone();
        state.watch_impl(&registered, sink_arc).unwrap();
        // 不同平台文件系统事件到达时间有差异，重试写入直到收到通知。
        let mut received = Vec::new();
        for round in 0..10 {
            std::thread::sleep(Duration::from_millis(150));
            fs::write(&file, format!("v{round}")).unwrap();
            received = sink.wait_files(1, Duration::from_millis(700));
            if !received.is_empty() {
                break;
            }
        }
        assert!(!received.is_empty(), "外部修改应触发 file-external-changed 事件");
        let event = received[0].clone();
        assert_eq!(event.kind, "modified");
        assert_eq!(event.path, registered);
        assert!(event.timestamp > 0);
        state.unwatch_impl(&registered).unwrap();
    }

    #[test]
    fn real_notify_tree_event_emits_workspace_dirs_changed() {
        let dir = TempDir::new();
        let root_s = dir.path().to_string_lossy().into_owned();
        let state = FileWatcherState::default();
        let sink = TestSink::new();
        let sink_arc: Arc<dyn EventSink> = sink.clone();
        let resp = state
            .sync_watched_dirs_inner(Some(root_s.clone()), vec![root_s.clone()], sink_arc)
            .unwrap();
        assert_eq!(resp.watched, vec![root_s.clone()]);
        sink.wait_initial_tree_recheck(&root_s);
        let mut got = Vec::new();
        for round in 0..10 {
            std::thread::sleep(Duration::from_millis(150));
            let p = dir.path().join(format!("新增{round}.md"));
            fs::write(&p, "x").unwrap();
            got = sink.wait_dirs(Duration::from_millis(900));
            if !got.is_empty() {
                break;
            }
        }
        assert!(!got.is_empty(), "真实目录事件应触发 workspace-dirs-changed");
        assert_eq!(got[0].root, root_s);
        assert!(got[0].dirs.contains(&root_s));
        assert!(got[0].timestamp > 0);
        state.shutdown();
    }

    #[test]
    fn recreated_directory_rebinds_with_new_identity() {
        let dir = TempDir::new();
        let root = dir.path().to_path_buf();
        let root_s = root.to_string_lossy().into_owned();
        let sub = root.join("sub");
        fs::create_dir(&sub).unwrap();
        let sub_s = sub.to_string_lossy().into_owned();
        let (state, ctrl) = fake_state();
        let sink: Arc<dyn EventSink> = TestSink::new();
        let resp = state
            .sync_watched_dirs_inner(Some(root_s.clone()), vec![root_s.clone(), sub_s.clone()], sink.clone())
            .unwrap();
        assert_eq!(resp.watched, vec![root_s.clone(), sub_s.clone()]);
        let old_id = dir_id_for(&lock_shared(&state.shared_arc()), &sub);
        let attempts = ctrl.watch_attempts();
        // 同一路径删除后重建：重新同步必须按新的物理身份重新挂载监听。
        fs::remove_dir(&sub).unwrap();
        std::thread::sleep(Duration::from_millis(30));
        fs::create_dir(&sub).unwrap();
        let resp = state
            .sync_watched_dirs_inner(Some(root_s.clone()), vec![root_s.clone(), sub_s.clone()], sink.clone())
            .unwrap();
        assert_eq!(resp.watched, vec![root_s.clone(), sub_s.clone()]);
        assert!(resp.failed.is_empty());
        let new_id = dir_id_for(&lock_shared(&state.shared_arc()), &sub);
        assert_ne!(old_id, new_id, "重建目录必须使用新的目录身份");
        assert!(ctrl.watch_attempts() > attempts, "新目录身份要重新注册底层监听");
        state.shutdown();
        assert_eq!(ctrl.alive(), 0);
    }

    // ---------- 6. 评审回归：C1 / H1 / H2 / H3 / H5 / M1 / M2 / M3 ----------

    /// 测试闸门：第 2 次及以后进入时通知测试并原地等待放行，用来固定分发线程读取通道的时机
    struct TestGate {
        hits: AtomicUsize,
        entered: Mutex<bool>,
        released: AtomicBool,
        cv: Condvar,
    }

    impl TestGate {
        fn new() -> Arc<Self> {
            Arc::new(Self {
                hits: AtomicUsize::new(0),
                entered: Mutex::new(false),
                released: AtomicBool::new(false),
                cv: Condvar::new(),
            })
        }

        fn hook(self: &Arc<Self>) -> Arc<dyn Fn() + Send + Sync> {
            let gate = self.clone();
            Arc::new(move || {
                let n = gate.hits.fetch_add(1, Ordering::SeqCst) + 1;
                if n >= 2 {
                    let mut entered = gate.entered.lock().unwrap();
                    *entered = true;
                    gate.cv.notify_all();
                    while !gate.released.load(Ordering::SeqCst) {
                        entered = gate.cv.wait(entered).unwrap();
                    }
                }
            })
        }

        fn wait_entered(&self, timeout: Duration) -> bool {
            let deadline = Instant::now() + timeout;
            let mut entered = self.entered.lock().unwrap();
            loop {
                if *entered {
                    return true;
                }
                let left = deadline.saturating_duration_since(Instant::now());
                if left.is_zero() {
                    return false;
                }
                let (guard, _) = self.cv.wait_timeout(entered, left).unwrap();
                entered = guard;
            }
        }

        fn release(&self) {
            self.released.store(true, Ordering::SeqCst);
            let _entered = self.entered.lock().unwrap();
            self.cv.notify_all();
        }
    }

    #[cfg(windows)]
    fn process_handle_count() -> u32 {
        #[link(name = "kernel32")]
        unsafe extern "system" {
            fn GetCurrentProcess() -> *mut std::ffi::c_void;
            fn GetProcessHandleCount(process: *mut std::ffi::c_void, count: *mut u32) -> i32;
        }
        let mut count = 0u32;
        unsafe {
            GetProcessHandleCount(GetCurrentProcess(), &mut count);
        }
        count
    }

    /// C1 路径一（真实 Windows RecommendedWatcher）：
    /// 目录挪走再原地重建后，关掉旧标签不能卸掉新目录的监听；末次注销必须在 3 秒内返回。
    #[cfg(windows)]
    #[test]
    fn moved_and_recreated_dir_keeps_new_watch_and_last_unwatch_returns_in_time() {
        let dir = TempDir::new();
        let docs = dir.path().join("docs");
        fs::create_dir(&docs).unwrap();
        let old = docs.join("old.md");
        fs::write(&old, "old-v1").unwrap();
        let old_s = old.to_string_lossy().into_owned();
        let state = Arc::new(FileWatcherState::default());
        let sink = TestSink::new();
        let sink_arc: Arc<dyn EventSink> = sink.clone();
        state.watch_impl(&old_s, sink_arc.clone()).unwrap();
        // 把 docs 挪走，稍等后原地重建同名目录并打开新稿
        let saved = dir.path().join("saved");
        fs::rename(&docs, &saved).unwrap();
        std::thread::sleep(Duration::from_millis(120));
        fs::create_dir(&docs).unwrap();
        let newf = docs.join("new.md");
        fs::write(&newf, "new-v0").unwrap();
        let new_s = newf.to_string_lossy().into_owned();
        state.watch_impl(&new_s, sink_arc.clone()).unwrap();
        // 外部修改新稿应收到通知
        let mut got_first = false;
        for round in 0..12 {
            fs::write(&newf, format!("new-v{round}-{}", "x".repeat(8 + round))).unwrap();
            // 旧稿缺失时会先收到 removed，必须等到新稿自己的通知再结束本轮。
            if wait_until(Duration::from_millis(650), || sink.files().iter()
                .any(|e| e.path == new_s && e.kind == "modified")) {
                got_first = true;
                break;
            }
        }
        assert!(got_first, "重建目录里的新稿应收到外部修改通知");
        let _ = sink.take_files();
        // 关掉旧标签：绝不能卸掉新目录的监听
        state.unwatch_impl(&old_s).unwrap();
        std::thread::sleep(Duration::from_millis(650));
        let mut after = Vec::new();
        for round in 0..5 {
            fs::write(&newf, format!("after-{round}-{}", "y".repeat(6 + round))).unwrap();
            let got = sink.wait_files(1, Duration::from_millis(650));
            if got.iter().any(|e| e.path == new_s) {
                after = got;
                break;
            }
        }
        assert!(after.iter().any(|e| e.path == new_s), "关掉旧标签后新稿仍要收到通知: {after:?}");
        // 末次注销放进独立线程并限时 3 秒返回
        let st = state.clone();
        let new_s2 = new_s.clone();
        let (tx, rx) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            let _ = tx.send(st.unwatch_impl(&new_s2).map(|_| ()));
        });
        let res = rx.recv_timeout(Duration::from_secs(3)).expect("末次注销应在 3 秒内返回");
        res.unwrap();
        state.shutdown();
    }

    /// C1 路径二（真实 Windows RecommendedWatcher）：
    /// 连续多轮挪走目录、原地重建并重新核对同一个文稿，监听始终有效；shutdown 在 3 秒内返回且句柄回落。
    #[cfg(windows)]
    #[test]
    fn rebind_rounds_keep_watching_and_shutdown_releases_handles() {
        let dir = TempDir::new();
        let docs = dir.path().join("docs");
        fs::create_dir(&docs).unwrap();
        let f = docs.join("a.md");
        fs::write(&f, "v0").unwrap();
        let f_s = f.to_string_lossy().into_owned();
        let state = FileWatcherState::default();
        let sink = TestSink::new();
        let sink_arc: Arc<dyn EventSink> = sink.clone();
        state.watch_impl(&f_s, sink_arc.clone()).unwrap();
        let first_reg = reg_id_of(&state.shared_arc(), &f_s);
        let baseline = process_handle_count();
        for round in 0..4 {
            let moved = dir.path().join(format!("moved-{round}"));
            fs::rename(&docs, &moved).unwrap();
            std::thread::sleep(Duration::from_millis(40));
            fs::create_dir(&docs).unwrap();
            fs::write(&f, format!("round-{round}-0")).unwrap();
            // 同一个显示路径再次核对：入口迁到新目录，旧路径先注销再重新监听
            state.watch_impl(&f_s, sink_arc.clone()).unwrap();
            assert_eq!(reg_id_of(&state.shared_arc(), &f_s), first_reg, "同一入口迁移不换登记号");
            let mut got = Vec::new();
            for attempt in 0..10 {
                fs::write(&f, format!("round-{round}-{attempt}-{}", "z".repeat(6 + attempt + round))).unwrap();
                let files = sink.wait_files(1, Duration::from_millis(650));
                if files.iter().any(|e| e.path == f_s) {
                    got = files;
                    break;
                }
            }
            assert!(got.iter().any(|e| e.path == f_s), "第 {round} 轮重建后仍应收到修改通知");
            let _ = sink.take_files();
            fs::remove_dir_all(&moved).unwrap();
        }
        // 多轮重建后句柄数应基本回到基线附近（每轮旧监听都被真正注销，没有越漏越多）
        let before_stop = process_handle_count();
        assert!(
            before_stop <= baseline + 16,
            "多轮重建后句柄数不应持续增长: baseline={baseline}, now={before_stop}"
        );
        let started = Instant::now();
        state.shutdown();
        let elapsed = started.elapsed();
        assert!(elapsed < Duration::from_secs(3), "shutdown 应在 3 秒内返回: {elapsed:?}");
        // notify 的内部服务线程在 watcher 销毁后异步收尾，稍等句柄回落
        let mut after = process_handle_count();
        let deadline = Instant::now() + Duration::from_secs(2);
        while after > baseline + 8 && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(30));
            after = process_handle_count();
        }
        assert!(after <= baseline + 8, "shutdown 后句柄应回落: baseline={baseline}, after={after}");
    }

    /// H1：首次最多 10 MB 指纹读取的分块回调执行期间，管理锁 inner 与共享表锁都没有被持有。
    #[test]
    fn initial_fingerprint_does_not_hold_management_lock() {
        let dir = TempDir::new();
        let file = dir.path().join("big.md");
        fs::write(&file, vec![b'a'; 64 * 1024 + 32]).unwrap();
        let (state, _ctrl) = fake_state();
        let state = Arc::new(state);
        let sink: Arc<dyn EventSink> = TestSink::new();
        let checks = Arc::new(AtomicUsize::new(0));
        let st = state.clone();
        let checks_hook = checks.clone();
        crate::fs_ops::set_fingerprint_after_chunk(Some(Box::new(move |_p: &Path, _read: u64| {
            assert!(st.inner.try_lock().is_ok(), "首次读取分块期间不应持有管理锁 inner");
            assert!(st.shared.try_lock().is_ok(), "首次读取分块期间不应持有共享表锁");
            checks_hook.fetch_add(1, Ordering::SeqCst);
        })));
        let file_s = file.to_string_lossy().into_owned();
        let result = state.watch_impl(&file_s, sink);
        crate::fs_ops::set_fingerprint_after_chunk(None);
        result.unwrap();
        assert!(checks.load(Ordering::SeqCst) >= 1, "应触发分块回调");
        let shared = state.shared_arc();
        let reg = reg_id_of(&shared, &file_s);
        assert!(lock_shared(&shared).files[&reg].verified.is_some(), "读取完成后仍应写入首次基准");
        state.shutdown();
    }

    /// H2：真实目录联接 alias -> first 后改指向 second，只迁移 alias/a.md，first/a.md 的监听与读取路径不受影响。
    #[test]
    fn retargeted_dir_link_migrates_only_its_own_entry_and_keeps_other_watch() {
        let dir = TempDir::new();
        let first = dir.join("first");
        let second = dir.join("second");
        fs::create_dir_all(&first).unwrap();
        fs::create_dir_all(&second).unwrap();
        let first_file = first.join("a.md");
        let second_file = second.join("a.md");
        fs::write(&first_file, "one").unwrap();
        fs::write(&second_file, "two").unwrap();
        let alias = dir.path().join("alias");
        if !make_dir_link(&alias, &first) {
            panic!("无法创建目录联接/符号链接");
        }
        let alias_file = alias.join("a.md");
        let a_s = alias_file.to_string_lossy().into_owned();
        let f_s = first_file.to_string_lossy().into_owned();
        let (state, ctrl) = fake_state();
        let sink = TestSink::new();
        let sink_arc: Arc<dyn EventSink> = sink.clone();
        state.watch_impl(&f_s, sink_arc.clone()).unwrap();
        state.watch_impl(&a_s, sink_arc.clone()).unwrap();
        let shared = state.shared_arc();
        let first_id = resolve_existing_dir(&first).unwrap().id;
        let second_id = resolve_existing_dir(&second).unwrap().id;
        let (ra, rf) = {
            let sh = lock_shared(&shared);
            let fa = sh.file_by_display(&a_s).unwrap();
            let ff = sh.file_by_display(&f_s).unwrap();
            // 两个逻辑入口各有自己的读取路径与登记号，只是共享同一个物理父目录的底层订阅
            assert_eq!(fa.fs_path, PathBuf::from(&a_s));
            assert_eq!(ff.fs_path, PathBuf::from(&f_s));
            assert_ne!(fa.reg_id, ff.reg_id);
            assert_eq!(fa.parent, first_id);
            assert_eq!(ff.parent, first_id);
            assert_eq!(sh.files.len(), 2);
            assert!(fa.verified.is_some() && ff.verified.is_some());
            (fa.reg_id, ff.reg_id)
        };
        assert_eq!(ctrl.watched().len(), 1, "同一物理父目录只保留一个底层订阅");
        let attempts_before = ctrl.watch_attempts();
        let unwatch_before = ctrl.unwatch_attempts();
        // 把 alias 改为指向 second
        remove_dir_link(&alias);
        if !make_dir_link(&alias, &second) {
            panic!("无法重建目录联接/符号链接");
        }
        // 只对 alias/a.md 做幂等复核：只迁移这一个入口
        state.watch_impl(&a_s, sink_arc.clone()).unwrap();
        {
            let sh = lock_shared(&shared);
            let fa = sh.file_by_display(&a_s).unwrap();
            let ff = sh.file_by_display(&f_s).unwrap();
            assert_eq!(fa.reg_id, ra);
            assert_eq!(ff.reg_id, rf);
            assert_eq!(fa.parent, second_id, "alias 入口应迁到 second");
            assert_eq!(fa.fs_path, PathBuf::from(&a_s));
            assert!(fa.verified.is_some());
            assert_eq!(ff.parent, first_id, "first 入口必须留在 first");
            assert_eq!(ff.fs_path, PathBuf::from(&f_s));
            assert!(ff.verified.is_some(), "first 入口的复核基准不应被带走");
            let ff_before = seed_verified_fingerprint(&sh, rf);
            assert!(ff_before.is_some());
        }
        let watched = ctrl.watched();
        let first_real = fs::canonicalize(&first).unwrap();
        let second_real = fs::canonicalize(&second).unwrap();
        assert!(watched.iter().any(|p| path_key(p) == path_key(&first_real)), "first 仍应被监听");
        assert!(watched.iter().any(|p| path_key(p) == path_key(&second_real)), "second 应新加监听");
        assert_eq!(watched.len(), 2);
        assert_eq!(ctrl.watch_attempts(), attempts_before + 1, "只新注册 second 一个物理目录");
        assert_eq!(ctrl.unwatch_attempts(), unwatch_before, "first 仍有其他入口，不能被注销");
        // alias 入口改目标后只通知自己；first 入口照常工作
        let _ = sink.take_files();
        fs::write(&second_file, "two-changed").unwrap();
        ctrl.send(ev(EventKind::Modify(ModifyKind::Data(DataChange::Content)), &[second_file.as_path()]));
        let got = sink.wait_files(1, Duration::from_secs(2));
        assert!(got.iter().any(|e| e.path == a_s && e.kind == "modified"), "{got:?}");
        assert!(!got.iter().any(|e| e.path == f_s), "不应把 first 的标签一起带走: {got:?}");
        let _ = sink.take_files();
        fs::write(&first_file, "one-changed").unwrap();
        ctrl.send(ev(EventKind::Modify(ModifyKind::Data(DataChange::Content)), &[first_file.as_path()]));
        let got = sink.wait_files(1, Duration::from_secs(2));
        assert!(got.iter().any(|e| e.path == f_s && e.kind == "modified"), "{got:?}");
        state.shutdown();
    }

    fn seed_verified_fingerprint(sh: &Shared, reg_id: u64) -> Option<String> {
        sh.files.get(&reg_id).and_then(|f| f.verified.as_ref()).and_then(|v| v.fingerprint.clone())
    }

    /// H2 事件侧：事件复核发现链接目标变了，也会自动只迁移对应的入口，且单纯查指纹不创建订阅。
    #[test]
    fn event_recheck_repairs_retargeted_link_without_touching_sibling_entry() {
        let dir = TempDir::new();
        let first = dir.join("first");
        let second = dir.join("second");
        fs::create_dir_all(&first).unwrap();
        fs::create_dir_all(&second).unwrap();
        let first_file = first.join("a.md");
        let second_file = second.join("a.md");
        fs::write(&first_file, "same").unwrap();
        fs::write(&second_file, "same").unwrap();
        let alias = dir.path().join("alias");
        if !make_dir_link(&alias, &first) {
            panic!("无法创建目录联接/符号链接");
        }
        let alias_file = alias.join("a.md");
        let a_s = alias_file.to_string_lossy().into_owned();
        let (state, ctrl) = fake_state();
        let sink = TestSink::new();
        let sink_arc: Arc<dyn EventSink> = sink.clone();
        state.watch_impl(&a_s, sink_arc.clone()).unwrap();
        let shared = state.shared_arc();
        let ra = reg_id_of(&shared, &a_s);
        let first_id = resolve_existing_dir(&first).unwrap().id;
        let second_id = resolve_existing_dir(&second).unwrap().id;
        // 单纯查指纹绝不创建任何监听或订阅
        assert_eq!(stat_file_fingerprint_sync(&a_s).unwrap().fingerprint, Some(file_fingerprint(b"same")));
        assert_eq!(ctrl.watch_attempts(), 1);
        // 改指向 second：改完后先写新目标内容，再通过 first/a.md 上的一次事件触发复核
        remove_dir_link(&alias);
        if !make_dir_link(&alias, &second) {
            panic!("无法重建目录联接/符号链接");
        }
        fs::write(&second_file, "changed-in-second").unwrap();
        ctrl.send(ev(EventKind::Modify(ModifyKind::Data(DataChange::Content)), &[first_file.as_path()]));
        let got = sink.wait_files(1, Duration::from_secs(3));
        assert!(got.iter().any(|e| e.path == a_s && e.kind == "modified"), "事件复核应读到新目标内容并通知: {got:?}");
        // 事件复核后自动迁移入口到 second，并开始监听 second（先加新引用，后清理旧空目录）
        let migrated = wait_until(Duration::from_secs(3), || {
            let sh = lock_shared(&shared);
            let fa = sh.files.get(&ra).unwrap();
            fa.parent == second_id && ctrl.watched().iter().any(|p| path_key(p) == path_key(&fs::canonicalize(&second).unwrap()))
        });
        assert!(migrated, "事件复核应把入口迁到新目标目录并加上新监听");
        {
            let sh = lock_shared(&shared);
            assert_eq!(sh.files[&ra].parent, second_id);
        }
        assert!(ctrl.watched().iter().all(|p| path_key(p) != path_key(&fs::canonicalize(&first).unwrap())), "旧目标目录已无引用应退订");
        let _ = sink.take_files();
        // 以后再改新目标：不需要前端再次 watchFile 也能收到通知
        fs::write(&second_file, "changed-again").unwrap();
        ctrl.send(ev(EventKind::Modify(ModifyKind::Data(DataChange::Content)), &[second_file.as_path()]));
        let got = sink.wait_files(1, Duration::from_secs(2));
        assert!(got.iter().any(|e| e.path == a_s && e.kind == "modified"), "迁移后新目标的后续修改也应通知: {got:?}");
        let _ = first_id;
        state.shutdown();
    }

    /// H3：存在另一打开文件 stay.md 时，在 old.md 读盘中途注销并立刻重开同名 old.md，
    /// 旧读盘批次绝不能写回或发出事件，新登记也不能继承旧任务。
    #[test]
    fn stale_read_after_reopen_same_name_with_other_doc_open_never_emits() {
        let dir = TempDir::new();
        let stay = dir.join("stay.md");
        fs::write(&stay, "stay-v1").unwrap();
        let old = dir.join("old.md");
        fs::write(&old, vec![b'o'; 64 * 1024 + 32]).unwrap();
        let (state, _ctrl) = fake_state();
        let state = Arc::new(state);
        let sink = TestSink::new();
        let sink_arc: Arc<dyn EventSink> = sink.clone();
        let stay_s = stay.to_string_lossy().into_owned();
        let old_s = old.to_string_lossy().into_owned();
        state.watch_impl(&stay_s, sink_arc.clone()).unwrap();
        state.watch_impl(&old_s, sink_arc.clone()).unwrap();
        let shared = state.shared_arc();
        let gen = sh_gen(&shared);
        let old_reg = reg_id_of(&shared, &old_s);
        // 等分发线程把启动唤醒处理完并空闲阻塞在 recv()，随后在测试线程上模拟一次事件排队与读盘
        // （分块钩子是线程局部的，读盘必须和钩子在同一线程）
        let idle_deadline = Instant::now() + Duration::from_secs(2);
        while next_deadline(&shared, gen).is_some() {
            assert!(Instant::now() < idle_deadline, "分发线程应尽快空闲");
            std::thread::sleep(Duration::from_millis(15));
        }
        std::thread::sleep(Duration::from_millis(80));
        let new_content = vec![b'n'; 64 * 1024 + 32];
        fs::write(&old, &new_content).unwrap();
        let t0 = Instant::now();
        apply_event(
            &shared,
            &ev(EventKind::Modify(ModifyKind::Data(DataChange::Content)), &[old.as_path()]),
            gen,
            t0,
        );
        assert!(lock_shared(&shared).exact_pending.contains_key(&old_reg), "旧登记应已排队");
        // 分块钩子：旧代读到第一块时，注销并立刻重开同名 old.md（stay.md 仍保持打开）
        let st = state.clone();
        let old_s_hook = old_s.clone();
        let sink_hook = sink_arc.clone();
        let fired = Arc::new(AtomicBool::new(false));
        let fired_hook = fired.clone();
        crate::fs_ops::set_fingerprint_after_chunk(Some(Box::new(move |p: &Path, _read: u64| {
            if p == Path::new(&old_s_hook) && !fired_hook.swap(true, Ordering::SeqCst) {
                st.unwatch_impl(&old_s_hook).unwrap();
                st.watch_impl(&old_s_hook, sink_hook.clone()).unwrap();
            }
        })));
        let emissions = process_due(&shared, gen, t0 + Duration::from_millis(250));
        crate::fs_ops::set_fingerprint_after_chunk(None);
        assert!(fired.load(Ordering::SeqCst), "旧读盘应在分块回调里被注销重开");
        let emitted_paths: Vec<String> = emissions
            .iter()
            .filter_map(|e| match e {
                Emission::File { event, .. } => Some(event.path.clone()),
                _ => None,
            })
            .collect();
        assert!(emitted_paths.is_empty(), "旧读盘批次绝不能发出事件: {emitted_paths:?}");
        assert!(sink.take_files().is_empty());
        // 新登记换了新编号并重新取到新内容基准；旧编号的待办与状态不复存在
        let new_reg = reg_id_of(&shared, &old_s);
        assert_ne!(new_reg, old_reg, "重开必须换新登记号");
        {
            let sh = lock_shared(&shared);
            assert!(!sh.files.contains_key(&old_reg));
            assert!(!sh.exact_pending.contains_key(&old_reg));
            assert!(!sh.missing_pending.contains_key(&old_reg));
            let entry = &sh.files[&new_reg];
            assert_eq!(
                entry.verified.as_ref().and_then(|v| v.fingerprint.clone()),
                Some(file_fingerprint(&new_content))
            );
        }
        // 另一个保持打开的 stay.md 照常通知；重开后的 old.md 也不会被误带进来
        fs::write(&stay, "stay-v2").unwrap();
        let t1 = t0 + Duration::from_secs(2);
        apply_event(
            &shared,
            &ev(EventKind::Modify(ModifyKind::Data(DataChange::Content)), &[stay.as_path()]),
            gen,
            t1,
        );
        let emissions = process_due(&shared, gen, t1 + Duration::from_millis(250));
        let files: Vec<ExternalFileChangedEvent> = emissions
            .into_iter()
            .filter_map(|e| match e {
                Emission::File { event, .. } => Some(event),
                _ => None,
            })
            .collect();
        assert_eq!(files.len(), 1, "{files:?}");
        assert_eq!(files[0].path, stay_s);
        assert_eq!(files[0].kind, "modified");
        state.shutdown();
    }

    /// H5：空闲分发线程正阻塞在 recv() 且没有任何系统消息时，集合变动必须显式唤醒它并按时发出补查结果。
    #[test]
    fn idle_dispatcher_wakes_for_recheck_after_watch_set_change() {
        let dir = TempDir::new();
        let root = dir.path().join("root");
        let sub = root.join("sub");
        fs::create_dir_all(&sub).unwrap();
        let root_s = root.to_string_lossy().into_owned();
        let sub_s = sub.to_string_lossy().into_owned();
        let (state, ctrl) = fake_state();
        let sink = TestSink::new();
        let sink_arc: Arc<dyn EventSink> = sink.clone();
        // 先只订阅根目录，等首次补查和防抖全部处理完
        let resp = state
            .sync_watched_dirs_inner(Some(root_s.clone()), vec![root_s.clone()], sink_arc.clone())
            .unwrap();
        assert_eq!(resp.watched, vec![root_s.clone()]);
        let first = sink.wait_dirs(Duration::from_secs(2));
        assert!(!first.is_empty(), "首次激活后的树补查应按时发出");
        let shared = state.shared_arc();
        let gen = sh_gen(&shared);
        assert!(
            wait_until(Duration::from_secs(2), || next_deadline(&shared, gen).is_none()),
            "首次补查应处理完"
        );
        std::thread::sleep(Duration::from_millis(100));
        let _ = sink.take_dirs();
        // 之后不发任何系统事件：只把 sub 加入监听集合，靠显式补查唤醒让空闲线程按时处理
        let started = Instant::now();
        let resp = state
            .sync_watched_dirs_inner(Some(root_s.clone()), vec![root_s.clone(), sub_s.clone()], sink_arc.clone())
            .unwrap();
        assert_eq!(resp.watched, vec![root_s.clone(), sub_s.clone()]);
        let got = sink.wait_dirs(Duration::from_secs(2));
        assert!(!got.is_empty(), "集合变动后应显式唤醒空闲分发线程并发出补查结果");
        assert!(got[0].dirs.contains(&sub_s), "{got:?}");
        assert!(started.elapsed() < Duration::from_secs(2));
        state.shutdown();
        assert_eq!(ctrl.alive(), 0);
    }

    /// M1：中间目录联接与缺父项的分支都不得进入监听名额。
    #[test]
    fn tree_sync_excludes_intermediate_link_and_missing_parent_branches() {
        let dir = TempDir::new();
        let root = dir.path().join("root");
        let deep = root.join("a").join("b").join("c").join("d");
        fs::create_dir_all(&deep).unwrap();
        let target_c = root.join("a").join("b").join("c");
        let alias = root.join("alias");
        if !make_dir_link(&alias, &target_c) {
            panic!("无法创建目录联接/符号链接");
        }
        let alias_d = alias.join("d");
        let root_s = root.to_string_lossy().into_owned();
        let alias_s = alias.to_string_lossy().into_owned();
        let alias_d_s = alias_d.to_string_lossy().into_owned();
        let (state, ctrl) = fake_state();
        let sink: Arc<dyn EventSink> = TestSink::new();
        let resp = state
            .sync_watched_dirs_inner(
                Some(root_s.clone()),
                vec![root_s.clone(), alias_s.clone(), alias_d_s.clone()],
                sink.clone(),
            )
            .unwrap();
        assert_eq!(resp.watched, vec![root_s.clone()], "中间联接与经由它的分支都应排除");
        assert!(resp.failed.is_empty(), "{:?}", resp.failed);
        assert_eq!(ctrl.watched().len(), 1);
        // 缺父项：只提交根和 parent/sub，不带 parent
        let parent = root.join("parent");
        let sub = parent.join("sub");
        fs::create_dir_all(&sub).unwrap();
        let sub_s = sub.to_string_lossy().into_owned();
        let resp = state
            .sync_watched_dirs_inner(Some(root_s.clone()), vec![root_s.clone(), sub_s.clone()], sink.clone())
            .unwrap();
        assert_eq!(resp.watched, vec![root_s.clone()], "缺父项的分支必须排除");
        assert!(resp.failed.is_empty(), "{:?}", resp.failed);
        assert_eq!(ctrl.watched().len(), 1, "不能为缺父项分支占用监听名额");
        state.shutdown();
    }

    /// M2：注册失败的树目录在 Rescan 后绝不能出现在推送事件里。
    #[test]
    fn failed_tree_dir_never_emits_after_rescan() {
        let dir = TempDir::new();
        let root = dir.path().join("root");
        let sub = root.join("sub");
        fs::create_dir_all(&sub).unwrap();
        let root_s = root.to_string_lossy().into_owned();
        let sub_s = sub.to_string_lossy().into_owned();
        let sub_real = fs::canonicalize(&sub).unwrap();
        let (state, ctrl) = fake_state();
        let sink = TestSink::new();
        let sink_arc: Arc<dyn EventSink> = sink.clone();
        ctrl.set_fail_watch(&[sub_real.as_path()]);
        let resp = state
            .sync_watched_dirs_inner(Some(root_s.clone()), vec![root_s.clone(), sub_s.clone()], sink_arc.clone())
            .unwrap();
        assert_eq!(resp.watched, vec![root_s.clone()]);
        assert_eq!(resp.failed, vec![sub_s.clone()]);
        {
            let shared = state.shared_arc();
            let sh = lock_shared(&shared);
            let sub_id = dir_id_for(&sh, &sub);
            assert!(!sh.tree_pending.contains_key(&sub_id), "失败的树目录不应留待办");
            let snap = sh.snapshot();
            assert!(snap.iter().find(|d| d.id == sub_id).is_none_or(|d| !d.is_tree), "失败的树目录不能进入树匹配快照");
        }
        // 等首次补查结束并清空
        let _ = sink.wait_dirs(Duration::from_secs(2));
        let _ = sink.take_dirs();
        // 发送重扫事件：只有活跃的根目录能进入补查与推送
        ctrl.send(Event::new(EventKind::Any).add_path(sub.clone()).set_flag(Flag::Rescan));
        std::thread::sleep(Duration::from_millis(900));
        let got = sink.take_dirs();
        for event in &got {
            assert!(!event.dirs.contains(&sub_s), "注册失败的树目录绝不能出现在推送中: {event:?}");
            assert!(event.dirs.iter().all(|d| d == &root_s), "{event:?}");
        }
        // 活跃根目录仍正常推送
        let new_doc = root.join("new.md");
        fs::write(&new_doc, "x").unwrap();
        ctrl.send(ev(EventKind::Create(CreateKind::File), &[new_doc.as_path()]));
        let got = sink.wait_dirs(Duration::from_secs(2));
        assert!(got.iter().any(|e| e.dirs.contains(&root_s)), "{got:?}");
        for event in &got {
            assert!(!event.dirs.contains(&sub_s), "{event:?}");
        }
        state.shutdown();
    }

    /// M3：同一批事件内对每个不同的事件路径最多解析一次物理身份并复用。
    #[test]
    fn event_path_identity_lookup_is_cached_per_distinct_path() {
        let dir = TempDir::new();
        let root = dir.path().to_path_buf();
        let root_s = root.to_string_lossy().into_owned();
        let mut dirs = vec![root.clone()];
        for i in 0..8 {
            let p = root.join(format!("d{i}"));
            fs::create_dir_all(p.join("sub")).unwrap();
            dirs.push(p);
        }
        let shared = pure_shared();
        {
            let mut sh = lock_shared(&shared);
            sh.root_display = Some(root_s.clone());
            for d in &dirs {
                let meta = fs::metadata(d).unwrap();
                let real = fs::canonicalize(d).unwrap();
                let id = dir_id_of(&meta, &real);
                let entry = sh.dirs.entry(id.clone()).or_insert_with(|| DirEntry::new(id.clone(), &real));
                entry.active = true;
            }
        }
        let snapshot = lock_shared(&shared).snapshot();
        let d0_id = dir_id_for(&lock_shared(&shared), &root.join("d0"));
        let d1_id = dir_id_for(&lock_shared(&shared), &root.join("d1"));
        let probe0 = root.join("d0").join("sub").join("..");
        let probe1 = root.join("d1").join("sub").join("..");
        let mut lookup = PathLookup::new();
        let first = match_dir_ids(&snapshot, &probe0, &mut lookup);
        let second = match_dir_ids(&snapshot, &probe0, &mut lookup);
        assert_eq!(first, second);
        assert!(first.contains(&d0_id), "{first:?}");
        assert_eq!(lookup.resolves, 1, "同一路径重复查询只解析一次物理身份");
        let third = match_dir_ids(&snapshot, &probe1, &mut lookup);
        assert!(third.contains(&d1_id), "{third:?}");
        assert_eq!(lookup.resolves, 2, "换一个不同路径才再次解析");
    }

    /// H3 发送前核对：已注销重开的登记、已改代号的复核、已变化的树工作区，旧批次拼出的发送项一律失效。
    #[test]
    fn emission_is_dropped_when_registration_or_tree_epoch_changes_before_emit() {
        let dir = TempDir::new();
        let root = dir.path().to_path_buf();
        let root_s = root.to_string_lossy().into_owned();
        let a = root.join("a.md");
        fs::write(&a, "v1").unwrap();
        let shared = pure_shared();
        let gen = sh_gen(&shared);
        let reg1 = register_doc(&shared, &a);
        register_tree(&shared, &root_s, &root, &[root.as_path()]);
        // 手工拼出一条“已通过复核、等待发送”的文件事件
        let display = a.to_string_lossy().into_owned();
        let epoch = lock_shared(&shared).files[&reg1].epoch;
        let stale_file = file_emission(reg1, display.clone(), epoch, "modified");
        {
            let sh = lock_shared(&shared);
            assert!(emission_is_current(&sh, gen, &stale_file), "仍有效时应允许发送");
        }
        // 注销后立刻重开同名文件：换新登记号，旧发送项失效
        let reg2 = {
            let mut sh = lock_shared(&shared);
            let parent = sh.files[&reg1].parent.clone();
            let name_k = name_key(&sh.files[&reg1].name);
            let removed = detach_file(&mut sh, reg1).unwrap();
            assert_eq!(removed.reg_id, reg1);
            let reg = resolve_file_registration(&display).unwrap();
            let (id, _) = register_new_file_in(&mut sh, &display, &reg);
            assert_ne!(reg1, id);
            assert_eq!(sh.files[&id].parent, parent);
            assert_eq!(name_key(&sh.files[&id].name), name_k);
            id
        };
        {
            let sh = lock_shared(&shared);
            assert!(!emission_is_current(&sh, gen, &stale_file), "旧登记号的发送项绝不能发出");
            let fresh_file = file_emission(reg2, display.clone(), sh.files[&reg2].epoch, "modified");
            assert!(emission_is_current(&sh, gen, &fresh_file), "新登记的发送项正常放行");
        }
        // 父目录/链接目标迁移会递增读取代号：迁移前拼出的发送项同样失效
        let old_epoch = lock_shared(&shared).files[&reg2].epoch;
        let old_emission = file_emission(reg2, display.clone(), old_epoch, "modified");
        {
            let mut sh = lock_shared(&shared);
            if let Some(entry) = sh.files.get_mut(&reg2) {
                entry.epoch += 1;
            }
        }
        {
            let sh = lock_shared(&shared);
            assert!(!emission_is_current(&sh, gen, &old_emission), "代号变化后旧复核结果不能发出");
        }
        // 树事件：树代号变化后，之前拼出的推送失效
        let tree_epoch = lock_shared(&shared).tree_epoch;
        let stale_tree = Emission::Dirs {
            event: WorkspaceDirsChangedEvent { root: root_s.clone(), dirs: vec![root_s.clone()], timestamp: 1 },
            epoch: tree_epoch,
        };
        {
            let sh = lock_shared(&shared);
            assert!(emission_is_current(&sh, gen, &stale_tree));
        }
        lock_shared(&shared).tree_epoch = tree_epoch.wrapping_add(1);
        {
            let sh = lock_shared(&shared);
            assert!(!emission_is_current(&sh, gen, &stale_tree), "树代号变化后旧树推送必须失效");
        }
    }

    /// H3 自存抑制：读盘期间预标记被撤销或过期时，写回前复核会拦住旧的吞事件判断。
    #[test]
    fn suppress_marker_revoked_or_expired_during_read_is_rechecked() {
        let dir = TempDir::new();
        let path = dir.path().join("echo.md");
        let content = vec![b'e'; 64 * 1024 + 16];
        fs::write(&path, &content).unwrap();
        let shared = pure_shared();
        let gen = sh_gen(&shared);
        let loc = register_doc(&shared, &path);
        let locator = lock_shared(&shared).files[&loc].locator();
        let fp = file_fingerprint(&content);
        let install = |shared: &Arc<Mutex<Shared>>| {
            let mut sh = lock_shared(shared);
            sh.next_seq += 1;
            let seq = sh.next_seq;
            sh.suppress.insert(
                locator.clone(),
                InternalWrite {
                    until: Instant::now() + Duration::from_secs(10),
                    fingerprint: fp.clone(),
                    seq,
                },
            );
            seq
        };
        let queue_exact = |at: Instant| {
            apply_event(
                &shared,
                &ev(EventKind::Modify(ModifyKind::Data(DataChange::Content)), &[path.as_path()]),
                gen,
                at,
            );
        };
        let t0 = Instant::now();
        // 情形一：读盘中途预标记被精确撤销（例如另一次写失败回滚）
        install(&shared);
        queue_exact(t0);
        let fired = Arc::new(AtomicBool::new(false));
        let fired_hook = fired.clone();
        let shared_hook = shared.clone();
        let locator_hook = locator.clone();
        crate::fs_ops::set_fingerprint_after_chunk(Some(Box::new(move |_p: &Path, read: u64| {
            if read == 64 * 1024 && !fired_hook.swap(true, Ordering::SeqCst) {
                lock_shared(&shared_hook).suppress.remove(&locator_hook);
            }
        })));
        let files = file_due(&shared, t0 + Duration::from_millis(250));
        crate::fs_ops::set_fingerprint_after_chunk(None);
        assert!(fired.load(Ordering::SeqCst), "应触发分块回调");
        assert_eq!(files.len(), 1, "预标记已撤销时不能再吞掉这次通知: {files:?}");
        assert_eq!(files[0].kind, "modified");
        // 情形二：读盘中途预标记已过期（截止时间早于本次判定时刻）
        let t1 = t0 + Duration::from_secs(1);
        install(&shared);
        queue_exact(t1);
        let fired2 = Arc::new(AtomicBool::new(false));
        let fired_hook2 = fired2.clone();
        let shared_hook2 = shared.clone();
        let locator_hook2 = locator.clone();
        crate::fs_ops::set_fingerprint_after_chunk(Some(Box::new(move |_p: &Path, read: u64| {
            if read == 64 * 1024 && !fired_hook2.swap(true, Ordering::SeqCst) {
                if let Some(w) = lock_shared(&shared_hook2).suppress.get_mut(&locator_hook2) {
                    w.until = Instant::now();
                }
            }
        })));
        let files = file_due(&shared, t1 + Duration::from_millis(250));
        crate::fs_ops::set_fingerprint_after_chunk(None);
        assert!(fired2.load(Ordering::SeqCst));
        assert_eq!(files.len(), 1, "预标记已在读盘期间过期，写回前复核后仍应通知: {files:?}");
        assert_eq!(files[0].kind, "modified");
        // 情形三：预标记完好且窗口内指纹一致：读盘期间没有变化时正常压掉自身回声
        let t2 = t0 + Duration::from_secs(2);
        install(&shared);
        queue_exact(t2);
        let files = file_due(&shared, t2 + Duration::from_millis(250));
        assert!(files.is_empty(), "标记完好且内容一致时应压掉自身回声: {files:?}");
        assert!(lock_shared(&shared).suppress[&locator].until > t2 + Duration::from_millis(250), "完好的标记应保持有效");
    }
}
