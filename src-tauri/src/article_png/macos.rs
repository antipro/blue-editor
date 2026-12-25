// macOS 隐藏窗口中的 WKWebView 整页截图。

use std::panic::AssertUnwindSafe;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;

use block2::RcBlock;
use objc2::rc::{Retained, Weak};
use objc2::runtime::AnyObject;
use objc2::{exception, AnyThread, MainThreadMarker};
use objc2_app_kit::{
    NSBackingStoreType, NSBitmapImageFileType, NSBitmapImageRep, NSCompositingOperation,
    NSDeviceRGBColorSpace, NSGraphicsContext, NSImage, NSImageInterpolation,
};
use objc2_foundation::{NSDictionary, NSError, NSNumber, NSPoint, NSRect, NSSize, NSString, NSURL};
use objc2_web_kit::{WKContentWorld, WKSnapshotConfiguration, WKWebView};
use tauri::utils::config::BackgroundThrottlingPolicy;
use tauri::webview::{NewWindowResponse, PageLoadEvent};
use tauri::{AppHandle, WebviewUrl, WebviewWindow, WebviewWindowBuilder};

use super::{
    compute_output_size, validate_rendered_png, RenderJob, MAX_PNG_BYTES, MSG_CANCELED,
    MSG_TIMEOUT, RENDER_TIMEOUT,
};

static NEXT_WINDOW: AtomicU64 = AtomicU64::new(1);
const BLANK: &str = "about:blank";
const MEASURE: &str = concat!(
    "if (!document.getElementById('blue-article-root')) return null;\n",
    "return JSON.stringify(await (\n",
    include_str!("layout.js"),
    "\n));"
);

// 每次进入原生回调都重新检查任务。窗口销毁后，WebKit 仍可能送达上一次请求的结果。
fn on_main(job: &Arc<RenderJob>, action: impl FnOnce(MainThreadMarker) -> Result<(), String>) {
    if job.is_cancelled() || job.finished.load(Ordering::SeqCst) {
        return;
    }
    if job.started.elapsed() >= RENDER_TIMEOUT {
        job.cancel(MSG_TIMEOUT);
        return;
    }
    let Some(mtm) = MainThreadMarker::new() else {
        job.finish(Err("无法在主线程处理图片截图".into()));
        return;
    };
    match exception::catch(AssertUnwindSafe(|| action(mtm))) {
        Ok(Ok(())) => return,
        Ok(Err(message)) => job.finish(Err(message)),
        Err(_) => job.finish(Err("系统处理图片截图时发生异常，请重试".into())),
    };
}

fn with_view(
    window: &WebviewWindow,
    job: Arc<RenderJob>,
    action: impl FnOnce(&WKWebView, MainThreadMarker, &Arc<RenderJob>) -> Result<(), String>
        + Send
        + 'static,
) -> Result<(), String> {
    window
        .with_webview(move |platform| {
            on_main(&job, |mtm| {
                // Tauri 在回调期间持有 WryWebView，它是 WKWebView 的子类。
                let view = unsafe { platform.inner().cast::<WKWebView>().as_ref() }
                    .ok_or("无法获取图片网页视图")?;
                action(view, mtm, &job)
            });
        })
        .map_err(|e| format!("无法访问图片网页视图：{e}"))
}

fn start(app: &AppHandle, width: u32, html: String, job: &Arc<RenderJob>) -> Result<(), String> {
    let label = format!(
        "article-png-{}",
        NEXT_WINDOW.fetch_add(1, Ordering::Relaxed)
    );
    let url = BLANK.parse().map_err(|_| "无法创建图片页面地址")?;
    let pending = Arc::downgrade(job);
    let measured = AtomicBool::new(false);
    let window = WebviewWindowBuilder::new(app, label, WebviewUrl::External(url))
        .visible(false)
        .focused(false)
        .decorations(false)
        .shadow(false)
        .inner_size(f64::from(width), 900.0)
        // macOS 14 起避免隐藏页面在等待字体或图片时被暂停，旧系统由 Wry 跳过。
        .background_throttling(BackgroundThrottlingPolicy::Disabled)
        .on_navigation(|url| url.as_str() == BLANK)
        .on_new_window(|_, _| NewWindowResponse::Deny)
        // Wry 从 WKNavigationDelegate 的 didFinishNavigation 转发此事件。
        // Tauri 对初始 about:blank 不发起导航，首次加载的是下面的静态正文。
        .on_page_load(move |window, payload| {
            if !matches!(payload.event(), PageLoadEvent::Finished)
                || payload.url().as_str() != BLANK
                || measured.swap(true, Ordering::SeqCst)
            {
                return;
            }
            if let Some(job) = pending.upgrade() {
                on_main(&job, |_| {
                    with_view(&window, job.clone(), move |view, mtm, job| {
                        measure(view, mtm, job, width);
                        Ok(())
                    })
                });
            }
        })
        .build()
        .map_err(|e| format!("创建图片截图窗口失败：{e}"))?;
    if !job.attach_window(window.clone()) {
        let _ = window.destroy();
        return Err(MSG_CANCELED.into());
    }
    with_view(&window, job.clone(), move |view, _, _| {
        let base = NSURL::URLWithString(&NSString::from_str(BLANK)).ok_or("图片页面地址无效")?;
        // 只显示 NSWindow 内部的视图，外层窗口始终隐藏。
        view.setHidden(false);
        // 指定地址，确保导航代理收到可识别的 about:blank。
        unsafe { view.loadHTMLString_baseURL(&NSString::from_str(&html), Some(&base)) }
            .ok_or("无法加载图片页面")?;
        Ok(())
    })
}

