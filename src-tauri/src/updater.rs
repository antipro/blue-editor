// 在线更新：版本比较、GitHub Releases 检查与安装包下载

use std::cmp::Ordering;
use std::fs;
use std::io::{Read, Write};
use std::path::Path;
use std::time::Duration;

use base64::{engine::general_purpose::STANDARD, Engine};
use minisign_verify::{PublicKey, Signature};
use tauri::{Emitter, Manager};
use tauri_plugin_opener::OpenerExt;

use crate::common::GithubReleaseInfo;

// ---------- SemVer 版本比较 ----------

/// 拆解版本段：数字段与预发布段分开，预发布按 SemVer 规则逐段比较
/// 支持 v 前缀、多位数（1.10.0 > 1.2.0）、-alpha.1 低于正式版
pub fn parse_version(v: &str) -> Option<(Vec<u64>, Vec<String>)> {
    let s = v.trim();
    let s = s.strip_prefix('v').or_else(|| s.strip_prefix('V')).unwrap_or(s);
    let s = s.split('+').next().unwrap_or(s); // 忽略构建元数据
    if s.is_empty() { return None; }
    let (core, pre) = match s.split_once('-') {
        Some((c, p)) => (c, p),
        None => (s, ""),
    };
    let nums: Vec<u64> = core.split('.').map(|p| p.parse::<u64>().ok()).collect::<Option<Vec<_>>>()?;
    if nums.is_empty() { return None; }
    let pre_ids: Vec<String> = if pre.is_empty() {
        Vec::new()
    } else {
        pre.split('.').map(|p| p.to_string()).collect()
    };
    Some((nums, pre_ids))
}

/// 比较两个版本字符串：a > b 返回 Greater，相等返回 Equal
pub fn compare_versions(a: &str, b: &str) -> Ordering {
    let (Some((an, ap)), Some((bn, bp))) = (parse_version(a), parse_version(b)) else {
        // 解析失败时退化为普通字符串比较，避免误判
        return a.trim().cmp(b.trim());
    };
    let n = an.len().max(bn.len());
    for i in 0..n {
        let av = *an.get(i).unwrap_or(&0);
        let bv = *bn.get(i).unwrap_or(&0);
        match av.cmp(&bv) {
            Ordering::Equal => continue,
            o => return o,
        }
    }
    // 无预发布 > 有预发布（正式版 > 预发布）
    if ap.is_empty() && bp.is_empty() { return Ordering::Equal; }
    if ap.is_empty() { return Ordering::Greater; }
    if bp.is_empty() { return Ordering::Less; }
    // 逐段比较预发布：数字 < 非数字，数字按数值，非数字按字典序
    let m = ap.len().max(bp.len());
    for i in 0..m {
        let (Some(av), Some(bv)) = (ap.get(i), bp.get(i)) else {
            return ap.len().cmp(&bp.len());
        };
        let anum = av.parse::<u64>();
        let bnum = bv.parse::<u64>();
        let ord = match (anum, bnum) {
            (Ok(x), Ok(y)) => x.cmp(&y),
            (Ok(_), Err(_)) => Ordering::Less,
            (Err(_), Ok(_)) => Ordering::Greater,
            (Err(_), Err(_)) => av.cmp(bv),
        };
        if ord != Ordering::Equal { return ord; }
    }
    Ordering::Equal
}

/// 返回当前应用版本（来自 Cargo.toml）
#[tauri::command]
pub fn get_app_version(app: tauri::AppHandle) -> String {
    app.package_info().version.to_string()
}

/// 运行时校验下载 URL：仅允许 https 与 GitHub 官方域名，防止被诱导下载任意文件
fn safe_installer_url(url: &str) -> Result<(), String> {
    let parsed = tauri::Url::parse(url).map_err(|_| "下载地址格式无效")?;
    if parsed.scheme() != "https" || parsed.port().is_some() || !parsed.username().is_empty()
        || parsed.password().is_some() || url.contains('\\') || url.chars().any(char::is_control)
    {
        return Err("下载地址必须使用安全的 GitHub HTTPS 连接".into());
    }
    const ALLOWED: &[&str] = &[
        "github.com",
        "objects.githubusercontent.com",
        "release-assets.githubusercontent.com",
    ];
    if !parsed.host_str().is_some_and(|host| ALLOWED.contains(&host)) {
        return Err("下载地址不在 GitHub 官方域名内，已阻止".to_string());
    }
    Ok(())
}

