// Windows 隐藏 WebView2 + CDP 离屏长图截图实现

use std::rc::Rc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;

use base64::Engine;
use serde_json::{json, Value};
use tauri::webview::PlatformWebview;
use tauri::{WebviewUrl, WebviewWindowBuilder};
use webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2;
use webview2_com::{
    take_pwstr, CallDevToolsProtocolMethodCompletedHandler, NavigationStartingEventHandler,
    NewWindowRequestedEventHandler,
};
use windows_core::{HSTRING, PWSTR};

use super::{
    compute_output_size, validate_rendered_png, RenderJob, MSG_CANCELED, MSG_TIMEOUT,
};

const LAYOUT_JS: &str = include_str!("layout.js");

/// 离屏窗口初始逻辑高度；真实内容高度由 layout.js 测量后通过 captureBeyondViewport 截取
const INITIAL_VIEWPORT_HEIGHT: f64 = 1000.0;

static NEXT_WINDOW_SEQ: AtomicU64 = AtomicU64::new(1);

struct RenderCtx {
    webview: ICoreWebView2,
    job: Arc<RenderJob>,
    width: u32,
    /// 预先在异步线程序列化好的 HTML JSON 字符串，避免在 UI 线程重复转义大段正文
    html_json: String,
    nav_token: i64,
    new_window_token: i64,
}

#[derive(Debug, Clone, Copy)]
struct LayoutMetrics {
    width: f64,
    height: f64,
    dpr: f64,
    overflow_x: f64,
    fallback_math_count: u32,
}

/// 离屏窗口只允许停留在初始 about:blank，拒绝其他地址导航
fn is_allowed_uri(uri: &str) -> bool {
    let trimmed = uri.trim();
    trimmed.is_empty() || trimmed.eq_ignore_ascii_case("about:blank")
}

fn remove_listeners(ctx: &RenderCtx) {
    unsafe {
        let _ = ctx.webview.remove_NavigationStarting(ctx.nav_token);
        let _ = ctx.webview.remove_NewWindowRequested(ctx.new_window_token);
    }
}

fn fail(ctx: &RenderCtx, message: String) {
    remove_listeners(ctx);
    ctx.job.finish(Err(message));
}

fn cdp_call<F>(
    webview: &ICoreWebView2,
    method: &str,
    params: String,
    on_done: F,
) -> Result<(), String>
where
    F: FnOnce(Result<String, String>) + 'static,
{
    let method_name = method.to_string();
    let err_name = method_name.clone();
    let handler = CallDevToolsProtocolMethodCompletedHandler::create(Box::new(move |hr, json| {
        match hr {
            Ok(()) => on_done(Ok(json)),
            Err(e) => {
                let detail = if json.trim().is_empty() {
                    String::new()
                } else {
                    format!("：{json}")
                };
                on_done(Err(format!("图片渲染命令 {err_name} 失败: {e}{detail}")));
            }
        }
        Ok(())
    }));
    let method_h = HSTRING::from(method_name.as_str());
    let params_h = HSTRING::from(params.as_str());
    unsafe { webview.CallDevToolsProtocolMethod(&method_h, &params_h, &handler) }
        .map_err(|e| format!("发起图片渲染命令 {method} 失败: {e}"))
}

fn parse_frame_id(raw: &str) -> Result<String, String> {
    let value: Value =
        serde_json::from_str(raw).map_err(|e| format!("解析页面帧信息失败: {e}"))?;
    if let Some(err) = value.get("error") {
        return Err(format!("获取页面主框架失败: {err}"));
    }
    value
        .get("frameTree")
        .and_then(|tree| tree.get("frame"))
        .and_then(|frame| frame.get("id"))
        .and_then(Value::as_str)
        .filter(|id| !id.is_empty())
        .map(str::to_string)
        .ok_or_else(|| "图片页面缺少主框架标识".to_string())
}

