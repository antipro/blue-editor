# Blue Editor 发版与自动更新签名指南

本项目采用「双保险」在线更新：方案 1 为 Tauri 官方应用内自动更新（需签名），方案 2 为 Rust 原生 GitHub Releases 检查 + 应用内下载安装包兜底。日常本地开发**不需要任何密钥**，普通 `npm run build` / `npx.cmd tauri build` 均可直接通过。

## 一、生成签名密钥（仅发版时需要）

在项目目录外执行（**私钥绝不提交进仓库**）：

```powershell
npx.cmd tauri signer generate -w "$env:USERPROFILE\.tauri\blue-editor.key"
```

命令会输出一行 `Your public key was generated: <公钥>`，并生成两个文件：

- `%USERPROFILE%\.tauri\blue-editor.key` —— **私钥**，仅保存在本机用户目录，绝不进项目目录；
- `%USERPROFILE%\.tauri\blue-editor.key.pub` —— 公钥，可公开。

## 二、替换公钥

把上一步生成的**公钥字符串**（`.pub` 文件内容）替换到：

- `src-tauri/tauri.conf.json` → `plugins.updater.pubkey`

提交该配置后，旧版本用户才能校验新安装包的签名。

## 三、发版构建

设置私钥环境变量后运行（PowerShell）：

```powershell
$env:TAURI_SIGNING_PRIVATE_KEY = Get-Content "$env:USERPROFILE\.tauri\blue-editor.key" -Raw
$env:TAURI_SIGNING_PRIVATE_KEY_PASSWORD = ""   # 如果生成密钥时设了密码，填真实密码
npm run tauri:release
```

`tauri:release` 使用 `src-tauri/tauri.release.conf.json`（开启 `bundle.createUpdaterArtifacts`），会同时生成 NSIS 安装包和对应的 `.sig` 签名文件。发布前另行生成 `latest.json`：

```powershell
$version = (Get-Content src-tauri/tauri.conf.json -Raw | ConvertFrom-Json).version
$bundle = 'src-tauri/target/release/bundle/nsis'
$installer = "Blue Editor_${version}_x64-setup.exe"
$assetName = $installer.Replace(' ', '-')
$url = "https://github.com/betterblueblue/blue-editor/releases/download/v$version/$assetName"
@{
    version = $version
    platforms = @{
        'windows-x86_64' = @{
            url = $url
            signature = (Get-Content -LiteralPath "$bundle/$installer.sig" -Raw).Trim()
        }
    }
} | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath "$bundle/latest.json" -Encoding ascii
```

> 普通本地构建请用 `npx.cmd tauri build`，它不设 `createUpdaterArtifacts`，因此**无私钥也能成功**。

## 四、发布到 GitHub Releases

在 `https://github.com/betterblueblue/blue-editor/releases/new` 新建版本：

1. 上传 NSIS 安装包，发布附件命名为 `Blue-Editor_1.0.0_x64-setup.exe`，与清单中的名称一致；
2. 上传 `latest.json`（方案 1 自动更新清单，内容里的 `url` 指向安装包下载地址）；
3. 填写版本说明并发布。Electron `v0.5.x` 用户可从发布页下载安装包，Tauri 自动更新从 `v1.0.0` 开始使用。

发布后：

- 方案 1：`check()` 读取 `latest.json`，验签通过后自动下载安装并重启；
- 方案 2：若 `latest.json` 缺失/签名不匹配/公钥未配置，`check()` 抛错，前端自动降级调用 GitHub API 核验，用户可在弹窗内「应用内下载并运行安装包」或「前往 GitHub 发布页」。

## 五、安全提示

- 私钥保存在本机用户目录或 CI Secrets，**不要**提交到 Git、不要写入日志或代码。
- 后续发版要使用与仓库中更新公钥匹配的私钥，否则已安装的 Tauri 版本无法通过自动更新验签。

## 六、GitHub Actions 云端多平台构建（推荐）

`.github/workflows/release.yml` 会在 GitHub 免费 Runner 上构建三个平台：

| 平台 | Runner | Target | 产物 |
| --- | --- | --- | --- |
| macOS Apple Silicon | `macos-latest` | `aarch64-apple-darwin` | `Blue-Editor_<ver>_aarch64.dmg` |
| macOS Intel | `macos-latest` | `x86_64-apple-darwin` | `Blue-Editor_<ver>_x64.dmg` |
| Windows x64 | `windows-latest` | `x86_64-pc-windows-msvc` | `Blue-Editor_<ver>_x64-setup.exe` + `Blue-Editor-<ver>-portable.exe` |

### 触发方式

1. **手动试跑**：仓库 Actions 页面选择「云端多平台构建」→「Run workflow」。只构建并上传 Actions Artifacts，不创建 Release，缺 Secret 也能跑通；
2. **正式发版**：推送 `v*` 标签（如 `git tag v1.0.3 && git push origin v1.0.3`），自动构建全部平台并发布 Release。

### 签名 Secrets（可选，但自动更新必须）

在仓库 Settings → Secrets and variables → Actions 添加：

- `TAURI_SIGNING_PRIVATE_KEY`：私钥内容（`tauri signer generate` 生成的 `.key` 文本）；
- `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`：生成密钥时设置的密码，无密码留空。

配置后 Workflow 自动设置 `createUpdaterArtifacts: true`，生成各平台 `.sig` 与 macOS `.app.tar.gz`，并在汇总 Job 中生成包含 `windows-x86_64`、`windows-x86_64-nsis`、`darwin-aarch64`、`darwin-x86_64` 的统一 `latest.json`。

未配置 Secret 时自动降级为无签名构建，只产出 `.dmg` / `.exe` 并上传 Artifacts，不会让 Workflow 失败。

### macOS 首次打开

无苹果开发者签名时，用户首次打开需执行：

```bash
xattr -cr "/Applications/Blue Editor.app"
```

随后正常双击即可。若后续购买开发者证书，可在 Workflow 中补充 `APPLE_CERTIFICATE`、`APPLE_SIGNING_IDENTITY` 等签名与公证凭据。