#[derive(serde::Deserialize)]
struct Layout {
    width: f64,
    height: f64,
    #[serde(default, rename = "fallbackMathCount")]
    fallback_math_count: u32,
}

fn measure(view: &WKWebView, mtm: MainThreadMarker, job: &Arc<RenderJob>, width: u32) {
    // 脚本可能在取消后才结束，回调不延长网页视图的寿命。
    let weak_view = Weak::new(view);
    let job = job.clone();
    let completion = RcBlock::new(move |value: *mut AnyObject, error: *mut NSError| {
        on_main(&job, |mtm| {
            if !error.is_null() {
                return Err("图片排版失败，请重试".into());
            }
            // 返回值只在 WebKit 回调期间借用，并核实实际类型。
            let json = unsafe { value.as_ref() }
                .and_then(|v| v.downcast_ref::<NSString>())
                .ok_or("图片页面未返回正文尺寸")?;
            let layout: Layout =
                serde_json::from_str(&json.to_string()).map_err(|_| "无法读取图片页面尺寸")?;
            if layout.width != f64::from(width) {
                return Err(format!(
                    "图片页面宽度异常：期望 {width}，实际 {}",
                    layout.width
                ));
            }
            if layout.fallback_math_count > 0 {
                eprintln!(
                    "长图导出提示：有 {} 个超宽公式已改用可换行源码显示",
                    layout.fallback_math_count
                );
            }
            let (out_w, out_h, _) = compute_output_size(width, layout.height)?;
            // 窗口取景框直接用原始 CSS 宽高（点），不用取整后的物理宽高除以倍率反算，
            // 避免 1.25/1.5/1.75 倍时取景框宽度偏离排版宽度。
            let width_css = f64::from(width);
            let height_css = layout.height.ceil();
            let view = weak_view.load().ok_or("图片页面已关闭")?;
            snapshot(&view, mtm, &job, (out_w, out_h), (width_css, height_css))
        });
    });
    // WebKit 在主框架的独立脚本环境内等待字体和图片解码，完成后返回字符串。
    unsafe {
        view.callAsyncJavaScript_arguments_inFrame_inContentWorld_completionHandler(
            &NSString::from_str(MEASURE),
            None,
            None,
            &WKContentWorld::defaultClientWorld(mtm),
            Some(&completion),
        );
    }
}

fn rect(width: f64, height: f64) -> NSRect {
    NSRect::new(NSPoint::new(0.0, 0.0), NSSize::new(width, height))
}

// snapshotWidth 的单位是点。1× 屏取双倍宽，Retina 屏取原宽。
fn snapshot_width(pixel_width: u32, scale: f64) -> Result<f64, String> {
    if !scale.is_finite() || scale < 1.0 {
        return Err("无法获取显示器缩放比例".into());
    }
    Ok(f64::from(pixel_width) / scale)
}

fn snapshot(
    view: &WKWebView,
    mtm: MainThreadMarker,
    job: &Arc<RenderJob>,
    (width, height): (u32, u32),
    (width_css, height_css): (f64, f64),
) -> Result<(), String> {
    let window = view.window().ok_or("图片窗口已关闭")?;
    // 窗口按原始 CSS 宽高点数取景；物理输出宽高单独用于截图缩放与重绘校验。
    let frame = rect(width_css, height_css);
    if window.backingType() != NSBackingStoreType::Buffered {
        window.setBackingType(NSBackingStoreType::Buffered);
    }
    window.setContentSize(frame.size);
    view.setFrame(frame);
    view.setNeedsLayout(true);
    view.layoutSubtreeIfNeeded();
    view.setNeedsDisplay(true);
    view.displayIfNeeded();
    if view.bounds().size != frame.size {
        return Err("图片窗口无法显示整篇正文，请改用导出 PDF".into());
    }
    let points = NSNumber::numberWithDouble(snapshot_width(width, window.backingScaleFactor())?);
    let config = unsafe { WKSnapshotConfiguration::new(mtm) };
    unsafe {
        config.setRect(frame);
        config.setSnapshotWidth(Some(&points));
        config.setAfterScreenUpdates(true);
    }
    let job = job.clone();
    let completion = RcBlock::new(move |image: *mut NSImage, error: *mut NSError| {
        on_main(&job, |_| {
            if !error.is_null() {
                return Err("系统未能截取整篇正文，请重试".into());
            }
            // NSImage 由 WebKit 持有，离开回调前只把 PNG 字节交给后台。
            let image = unsafe { image.as_ref() }.ok_or("系统未返回截图")?;
            let bytes = encode_image(image, width, height)?;
            let worker = job.clone();
            tauri::async_runtime::spawn_blocking(move || {
                if !worker.is_cancelled() {
                    let result = validate_rendered_png(&bytes, width, height).and_then(|dims| {
                        if (dims.width, dims.height) != (width, height) {
                            return Err("图片截图的像素尺寸与预期不符".into());
                        }
                        Ok(bytes)
                    });
                    worker.finish(result);
                }
            });
            Ok(())
        });
    });
    unsafe { view.takeSnapshotWithConfiguration_completionHandler(Some(&config), &completion) };
    Ok(())
}