const RELEASE_PREFIX: &str = "https://github.com/antipro/blue-editor/releases/download/v";

fn is_valid_release_version(version: &str) -> bool {
    let (core, suffix) = match version.split_once('-') {
        Some((c, s)) => (c, Some(s)),
        None => (version, None),
    };
    if core.split('.').count() != 3 || !core.split('.').all(|s| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit()) && s.parse::<u64>().is_ok()) {
        return false;
    }
    if let Some(s) = suffix {
        if s.is_empty() || !s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'.' || b == b'-') {
            return false;
        }
    }
    true
}

// 首次请求只接受本项目正式版本（兼容如 v1.9.2-AI 带后缀标签）的附件，签名固定与安装包同目录、同名。
fn release_version<'a>(url: &'a str, name: &str) -> Option<&'a str> {
    let (version, file) = url.strip_prefix(RELEASE_PREFIX)?.split_once('/')?;
    if !is_valid_release_version(version)
        || file != name || safe_file_name(file) != file || safe_installer_url(url).is_err()
        || ![".exe", ".msi", ".dmg"].iter().any(|ext| file.to_ascii_lowercase().ends_with(ext))
    {
        return None;
    }
    Some(version)
}

fn download_asset(url: &str, agent: &str) -> Result<ureq::Response, String> {
    let client = ureq::AgentBuilder::new().redirects(0).https_only(true).build();
    let mut url = tauri::Url::parse(url).map_err(|_| "下载地址格式无效")?;
    for _ in 0..6 {
        safe_installer_url(url.as_str())?;
        let response = client.get(url.as_str()).timeout(Duration::from_secs(120))
            .set("User-Agent", agent).call().map_err(|e| format!("下载失败: {e}"))?;
        match response.status() {
            200 => return Ok(response),
            301 | 302 | 303 | 307 | 308 => {
                url = url.join(response.header("Location").ok_or("缺少下载跳转地址")?)
                    .map_err(|_| "下载跳转地址无效")?;
            }
            status => return Err(format!("下载服务器返回异常状态 {status}")),
        }
    }
    Err("下载跳转次数过多".into())
}

fn read_signature(response: Result<ureq::Response, String>) -> Result<String, String> {
    // 前端按错误文字判断是否允许重试，网络报错中不能带上 .sig 地址。
    const DOWNLOAD_ERROR: &str = "下载更新验证信息失败，请检查网络后重试";
    const INVALID: &str = "安装包签名缺失或格式无效，已停止安装";
    let mut bytes = Vec::new();
    response.map_err(|_| DOWNLOAD_ERROR)?.into_reader().take(16 * 1024 + 1)
        .read_to_end(&mut bytes).map_err(|_| DOWNLOAD_ERROR)?;
    let signature = String::from_utf8(bytes).map_err(|_| INVALID)?;
    if signature.trim().is_empty() || signature.len() > 16 * 1024 {
        return Err(INVALID.into());
    }
    Ok(signature)
}

fn verify_installer(bytes: &[u8], pubkey: &str, signature: &str, version: &str) -> Result<(), String> {
    let decode = |value: &str| STANDARD.decode(value.trim()).ok().and_then(|b| String::from_utf8(b).ok());
    let key = decode(pubkey).and_then(|s| PublicKey::decode(&s).ok()).ok_or("更新公钥格式无效")?;
    let sig = decode(signature).and_then(|s| Signature::decode(&s).ok()).ok_or("安装包签名缺失或格式无效，已停止安装")?;
    key.verify(bytes, &sig, true).map_err(|_| "安装包校验未通过，已中止安装")?;
    // 全局签名通过后才能信任版本字段；带后缀标签（如 1.9.2-AI）允许匹配其核心数字版本（1.9.2）。
    let core_version = version.split('-').next().unwrap_or(version);
    let signed = sig.trusted_comment().split('\t').find_map(|field| field.strip_prefix("version:"));
    if signed != Some(version) && signed != Some(core_version) {
        return Err("安装包签名版本与发布版本不一致，已停止安装".into());
    }
    Ok(())
}

