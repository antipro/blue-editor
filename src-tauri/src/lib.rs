// Blue Editor 后端入口：模块声明、状态注册、应用启动与命令表

mod article_png;
mod common;
mod ai;
mod fs_ops;
mod print_pdf;
mod search;
mod settings_themes;
mod snapshots;
mod updater;
mod watcher;
mod window_state;
#[cfg(windows)]
mod windows_open;

use tauri::Manager;

use common::OpenedFilesState;
use settings_themes::{apply_window_chrome, resolve_startup_skin, skin_default_chrome};
use watcher::FileWatcherState;

#[cfg(test)]
#[test]
fn only_tag_pushes_require_signing_and_publish() {
    let workflow = include_str!("../../.github/workflows/release.yml");
    let guard = "github.event_name == 'push' && startsWith(github.ref, 'refs/tags/v')";
    let (build, release) = workflow.split_once("\n  release:").unwrap();
    assert!(build.lines().any(|line| line.trim() == format!("OFFICIAL_RELEASE: ${{{{ {guard} }}}}")));
    assert!(build.contains("if (!signed && process.env.OFFICIAL_RELEASE === 'true') {"));
    assert!(release.lines().any(|line| line == format!("    if: {guard}")));
    assert!(!build.contains("action-gh-release"));
    assert!(release.contains("softprops/action-gh-release"));
}

