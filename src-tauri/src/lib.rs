// Blue Editor 后端入口：模块声明、状态注册、应用启动与命令表

mod article_png;
mod common;
mod ai;
mod fs_ops;
mod image_upload;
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

#[cfg(target_os = "macos")]
const MACOS_TRAFFIC_LIGHT_POSITION: tauri::utils::config::LogicalPosition =
    tauri::utils::config::LogicalPosition { x: 14.0, y: 24.0 };

#[cfg(target_os = "macos")]
fn apply_macos_window_config(main: &mut tauri::utils::config::WindowConfig) {
    main.decorations = true;
    main.title_bar_style = tauri::TitleBarStyle::Overlay;
    main.hidden_title = true;
    if main.traffic_light_position.is_none() {
        main.traffic_light_position = Some(MACOS_TRAFFIC_LIGHT_POSITION.clone());
    }
}

#[cfg(target_os = "macos")]
fn configure_macos_main_window(context: &mut tauri::Context<tauri::Wry>) {
    if let Some(main) = context
        .config_mut()
        .app
        .windows
        .iter_mut()
        .find(|window| window.label == "main")
    {
        apply_macos_window_config(main);
    }
}

#[cfg(all(test, target_os = "macos"))]
#[test]
fn macos_main_window_config_matches_traffic_light_position() {
    let mut cfg = tauri::utils::config::WindowConfig::default();
    cfg.label = "main".into();
    apply_macos_window_config(&mut cfg);
    assert!(cfg.decorations);
    assert_eq!(cfg.title_bar_style, tauri::TitleBarStyle::Overlay);
    assert!(cfg.hidden_title);
    assert_eq!(cfg.traffic_light_position, Some(MACOS_TRAFFIC_LIGHT_POSITION));

    let mac_json: serde_json::Value =
        serde_json::from_str(include_str!("../tauri.macos.conf.json")).unwrap();
    let pos = &mac_json["app"]["windows"][0]["trafficLightPosition"];
    assert_eq!(pos["x"].as_f64(), Some(MACOS_TRAFFIC_LIGHT_POSITION.x));
    assert_eq!(pos["y"].as_f64(), Some(MACOS_TRAFFIC_LIGHT_POSITION.y));
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    #[cfg_attr(not(any(windows, target_os = "macos")), allow(unused_mut))]
    let mut context = tauri::generate_context!();
    // Windows：关闭配置里的自动建窗，由 setup 在确认本进程负责开窗后手动创建，避免转发进程启动 WebView
    #[cfg(windows)]
    let main_window_config = windows_open::take_main_window_config(&mut context);
    // macOS：统一在建窗前启用原生红绿灯一体式顶栏与垂直居中位置，覆盖 dev 与 CI 打包配置
    #[cfg(target_os = "macos")]
    configure_macos_main_window(&mut context);

    let app = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .manage(OpenedFilesState::default())
        .manage(FileWatcherState::default())
        .manage(ai::AiState::default())
        .manage(image_upload::UploadTicketState::default())
        .on_window_event(|window, event| {
            // 任意窗口销毁时清空该窗口尚未消费的图片上传凭据，释放内存并让旧凭据立即失效。
            if matches!(event, tauri::WindowEvent::Destroyed) {
                if let Some(tickets) = window.app_handle().try_state::<image_upload::UploadTicketState>() {
                    tickets.clear_window(window.label());
                }
            }
        })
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
            // macOS 原生菜单栏：系统标准项（编辑、窗口、服务）走系统菜单，业务动作统一以
            // menu:action 转发前端 runMenuAction 分发，动作函数与 Windows 前端快捷键共用
            #[cfg(target_os = "macos")]
            {
                use tauri::menu::{MenuBuilder, MenuItemBuilder, PredefinedMenuItem, SubmenuBuilder};

                let about =
                    PredefinedMenuItem::about(app, Some("关于 Blue Editor"), None)?;
                let quit = MenuItemBuilder::with_id("app-quit", "退出 Blue Editor")
                    .accelerator("CmdOrCtrl+Q")
                    .build(app)?;
                let check_updates = MenuItemBuilder::with_id("check-updates", "检查更新…").build(app)?;
                let settings = MenuItemBuilder::with_id("settings", "设置…")
                    .accelerator("CmdOrCtrl+,")
                    .build(app)?;
                let app_menu = SubmenuBuilder::new(app, "Blue Editor")
                    .item(&about)
                    .separator()
                    .item(&check_updates)
                    .item(&settings)
                    .separator()
                    .services()
                    .separator()
                    .hide()
                    .hide_others()
                    .show_all()
                    .separator()
                    .item(&quit)
                    .build()?;

                let new_tab = MenuItemBuilder::with_id("new-tab", "新建标签")
                    .accelerator("CmdOrCtrl+N")
                    .build(app)?;
                let open_file = MenuItemBuilder::with_id("open-file", "打开…")
                    .accelerator("CmdOrCtrl+O")
                    .build(app)?;
                let open_folder = MenuItemBuilder::with_id("open-folder", "打开文件夹…").build(app)?;
                let quick_open = MenuItemBuilder::with_id("quick-open", "快速打开…")
                    .accelerator("CmdOrCtrl+K")
                    .build(app)?;
                let reveal_finder =
                    MenuItemBuilder::with_id("reveal-finder", "在访达中显示").build(app)?;
                let save = MenuItemBuilder::with_id("save", "保存")
                    .accelerator("CmdOrCtrl+S")
                    .build(app)?;
                // 另存为不绑原生快捷键，避免抢走富文本删除线的 Mod-Shift-s；菜单项仍可点击
                let save_as = MenuItemBuilder::with_id("save-as", "另存为…").build(app)?;
                let publish_wechat =
                    MenuItemBuilder::with_id("publish-wechat", "一稿多发（公众号 / 知乎 / 掘金）")
                        .accelerator("Shift+CmdOrCtrl+C")
                        .build(app)?;
                let publish_card =
                    MenuItemBuilder::with_id("publish-card", "金句分享卡片").build(app)?;
                let export_doc =
                    MenuItemBuilder::with_id("export-doc", "导出 Word / PDF / HTML / 长图…")
                        .build(app)?;
                let publish_menu = SubmenuBuilder::new(app, "发布与导出")
                    .item(&publish_wechat)
                    .item(&publish_card)
                    .separator()
                    .item(&export_doc)
                    .build()?;
                let file_print = MenuItemBuilder::with_id("print", "打印…")
                    .accelerator("CmdOrCtrl+P")
                    .build(app)?;
                let close_tab = MenuItemBuilder::with_id("close-tab", "关闭标签")
                    .accelerator("CmdOrCtrl+W")
                    .build(app)?;
                let close_folder =
                    MenuItemBuilder::with_id("close-folder", "关闭当前文件夹").build(app)?;
                let file_menu = SubmenuBuilder::new(app, "文件")
                    .item(&new_tab)
                    .separator()
                    .item(&open_file)
                    .item(&open_folder)
                    .item(&quick_open)
                    .separator()
                    .item(&reveal_finder)
                    .separator()
                    .item(&save)
                    .item(&save_as)
                    .separator()
                    .item(&publish_menu)
                    .item(&file_print)
                    .separator()
                    .item(&close_tab)
                    .item(&close_folder)
                    .build()?;

                let edit_find = MenuItemBuilder::with_id("find", "查找")
                    .accelerator("CmdOrCtrl+F")
                    .build(app)?;
                let edit_search = MenuItemBuilder::with_id("workspace-search", "工作区搜索")
                    .accelerator("Shift+CmdOrCtrl+F")
                    .build(app)?;
                let edit_outline = MenuItemBuilder::with_id("outline", "大纲目录")
                    .accelerator("CmdOrCtrl+J")
                    .build(app)?;
                // 复制为 Markdown 不绑原生快捷键，避免抢走代码块切换的 Mod-Alt-c；菜单项仍可点击
                let copy_md = MenuItemBuilder::with_id("copy-md", "复制为 Markdown").build(app)?;
                let cn_typography = MenuItemBuilder::with_id("cn-typography", "中文排版优化")
                    .accelerator("Shift+CmdOrCtrl+T")
                    .build(app)?;
                let edit_menu = SubmenuBuilder::new(app, "编辑")
                    .undo()
                    .redo()
                    .separator()
                    .cut()
                    .copy()
                    .paste()
                    .select_all()
                    .separator()
                    .item(&edit_find)
                    .item(&edit_search)
                    .item(&edit_outline)
                    .separator()
                    .item(&copy_md)
                    .item(&cn_typography)
                    .build()?;

                let view_source = MenuItemBuilder::with_id("source-mode", "源码模式")
                    .accelerator("CmdOrCtrl+/")
                    .build(app)?;
                let view_split = MenuItemBuilder::with_id("split", "分屏对照")
                    .accelerator("CmdOrCtrl+\\")
                    .build(app)?;
                let view_skin = MenuItemBuilder::with_id("skin", "明暗外观")
                    .accelerator("Shift+CmdOrCtrl+D")
                    .build(app)?;
                let zoom_in = MenuItemBuilder::with_id("zoom-in", "放大")
                    .accelerator("CmdOrCtrl+=")
                    .build(app)?;
                let zoom_out = MenuItemBuilder::with_id("zoom-out", "缩小")
                    .accelerator("CmdOrCtrl+-")
                    .build(app)?;
                let zoom_reset = MenuItemBuilder::with_id("zoom-reset", "实际大小")
                    .accelerator("CmdOrCtrl+0")
                    .build(app)?;
                let view_immersive = MenuItemBuilder::with_id("immersive", "沉浸模式")
                    .accelerator("F11")
                    .build(app)?;
                let view_menu = SubmenuBuilder::new(app, "视图")
                    .item(&view_source)
                    .item(&view_split)
                    .item(&view_skin)
                    .separator()
                    .item(&zoom_in)
                    .item(&zoom_out)
                    .item(&zoom_reset)
                    .separator()
                    .item(&view_immersive)
                    .build()?;

                let help_dialog = MenuItemBuilder::with_id("help", "帮助与快捷键")
                    .accelerator("F1")
                    .build(app)?;
                let help_repo =
                    MenuItemBuilder::with_id("repo", "打开 GitHub 仓库").build(app)?;
                let help_menu = SubmenuBuilder::new(app, "帮助")
                    .item(&help_dialog)
                    .separator()
                    .item(&help_repo)
                    .build()?;

                let window_menu = SubmenuBuilder::new(app, "窗口")
                    .minimize()
                    .maximize()
                    .build()?;
                let menu = MenuBuilder::new(app)
                    .items(&[
                        &app_menu,
                        &file_menu,
                        &edit_menu,
                        &view_menu,
                        &window_menu,
                        &help_menu,
                    ])
                    .build()?;
                // 仅 macOS 挂载，Windows 保持无传统菜单栏的极简界面
                app.set_menu(menu)?;
                app.on_menu_event(|app, event| match event.id().as_ref() {
                    "app-quit" => {
                        if let Some(main_win) = app.get_webview_window("main") {
                            if let Err(e) = main_win.close() {
                                eprintln!("请求关闭主窗口失败: {e}");
                            }
                        } else {
                            app.exit(0);
                        }
                    }
                    // 其余菜单项统一转发前端分发，弹窗打开等守卫由前端按既有快捷键语义处理
                    id => {
                        let _ = app.emit("menu:action", id);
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
            // 主窗口真正销毁时才释放进程级资源；可取消的关窗请求不拆监听。
            if let Some(win) = app.get_webview_window("main") {
                let handle = app.handle().clone();
                let window_label = win.label().to_owned();
                win.on_window_event(move |event| {
                    if matches!(event, tauri::WindowEvent::Destroyed) {
                        if let Some(watcher) = handle.try_state::<FileWatcherState>() {
                            watcher.shutdown();
                        }
                        if let Some(tickets) = handle.try_state::<image_upload::UploadTicketState>() {
                            tickets.clear_window(&window_label);
                        }
                        // Windows：窗口销毁时停止接收线程并释放登记标记（不在 CloseRequested 处理，用户可能取消）
                        #[cfg(windows)]
                        windows_open::shutdown(&handle);
                    }
                });
            }
            // 清理上次异常退出可能残留的本地上传临时图片，避免堆积；放到后台线程不阻塞启动。
            if let Ok(cache_dir) = app.path().app_cache_dir() {
                let now = common::now_ms();
                tauri::async_runtime::spawn_blocking(move || {
                    image_upload::cleanup_stale_staging_files(
                        &cache_dir,
                        now,
                        image_upload::STAGING_MAX_AGE_MS,
                    );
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
            image_upload::save_asset_for_upload,
            image_upload::discard_image_upload_ticket,
            image_upload::upload_image_ticket,
            image_upload::test_image_upload_connection,
            image_upload::read_verified_local_asset,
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
            watcher::sync_watched_dirs,
            fs_ops::stat_file_fingerprint,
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
            // 退出兜底：幂等释放文件监听，迟到命令不会再次启动线程
            if let Some(watcher) = app_handle.try_state::<FileWatcherState>() {
                watcher.shutdown();
            }
            // 退出前清空全部尚未消费的图片上传凭据，不让待传图片字节残留在内存里
            if let Some(tickets) = app_handle.try_state::<image_upload::UploadTicketState>() {
                tickets.clear_all();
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