/// 清洗安装文件名：去掉路径分隔符与危险字符，仅保留中英文、数字、点、横线、下划线
fn safe_file_name(name: &str) -> String {
    let base = Path::new(name)
        .file_name()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_default();
    let cleaned: String = base
        .chars()
        .map(|c| {
            if c.is_alphanumeric() || c == '.' || c == '-' || c == '_' || ('\u{4e00}'..='\u{9fff}').contains(&c) {
                c
            } else {
                '_'
            }
        })
        .collect();
    let cleaned = cleaned.trim_matches(|c| c == '.' || c == '_').to_string();
    if cleaned.is_empty() {
        // 兜底文件名按平台区分，避免 macOS 下载到 .exe
        if cfg!(target_os = "macos") {
            "blue-editor.dmg".to_string()
        } else {
            "blue-editor-setup.exe".to_string()
        }
    } else {
        cleaned
    }
}

/// 按当前平台挑选最合适的安装包：(资产名, 下载地址, 字节大小)
pub fn pick_release_asset(
    assets: &[serde_json::Value],
    target_os: &str,
    target_arch: &str,
) -> Option<(String, String, u64)> {
    let entries: Vec<(String, String, u64)> = assets
        .iter()
        .filter_map(|a| {
            let name = a["name"].as_str()?.to_string();
            let url = a["browser_download_url"].as_str()?.to_string();
            release_version(&url, &name)?;
            let sig_name = format!("{name}.sig");
            let sig_url = format!("{url}.sig");
            if !assets.iter().any(|asset| asset["name"] == sig_name && asset["browser_download_url"] == sig_url) {
                return None;
            }
            Some((name, url, a["size"].as_u64().unwrap_or(0)))
        })
        .collect();

    if target_os == "windows" {
        // Windows：*setup*.exe > *.exe > *.msi，排除 32 位与 arm64
        let usable = |n: &str| {
            let l = n.to_lowercase();
            !l.contains("x86") && !l.contains("arm64") && !l.contains("aarch64")
        };
        let exes: Vec<(String, String, u64)> = entries
            .iter()
            .filter(|e| e.0.to_lowercase().ends_with(".exe") && usable(&e.0))
            .cloned()
            .collect();
        if let Some(hit) = exes
            .iter()
            .find(|e| e.0.to_lowercase().contains("setup"))
            .or_else(|| exes.first())
        {
            return Some(hit.clone());
        }
        let msis: Vec<(String, String, u64)> = entries
            .iter()
            .filter(|e| e.0.to_lowercase().ends_with(".msi") && usable(&e.0))
            .cloned()
            .collect();
        return msis.into_iter().next();
    }

    if target_os == "macos" {
        // macOS 只挑选 .dmg；arm64 与 x86_64 各按四级优先级兜底
        let dmgs: Vec<(String, String, u64)> = entries
            .iter()
            .filter(|e| e.0.to_lowercase().ends_with(".dmg"))
            .cloned()
            .collect();
        let picked = if target_arch == "aarch64" {
            dmgs.iter()
                .find(|e| {
                    let l = e.0.to_lowercase();
                    l.contains("aarch64") || l.contains("arm64")
                })
                .or_else(|| dmgs.iter().find(|e| e.0.to_lowercase().contains("universal")))
                .or_else(|| {
                    dmgs.iter().find(|e| {
                        let l = e.0.to_lowercase();
                        !l.contains("x64") && !l.contains("x86_64") && !l.contains("intel")
                    })
                })
                .or_else(|| dmgs.first())
        } else {
            dmgs.iter()
                .find(|e| {
                    let l = e.0.to_lowercase();
                    l.contains("x64") || l.contains("x86_64") || l.contains("intel")
                })
                .or_else(|| dmgs.iter().find(|e| e.0.to_lowercase().contains("universal")))
                .or_else(|| {
                    dmgs.iter().find(|e| {
                        let l = e.0.to_lowercase();
                        !l.contains("aarch64") && !l.contains("arm64")
                    })
                })
                .or_else(|| dmgs.first())
        };
        return picked.cloned();
    }

    None
}

