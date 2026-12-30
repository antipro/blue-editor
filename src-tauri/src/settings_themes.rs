// 设置读写、自定义 CSS 主题与原生窗口顶栏同步

use std::fs;
use std::path::{Path, PathBuf};

use std::sync::Mutex;
use tauri::Manager;
use tauri_plugin_opener::OpenerExt;

use crate::common::{
    has_ext, settings_file, themes_dir, CustomThemeMeta, THEME_CSS_MAX_BYTES,
};

/// 图片自动上传的默认本机端口（与 PicGo / PicList 默认 HTTP 服务端口一致）
pub(crate) const DEFAULT_IMAGE_UPLOAD_PORT: u16 = 36677;
const MIN_IMAGE_UPLOAD_PORT: u64 = 1024;
const MAX_IMAGE_UPLOAD_PORT: u64 = 65535;

#[derive(Default)]
pub struct SessionOwnershipState {
    // 持有文件直到应用退出，其他进程无法同时取得独占锁。
    owner_lock: Option<fs::File>,
    cached: Mutex<Option<serde_json::Value>>,
}

impl SessionOwnershipState {
    pub fn acquire(path: &Path) -> Self {
        let owner_lock = fs::File::options()
            .create(true).truncate(false).read(true).write(true)
            .open(path.with_file_name("session.lock"))
            .ok()
            .filter(|file| file.try_lock().is_ok());
        Self { owner_lock, cached: Mutex::new(None) }
    }

    fn is_owner(&self) -> bool {
        self.owner_lock.is_some()
    }

    fn save(&self, path: &Path, session: Option<serde_json::Value>) -> Result<bool, String> {
        if !self.is_owner() {
            return Ok(false);
        }
        let mut cached = self.cached.lock().map_err(|e| e.to_string())?;
        // 显式清空也要缓存，写入失败时退出前可再试一次。
        *cached = Some(session.unwrap_or(serde_json::Value::Null));
        write_cached_session(path, &mut cached)
    }
}

#[tauri::command]
pub fn session_is_owner(state: tauri::State<'_, SessionOwnershipState>) -> bool {
    state.is_owner()
}

#[tauri::command]
pub fn session_save(
    app: tauri::AppHandle,
    state: tauri::State<'_, SessionOwnershipState>,
    session: Option<serde_json::Value>,
) -> Result<bool, String> {
    if !state.is_owner() {
        return Ok(false);
    }
    state.save(&settings_file(&app)?, session)
}

pub fn flush_cached_session_on_exit(app: &tauri::AppHandle) {
    let Some(state) = app.try_state::<SessionOwnershipState>() else { return };
    if !state.is_owner() {
        return;
    }
    let Ok(mut cached) = state.cached.lock() else { return };
    if cached.is_some() {
        if let Ok(path) = settings_file(app) {
            let _ = write_cached_session(&path, &mut cached);
        }
    }
}

fn write_cached_session(path: &Path, cached: &mut Option<serde_json::Value>) -> Result<bool, String> {
    with_locked_settings(path, |mut current| {
        if current.get("restoreSession").and_then(|v| v.as_bool()) != Some(true) {
            *cached = None;
            return Ok(false);
        }
        let Some(session) = cached.as_ref() else { return Ok(false) };
        current["lastSession"] = session.clone();
        write_settings(path, &current)?;
        Ok(true)
    })
}

#[tauri::command]
pub fn settings_get(app: tauri::AppHandle) -> Result<serde_json::Value, String> {
    access_settings(&settings_file(&app)?, None)
}

#[tauri::command]
pub fn settings_set(app: tauri::AppHandle, patch: serde_json::Value) -> Result<(), String> {
    let path = settings_file(&app)?;
    match app.try_state::<SessionOwnershipState>() {
        Some(state) => apply_settings_patch(&path, Some(&state), patch),
        None => apply_settings_patch(&path, None, patch),
    }
}

/// 应用设置补丁。关闭会话恢复时保持原有加锁顺序（先锁会话缓存，再进入设置文件锁），
/// 但只有全部字段校验通过并成功写入磁盘后才清空内存里的待重试会话，
/// 这样被拒绝的混合补丁不会误清此前因保存失败而留在内存中的会话。
fn apply_settings_patch(
    path: &Path,
    session_state: Option<&SessionOwnershipState>,
    patch: serde_json::Value,
) -> Result<(), String> {
    if patch.get("restoreSession").and_then(|v| v.as_bool()) == Some(false) {
        if let Some(state) = session_state {
            let mut cached = state.cached.lock().map_err(|e| e.to_string())?;
            access_settings(path, Some(patch))?;
            *cached = None;
            return Ok(());
        }
    }
    access_settings(path, Some(patch)).map(|_| ())
}

fn access_settings(path: &Path, patch: Option<serde_json::Value>) -> Result<serde_json::Value, String> {
    with_locked_settings(path, |mut current| {
        if let Some(patch) = patch {
            let serde_json::Value::Object(mut fields) = patch else {
                return Err("设置补丁必须是对象".into());
            };
            validate_image_upload_patch(&fields)?;
            if fields.get("restoreSession").and_then(|v| v.as_bool()) == Some(false) {
                fields.insert("lastSession".into(), serde_json::Value::Null);
            }
            current.as_object_mut().unwrap().extend(fields);
            write_settings(path, &current)?;
        }
        Ok(current)
    })
}

/// 只校验图片自动上传相关字段：开启状态必须是布尔值，端口必须是 1024～65535 的整数。
fn validate_image_upload_patch(fields: &serde_json::Map<String, serde_json::Value>) -> Result<(), String> {
    if let Some(value) = fields.get("imageUploadEnabled") {
        if !matches!(value, serde_json::Value::Bool(_)) {
            return Err("图片自动上传开关必须是布尔值（true 或 false）".into());
        }
    }
    if let Some(value) = fields.get("imageUploadPort") {
        let valid = value
            .as_u64()
            .is_some_and(|port| (MIN_IMAGE_UPLOAD_PORT..=MAX_IMAGE_UPLOAD_PORT).contains(&port));
        if !valid {
            return Err("图片上传端口必须是 1024 到 65535 之间的整数".into());
        }
    }
    Ok(())
}