fn encode_image(image: &NSImage, width: u32, height: u32) -> Result<Vec<u8>, String> {
    // NSImage.size 是逻辑尺寸。只有实际位图像素及通道均符合要求时才直接编码。
    let bitmap = image
        .representations()
        .firstObject()
        .and_then(|rep| rep.downcast::<NSBitmapImageRep>().ok())
        .filter(|rep| {
            rep.pixelsWide() == width as isize
                && rep.pixelsHigh() == height as isize
                && rep.bitsPerSample() == 8
                && rep.samplesPerPixel() == 4
                && rep.hasAlpha()
        });
    let bitmap = match bitmap {
        Some(bitmap) => bitmap,
        None => redraw(image, width, height)?,
    };
    // 使用空的编码选项，字典类型由绑定的签名确定。
    let data = unsafe {
        bitmap.representationUsingType_properties(NSBitmapImageFileType::PNG, &NSDictionary::new())
    }
    .ok_or("无法将图片截图编码为 PNG")?;
    if data.len() > MAX_PNG_BYTES {
        return Err(format!(
            "PNG 文件超过 {} MB 上限",
            MAX_PNG_BYTES / 1024 / 1024
        ));
    }
    Ok(data.to_vec())
}

fn redraw(image: &NSImage, width: u32, height: u32) -> Result<Retained<NSBitmapImageRep>, String> {
    // 传空指针，让 AppKit 按已校验的物理尺寸自行分配并管理 RGBA 缓冲区。
    let bitmap = unsafe {
        NSBitmapImageRep::initWithBitmapDataPlanes_pixelsWide_pixelsHigh_bitsPerSample_samplesPerPixel_hasAlpha_isPlanar_colorSpaceName_bytesPerRow_bitsPerPixel(
            NSBitmapImageRep::alloc(), std::ptr::null_mut(), width as isize, height as isize,
            8, 4, true, false, NSDeviceRGBColorSpace, 0, 32,
        )
    }
    .ok_or("无法分配图片截图所需的内存")?;
    let context = NSGraphicsContext::graphicsContextWithBitmapImageRep(&bitmap)
        .ok_or("无法创建图片绘图环境")?;
    let target = rect(f64::from(width), f64::from(height));
    let source = NSRect::new(NSPoint::new(0.0, 0.0), image.size());
    NSGraphicsContext::saveGraphicsState_class();
    // 即使重绘抛出原生异常，也要恢复主窗口原有的绘图环境。
    let drawn = exception::catch(AssertUnwindSafe(|| {
        NSGraphicsContext::setCurrentContext(Some(&context));
        context.setImageInterpolation(NSImageInterpolation::High);
        image.drawInRect_fromRect_operation_fraction(
            target,
            source,
            NSCompositingOperation::Copy,
            1.0,
        );
    }));
    NSGraphicsContext::restoreGraphicsState_class();
    drawn.map_err(|_| "无法调整截图的像素尺寸")?;
    Ok(bitmap)
}

pub(crate) async fn render_png(
    app: &AppHandle,
    width: u32,
    html: String,
    job: Arc<RenderJob>,
) -> Result<Vec<u8>, String> {
    let handle = app.clone();
    let pending = job.clone();
    app.run_on_main_thread(move || {
        on_main(&pending, |_| start(&handle, width, html, &pending));
    })
    .map_err(|e| format!("无法启动图片截图：{e}"))?;

    let waiter = job.clone();
    let result = tauri::async_runtime::spawn_blocking(move || waiter.wait_result())
        .await
        .unwrap_or_else(|_| Err("等待图片截图时发生异常".into()));
    // Tauri 的 destroy 会向主线程事件循环发送窗口销毁请求。
    if let Err(message) = &result {
        job.cancel(message);
    } else {
        job.destroy_window();
    }
    result
}

#[cfg(test)]
mod tests {
    use super::snapshot_width;

    #[test]
    fn snapshot_points_follow_screen_scale() {
        for pixels in [750, 1600] {
            assert_eq!(snapshot_width(pixels, 1.0).unwrap(), f64::from(pixels));
            assert_eq!(snapshot_width(pixels, 2.0).unwrap(), f64::from(pixels / 2));
        }
        for invalid in [0.0, -1.0, f64::INFINITY, f64::NAN] {
            assert!(snapshot_width(1600, invalid).is_err());
        }
    }
}