/// 通过 Rust 原生 ureq 检查 GitHub Releases 最新版本并按当前平台挑选安装包
#[tauri::command]
pub async fn check_github_release(app: tauri::AppHandle) -> Result<GithubReleaseInfo, String> {
    let current = app.package_info().version.to_string();
    // 网络请求放到阻塞线程，避免检查更新时卡住 UI
    tauri::async_runtime::spawn_blocking(move || {
        let url = "https://api.github.com/repos/antipro/blue-editor/releases/latest";
        let agent = format!("Blue-Editor/{current}");

        let resp = ureq::get(url)
            .timeout(Duration::from_secs(10))
            .set("User-Agent", &agent)
            .set("Accept", "application/vnd.github+json")
            .call()
            .map_err(|e| format!("无法连接 GitHub Releases: {e}"))?;
        let data: serde_json::Value = resp
            .into_json()
            .map_err(|e| format!("解析 GitHub 返回失败: {e}"))?;

        let tag = data["tag_name"].as_str().unwrap_or("");
        let latest = if tag.is_empty() {
            data["name"].as_str().unwrap_or("").to_string()
        } else {
            tag.to_string()
        };
        let has_update = compare_versions(&latest, &current) == Ordering::Greater;

        let assets = data["assets"].as_array().cloned().unwrap_or_default();
        let preferred = pick_release_asset(&assets, std::env::consts::OS, std::env::consts::ARCH)
            .filter(|(name, url, _)| release_version(url, name) == tag.strip_prefix('v'));

        Ok(GithubReleaseInfo {
            current_version: current,
            latest_version: latest,
            has_update,
            release_name: data["name"].as_str().unwrap_or("").to_string(),
            release_notes: data["body"].as_str().unwrap_or("").to_string(),
            published_at: data["published_at"].as_str().unwrap_or("").to_string(),
            html_url: data["html_url"].as_str().unwrap_or("https://github.com/antipro/blue-editor/releases").to_string(),
            download_url: preferred.as_ref().map(|(_, u, _)| u.clone()),
            asset_name: preferred.as_ref().map(|(n, _, _)| n.clone()),
            asset_size: preferred.as_ref().map(|(_, _, s)| *s),
        })
    })
    .await
    .map_err(|e| format!("检查更新任务异常: {e}"))?
}