fn parse_layout_metrics(raw: &str) -> Result<LayoutMetrics, String> {
    let value: Value =
        serde_json::from_str(raw).map_err(|e| format!("解析页面尺寸失败: {e}"))?;
    if let Some(err) = value.get("error") {
        return Err(format!("测量页面尺寸失败: {err}"));
    }
    if let Some(exception) = value.get("exceptionDetails") {
        let text = exception
            .get("text")
            .and_then(Value::as_str)
            .unwrap_or("脚本执行失败");
        let desc = exception
            .get("exception")
            .and_then(|e| e.get("description"))
            .and_then(Value::as_str)
            .unwrap_or("");
        return Err(format!("图片排版脚本执行失败: {text} {desc}").trim().to_string());
    }
    let result = value
        .get("result")
        .ok_or_else(|| "图片排版脚本没有返回结果".to_string())?;
    if result.get("subtype").and_then(Value::as_str) == Some("error") {
        let desc = result
            .get("description")
            .and_then(Value::as_str)
            .unwrap_or("脚本异常");
        return Err(format!("图片排版脚本执行失败: {desc}"));
    }
    let obj = result
        .get("value")
        .ok_or_else(|| "图片排版脚本未返回尺寸数据".to_string())?;
    let number = |key: &str| -> Result<f64, String> {
        obj.get(key)
            .and_then(Value::as_f64)
            .ok_or_else(|| format!("图片排版结果缺少 {key}"))
    };
    let metrics = LayoutMetrics {
        width: number("width")?,
        height: number("height")?,
        dpr: number("dpr")?,
        overflow_x: number("overflowX")?,
        fallback_math_count: obj
            .get("fallbackMathCount")
            .and_then(Value::as_u64)
            .unwrap_or(0)
            .min(u64::from(u32::MAX)) as u32,
    };
    if !metrics.width.is_finite() || metrics.width <= 0.0 {
        return Err("图片页面宽度无效".to_string());
    }
    if !metrics.height.is_finite() || metrics.height <= 0.0 {
        return Err("图片页面高度无效".to_string());
    }
    if !metrics.dpr.is_finite() || metrics.dpr <= 0.0 {
        return Err("图片页面像素比无效".to_string());
    }
    Ok(metrics)
}

fn decode_screenshot(raw: &str, expected_w: u32, expected_h: u32) -> Result<Vec<u8>, String> {
    let value: Value =
        serde_json::from_str(raw).map_err(|e| format!("解析截图结果失败: {e}"))?;
    if let Some(err) = value.get("error") {
        return Err(format!("图片截图失败: {err}"));
    }
    let data = value
        .get("data")
        .and_then(Value::as_str)
        .ok_or_else(|| "图片截图没有返回图像数据".to_string())?;
    if data.is_empty() {
        return Err("图片截图返回空图像".to_string());
    }
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(data.as_bytes())
        .map_err(|e| format!("解码截图 PNG 失败: {e}"))?;
    validate_rendered_png(&bytes, expected_w, expected_h)?;
    Ok(bytes)
}

fn run_frame_tree(ctx: Rc<RenderCtx>) {
    let c = ctx.clone();
    let started = cdp_call(
        &ctx.webview,
        "Page.getFrameTree",
        "{}".to_string(),
        move |res| {
            if c.job.is_cancelled() {
                return;
            }
            let body = match res {
                Ok(v) => v,
                Err(e) => {
                    fail(&c, e);
                    return;
                }
            };
            match parse_frame_id(&body) {
                Ok(frame_id) => run_set_document(c, frame_id),
                Err(e) => fail(&c, e),
            }
        },
    );
    if let Err(e) = started {
        fail(&ctx, e);
    }
}

fn run_set_document(ctx: Rc<RenderCtx>, frame_id: String) {
    let frame_json = match serde_json::to_string(&frame_id) {
        Ok(v) => v,
        Err(e) => {
            fail(&ctx, format!("序列化页面框架标识失败: {e}"));
            return;
        }
    };
    let params = format!("{{\"frameId\":{frame_json},\"html\":{}}}", ctx.html_json);
    let c = ctx.clone();
    let started = cdp_call(
        &ctx.webview,
        "Page.setDocumentContent",
        params,
        move |res| {
            if c.job.is_cancelled() {
                return;
            }
            match res {
                Ok(_) => run_layout_eval(c),
                Err(e) => fail(&c, e),
            }
        },
    );
    if let Err(e) = started {
        fail(&ctx, e);
    }
}