#[cfg(target_os = "macos")]
use {common::{has_ext, MD_EXTS}, std::path::Path, tauri::Emitter};

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    #[cfg_attr(not(windows), allow(unused_mut))]
    let mut context = tauri::generate_context!();
    // Windows：关闭配置里的自动建窗，由 setup 在确认本进程负责开窗后手动创建，避免转发进程启动 WebView
    #[cfg(windows)]
    let main_window_config = windows_open::take_main_window_config(&mut context);

    let app = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .manage(OpenedFilesState::default())
        .manage(FileWatcherState::default())
        .manage(ai::AiState::default())
        .setup(move |app| {
            // Windows：在 setup 最前面确定固定配置根、读取已提交设置与命令行文件，尝试转发给已有窗口。
            // 转发确认后直接退出：不获取会话锁、不注册草稿、不创建 WebView。
            #[cfg(windows)]
            let receiver = match windows_open::prepare_startup(app.handle()) {
                Ok(windows_open::StartupPlan::Forwarded) => return Ok(()),
                Ok(windows_open::StartupPlan::OpenOwn { receiver }) => receiver,
                Err(e) => {
                    // 预期内的启动/转发失败（如已有窗口暂时无响应）：温和提示后正常退出，
                    // 绝不把 Err 交回 Tauri setup 触发 panic!/abort
                    windows_open::show_startup_error(&format!(
                        "Blue Editor 启动时遇到问题：\n{e}\n\n请稍后重试。"
                    ));
                    app.handle().exit(1);
                    return Ok(());
                }
            };
            let session = common::settings_file(app.handle())
                .map(|path| settings_themes::SessionOwnershipState::acquire(&path))
                .unwrap_or_default();
            app.manage(session);
            app.manage(snapshots::DraftState::new(app.handle()));
            // macOS 原生菜单栏：让输入框的 Cmd+C/V/X/A/Z 与窗口操作走系统标准菜单
            #[cfg(target_os = "macos")]
            {
                use tauri::menu::{MenuBuilder, MenuItemBuilder, PredefinedMenuItem, SubmenuBuilder};

                let about =
                    PredefinedMenuItem::about(app, Some("关于 Blue Editor"), None)?;
                let quit = MenuItemBuilder::with_id("app-quit", "退出 Blue Editor")
                    .accelerator("CmdOrCtrl+Q")
                    .build(app)?;
                let app_menu = SubmenuBuilder::new(app, "Blue Editor")
                    .item(&about)
                    .separator()
                    .services()
                    .separator()
                    .hide()
                    .hide_others()
                    .show_all()
                    .separator()
                    .item(&quit)
                    .build()?;
                let edit_menu = SubmenuBuilder::new(app, "编辑")
                    .undo()
                    .redo()
                    .separator()
                    .cut()
                    .copy()
                    .paste()
                    .select_all()
                    .build()?;
                let window_menu = SubmenuBuilder::new(app, "窗口")
                    .minimize()
                    .maximize()
                    .build()?;
                let menu = MenuBuilder::new(app)
                    .items(&[&app_menu, &edit_menu, &window_menu])
                    .build()?;
                // 仅 macOS 挂载，Windows 保持无传统菜单栏的极简界面
                app.set_menu(menu)?;
                app.on_menu_event(|app, event| {
                    if event.id().as_ref() == "app-quit" {
                        if let Some(main_win) = app.get_webview_window("main") {
                            if let Err(e) = main_win.close() {
                                eprintln!("请求关闭主窗口失败: {e}");
                            }
                        } else {
                            app.exit(0);
                        }
                    }
                });
            }

            // Windows：本进程负责开窗时才用原 main 配置手动建窗；建窗失败温和提示后正常退出，
            // 已登记的接收管道与标记随 receiver 释放（注销），等待者重试。
            #[cfg(windows)]
            {
                let Some(cfg) = main_window_config.as_ref() else {
                    windows_open::show_startup_error(
                        "Blue Editor 启动时遇到问题：\n缺少主窗口配置。",
                    );
                    drop(receiver);
                    app.handle().exit(1);
                    return Ok(());
                };
                let window = match tauri::WebviewWindowBuilder::from_config(app.handle(), cfg)
                    .and_then(|builder| builder.build())
                {
                    Ok(window) => window,
                    Err(e) => {
                        windows_open::show_startup_error(&format!(
                            "Blue Editor 启动时遇到问题：\n创建主窗口失败：{e}\n\n请稍后重试。"
                        ));
                        drop(receiver);
                        app.handle().exit(1);
                        return Ok(());
                    }
                };
                // 原生窗口句柄已就绪后才启动接收线程并开始接受确认
                let _ = window.hwnd();
                if let Some(registration) = receiver {
                    registration.start(app.handle());
                }
            }

            // 分平台初始化原生窗口框架，并在启动首帧按已保存皮肤刷色避免闪白或露系统强调色
            if let Some(win) = app.get_webview_window("main") {
                // macOS 兜底确保保留原生红绿灯一体式顶栏（主配置亦在 tauri.macos.conf.json 中声明）
                #[cfg(target_os = "macos")]
                {
                    let _ = win.set_decorations(true);
                    let _ = win.set_title_bar_style(tauri::TitleBarStyle::Overlay);
                }
                // Windows 无边框窗口显式开启原生阴影与圆角（Win10 不支持圆角时由 DWM 静默忽略）
                #[cfg(target_os = "windows")]
                {
                    let _ = win.set_shadow(true);
                }

                // 注意：必须在 apply_window_chrome 覆盖窗口主题前先读取系统当前深浅模式
                let system_is_dark = win
                    .theme()
                    .ok()
                    .map(|t| matches!(t, tauri::Theme::Dark));
                let settings = settings_themes::settings_get(app.handle().clone())
                    .unwrap_or_else(|e| {
                        eprintln!("读取启动设置失败：{e}");
                        serde_json::Value::Null
                    });
                let skin = resolve_startup_skin(&settings, system_is_dark);
                let (bg, text, is_dark) = skin_default_chrome(&skin);
                apply_window_chrome(&win, bg, text, is_dark);
                window_state::restore(&win, &settings);
                let _ = win.set_focus();
            }
            // Windows：窗口销毁时停止接收线程并释放登记标记（不在 CloseRequested 处理，用户可能取消）
            #[cfg(windows)]
            if let Some(win) = app.get_webview_window("main") {
                let handle = app.handle().clone();
                win.on_window_event(move |event| {
                    if matches!(event, tauri::WindowEvent::Destroyed) {
                        windows_open::shutdown(&handle);
                    }
                });
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            common::get_startup_files,
            common::windows_take_open_files,
            common::windows_set_closing,
            fs_ops::read_text_file,
            fs_ops::write_text_file,
            fs_ops::write_binary_file,
            fs_ops::list_dir,
            fs_ops::create_file,
            fs_ops::create_dir,
            fs_ops::rename_item,
            fs_ops::delete_item,
            search::search_workspace,
            fs_ops::save_asset,
            fs_ops::read_image_base64,
            fs_ops::classify_dropped_paths,
            snapshots::history_list,
            snapshots::history_read,
            snapshots::history_snap,
            snapshots::history_clear,
            snapshots::draft_save,
            snapshots::draft_clear,
            snapshots::draft_list,
            snapshots::draft_read,
            settings_themes::settings_get,
            settings_themes::settings_set,
            settings_themes::session_is_owner,
            settings_themes::session_save,
            settings_themes::sync_window_chrome,
            settings_themes::themes_list,
            settings_themes::themes_read,
            settings_themes::themes_import,
            settings_themes::themes_create_template,
            settings_themes::themes_open_dir,
            print_pdf::export_pdf,
            article_png::render_article_png,
            article_png::cancel_article_png,
            article_png::save_article_png,
            updater::get_app_version,
            updater::check_github_release,
            updater::download_and_launch_installer,
            watcher::watch_file,
            watcher::unwatch_file,
            ai::ai_config_get,
            ai::ai_config_set,
            ai::ai_stream_start,
            ai::ai_stream_cancel,
            ai::ai_list_models,
            ai::ai_test_connection,
        ])
        .build(context)
        .expect("启动 Blue Editor 失败");

    app.run(|app_handle, event| {
        if matches!(event, tauri::RunEvent::Exit) {
            window_state::save(app_handle);
            settings_themes::flush_cached_session_on_exit(app_handle);
            // 转发进程没有注册 DraftState 与会话锁：用 try_state 安全跳过退出保存
            if let Some(draft) = app_handle.try_state::<snapshots::DraftState>() {
                draft.close();
            }
            #[cfg(windows)]
            windows_open::shutdown(app_handle);
        }
        // macOS Finder 双击 .md：冷启动阶段暂存供前端读取，前端就绪后直接事件推送不再堆积
        #[cfg(target_os = "macos")]
        if let tauri::RunEvent::Opened { urls } = event {
            let paths: Vec<String> = urls
                .iter()
                .filter_map(|u| u.to_file_path().ok())
                .map(|p| p.to_string_lossy().to_string())
                .filter(|p| Path::new(p).is_file() && has_ext(Path::new(p), MD_EXTS))
                .collect();
            if !paths.is_empty() {
                let should_emit = if let Some(state) = app_handle.try_state::<OpenedFilesState>() {
                    if let Ok(mut inner) = state.0.lock() {
                        if inner.ready {
                            true
                        } else {
                            inner.pending.extend(paths.iter().cloned());
                            false
                        }
                    } else {
                        true
                    }
                } else {
                    true
                };
                if should_emit {
                    let _ = app_handle.emit("app:open-files", &paths);
                }
            }
        }

    });
}