/// 流式下载安装包并实时上报进度，完成后尝试拉起安装程序；拉起失败仍返回路径供用户手动双击
#[tauri::command]
pub async fn download_and_launch_installer(
    app: tauri::AppHandle,
    url: String,
    file_name: String,
) -> Result<String, String> {
    let version = release_version(&url, &file_name).ok_or("安装包地址与 GitHub 发布附件不匹配")?.to_owned();
    let current = app.package_info().version.to_string();
    if compare_versions(&version, &current) != Ordering::Greater {
        return Err("安装包版本未高于当前版本，已停止安装".into());
    }
    let pubkey = app.config().plugins.0.get("updater").and_then(|plugin| plugin["pubkey"].as_str())
        .ok_or("缺少更新公钥，已停止安装")?.to_owned();
    let dir = app
        .path()
        .download_dir()
        .or_else(|_| app.path().home_dir())
        .unwrap_or_else(|_| std::env::temp_dir());
    let _ = fs::create_dir_all(&dir);
    let target = dir.join(&file_name);
    let part_path = dir.join(format!("{file_name}.{}.{}.part", std::process::id(), crate::common::now_ms()));
    let agent = format!("Blue-Editor/{current}");

    let progress_app = app.clone();
    let emit_progress = move |pct: u8, downloaded: u64, total: u64, text: &str| {
        let _ = progress_app.emit("update:progress", serde_json::json!({
            "percent": pct,
            "downloaded": downloaded,
            "total": total,
            "text": text,
        }));
    };

    // 网络和磁盘操作放在阻塞线程。签名和安装包都要逐次核对重定向地址。
    let launch_app = app.clone();
    let launched = tauri::async_runtime::spawn_blocking(move || -> Result<bool, String> {
        emit_progress(0, 0, 0, "正在连接下载服务器…");
        let signature = read_signature(download_asset(&format!("{url}.sig"), &agent))?;
        let resp = download_asset(&url, &agent)?;
        let total = resp.header("Content-Length").and_then(|v| v.parse::<u64>().ok()).unwrap_or(0);
        let mut reader = resp.into_reader();
        let file = fs::File::create_new(&part_path).map_err(|e| format!("创建临时安装包失败: {e}"))?;
        let write_res = (|| -> Result<u64, String> {
            let mut file = file;
            let mut buf = [0u8; 64 * 1024];
            let mut downloaded: u64 = 0;
            let mut last_pct: u8 = 0;
            loop {
                let n = reader.read(&mut buf).map_err(|e| format!("读取下载数据失败: {e}"))?;
                if n == 0 { break; }
                file.write_all(&buf[..n]).map_err(|e| format!("写入安装包失败: {e}"))?;
                downloaded += n as u64;
                let pct = if total > 0 {
                    ((downloaded as f64 / total as f64) * 100.0).min(100.0) as u8
                } else {
                    0
                };
                // 每 1% 或每 512KB 上报一次，避免事件风暴
                if pct != last_pct || downloaded % (512 * 1024) < buf.len() as u64 {
                    last_pct = pct;
                    emit_progress(pct, downloaded, total, &format!("正在下载 {file_name}…"));
                }
            }
            if downloaded == 0 {
                return Err("下载文件为空，请前往发布页手动下载".to_string());
            }
            file.flush().map_err(|e| format!("完成写入失败: {e}"))?;
            Ok(downloaded)
        })();

        let downloaded = match write_res {
            Ok(n) => n,
            Err(e) => {
                let _ = fs::remove_file(&part_path);
                return Err(e);
            }
        };

        finish_installer(&part_path, &dir.join(file_name), &pubkey, &signature, &version, |path| {
            emit_progress(100, downloaded, total, "下载完成，正在准备安装…");
            launch_app.opener().open_path(path.to_string_lossy().to_string(), None::<&str>).is_ok()
        })
    })
    .await
    .map_err(|e| format!("下载任务异常: {e}"))??;

    let path = target.to_string_lossy().to_string();
    if launched {
        Ok(path)
    } else {
        Ok(format!("{path}\n（已下载完成，请手动双击安装）"))
    }
}

fn finish_installer(
    part: &Path, target: &Path, pubkey: &str, signature: &str, version: &str,
    launch: impl FnOnce(&Path) -> bool,
) -> Result<bool, String> {
    let result = (|| {
        let bytes = fs::read(part).map_err(|e| format!("读取待校验安装包失败: {e}"))?;
        verify_installer(&bytes, pubkey, signature, version)?;
        fs::rename(part, target).map_err(|e| format!("保存安装包失败: {e}"))?;
        // 启动前复核最终路径。Windows 持有只共享读取的句柄，直到系统接手安装包。
        let mut options = fs::File::options();
        options.read(true);
        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            options.share_mode(1);
        }
        let mut file = options.open(target).map_err(|e| format!("复核安装包失败: {e}"))?;
        let mut buf = [0u8; 64 * 1024];
        for chunk in bytes.chunks(buf.len()) {
            let block = &mut buf[..chunk.len()];
            if file.read_exact(block).is_err() || block != chunk {
                return Err("签名校验后安装包发生变化，已停止安装".into());
            }
        }
        if !matches!(file.read(&mut buf), Ok(0)) {
            return Err("签名校验后安装包发生变化，已停止安装".into());
        }
        Ok(launch(target))
    })();
    if result.is_err() {
        let _ = fs::remove_file(part);
    }
    result
}