fn run_layout_eval(ctx: Rc<RenderCtx>) {
    let params = json!({
        "expression": LAYOUT_JS,
        "awaitPromise": true,
        "returnByValue": true,
    })
    .to_string();
    let c = ctx.clone();
    let started = cdp_call(&ctx.webview, "Runtime.evaluate", params, move |res| {
        if c.job.is_cancelled() {
            return;
        }
        let body = match res {
            Ok(v) => v,
            Err(e) => {
                fail(&c, e);
                return;
            }
        };
        match parse_layout_metrics(&body) {
            Ok(metrics) => run_capture(c, metrics),
            Err(e) => fail(&c, e),
        }
    });
    if let Err(e) = started {
        fail(&ctx, e);
    }
}

fn run_capture(ctx: Rc<RenderCtx>, metrics: LayoutMetrics) {
    if (metrics.width - ctx.width as f64).abs() > 2.0 {
        fail(
            &ctx,
            format!(
                "图片页面宽度异常：期望 {}，实际 {:.1}",
                ctx.width, metrics.width
            ),
        );
        return;
    }
    if metrics.overflow_x > 1.0 {
        eprintln!(
            "长图导出提示：页面仍有 {:.1}px 横向溢出（宽度 {}）",
            metrics.overflow_x, ctx.width
        );
    }
    if metrics.fallback_math_count > 0 {
        eprintln!(
            "长图导出提示：有 {} 个超宽公式已改用可换行源码显示",
            metrics.fallback_math_count
        );
    }
    let (out_w, out_h, out_dpr) = match compute_output_size(ctx.width, metrics.height) {
        Ok(size) => size,
        Err(e) => {
            fail(&ctx, e);
            return;
        }
    };
    let ceil_height = metrics.height.ceil();
    let scale = out_dpr / metrics.dpr;
    let params = json!({
        "format": "png",
        "fromSurface": true,
        "captureBeyondViewport": true,
        "clip": {
            "x": 0,
            "y": 0,
            "width": ctx.width as f64,
            "height": ceil_height,
            "scale": scale,
        },
    })
    .to_string();
    let c = ctx.clone();
    let started = cdp_call(
        &ctx.webview,
        "Page.captureScreenshot",
        params,
        move |res| {
            if c.job.is_cancelled() {
                return;
            }
            let body = match res {
                Ok(v) => v,
                Err(e) => {
                    fail(&c, e);
                    return;
                }
            };
            // 截图已拿到：先在 UI 线程移除监听，再把耗时的 Base64 解码与 PNG 像素校验放到后台线程
            remove_listeners(&c);
            let job = c.job.clone();
            let fallback = body.clone();
            let spawned = std::thread::Builder::new()
                .name("article-png-decode".to_string())
                .spawn(move || {
                    if job.is_cancelled() {
                        return;
                    }
                    let result = decode_screenshot(&body, out_w, out_h);
                    job.finish(result);
                });
            if spawned.is_err() {
                if !c.job.is_cancelled() {
                    let result = decode_screenshot(&fallback, out_w, out_h);
                    c.job.finish(result);
                }
            }
        },
    );
    if let Err(e) = started {
        fail(&ctx, e);
    }
}

