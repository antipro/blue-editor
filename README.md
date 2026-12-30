<p align="center">
  <img src="src-tauri/icons/app-icon.svg" width="64" alt="Blue Editor">
</p>

<h1 align="center">Blue Editor</h1>

<p align="center">
  轻快的本地 Markdown 编辑器，所见即所得，写完就能排版发布<br>
  Tauri 2 + Rust + ProseMirror · Windows 安装包 3.37 MiB · Windows &amp; macOS
</p>

<p align="center">
  <a href="https://betterblueblue.github.io/blue-editor/"><img src="https://img.shields.io/badge/Website-Live%20Demo-2f5bd6?style=flat-square" alt="官网与在线试写"></a>
  <a href="https://github.com/betterblueblue/blue-editor/releases/latest"><img src="https://img.shields.io/github/v/release/betterblueblue/blue-editor?style=flat-square&label=Latest%20Release&color=2f5bd6" alt="Latest Release"></a>
  <img src="https://img.shields.io/badge/platform-Windows%20%7C%20macOS-2f5bd6?style=flat-square" alt="Windows and macOS">
  <img src="https://img.shields.io/github/license/betterblueblue/blue-editor?style=flat-square&color=2f5bd6" alt="MIT License">
</p>

<div align="center">

简体中文 · [English](README.en.md)

</div>

<p align="center">
  <a href="https://betterblueblue.github.io/blue-editor/">官网与在线试写</a> ·
  <a href="#核心特性">核心特性</a> ·
  <a href="#设计理念">设计理念</a> ·
  <a href="#界面预览">界面预览</a> ·
  <a href="#下载与安装">下载安装</a> ·
  <a href="#常用快捷键">快捷键</a> ·
  <a href="#开发构建">开发构建</a> ·
  <a href="CHANGELOG.md">更新日志</a>
</p>