#[cfg(test)]
mod semver_tests {
    use super::{compare_versions, safe_installer_url};
    use std::cmp::Ordering;

    #[test]
    fn equal_versions() {
        assert_eq!(compare_versions("1.0.0", "1.0.0"), Ordering::Equal);
        assert_eq!(compare_versions("v1.2.3", "1.2.3"), Ordering::Equal);
        assert_eq!(compare_versions("1.2.3+build.5", "1.2.3+build.9"), Ordering::Equal);
    }

    #[test]
    fn numeric_multi_digit() {
        assert_eq!(compare_versions("1.10.0", "1.2.0"), Ordering::Greater);
        assert_eq!(compare_versions("1.2.0", "1.10.0"), Ordering::Less);
        assert_eq!(compare_versions("2.0.0", "1.99.99"), Ordering::Greater);
        assert_eq!(compare_versions("1.0.10", "1.0.9"), Ordering::Greater);
    }

    #[test]
    fn prerelease_lower_than_release() {
        assert_eq!(compare_versions("1.0.0-alpha.1", "1.0.0"), Ordering::Less);
        assert_eq!(compare_versions("1.0.0", "1.0.0-alpha.1"), Ordering::Greater);
        assert_eq!(compare_versions("v2.0.0-beta", "2.0.0"), Ordering::Less);
    }

    #[test]
    fn prerelease_ordering() {
        assert_eq!(compare_versions("1.0.0-alpha.1", "1.0.0-alpha.2"), Ordering::Less);
        assert_eq!(compare_versions("1.0.0-alpha.10", "1.0.0-alpha.2"), Ordering::Greater);
        assert_eq!(compare_versions("1.0.0-alpha", "1.0.0-beta"), Ordering::Less);
        assert_eq!(compare_versions("1.0.0-alpha.1", "1.0.0-alpha.1.1"), Ordering::Less);
        assert_eq!(compare_versions("1.0.0-1", "1.0.0-alpha"), Ordering::Less);
    }

    #[test]
    fn v_prefix_and_patch() {
        assert_eq!(compare_versions("v1.0.1", "1.0.0"), Ordering::Greater);
        assert_eq!(compare_versions("V3.1.0", "v3.0.9"), Ordering::Greater);
    }

    #[test]
    fn missing_patch_component() {
        assert_eq!(compare_versions("1.2", "1.2.0"), Ordering::Equal);
        assert_eq!(compare_versions("1.3", "1.2.9"), Ordering::Greater);
    }

    #[test]
    fn installer_url_whitelist() {
        assert!(safe_installer_url("https://github.com/antipro/blue-editor/releases/download/v1.0.1/setup.exe").is_ok());
        assert!(safe_installer_url("https://objects.githubusercontent.com/github-production-release-asset/1.exe").is_ok());
        assert!(safe_installer_url("https://release-assets.githubusercontent.com/a.exe").is_ok());
        assert!(safe_installer_url("http://github.com/antipro/blue-editor/setup.exe").is_err());
        assert!(safe_installer_url("https://github.com.evil.com/setup.exe").is_err());
        assert!(safe_installer_url("https://github.com@evil.com/setup.exe").is_err());
        assert!(safe_installer_url("https://github.com\\@evil.com/setup.exe").is_err());
    }
}

#[cfg(test)]
mod release_asset_tests {
    use super::{finish_installer, pick_release_asset, release_version, STANDARD};
    use base64::Engine;
    use serde_json::json;
    use std::fs;

    #[test]
    fn signature_transport_errors_allow_retry_but_invalid_content_does_not() {
        use super::read_signature;
        let truncated = "HTTP/1.1 200 OK\r\nContent-Length: 100\r\n\r\npartial".parse().unwrap();
        for response in [Err("timeout downloading setup.exe.sig".into()), Err("HTTP 503".into()), Ok(truncated)] {
            let err = read_signature(response).unwrap_err();
            assert_eq!(err, "下载更新验证信息失败，请检查网络后重试");
        }
        for body in [String::new(), "A".repeat(16 * 1024 + 1)] {
            let err = read_signature(Ok(ureq::Response::new(200, "OK", &body).unwrap())).unwrap_err();
            assert!(err.contains("签名"), "{err}");
        }
    }