/// 从已持久化的设置对象解析图片上传配置；任何类型错误或端口越界都安全回落为关闭和默认端口。
pub(crate) fn parse_image_upload_config(settings: &serde_json::Value) -> (bool, u16) {
    let fallback = (false, DEFAULT_IMAGE_UPLOAD_PORT);
    let Some(object) = settings.as_object() else {
        return fallback;
    };
    let enabled = match object.get("imageUploadEnabled") {
        None => false,
        Some(value) => match value.as_bool() {
            Some(enabled) => enabled,
            None => return fallback,
        },
    };
    let port = match object.get("imageUploadPort") {
        None => DEFAULT_IMAGE_UPLOAD_PORT,
        Some(value) => match value.as_u64() {
            Some(port) if (MIN_IMAGE_UPLOAD_PORT..=MAX_IMAGE_UPLOAD_PORT).contains(&port) => port as u16,
            _ => return fallback,
        },
    };
    (enabled, port)
}

/// 在设置文件锁内读取当前持久化的图片上传配置；文件缺失、损坏或读取失败时保持关闭。
pub(crate) fn read_image_upload_config_at(path: &Path) -> (bool, u16) {
    with_locked_settings(path, |current| Ok(parse_image_upload_config(&current)))
        .unwrap_or((false, DEFAULT_IMAGE_UPLOAD_PORT))
}

/// 供命令处理器读取当前窗口所属配置根下的图片上传配置，任何时候都不抛出错误。
pub(crate) fn read_image_upload_config(app: &tauri::AppHandle) -> (bool, u16) {
    match settings_file(app) {
        Ok(path) => read_image_upload_config_at(&path),
        Err(_) => (false, DEFAULT_IMAGE_UPLOAD_PORT),
    }
}

fn with_locked_settings<T>(
    path: &Path,
    action: impl FnOnce(serde_json::Value) -> Result<T, String>,
) -> Result<T, String> {
    use std::io::ErrorKind;
    static LOCK: Mutex<()> = Mutex::new(());
    let _guard = LOCK.lock().map_err(|e| e.to_string())?;
    // 配置文件会被替换，必须锁住另一个固定文件，直到读改写全部结束。
    let lock = fs::File::options().create(true).truncate(false).read(true).write(true)
        .open(path.with_extension("lock")).map_err(|e| e.to_string())?;
    lock.lock().map_err(|e| e.to_string())?;
    let current: serde_json::Value = match fs::read(path) {
        Ok(bytes) => serde_json::from_slice(&bytes).map_err(|e| e.to_string())?,
        Err(e) if e.kind() == ErrorKind::NotFound => serde_json::json!({}),
        Err(e) => return Err(e.to_string()),
    };
    if !current.is_object() {
        return Err("settings.json 根节点必须是对象".into());
    }
    action(current)
}

fn write_settings(path: &Path, current: &serde_json::Value) -> Result<(), String> {
    use std::io::{ErrorKind, Write};
    let bytes = serde_json::to_vec_pretty(current).map_err(|e| e.to_string())?;
    let tmp = path.with_extension("json.tmp");
    // 持锁期间没有其他写入者，可清理上次异常退出留下的临时文件。
    match fs::remove_file(&tmp) {
        Err(e) if e.kind() != ErrorKind::NotFound => return Err(e.to_string()),
        _ => {}
    }
    let mut file = fs::File::create_new(&tmp).map_err(|e| e.to_string())?;
    let written = file.write_all(&bytes).and_then(|_| file.sync_all());
    drop(file);
    // Windows 的标准库重命名支持替换已有文件，失败时不删除原件。
    if let Err(e) = written.and_then(|_| fs::rename(&tmp, path)) {
        let _ = fs::remove_file(tmp);
        return Err(e.to_string());
    }
    Ok(())
}

#[cfg(test)]
mod settings_tests {
    use super::*;
    use serde_json::json;