**v1.15.0 新功能** · [AI 稿件审阅与批注](docs/USER_GUIDE.md#ai-稿件审阅与批注) · [多页 3:4 图文卡片](docs/USER_GUIDE.md#多页-34-图文卡片)

![Blue Editor v1.9.9 实机演示：青瓷主编辑、Mermaid 大图预览、六套皮肤切换、深靛分屏、松烟金句卡与公众号 375px 手机预览](docs/screenshots/demo.gif)

## 核心特性

Blue Editor 直接读写本地 Markdown 文件，不用注册，断网也能写。它使用系统自带的浏览器内核，Windows 安装包仅 3.37 MiB。

### AI 稿件审阅与批注

点顶栏小锁进入只读审阅，选中原句写批注。在大纲旁的「批注」栏一键复制修改清单，粘贴给外部 Agent。它能看到文件名或相对路径、章节、原句和你的修改要求。改完同一份文件后，点「查看本轮差异」逐处核对改了哪些字词。点「标为已阅」，下轮就从这份稿子开始对照。

审阅无需接入大模型。批注单独保存在本机，Markdown 原稿、发布内容和导出的文件里都不会夹带审稿意见。

### 多页 3:4 图文卡片

在「发布 / 导出 → 金句卡 → 多页图文」里，把整篇文章排成一组 900 × 1200 的 PNG。选一套喜欢的皮肤和矢量底纹，加上封面和署名。可以自动分页，也可以按 `##` 二级标题或 `---` 分隔线换页。六套皮肤的预览与导出逐像素一致。只要一页就直接复制，整套批量导出时会按页码存进新的子文件夹，重名自动加序号。

### 两种写作模式

在音乐播放器里，找歌、整理曲库时看歌单列表，想好好听一首歌，就切到黑胶唱片播放页。换了画面，歌还在接着放。Blue Editor 借了这个思路：整理资料时顺手的工具，写到兴头上，不必一直摆在眼前。

**日常工作台**就像歌单列表，适合边查边写。工具栏只留常用操作，侧栏顶部一行就能切换多级文件树、工作区搜索和可折叠的文章大纲。整理资料时可以直接搜笔记，改长文结构时点大纲里的标题就能跳到那一节。

右下角的「写作偏好」可以调行距、选版心（紧凑、适中、宽敞，分别是 680、780、1080 像素，也能在 560～1600 像素之间微调或铺满全宽），还能用 A- / A+ 调正文字号（11～32 像素），也可以分别开关专注和打字机模式。设置中心里的字号滑块为 12～28 像素（步进 0.5）。按 `Ctrl+\` 并排查看正文和 Markdown 源码，两栏同步滚动。拖动中线可将左栏宽度调到 28%～72%，双击中线恢复左右等宽。

按 `F11` 进入**沉浸模式**，就像切到唱片播放页。侧栏收起，纸页缓缓移到中央，光标所在行还停在屏幕原来的高度，接着写就好。进出时，正文行宽和调好的分屏比例都不变，也不影响专注模式。

宽屏上，纸页两侧可选「晨雾」或「书案」。滚动时，两侧景色不动，只有文章在动。停下来，滚动条就会自动隐藏。遇到宽表格或特别长的代码行，会在各自区域内横向滚动，不会把页面版式撑乱。暗色主题下，顶栏下沿洒下一道静止的柔光。

### 写到一半，翻回前文

- **大纲目录**：在任意模式按 `Ctrl+J`（macOS 用 `Cmd+J`），或在沉浸模式点左上角的「大纲目录」。点章节标题即可跳转，没有标题的随手记可以按段首原句跳转。也可以用 `↑` `↓` 选择，按 `Enter` 跳转，按 `Esc` 关闭。直接打开单个 `.md` 文件时，侧栏会自动临时切到「大纲」，也能一键打开所在文件夹或关闭当前文件夹。

### 六套内置浅深皮肤

浅色有青瓷、笺纸和刊物。暗色从冷到暖，深靛用冷蓝，玄石用中性的哑光炭灰，新版松烟以茶褐色暖墨为底，点缀松脂般的琥珀色。将鼠标移到底栏调色盘上即可预览，也可以跟随系统切换明暗。

### 从草稿到发布

- **本地时光机**：自动保存草稿，最多保留 100 份历史快照。恢复前可以逐行对比增删内容。编辑器也会留意其他程序对文件的修改。
- **所见即所得**：输入 `/` 插入内容块，选中文字即可添加链接。KaTeX 实时预览公式，代码块支持语法高亮。中文标点和空格可以一键整理，按 `Ctrl+Z` 整批撤回。
- **原生 Mermaid 图表**：在文档里直接写 `` ```mermaid `` 代码块，就能画出流程图、时序图、状态图、类图、ER 图、甘特图、思维导图、Git 分支图和饼图 9 种常用图表，也可以从斜杠菜单 `/` 或命令面板 `Ctrl+K` 一键插入示例。图表按需加载，打开不含图表的文档时依然轻量秒开，配色会跟着青瓷、笺纸、刊物、深靛、玄石、松烟 6 套皮肤和系统深浅模式自动切换。宽图默认适宽缩放，放大后可拖拽平移，也能打开独立弹窗预览大图，或把单张图表连同当前主题底色导出为 SVG / PNG；整篇文档也支持导出图片、PDF、独立 HTML、Word 和 EPUB 3 电子书。导出 EPUB 时，图表会转成 PNG 随书保存，离线也能看。
- **一稿多发**：先在 375 px 宽的手机视图里检查排版，再一键复制到微信公众号、知乎或掘金。公众号版会把外链转成脚注。选中一段话还能生成 2× 高清 PNG 金句卡片，方便发到小红书或朋友圈。
- **外部文件与图片**：用其他工具修改文件后，已打开的文档和左侧目录树会自动刷新。还可以通过本机 PicGo / PicList 自动上传新粘贴或拖入的图片，默认关闭。
- **导出文件**：无需安装 Office 或 Pandoc，直接导出高清长图（PNG，支持桌面版/手机版）、Word（`.docx`）、EPUB 3 电子书（`.epub`）、单文件 HTML 或不带页眉页脚的 PDF。EPUB 支持离线阅读，长文自动分章，同时生成 EPUB 3 和 NCX 两套目录，兼容新旧阅读器。纯 Markdown 写的徽章会自动横排居中，在编辑、发布预览和打印里都保持对齐；超长文章导长图时，会在 1×～2× 之间自动降倍输出。

<a id="设计理念"></a>

## 设计理念与边界

### 为什么从 Electron 换成 Tauri 2

最早的 v0.5.x 版本就是用 Electron + Vditor 做的。当时安装包超过 110 MB，打开稍长一点的文档就明显卡顿，长期维护一整套内置渲染内核的成本也很高。后来决定推倒重来，换成 Tauri 2 + 系统自带 WebView（Windows 复用 WebView2、macOS 复用 WKWebView，全机共享一份，不用每个软件各塞一份上百 MB 内核）+ ProseMirror，把安装包压到 3.4 MB 左右，打开和写作响应轻快很多。依赖系统 WebView 确实会在不同系统间带来少量渲染差异，但对一个主打轻快、免费开源维护的本地写作工具来说，这是最务实的取舍。

### 和 Typora 有什么区别

Typora 是一款非常经典成熟的付费编辑器，多年打磨下来的细节和生态很扎实。Blue Editor 并不是为了替代它，而是更偏重日常写作与发布的开箱即用：MIT 免费开源，界面清爽耐看，自带 6 套浅深主题皮肤、中文一键排版、数学公式、9 种 Mermaid 图表和本地时光机；写完后还能直接一键复制到公众号、知乎、掘金，或导出高清长图、Word、PDF、单文件 HTML 和金句卡片。免装 Pandoc 就能导出可离线阅读的 EPUB 3 电子书，省去到处找主题、装插件和折腾排版的时间。

### 最适合谁用

适合每天写文章、技术笔记、工作总结和自媒体长文的人——想要一个界面顺眼、常用功能齐全、纯本地免注册、打开就能安安静静写字的工具。

### 不适合做什么（提前说清边界）

Blue Editor 是面向日常写作的所见即所得编辑器，不适合拿来做超出定位的事。比如打开几十 MB、几百 MB 甚至几个 GB 的超大 Markdown 或日志文件，虽然软件内置了大文件分级保护防止直接卡死，但这类超大型纯文本的阅读与检索，还是交给 VS Code、Sublime Text 或专业大文件查看器更顺手。另外，为了保持界面干净和体积克制，也不计划内置 AI 聊天续写、云同步账号体系、Word 式常驻工具栏，或把复杂 Word / PDF / 网页转成 Markdown 的万能格式导入器——文档格式转换与排版清理更适合交给外部 AI Agent 搭配 MarkItDown、Pandoc 等工具处理，生成 `.md` 后由 Blue Editor 的外部自动刷新无缝接手写作与发布，各干各最擅长的事。

## 界面预览

<table>
  <tr>
    <td colspan="2" align="center"><img src="docs/screenshots/hero-editor.png" alt="青瓷 Porcelain · 居中徽章、提示框、Mermaid 流程图与表格"><br><sub>青瓷 Porcelain · 居中徽章、提示框、Mermaid 流程图与表格</sub></td>
  </tr>
  <tr>
    <td colspan="2" align="center"><img src="docs/screenshots/themes-gallery.png" alt="六套皮肤 · 青瓷 / 笺纸 / 刊物 / 深靛 / 玄石 / 松烟 Pine Ink（茶褐暖墨、松脂琥珀）与新版三页签设置中心"><br><sub>六套皮肤 · 青瓷 / 笺纸 / 刊物 / 深靛 / 玄石 / 松烟 Pine Ink（茶褐暖墨、松脂琥珀）与新版三页签设置中心</sub></td>
  </tr>
  <tr>
    <td width="50%" align="center"><img src="docs/screenshots/dark-split.png" alt="深靛 Midnight · 左右实时对照分屏，含代码块与 Mermaid 流程图"><br><sub>深靛 Midnight · 左右实时对照分屏，含代码块与 Mermaid 流程图</sub></td>
    <td width="50%" align="center"><img src="docs/screenshots/publish-workbench.png" alt="一稿多发 · 手机框 375px 实时预览与导出"><br><sub>一稿多发 · 手机框 375px 实时预览与导出</sub></td>
  </tr>
  <tr>
    <td colspan="2" align="center"><img src="docs/screenshots/diagram-viewer.png" alt="Mermaid 图表预览 · 独立弹窗放大查看流程图，支持缩放与导出 SVG / PNG"><br><sub>Mermaid 图表预览 · 独立弹窗放大查看流程图，支持缩放与导出 SVG / PNG</sub></td>
  </tr>
  <tr>
    <td width="50%" align="center"><img src="docs/screenshots/quote-card.png" alt="松烟 Pine Ink · 暖墨风格金句卡片，6 种皮肤风格可选，支持 2× 高清导出"><br><sub>松烟 Pine Ink · 暖墨风格金句卡片，6 种皮肤风格可选，支持 2× 高清导出</sub></td>
    <td width="50%" align="center"><img src="docs/screenshots/help-guide.png" alt="F1 · 九宫格交互式功能速查，含标题级别修改"><br><sub><code>F1</code> · 九宫格交互式功能速查，含标题级别修改</sub></td>
  </tr>
</table>

## 下载与安装

你也可以先访问 [产品主页](https://betterblueblue.github.io/blue-editor/) 在线试写、体验六套皮肤，并由页面自动匹配当前系统的安装包。

### 包管理器一键安装（推荐）

**macOS（Homebrew）**

```bash
brew tap betterblueblue/tap
brew install --cask blue-editor
```

**Windows（Scoop）**

```powershell
scoop bucket add betterblueblue https://github.com/betterblueblue/scoop-bucket
scoop install betterblueblue/blue-editor
```

### 手动下载安装包

前往 [GitHub Releases](https://github.com/betterblueblue/blue-editor/releases/tag/v1.15.0) 下载 v1.15.0：

| 平台 | 安装包 |
| --- | --- |
| Windows x64 | NSIS 安装包（3.37 MiB） · 免安装绿色版 `.exe`（6.47 MiB） |
| macOS | Apple Silicon `.dmg`（5.49 MiB） · Intel `.dmg`（5.65 MiB） |

> macOS 版本使用本地临时签名，尚未经过 Apple 公证。首次打开若被系统提示「无法验证开发者」，先尝试打开一次，再到「系统设置 → 隐私与安全性」点击「仍要打开」（或在终端执行 `xattr -cr "/Applications/Blue Editor.app"`）即可；应用内自动更新后无需重新签名。

> Windows 11 与主流 Windows 10 已内置 WebView2 运行时；若使用删掉了 WebView2 的精简版系统，首次安装时会自动提示补装。

> 第一次使用？打开[在线使用手册](https://betterblueblue.github.io/blue-editor/guide/)边看边写，或阅读[Blue Editor 简易使用手册与常见问题](docs/USER_GUIDE.md)，从新建、排版、发布到常见问题都写在里面。

## 常用快捷键

| 快捷键 | 功能 |
| --- | --- |
| `F11` | 切换沉浸模式（独立于专注模式） |
| `Ctrl+J` / `Cmd+J` | 打开大纲目录 |
| `Ctrl+B` / `Cmd+B` | 在正文编辑区外切换侧栏，在正文内加粗 |
| `Ctrl+Shift+B` / `Cmd+Shift+B` | 切换引用块 |
| `Ctrl+Shift+7` / `Ctrl+Shift+8` / `Ctrl+Shift+9` | 切换有序列表 / 无序列表 / 任务清单（macOS 用 `Cmd`） |
| `Ctrl+Alt+0` / `Cmd+Alt+0` | 转为正文段落（取消标题级别） |
| `Ctrl+Shift+S` / `Cmd+Shift+S` | 在正文里切换删除线；在正文外或源码模式下是另存为 |
| `/` | 打开内容块插入菜单 |
| `Ctrl+Alt+1～6` / `Cmd+Alt+1～6` | 设为 1～6 级标题；在标题开头按 `Backspace` 逐级退回正文 |
| `Ctrl+P` / `Cmd+P` | 打印当前文档（按排版样式与印刷配色，源码模式下也能用） |
| `Ctrl+K` / `Ctrl+Shift+P` | 打开命令面板 |
| `Ctrl+,` | 打开设置，可导入 CSS 主题或编辑自定义样式 |
| `Ctrl+Alt+Shift+0` | 清除自定义主题和样式 |
| `F1` | 功能说明与快捷键速查 |
| `Ctrl+Shift+C` | 发布 / 导出工作台 |
| `Ctrl+Shift+T` | 中文排版一键修正（可 `Ctrl+Z` 撤回） |
| `Ctrl+/` | 所见即所得 ↔ Markdown 源码 |
| `Ctrl+\` | 左右分屏对照 |
| `Ctrl+Shift+F` | 搜索整个工作区 |
| `Ctrl+Shift+D` | 一键切换浅色 / 深色模式 |
| `Ctrl+滚轮` | 独立放大 / 缩小正文字号（11～32px，`Ctrl+0` 恢复默认 15.5px；设置中心字号滑块为 12～28px） |
| `Ctrl+N` / `Ctrl+W` | 新建 / 关闭标签页 |

> 正文版心宽度可在底栏「写作偏好」或设置中心调整：紧凑 680px、适中 780px、宽敞 1080px，自定义范围 560～1600px（步进 20px），也可铺满全宽。

更多快捷键与「试一下」演示，软件内按 `F1` 随时查看。

<a id="开发构建"></a>
<details>
<summary><b>本地开发、构建与云端 CI</b></summary>

环境要求：Node.js 22+、Rust 工具链、Windows 10/11（自带 WebView2）或 macOS 11+。`src-tauri/rust-toolchain.toml` 使用通用 `stable` 通道以兼容多平台 CI。

```powershell
npm install
npm run dev                 # 纯前端预览
npx.cmd tauri dev           # 桌面端开发
npm test                    # 前端回归测试
npm run build               # 类型检查 + 生产构建
Set-Location src-tauri; cargo test
npx.cmd tauri build         # Windows NSIS / 绿色版
npm run tauri:build:macos   # macOS dmg + app（需在 macOS 执行）
npm run tauri:release       # 签名发布构建
```

正式发布与自动更新签名配置见 [RELEASE_UPDATER.md](docs/RELEASE_UPDATER.md)。GitHub Actions 支持手动构建 Artifacts，也会在推送 `v*` 标签时自动发布 Windows / macOS 安装包。

</details>
<details>
<summary><b>v1.0 vs v0.5.6：架构升级与性能对比</b></summary>

从 `Electron + Vditor` 迁移到 `Tauri 2 + ProseMirror`：安装包由约 111 MB 降至约 3.4 MB；175 KB 文档载入从约 5000 ms 降至 283–435 ms，单键延迟约 4 ms。

![性能与体积对比](docs/benchmark-compare.svg)

![架构与核心体验跃迁](docs/capability-upgrade.svg)

旧版保留过 ECharts / Pandoc 学术格式导入导出等重能力；当前版本在保持轻量秒开的同时，已原生支持数学公式与 9 种常用 Mermaid 图表。

</details>
<details>
<summary><b>安全设计与本地数据目录</b></summary>

- 最小权限与严格 CSP：仅开放必要 Tauri 能力，禁用 `object-src` 与 `frame-src`，外部链接交给系统浏览器。
- 下载安全：仅允许 `https://` 与 GitHub 官方域名，校验文件名防路径穿越，先保存为 `.part` 临时文件，下载完成后再原子重命名。
- 完全本地：无账号、无云端同步、无埋点遥测；配置、草稿与版本快照保存在 `%APPDATA%\blue.editor.v1\`（macOS 为 `~/Library/Application Support/blue.editor.v1/`）。

</details>

## 致谢与贡献者

- **[@Ahaxzh](https://github.com/Ahaxzh)**：通过 PR #18 贡献了纯 Markdown 徽章横排居中、Mermaid 适宽缩放拖拽，以及文档以居中网页块开头时不再出现细蓝框的修复；并通过 PR #22 把徽章横排与居中区域补齐到一稿多发复制、分屏预览、HTML 与长图导出，同时带来超长文章自动降倍导长图和可拖动的悬浮滚动指示条；通过 PR #23 完善了 macOS 原生菜单，补齐文件、编辑、视图、帮助等常用入口；并通过 PR #26 实现了大纲跳转后短暂高亮目标标题。
- **[@canvascat](https://github.com/canvascat)**：通过 PR #24 统一了分屏预览、一稿多发、单文件 HTML 导出与源码打印的任务清单复选框和代码语法高亮样式，复用现有高亮能力且不增加依赖。PR #27 让 macOS 顶栏的原生红绿灯垂直居中，并调整了左侧留白。
- **[@HEOJUNFO](https://github.com/HEOJUNFO)**：通过 PR #10 反馈并复现了相邻两行加粗、链接、行内代码或公式保存后粘连的问题，贡献了对应回归测试用例（已于 v1.9.1 修复）。

欢迎通过 Issue 反馈问题与建议，或提交 PR 一起改进 Blue Editor。

## License

MIT © betterblue