    #[test]
    fn only_valid_versioned_signatures_promote_the_download() {
        // 来自 tauri-plugin-updater 2.14.1 的公开测试样本，签名对应版本 2.0.0 和正文 test。
        let key = STANDARD.encode("untrusted comment: minisign public key: A49EF4746FA6E6D7\nRWTX5qZvdPSepDGWg2bz8n6ArQnBMwgQK1geVosorcbLzcunD+KJ+cYe");
        let sig = STANDARD.encode("untrusted comment: signature from tauri secret key\nRUTX5qZvdPSepPF2zsjvP/L/TQtBLRnWRvaq+4omK1UEugtQp/USrGiI1v762sDy3id3aor7bRC9ETyeot6lMHHrWoZ5hjUM1Qc=\ntrusted comment: timestamp:1791649051\tfile:payload\tversion:2.0.0\nDDq2CLOEl5cQmC2eJRHlnZPVViOZsu1CjpPKQoei4A/XBfkDqGO0B+QMrcrHgEQ5qV3mne75tdFWhJpqUXh9AA==");
        let config: serde_json::Value = serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
        let other_key = config["plugins"]["updater"]["pubkey"].as_str().unwrap();
        let root = std::env::temp_dir().join(format!("blue-update-{}-{}", std::process::id(), crate::common::now_ms()));
        fs::create_dir(&root).unwrap();
        let part = root.join("installer.part");
        let target = root.join("installer.exe");
        fs::write(&target, "原有文件").unwrap();
        for (payload, pubkey, signature, version) in [
            ("test", key.as_str(), "", "2.0.0"), ("test", &key, "not-base64", "2.0.0"),
            ("test", other_key, &sig, "2.0.0"), ("tampered", &key, &sig, "2.0.0"),
            ("test", &key, &sig, "2.0.1"),
        ] {
            fs::write(&part, payload).unwrap();
            let err = finish_installer(&part, &target, pubkey, signature, version, |_| panic!("签名异常时不应启动安装包")).unwrap_err();
            if signature == sig && version == "2.0.0" {
                assert_eq!(err, "安装包校验未通过，已中止安装");
            } else {
                assert!(err.contains("签名"), "{err}");
            }
            assert!(!part.exists());
            assert_eq!(fs::read_to_string(&target).unwrap(), "原有文件");
        }
        fs::write(&part, b"test").unwrap();
        assert!(finish_installer(&part, &target, &key, &sig, "2.0.0", |path| {
            assert_eq!(path, target);
            #[cfg(windows)]
            assert!(fs::write(path, "篡改").is_err());
            true
        }).unwrap());
        assert_eq!(fs::read(&target).unwrap(), b"test");
        assert!(!part.exists());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn rejects_unsigned_or_cross_release_pairs() {
        for (name, os) in [("blue.dmg", "macos"), ("blue-setup.exe", "windows")] {
            let mut list = assets(&[name]);
            assert!(pick_release_asset(&list[..1], os, "x86_64").is_none());
            list[1]["browser_download_url"] = json!(format!("{}2.0.0/{name}.sig", super::RELEASE_PREFIX));
            assert!(pick_release_asset(&list, os, "x86_64").is_none());
        }
        for url in ["https://github.com/other/repo/releases/download/v2.0.0/setup.exe",
            "https://github.com/antipro/blue-editor/releases/download/v2.0.0/other.exe",
            "https://github.com/antipro/blue-editor/releases/download/v2.0.0/setup.exe?file=.sig",
            "https://github.com/antipro/blue-editor/releases/download/v2.0.0-/setup.exe",
            "https://github.com/antipro/blue-editor/releases/download/v2.0.0-AI!/setup.exe"] {
            assert!(release_version(url, "setup.exe").is_none(), "{url}");
        }
        assert_eq!(
            release_version("https://github.com/antipro/blue-editor/releases/download/v1.9.2-AI/Blue-Editor_1.9.2_x64-setup.exe", "Blue-Editor_1.9.2_x64-setup.exe"),
            Some("1.9.2-AI")
        );
    }

    fn assets(names: &[&str]) -> Vec<serde_json::Value> {
        names
            .iter()
            .flat_map(|n| [n.to_string(), format!("{n}.sig")])
            .map(|n| {
                json!({
                    "name": n,
                    "browser_download_url": format!(
                        "https://github.com/antipro/blue-editor/releases/download/v1.0.3/{n}"
                    ),
                    "size": 1024,
                })
            })
            .collect()
    }

    #[test]
    fn windows_prefers_setup_exe() {
        let list = assets(&[
            "Blue-Editor_1.0.3_x64.msi",
            "Blue-Editor_1.0.3_x64.exe",
            "Blue-Editor_1.0.3_x64-setup.exe",
        ]);
        let picked = pick_release_asset(&list, "windows", "x86_64").unwrap();
        assert_eq!(picked.0, "Blue-Editor_1.0.3_x64-setup.exe");
        assert_eq!(picked.2, 1024);
    }

    #[test]
    fn windows_skips_x86_and_arm64() {
        let list = assets(&[
            "Blue-Editor_1.0.3_x86-setup.exe",
            "Blue-Editor_1.0.3_arm64-setup.exe",
            "Blue-Editor_1.0.3_x64.msi",
        ]);
        assert_eq!(
            pick_release_asset(&list, "windows", "x86_64").unwrap().0,
            "Blue-Editor_1.0.3_x64.msi"
        );
    }

    #[test]
    fn macos_arm64_prefers_apple_silicon() {
        let list = assets(&[
            "Blue-Editor_1.0.3_x64.dmg",
            "Blue-Editor_1.0.3_universal.dmg",
            "Blue-Editor_1.0.3_aarch64.dmg",
        ]);
        assert_eq!(
            pick_release_asset(&list, "macos", "aarch64").unwrap().0,
            "Blue-Editor_1.0.3_aarch64.dmg"
        );
    }

    #[test]
    fn macos_arm64_falls_back_to_universal() {
        let list = assets(&[
            "Blue-Editor_1.0.3_x64.dmg",
            "Blue-Editor_1.0.3_universal.dmg",
        ]);
        assert_eq!(
            pick_release_asset(&list, "macos", "aarch64").unwrap().0,
            "Blue-Editor_1.0.3_universal.dmg"
        );
    }

    #[test]
    fn macos_x64_prefers_intel_build() {
        let list = assets(&[
            "Blue-Editor_1.0.3_aarch64.dmg",
            "Blue-Editor_1.0.3_universal.dmg",
            "Blue-Editor_1.0.3_x64.dmg",
        ]);
        assert_eq!(
            pick_release_asset(&list, "macos", "x86_64").unwrap().0,
            "Blue-Editor_1.0.3_x64.dmg"
        );
    }

    #[test]
    fn macos_x64_falls_back_to_universal() {
        let list = assets(&[
            "Blue-Editor_1.0.3_aarch64.dmg",
            "Blue-Editor_1.0.3_universal.dmg",
        ]);
        assert_eq!(
            pick_release_asset(&list, "macos", "x86_64").unwrap().0,
            "Blue-Editor_1.0.3_universal.dmg"
        );
    }

    #[test]
    fn macos_ignores_non_dmg_assets() {
        let list = assets(&[
            "Blue-Editor_1.0.3_aarch64.app.tar.gz",
            "Blue-Editor_1.0.3_aarch64.dmg",
        ]);
        assert_eq!(
            pick_release_asset(&list, "macos", "aarch64").unwrap().0,
            "Blue-Editor_1.0.3_aarch64.dmg"
        );
    }

    #[test]
    fn unknown_platform_and_empty_assets_return_none() {
        assert!(pick_release_asset(&[], "linux", "x86_64").is_none());
        assert!(pick_release_asset(&[], "macos", "aarch64").is_none());
    }
}