fn start_webview_engine(
    wv_platform: PlatformWebview,
    job: Arc<RenderJob>,
    width: u32,
    html_json: String,
) {
    if job.is_cancelled() {
        return;
    }
    let controller = wv_platform.controller();
    let webview = match unsafe { controller.CoreWebView2() } {
        Ok(w) => w,
        Err(e) => {
            job.finish(Err(format!("无法获取 WebView2 核心实例: {e}")));
            return;
        }
    };
    // 外层 Win32 窗口保持隐藏；只让 WebView2 内部控制器可见，保证离屏合成渲染不返回空白
    if let Err(e) = unsafe { controller.SetIsVisible(true) } {
        job.finish(Err(format!("启用图片渲染表面失败: {e}")));
        return;
    }
    if let Ok(settings) = unsafe { webview.Settings() } {
        unsafe {
            let _ = settings.SetAreDefaultContextMenusEnabled(false);
            let _ = settings.SetAreDevToolsEnabled(false);
            let _ = settings.SetAreDefaultScriptDialogsEnabled(false);
            let _ = settings.SetIsStatusBarEnabled(false);
            let _ = settings.SetIsZoomControlEnabled(false);
            let _ = settings.SetIsBuiltInErrorPageEnabled(false);
        }
    }

    let nav_handler = NavigationStartingEventHandler::create(Box::new(move |_sender, args| {
        if let Some(args) = args {
            let mut uri_ptr = PWSTR::null();
            let uri = unsafe {
                if args.Uri(&mut uri_ptr).is_ok() {
                    take_pwstr(uri_ptr)
                } else {
                    String::new()
                }
            };
            if !is_allowed_uri(&uri) {
                let _ = unsafe { args.SetCancel(true) };
            }
        }
        Ok(())
    }));
    let mut nav_token: i64 = 0;
    if let Err(e) = unsafe { webview.add_NavigationStarting(&nav_handler, &mut nav_token) } {
        job.finish(Err(format!("注册图片导航监听失败: {e}")));
        return;
    }

    let new_window_handler = NewWindowRequestedEventHandler::create(Box::new(move |_sender, args| {
        if let Some(args) = args {
            let _ = unsafe { args.SetHandled(true) };
        }
        Ok(())
    }));
    let mut new_window_token: i64 = 0;
    if let Err(e) =
        unsafe { webview.add_NewWindowRequested(&new_window_handler, &mut new_window_token) }
    {
        let _ = unsafe { webview.remove_NavigationStarting(nav_token) };
        job.finish(Err(format!("注册图片新窗口拦截失败: {e}")));
        return;
    }

    let ctx = Rc::new(RenderCtx {
        webview,
        job,
        width,
        html_json,
        nav_token,
        new_window_token,
    });
    run_frame_tree(ctx);
}

pub(crate) async fn render_png(
    app: &tauri::AppHandle,
    width: u32,
    html: String,
    job: Arc<RenderJob>,
) -> Result<Vec<u8>, String> {
    if job.is_cancelled() {
        return Err(MSG_CANCELED.to_string());
    }
    let html_json = serde_json::to_string(&html).map_err(|e| format!("序列化导出正文失败: {e}"))?;
    let seq = NEXT_WINDOW_SEQ.fetch_add(1, Ordering::Relaxed);
    let label = format!("article-png-{seq}");
    let blank_url: tauri::Url = "about:blank"
        .parse()
        .map_err(|e| format!("构造图片地址失败: {e}"))?;

    let window = WebviewWindowBuilder::new(app, &label, WebviewUrl::External(blank_url))
        .title("Blue Editor Export")
        .inner_size(width as f64, INITIAL_VIEWPORT_HEIGHT)
        .visible(false)
        .focused(false)
        .skip_taskbar(true)
        .decorations(false)
        .shadow(false)
        .resizable(false)
        .maximizable(false)
        .minimizable(false)
        .build()
        .map_err(|e| format!("创建图片导出窗口失败: {e}"))?;

    if !job.attach_window(window.clone()) {
        let _ = window.destroy();
        return Err(MSG_CANCELED.to_string());
    }

    let job_for_wv = job.clone();
    let setup_res = window.with_webview(move |wv_platform| {
        start_webview_engine(wv_platform, job_for_wv, width, html_json);
    });
    if let Err(e) = setup_res {
        let message = format!("启动图片导出引擎失败: {e}");
        job.finish(Err(message.clone()));
        job.destroy_window();
        return Err(message);
    }

    let wait_job = job.clone();
    let waited = tauri::async_runtime::spawn_blocking(move || wait_job.wait_result()).await;
    let result = match waited {
        Ok(r) => r,
        Err(e) => Err(format!("等待图片截图结果失败: {e}")),
    };
    if result.as_ref().err().is_some_and(|m| m == MSG_TIMEOUT) {
        job.cancel(MSG_TIMEOUT);
    }
    job.destroy_window();
    result
}