    fn test_path(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("blue-{name}-{}", std::process::id()));
        fs::create_dir(&dir).unwrap();
        dir.join("settings.json")
    }

    #[test]
    fn session_lock_is_exclusive_and_released() {
        let path = test_path("session-lock");
        let first = SessionOwnershipState::acquire(&path);
        assert!(first.is_owner());
        let second = SessionOwnershipState::acquire(&path);
        assert!(!second.is_owner());
        assert!(!second.save(&path, Some(json!({}))).unwrap());
        assert!(second.cached.lock().unwrap().is_none());
        assert!(!path.exists());
        drop(first);
        assert!(SessionOwnershipState::acquire(&path).is_owner());
        fs::remove_dir_all(path.parent().unwrap()).unwrap();
    }

    #[test]
    fn session_save_checks_current_settings() {
        let path = test_path("session-save");
        let state = SessionOwnershipState::acquire(&path);
        let session = json!({"files":["a.md"]});
        for raw in [r#"{}"#, r#"{"restoreSession":false}"#, r#"{"restoreSession":"true"}"#] {
            fs::write(&path, raw).unwrap();
            assert!(!state.save(&path, Some(session.clone())).unwrap());
            assert_eq!(fs::read_to_string(&path).unwrap(), raw);
            assert!(state.cached.lock().unwrap().is_none());
        }
        access_settings(&path, Some(json!({"restoreSession":true,"skin":"paper"}))).unwrap();
        assert!(state.save(&path, Some(session.clone())).unwrap());
        assert_eq!(access_settings(&path, None).unwrap(),
            json!({"restoreSession":true,"skin":"paper","lastSession":session}));
        assert!(state.save(&path, None).unwrap());
        assert_eq!(access_settings(&path, None).unwrap().get("lastSession"), Some(&json!(null)));
        assert!(state.save(&path, Some(session)).unwrap());
        let disabled = access_settings(&path, Some(json!({"restoreSession":false}))).unwrap();
        assert_eq!(disabled.get("lastSession"), Some(&json!(null)));
        assert!(!write_cached_session(&path, &mut state.cached.lock().unwrap()).unwrap());
        assert!(state.cached.lock().unwrap().is_none());
        assert_eq!(access_settings(&path, None).unwrap(), disabled);
        drop(state);
        fs::remove_dir_all(path.parent().unwrap()).unwrap();
    }

    #[test]
    fn concurrent_patches_preserve_settings() {
        let path = test_path("merge");
        access_settings(&path, Some(json!({"skin":"paper"}))).unwrap();
        std::thread::scope(|scope| {
            for i in 0..8 {
                let path = &path;
                scope.spawn(move || access_settings(path, Some(json!({(i.to_string()): i}))).unwrap());
            }
        });
        let result = access_settings(&path, None).unwrap();
        assert_eq!(result["skin"], "paper");
        for i in 0..8 {
            assert_eq!(result[i.to_string()], i);
        }
        fs::remove_dir_all(path.parent().unwrap()).unwrap();
    }

    #[test]
    fn invalid_settings_are_not_overwritten() {
        let path = test_path("invalid");
        for raw in ["{", "[]", "null"] {
            fs::write(&path, raw).unwrap();
            assert!(access_settings(&path, Some(json!({"windowWidth":900}))).is_err());
            assert!(write_cached_session(&path, &mut Some(json!({"files":[]}))).is_err());
            assert_eq!(fs::read_to_string(&path).unwrap(), raw);
        }
        fs::remove_dir_all(path.parent().unwrap()).unwrap();
    }

    #[test]
    fn windows_open_mode_normalization_and_corrupt_settings() {
        use super::normalize_windows_open_mode;
        // 仅显式 "window" 是新窗口模式，其余全部默认 tab
        assert_eq!(normalize_windows_open_mode(&json!({})), "tab");
        assert_eq!(normalize_windows_open_mode(&json!({"windowsOpenMode": "tab"})), "tab");
        assert_eq!(normalize_windows_open_mode(&json!({"windowsOpenMode": "window"})), "window");
        for bad in [
            json!("WINDOW"), json!("Window"), json!("window "), json!(" new"), json!("win"),
            json!(1), json!(true), json!(null), json!([]), json!({}), json!({"mode": "window"}),
        ] {
            assert_eq!(
                normalize_windows_open_mode(&json!({"windowsOpenMode": bad})),
                "tab",
                "{bad}"
            );
        }
        // 非对象根节点没有该字段，同样兜底 tab
        assert_eq!(normalize_windows_open_mode(&json!(null)), "tab");
        assert_eq!(normalize_windows_open_mode(&json!([])), "tab");

        let path = test_path("win-open-mode");
        // 缺失设置不写默认值
        assert_eq!(normalize_windows_open_mode(&access_settings(&path, None).unwrap()), "tab");
        assert!(!path.exists());
        access_settings(&path, Some(json!({"skin": "paper", "windowsOpenMode": "window"}))).unwrap();
        let stored = access_settings(&path, None).unwrap();
        assert_eq!(stored["skin"], "paper");
        assert_eq!(normalize_windows_open_mode(&stored), "window");
        // 单字段合并保留其它设置
        access_settings(&path, Some(json!({"windowsOpenMode": "tab"}))).unwrap();
        let stored = access_settings(&path, None).unwrap();
        assert_eq!(stored["skin"], "paper");
        assert_eq!(normalize_windows_open_mode(&stored), "tab");
        // 整体损坏：读取失败但原文件保持原样；调用方兜底 tab，绝不自动写回
        for raw in ["{", "{\"windowsOpenMode\":", "[]", "null", "not json"] {
            fs::write(&path, raw).unwrap();
            let mode = access_settings(&path, None)
                .map(|value| normalize_windows_open_mode(&value))
                .unwrap_or("tab");
            assert_eq!(mode, "tab", "{raw}");
            assert_eq!(fs::read_to_string(&path).unwrap(), raw);
        }
        fs::remove_dir_all(path.parent().unwrap()).unwrap();
    }

    #[test]
    fn image_upload_settings_validate_patch_and_persist() {
        let path = test_path("image-upload-validate");
        // 合法端口边界与默认配置写入
        access_settings(&path, Some(json!({
            "imageUploadEnabled": true,
            "imageUploadPort": 1024
        })))
        .unwrap();
        assert_eq!(parse_image_upload_config(&access_settings(&path, None).unwrap()), (true, 1024));

        access_settings(&path, Some(json!({"imageUploadPort": 65535}))).unwrap();
        assert_eq!(parse_image_upload_config(&access_settings(&path, None).unwrap()), (true, 65535));

        access_settings(&path, Some(json!({"imageUploadEnabled": false}))).unwrap();
        assert_eq!(parse_image_upload_config(&access_settings(&path, None).unwrap()), (false, 65535));

        // 非法类型、越界端口与小数全部拒绝，且不能改动已保存内容
        let before = fs::read_to_string(&path).unwrap();
        for patch in [
            json!({"imageUploadEnabled": "true"}),
            json!({"imageUploadEnabled": 1}),
            json!({"imageUploadEnabled": null}),
            json!({"imageUploadEnabled": []}),
            json!({"imageUploadPort": 1023}),
            json!({"imageUploadPort": 65536}),
            json!({"imageUploadPort": -1}),
            json!({"imageUploadPort": 36677.5}),
            json!({"imageUploadPort": 36677.0}),
            json!({"imageUploadPort": "36677"}),
            json!({"imageUploadPort": null}),
            json!({"imageUploadPort": true}),
            json!({"imageUploadEnabled": true, "imageUploadPort": 80, "skin": "paper"}),
        ] {
            let err = access_settings(&path, Some(patch.clone())).unwrap_err();
            assert!(err.contains("图片"), "{patch}: {err}");
            assert_eq!(fs::read_to_string(&path).unwrap(), before, "{patch}");
        }
        // 被拒绝的补丁也不能顺带清空会话
        access_settings(&path, Some(json!({"restoreSession": true, "lastSession": {"files": ["a.md"]}}))).unwrap();
        let before = fs::read_to_string(&path).unwrap();
        assert!(access_settings(&path, Some(json!({"restoreSession": false, "imageUploadPort": 0}))).is_err());
        assert_eq!(fs::read_to_string(&path).unwrap(), before);
        fs::remove_dir_all(path.parent().unwrap()).unwrap();
    }

    #[test]
    fn rejected_mixed_patch_keeps_cached_session_and_disk_unchanged() {
        let path = test_path("settings-cached-session");
        let state = SessionOwnershipState::acquire(&path);
        assert!(state.is_owner());
        access_settings(
            &path,
            Some(json!({
                "restoreSession": true,
                "lastSession": {"files": ["disk.md"]},
                "imageUploadEnabled": true,
                "imageUploadPort": 36677
            })),
        )
        .unwrap();
        // 模拟上次保存失败后留在内存里、原本退出时可以重试的会话
        let pending_session = json!({"files": ["retry.md"]});
        *state.cached.lock().unwrap() = Some(pending_session.clone());
        let before = fs::read_to_string(&path).unwrap();

        // 混合补丁携带无效上传字段：整体被拒绝，磁盘与内存里的待重试会话都必须保持不变
        for patch in [
            json!({"restoreSession": false, "imageUploadPort": 0}),
            json!({"restoreSession": false, "imageUploadEnabled": "yes"}),
            json!({"restoreSession": false, "imageUploadPort": 70000, "skin": "paper"}),
        ] {
            let err = apply_settings_patch(&path, Some(&state), patch.clone()).unwrap_err();
            assert!(err.contains("图片"), "{patch}: {err}");
            assert_eq!(fs::read_to_string(&path).unwrap(), before, "{patch}");
            assert_eq!(
                *state.cached.lock().unwrap(),
                Some(pending_session.clone()),
                "{patch}: 被拒绝的补丁不能清掉待重试会话"
            );
        }
        // 退出前的重试逻辑仍然能把这份会话写入磁盘，证明缓存没有被误清
        assert!(write_cached_session(&path, &mut state.cached.lock().unwrap()).unwrap());
        let after_retry = fs::read_to_string(&path).unwrap();
        assert!(after_retry.contains("retry.md"), "{after_retry}");
        assert!(!after_retry.contains("disk.md"), "{after_retry}");

        // 合法的关闭会话补丁：校验通过并成功写入磁盘后才清空内存缓存
        *state.cached.lock().unwrap() = Some(pending_session);
        apply_settings_patch(
            &path,
            Some(&state),
            json!({"restoreSession": false, "imageUploadPort": 50000}),
        )
        .unwrap();
        assert!(state.cached.lock().unwrap().is_none(), "合法补丁写入成功后应清空内存缓存");
        let stored: serde_json::Value = serde_json::from_str(&fs::read_to_string(&path).unwrap()).unwrap();
        assert_eq!(stored["restoreSession"], json!(false));
        assert_eq!(stored["lastSession"], json!(null));
        assert_eq!(stored["imageUploadPort"], json!(50000));
        // 没有会话状态时同样可以保存普通补丁
        apply_settings_patch(&path, None, json!({"imageUploadPort": 50001})).unwrap();
        assert_eq!(access_settings(&path, None).unwrap()["imageUploadPort"], json!(50001));
        drop(state);
        fs::remove_dir_all(path.parent().unwrap()).unwrap();
    }

    #[test]
    fn image_upload_config_falls_back_safely_on_any_invalid_state() {
        let path = test_path("image-upload-read");
        let fallback = (false, DEFAULT_IMAGE_UPLOAD_PORT);
        // 文件缺失
        assert_eq!(read_image_upload_config_at(&path), fallback);
        // 损坏或非对象根节点
        for raw in ["{", "[]", "null", "\"text\""] {
            fs::write(&path, raw).unwrap();
            assert_eq!(read_image_upload_config_at(&path), fallback, "{raw}");
        }
        // 字段缺失分别使用默认值
        fs::write(&path, r#"{}"#).unwrap();
        assert_eq!(read_image_upload_config_at(&path), (false, 36677));
        fs::write(&path, r#"{"imageUploadEnabled":true}"#).unwrap();
        assert_eq!(read_image_upload_config_at(&path), (true, 36677));
        fs::write(&path, r#"{"imageUploadPort":50000}"#).unwrap();
        assert_eq!(read_image_upload_config_at(&path), (false, 50000));
        fs::write(&path, r#"{"imageUploadEnabled":true,"imageUploadPort":50000}"#).unwrap();
        assert_eq!(read_image_upload_config_at(&path), (true, 50000));
        // 任一字段类型错或端口越界：整体回落关闭和默认端口
        for raw in [
            r#"{"imageUploadEnabled":"true","imageUploadPort":50000}"#,
            r#"{"imageUploadEnabled":1,"imageUploadPort":50000}"#,
            r#"{"imageUploadEnabled":null,"imageUploadPort":50000}"#,
            r#"{"imageUploadEnabled":true,"imageUploadPort":"50000"}"#,
            r#"{"imageUploadEnabled":true,"imageUploadPort":50000.0}"#,
            r#"{"imageUploadEnabled":true,"imageUploadPort":-1}"#,
            r#"{"imageUploadEnabled":true,"imageUploadPort":1023}"#,
            r#"{"imageUploadEnabled":true,"imageUploadPort":65536}"#,
            r#"{"imageUploadEnabled":true,"imageUploadPort":null}"#,
            r#"{"imageUploadEnabled":true,"imageUploadPort":true}"#,
        ] {
            fs::write(&path, raw).unwrap();
            assert_eq!(read_image_upload_config_at(&path), fallback, "{raw}");
            assert_eq!(fs::read_to_string(&path).unwrap(), raw, "读取配置不得改写原文件");
        }
        fs::remove_dir_all(path.parent().unwrap()).unwrap();
    }
}

// ---------- 原生窗口标题栏与皮肤同步 ----------

/// sRGB 字节还原为 Windows GDI COLORREF（0x00BBGGRR），DWM 标题栏颜色必需该字节序
#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
fn rgb_to_colorref(r: u8, g: u8, b: u8) -> u32 {
    (u32::from(b) << 16) | (u32::from(g) << 8) | u32::from(r)
}

/// 计算与当前皮肤协调的 1px 原生窗口边框颜色（GDI COLORREF）
/// 浅色皮肤向文字方向混入 12%，深色皮肤混入 16%，避免无边框窗口出现刺眼白边或死黑边
#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
fn chrome_border_color(bg: [u8; 3], text: [u8; 3], is_dark: bool) -> u32 {
    let ratio: u32 = if is_dark { 16 } else { 12 };
    let mix = |a: u8, b: u8| -> u8 {
        ((u32::from(a) * (100 - ratio) + u32::from(b) * ratio + 50) / 100) as u8
    };
    rgb_to_colorref(mix(bg[0], text[0]), mix(bg[1], text[1]), mix(bg[2], text[2]))
}

/// 内置六套皮肤（含旧版名称兼容映射）的顶栏默认底色 / 文字色与深浅标记，需与 src/styles/themes.css 保持一致
pub fn skin_default_chrome(skin: &str) -> ([u8; 3], [u8; 3], bool) {
    match skin {
        // 笺纸 / 旧版宣墨：--ui-panel #f1ece0 / --ui-text #26221e
        "paper" | "zen" => ([0xf1, 0xec, 0xe0], [0x26, 0x22, 0x1e], false),
        // 刊物 / 旧版硬蓝：--ui-panel #f2f1ec / --ui-text #111318
        "editorial" | "swiss" => ([0xf2, 0xf1, 0xec], [0x11, 0x13, 0x18], false),
        // 深靛：--ui-panel #101728 / --ui-text #e7eefc
        "midnight" => ([0x10, 0x17, 0x28], [0xe7, 0xee, 0xfc], true),
        // 玄石 / 旧版石墨：--ui-panel #1b1b1e / --ui-text #e7e7eb
        "obsidian" | "graphite" => ([0x1b, 0x1b, 0x1e], [0xe7, 0xe7, 0xeb], true),
        // 松烟：--ui-panel #211d19 / --ui-text #eae0d2
        "dusk" => ([0x21, 0x1d, 0x19], [0xea, 0xe0, 0xd2], true),
        // 青瓷 / 旧版北欧及未知值默认兜底：--ui-panel #f1f5fb / --ui-text #131b2e
        _ => ([0xf1, 0xf5, 0xfb], [0x13, 0x1b, 0x2e], false),
    }
}

/// 按设置内容与当前系统深浅主题推算启动首帧应选用的皮肤名称
pub fn resolve_startup_skin(settings: &serde_json::Value, system_is_dark: Option<bool>) -> String {
    let str_field = |key: &str| -> Option<String> {
        settings
            .get(key)
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
    };
    let mode = str_field("themeMode");
    if mode.as_deref() == Some("system") {
        return if system_is_dark == Some(true) {
            str_field("darkSkin").unwrap_or_else(|| "midnight".to_string())
        } else {
            str_field("lightSkin").unwrap_or_else(|| "porcelain".to_string())
        };
    }
    str_field("skin").unwrap_or_else(|| match mode.as_deref() {
        Some("dark") => str_field("darkSkin").unwrap_or_else(|| "midnight".to_string()),
        Some("light") => str_field("lightSkin").unwrap_or_else(|| "porcelain".to_string()),
        _ => "porcelain".to_string(),
    })
}

/// Windows 双击文件打开方式归一化：仅显式 `"window"` 为新窗口模式，
/// 缺失、未知值、非字符串或整体损坏的配置一律回退 `"tab"`（现有窗口新标签页）。
#[cfg_attr(not(any(windows, test)), allow(dead_code))]
pub fn normalize_windows_open_mode(settings: &serde_json::Value) -> &'static str {
    match settings.get("windowsOpenMode").and_then(|value| value.as_str()) {
        Some("window") => "window",
        _ => "tab",
    }
}

#[cfg(target_os = "windows")]
#[link(name = "dwmapi")]
extern "system" {
    fn DwmSetWindowAttribute(
        hwnd: *mut core::ffi::c_void,
        dwattribute: u32,
        pvattribute: *const core::ffi::c_void,
        cbattribute: u32,
    ) -> i32;
}

/// 把皮肤颜色刷到原生窗口：深浅主题标记、窗口兜底底色；Windows 同步圆角、边框色与标题栏颜色
pub fn apply_window_chrome(window: &tauri::WebviewWindow, bg: [u8; 3], text: [u8; 3], is_dark: bool) {
    // 跨平台：Windows 与 macOS 都能据此切换深/浅色原生控件与系统菜单色调
    let _ = window.set_theme(Some(if is_dark {
        tauri::Theme::Dark
    } else {
        tauri::Theme::Light
    }));
    // 防窗口缩放 / 启动瞬间露白
    let _ = window.set_background_color(Some(tauri::window::Color(bg[0], bg[1], bg[2], 255)));

    #[cfg(target_os = "windows")]
    {
        const DWMWA_USE_IMMERSIVE_DARK_MODE: u32 = 20;
        const DWMWA_WINDOW_CORNER_PREFERENCE: u32 = 33;
        const DWMWCP_ROUND: u32 = 2;
        const DWMWA_BORDER_COLOR: u32 = 34;
        const DWMWA_CAPTION_COLOR: u32 = 35;
        const DWMWA_TEXT_COLOR: u32 = 36;
        if let Ok(hwnd) = window.hwnd() {
            let dark: i32 = if is_dark { 1 } else { 0 };
            let corner: u32 = DWMWCP_ROUND;
            let border = chrome_border_color(bg, text, is_dark);
            let caption = rgb_to_colorref(bg[0], bg[1], bg[2]);
            let text_color = rgb_to_colorref(text[0], text[1], text[2]);
            // Win10 不支持 33/34/35/36 时返回非 0 HRESULT，静默忽略，绝不打断启动或切肤
            unsafe {
                let _ = DwmSetWindowAttribute(
                    hwnd.0,
                    DWMWA_USE_IMMERSIVE_DARK_MODE,
                    &dark as *const i32 as *const core::ffi::c_void,
                    std::mem::size_of::<i32>() as u32,
                );
                let _ = DwmSetWindowAttribute(
                    hwnd.0,
                    DWMWA_WINDOW_CORNER_PREFERENCE,
                    &corner as *const u32 as *const core::ffi::c_void,
                    std::mem::size_of::<u32>() as u32,
                );
                let _ = DwmSetWindowAttribute(
                    hwnd.0,
                    DWMWA_BORDER_COLOR,
                    &border as *const u32 as *const core::ffi::c_void,
                    std::mem::size_of::<u32>() as u32,
                );
                let _ = DwmSetWindowAttribute(
                    hwnd.0,
                    DWMWA_CAPTION_COLOR,
                    &caption as *const u32 as *const core::ffi::c_void,
                    std::mem::size_of::<u32>() as u32,
                );
                let _ = DwmSetWindowAttribute(
                    hwnd.0,
                    DWMWA_TEXT_COLOR,
                    &text_color as *const u32 as *const core::ffi::c_void,
                    std::mem::size_of::<u32>() as u32,
                );
            }
        }
    }
    #[cfg(not(target_os = "windows"))]
    let _ = text;
}

/// 前端实时采样后回传，把标题栏与当前皮肤 / 自定义 CSS 对齐
#[tauri::command]
pub fn sync_window_chrome(
    window: tauri::WebviewWindow,
    bg: [u8; 3],
    text: [u8; 3],
    is_dark: bool,
) -> Result<(), String> {
    apply_window_chrome(&window, bg, text, is_dark);
    Ok(())
}

// ---------- 自定义 CSS 主题 ----------

/// 校验主题 id：只允许单个安全文件名，杜绝路径穿越与非法字符
fn sanitize_theme_id(raw: &str) -> Result<String, String> {
    let mut name = raw.trim();
    if name.to_lowercase().ends_with(".css") {
        name = &name[..name.len() - 4];
    }
    let name = name.trim();
    if name.is_empty() {
        return Err("主题名称不能为空".into());
    }
    if name == "." || name == ".." {
        return Err("主题名称不合法".into());
    }
    if name.chars().count() > 64 {
        return Err("主题名称不能超过 64 个字符".into());
    }
    if name.chars().any(|c| {
        c.is_control() || matches!(c, '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|')
    }) {
        return Err("主题名称包含非法字符".into());
    }
    Ok(name.to_string())
}

fn theme_meta(id: &str, path: &Path) -> CustomThemeMeta {
    CustomThemeMeta {
        id: id.to_string(),
        name: id.to_string(),
        path: path.to_string_lossy().to_string(),
        size: fs::metadata(path).map(|m| m.len()).unwrap_or(0),
    }
}

/// 取出主题文件路径，同时保证 id 合法且不会逃出主题目录
fn theme_file_in_dir(dir: &Path, id: &str) -> Result<PathBuf, String> {
    let safe = sanitize_theme_id(id)?;
    Ok(dir.join(format!("{safe}.css")))
}

fn themes_list_in_dir(dir: &Path) -> Result<Vec<CustomThemeMeta>, String> {
    let mut out = Vec::new();
    if let Ok(entries) = fs::read_dir(dir) {
        for ent in entries.flatten() {
            let path = ent.path();
            if !path.is_file() || !has_ext(&path, &["css"]) {
                continue;
            }
            let Some(stem) = path.file_stem().and_then(|s| s.to_str()) else {
                continue;
            };
            let Ok(safe) = sanitize_theme_id(stem) else {
                continue;
            };
            out.push(theme_meta(&safe, &path));
        }
    }
    out.sort_by_key(|m| m.name.to_lowercase());
    Ok(out)
}

fn themes_read_in_dir(dir: &Path, id: &str) -> Result<String, String> {
    let path = theme_file_in_dir(dir, id)?;
    let meta = fs::metadata(&path).map_err(|_| "主题文件不存在".to_string())?;
    if meta.len() > THEME_CSS_MAX_BYTES {
        return Err("主题文件超过 512 KB 上限".into());
    }
    fs::read_to_string(&path).map_err(|e| format!("读取主题失败: {e}"))
}

fn themes_import_to_dir(dir: &Path, src: &Path) -> Result<CustomThemeMeta, String> {
    if !src.is_file() {
        return Err("源文件不存在".into());
    }
    if !has_ext(src, &["css"]) {
        return Err("仅支持导入 .css 文件".into());
    }
    let meta = fs::metadata(src).map_err(|e| format!("读取源文件失败: {e}"))?;
    if meta.len() > THEME_CSS_MAX_BYTES {
        return Err("主题文件超过 512 KB 上限".into());
    }
    let stem = src
        .file_stem()
        .and_then(|s| s.to_str())
        .ok_or_else(|| "无法解析主题文件名".to_string())?;
    let id = sanitize_theme_id(stem)?;
    let dest = theme_file_in_dir(dir, &id)?;
    fs::copy(src, &dest).map_err(|e| format!("复制主题失败: {e}"))?;
    Ok(theme_meta(&id, &dest))
}

/// 新建示例模板；已存在时绝不覆盖用户修改
fn themes_create_template_in_dir(dir: &Path) -> Result<CustomThemeMeta, String> {
    let id = "custom-template";
    let path = theme_file_in_dir(dir, id)?;
    if !path.exists() {
        let template = r##"/* Blue Editor 自定义 CSS 主题示例（适配新版 Token 与向后兼容旧变量）
   保存到本机应用数据目录 themes/ 下即可在调色盘或设置中心选用。
   若做暗色主题，请加上 color-scheme: dark; ，界面滚动条与表单会自动切到暗色。 */
:root {
  color-scheme: light;

  /* 表面与边框 */
  --ui-bg: #fbfdff;
  --ui-panel: #f1f5fb;
  --ui-card: #ffffff;
  --ui-float: rgba(255, 255, 255, 0.88);
  --ui-border: rgba(25, 48, 94, 0.085);
  --ui-border2: rgba(25, 48, 94, 0.16);

  /* 文字与强调色 */
  --ui-text: #131b2e;
  --ui-text2: #4a5670;
  --ui-accent: #1f7a5c;
  --ui-accent-soft: rgba(31, 122, 92, 0.10);
  --ui-code-bg: #f4f7fc;

  /* 字体与圆角（同时保留 --font-body 以兼容旧版主题写法） */
  --font-ui: "Inter", "PingFang SC", "Microsoft YaHei", sans-serif;
  --font-body: var(--font-ui);
  --font-editor: var(--font-body);
  --editor-line-height: 1.85;
  --ui-radius: 8px;

  /* 可选：代码语法高亮色位（--hljs-comment / keyword / string / title / number / type / attr / punct） */
  /* --hljs-keyword: #c42b5b; */
}

/* 正文区排版：例如微调字距与行高 */
.ProseMirror {
  line-height: var(--editor-line-height, 1.85);
  letter-spacing: 0.01em;
}
"##;
        fs::write(&path, template).map_err(|e| format!("写入示例主题失败: {e}"))?;
    }
    Ok(theme_meta(id, &path))
}

#[tauri::command]
pub fn themes_list(app: tauri::AppHandle) -> Result<Vec<CustomThemeMeta>, String> {
    themes_list_in_dir(&themes_dir(&app)?)
}

#[tauri::command]
pub fn themes_read(app: tauri::AppHandle, id: String) -> Result<String, String> {
    themes_read_in_dir(&themes_dir(&app)?, &id)
}

#[tauri::command]
pub fn themes_import(app: tauri::AppHandle, src_path: String) -> Result<CustomThemeMeta, String> {
    themes_import_to_dir(&themes_dir(&app)?, &PathBuf::from(src_path))
}

#[tauri::command]
pub fn themes_create_template(app: tauri::AppHandle) -> Result<CustomThemeMeta, String> {
    themes_create_template_in_dir(&themes_dir(&app)?)
}

#[tauri::command]
pub fn themes_open_dir(app: tauri::AppHandle) -> Result<String, String> {
    let dir = themes_dir(&app)?;
    let target = dir.to_string_lossy().to_string();
    app.opener()
        .open_path(target.clone(), None::<&str>)
        .map_err(|e| format!("打开主题目录失败: {e}"))?;
    Ok(target)
}

#[cfg(test)]
mod window_chrome_tests {
    use super::{chrome_border_color, resolve_startup_skin, rgb_to_colorref, skin_default_chrome};
    use serde_json::json;

    #[test]
    fn colorref_keeps_bgr_byte_order() {
        // COLORREF = 0x00BBGGRR：R 在最低字节，绝不与 B 颠倒
        assert_eq!(rgb_to_colorref(0x12, 0x34, 0x56), 0x0056_3412);
        assert_eq!(rgb_to_colorref(255, 0, 0), 0x0000_00FF);
        assert_eq!(rgb_to_colorref(0, 255, 0), 0x0000_FF00);
        assert_eq!(rgb_to_colorref(0, 0, 255), 0x00FF_0000);
    }

    #[test]
    fn skin_chrome_matches_builtin_themes() {
        // 新版 6 套皮肤
        assert_eq!(
            skin_default_chrome("porcelain"),
            ([0xf1, 0xf5, 0xfb], [0x13, 0x1b, 0x2e], false)
        );
        assert_eq!(
            skin_default_chrome("paper"),
            ([0xf1, 0xec, 0xe0], [0x26, 0x22, 0x1e], false)
        );
        assert_eq!(
            skin_default_chrome("editorial"),
            ([0xf2, 0xf1, 0xec], [0x11, 0x13, 0x18], false)
        );
        assert_eq!(
            skin_default_chrome("midnight"),
            ([0x10, 0x17, 0x28], [0xe7, 0xee, 0xfc], true)
        );
        assert_eq!(
            skin_default_chrome("obsidian"),
            ([0x1b, 0x1b, 0x1e], [0xe7, 0xe7, 0xeb], true)
        );
        assert_eq!(
            skin_default_chrome("dusk"),
            ([0x21, 0x1d, 0x19], [0xea, 0xe0, 0xd2], true)
        );
        // 旧版 4 套皮肤兼容映射
        assert_eq!(skin_default_chrome("nordic"), skin_default_chrome("porcelain"));
        assert_eq!(skin_default_chrome("zen"), skin_default_chrome("paper"));
        assert_eq!(skin_default_chrome("swiss"), skin_default_chrome("editorial"));
        assert_eq!(skin_default_chrome("graphite"), skin_default_chrome("obsidian"));
        // 未知皮肤回退青瓷
        assert_eq!(skin_default_chrome("unknown"), skin_default_chrome("porcelain"));
    }

    #[test]
    fn border_color_mixes_bg_and_text() {
        // 亮色按 12% 混合，暗色按 16% 混合，并输出 COLORREF 字节序
        assert_eq!(
            chrome_border_color([200, 200, 200], [100, 100, 100], false),
            rgb_to_colorref(188, 188, 188)
        );
        assert_eq!(
            chrome_border_color([0, 0, 0], [100, 200, 50], true),
            rgb_to_colorref(16, 32, 8)
        );
    }

    #[test]
    fn startup_skin_respects_theme_mode_and_defaults() {
        assert_eq!(resolve_startup_skin(&json!({}), Some(true)), "porcelain");
        assert_eq!(
            resolve_startup_skin(&json!({ "skin": "paper" }), Some(true)),
            "paper"
        );
        // 跟随系统深浅色时分别启用对应首选皮肤
        assert_eq!(
            resolve_startup_skin(&json!({ "themeMode": "system" }), Some(false)),
            "porcelain"
        );
        assert_eq!(
            resolve_startup_skin(&json!({ "themeMode": "system" }), Some(true)),
            "midnight"
        );
        assert_eq!(
            resolve_startup_skin(
                &json!({ "themeMode": "system", "lightSkin": "editorial", "darkSkin": "dusk" }),
                Some(false)
            ),
            "editorial"
        );
        assert_eq!(
            resolve_startup_skin(
                &json!({ "themeMode": "system", "lightSkin": "editorial", "darkSkin": "dusk" }),
                Some(true)
            ),
            "dusk"
        );
        // 读取不到系统深浅色时安全回退亮色首选
        assert_eq!(
            resolve_startup_skin(
                &json!({ "themeMode": "system", "lightSkin": "paper" }),
                None
            ),
            "paper"
        );
    }
}

#[cfg(test)]
mod theme_tests {
    use super::{
        sanitize_theme_id, themes_create_template_in_dir, themes_import_to_dir,
        themes_list_in_dir, themes_read_in_dir, THEME_CSS_MAX_BYTES,
    };
    use std::fs;
    use std::path::{Path, PathBuf};
    use std::sync::atomic::{AtomicU64, Ordering};

    static SEQ: AtomicU64 = AtomicU64::new(0);

    /// 每个测试独占的临时目录，Drop 时自动删除，避免污染系统 tmp
    struct TempDir(PathBuf);

    impl TempDir {
        fn new() -> Self {
            let n = SEQ.fetch_add(1, Ordering::Relaxed);
            let path = std::env::temp_dir().join(format!(
                "blue-editor-theme-test-{}-{}-{}",
                std::process::id(),
                crate::common::now_ms(),
                n
            ));
            fs::create_dir_all(&path).unwrap();
            TempDir(path)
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

    #[test]
    fn rejects_traversal_and_illegal_names() {
        assert!(sanitize_theme_id("../etc/passwd").is_err());
        assert!(sanitize_theme_id("..\\evil").is_err());
        assert!(sanitize_theme_id("a:b").is_err());
        assert!(sanitize_theme_id("a*b?c").is_err());
        assert!(sanitize_theme_id("a|b").is_err());
        assert!(sanitize_theme_id("a<b>c").is_err());
    }

    #[test]
    fn rejects_empty_dot_and_control_chars() {
        assert!(sanitize_theme_id("").is_err());
        assert!(sanitize_theme_id("   ").is_err());
        assert!(sanitize_theme_id(".").is_err());
        assert!(sanitize_theme_id("..").is_err());
        assert!(sanitize_theme_id("a\u{0007}b").is_err());
    }

    #[test]
    fn trims_and_strips_css_suffix() {
        assert_eq!(sanitize_theme_id("  my-theme.css  ").unwrap(), "my-theme");
        assert_eq!(sanitize_theme_id("MY-THEME.CSS").unwrap(), "MY-THEME");
        assert_eq!(sanitize_theme_id("plain").unwrap(), "plain");
    }

    #[test]
    fn accepts_chinese_dash_underscore_and_limits_length() {
        assert_eq!(sanitize_theme_id("水墨_主题-01").unwrap(), "水墨_主题-01");
        assert!(sanitize_theme_id(&"字".repeat(64)).is_ok());
        assert!(sanitize_theme_id(&"字".repeat(65)).is_err());
    }

    #[test]
    fn create_template_keeps_user_edits() {
        let dir = TempDir::new();
        let meta = themes_create_template_in_dir(dir.path()).unwrap();
        assert_eq!(meta.id, "custom-template");
        assert!(meta.size > 0);

        let file = dir.path().join("custom-template.css");
        let template = fs::read_to_string(&file).unwrap();
        assert!(template.contains("--ui-accent"));
        assert!(template.contains(".ProseMirror"));

        let edited = ":root { --ui-accent: #123456; }\n";
        fs::write(&file, edited).unwrap();
        themes_create_template_in_dir(dir.path()).unwrap();
        assert_eq!(fs::read_to_string(&file).unwrap(), edited);
    }

    #[test]
    fn list_returns_only_css_files() {
        let dir = TempDir::new();
        fs::write(dir.path().join("alpha.css"), ":root {}").unwrap();
        fs::write(dir.path().join("beta.CSS"), ":root {}").unwrap();
        fs::write(dir.path().join("note.txt"), "ignored").unwrap();
        fs::create_dir_all(dir.path().join("sub")).unwrap();
        fs::write(dir.path().join("sub").join("nested.css"), ":root {}").unwrap();

        let list = themes_list_in_dir(dir.path()).unwrap();
        let ids: Vec<_> = list.iter().map(|m| m.id.as_str()).collect();
        assert_eq!(ids, vec!["alpha", "beta"]);
        assert!(list.iter().all(|m| m.size > 0));
    }

    #[test]
    fn read_returns_content_and_rejects_oversized_css() {
        let dir = TempDir::new();
        fs::write(dir.path().join("plain.css"), ":root { --ui-accent: #123456; }").unwrap();
        assert_eq!(
            themes_read_in_dir(dir.path(), "plain").unwrap(),
            ":root { --ui-accent: #123456; }"
        );

        let big = dir.path().join("big.css");
        fs::write(&big, vec![b'a'; (THEME_CSS_MAX_BYTES + 1) as usize]).unwrap();
        let err = themes_read_in_dir(dir.path(), "big").unwrap_err();
        assert!(err.contains("512 KB"), "unexpected error: {err}");
    }

    #[test]
    fn import_copies_css_and_rejects_invalid_sources() {
        let dir = TempDir::new();
        let incoming = dir.path().join("incoming");
        fs::create_dir_all(&incoming).unwrap();

        let src = incoming.join("imported.css");
        fs::write(&src, ":root { --ui-accent: #abcdef; }").unwrap();
        let meta = themes_import_to_dir(dir.path(), &src).unwrap();
        assert_eq!(meta.id, "imported");
        assert_eq!(
            fs::read_to_string(dir.path().join("imported.css")).unwrap(),
            ":root { --ui-accent: #abcdef; }"
        );

        let txt = incoming.join("note.txt");
        fs::write(&txt, "not css").unwrap();
        assert!(themes_import_to_dir(dir.path(), &txt).is_err());

        let big = incoming.join("huge.css");
        fs::write(&big, vec![b'a'; (THEME_CSS_MAX_BYTES + 1) as usize]).unwrap();
        let err = match themes_import_to_dir(dir.path(), &big) {
            Ok(_) => panic!("oversized theme should be rejected"),
            Err(err) => err,
        };
        assert!(err.contains("512 KB"), "unexpected error: {err}");

        assert!(themes_import_to_dir(dir.path(), &incoming.join("missing.css")).is_err());
    }
}
