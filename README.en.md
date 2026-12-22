<p align="center">
  <img src="src-tauri/icons/app-icon.svg" width="64" alt="Blue Editor">
</p>

<h1 align="center">Blue Editor</h1>

<p align="center">
  A fast, local Markdown editor for WYSIWYG writing and publishing<br>
  Tauri 2 + Rust + ProseMirror · ~3.4 MB Installer · Windows &amp; macOS
</p>

<p align="center">
  <a href="https://betterblueblue.github.io/blue-editor/"><img src="https://img.shields.io/badge/Website-Live%20Demo-2f5bd6?style=flat-square" alt="Website and Live Demo"></a>
  <a href="https://github.com/betterblueblue/blue-editor/releases/latest"><img src="https://img.shields.io/github/v/release/betterblueblue/blue-editor?style=flat-square&label=Latest%20Release&color=2f5bd6" alt="Latest Release"></a>
  <img src="https://img.shields.io/badge/platform-Windows%20%7C%20macOS-2f5bd6?style=flat-square" alt="Windows and macOS">
  <img src="https://img.shields.io/github/license/betterblueblue/blue-editor?style=flat-square&color=2f5bd6" alt="MIT License">
</p>

<div align="center">

[简体中文](README.md) · English

</div>

<p align="center">
  <a href="https://betterblueblue.github.io/blue-editor/">Website &amp; Live Demo</a> ·
  <a href="#features">Features</a> ·
  <a href="#design-philosophy-and-boundaries">Philosophy</a> ·
  <a href="#screenshots">Screenshots</a> ·
  <a href="#download-and-installation">Install</a> ·
  <a href="#keyboard-shortcuts">Shortcuts</a> ·
  <a href="#development-and-build">Development</a> ·
  <a href="CHANGELOG.md">Changelog</a>
</p>

![Blue Editor v1.3.0 demo: the Open-Book page layout, switching between six redrawn themes, typography overlays, and WYSIWYG writing](docs/screenshots/demo.gif)

## Features

Blue Editor reads and writes local Markdown files. You can work offline without an account. Using the system webview keeps the native desktop installer around 3.4 MB.

### Two writing modes

In a music player, you browse playlists and organize your library in one view. When you just want to listen, you switch to a view of the record spinning on a turntable. The song keeps playing. Blue Editor borrows that idea: the tools you need to sort through your notes can step aside once you get writing.

**The everyday workspace** is your playlist view. A compact toolbar keeps common actions handy. A single row at the top of the sidebar gives you access to a nested file tree, workspace search, and a collapsible outline. Look up a note as you write, or jump between sections as you rework a long draft.

Open writing preferences in the bottom right to adjust line spacing, choose a text width (Compact, Medium, or Wide), and toggle focus and typewriter modes independently. Press `Ctrl+\` to view the document and Markdown source side by side. Both panes scroll together. Drag the divider to give the left pane 28–72% of the space, or double-click to return to a 50/50 split.

Press `F11` to enter **immersive mode**, the editor’s version of the turntable view. The sidebar folds away and the page glides to the center. The line you’re typing stays at the same height on screen, so you can keep writing. Switching either way preserves your text width and split ratio and leaves focus mode alone.

On wide screens, choose Morning Mist (晨雾) or Writing Desk (书案) for the margins. As you scroll, only the text moves. The scrollbar hides automatically when you stop. Wide tables and very long lines of code scroll sideways inside their own area, so the page layout stays intact. Dark themes add a soft, steady glow beneath the top bar.

### Look back without losing your place

- **Document outline**: Press `Ctrl+J` (`Cmd+J` on macOS) in any mode, or click **大纲目录** at the top left in immersive mode. Click a heading to jump to it. Notes without headings show the opening words of each paragraph instead. Use `↑` and `↓` to select, `Enter` to jump, or `Esc` to close.

### Six themes inspired by the Chinese study

The light themes are Porcelain (青瓷), Cinnabar (笺纸), and Gazette (刊物). The dark themes range from cool to warm: Midnight (深靛) uses deep blues, Basalt (玄石) a neutral matte charcoal, and Pine Ink (松烟) a warm tea-brown ink with amber accents inspired by pine resin. Hover over the palette in the bottom bar to preview a theme, or follow the system appearance.

### From draft to publication

- **Local history**: Blue Editor saves drafts automatically, keeps up to 100 snapshots, and watches for changes made by other apps. Compare edits line by line before restoring a version.
- **WYSIWYG editing**: Type `/` to insert a block or select text to add a link. Preview equations live with KaTeX and read code with syntax highlighting. Fix Chinese punctuation and spacing in one click, then undo the entire pass with `Ctrl+Z`.
- **Native Mermaid diagrams**: Write a `` ```mermaid `` code block directly in your document to draw 9 common diagram types, including flowcharts, sequence diagrams, state diagrams, class diagrams, ER diagrams, Gantt charts, mind maps, Git graphs, and pie charts. You can also insert ready-made examples from the `/` menu or the `Ctrl+K` command palette. Diagrams load on demand, so documents without diagrams stay light and open instantly, and their colors follow all six themes as well as the system light/dark mode. Diagrams can be exported to images, PDF, single-file HTML, and Word.
- **Publish across platforms**: Check the layout in a 375 px mobile preview, then copy formatted text for WeChat Official Accounts, Zhihu, or Juejin in one click. The WeChat format turns external links into footnotes. Turn a selection into a 2× PNG quote card for Xiaohongshu or WeChat Moments.
- **Export**: Save as an HD long image (PNG, with desktop and mobile layouts), Word (`.docx`), single-file HTML, or PDF without headers or footers. No Office or Pandoc required.

## Design Philosophy and Boundaries

### Why we moved from Electron to Tauri 2

The earliest v0.5.x releases were built with Electron and Vditor. The installer came in at over 110 MB, even moderately long documents felt sluggish to open, and maintaining a full bundled rendering engine over the long run was costly. So we started over with Tauri 2, the system WebView (Windows reuses system WebView2 and macOS reuses WKWebView, shared across the OS rather than bundling another 100+ MB Chromium per app), and ProseMirror. That brought the installer down to about 3.4 MB and made opening files and writing feel much more responsive. Relying on the system WebView does mean a few rendering differences from one system to another, but for a lightweight, free, open-source local writing tool, it is the most practical trade-off.

### How it differs from Typora

Typora is a classic, mature paid editor, polished over many years with a strong ecosystem around it. Blue Editor is not meant to replace it. It leans instead toward being ready out of the box for everyday writing and publishing: it is free and open source under the MIT license, easy on the eyes, and ships with six Chinese study-inspired themes, one-click Chinese typography cleanup, math formulas, nine Mermaid diagram types, and a local version history. When a draft is done, you can copy it straight to WeChat Official Accounts, Zhihu, or Juejin in one click, or export it as an HD long image, Word, PDF, single-file HTML, or a quote card, without hunting for themes, installing plugins, or fighting with formatting.

### Who it is for

People who write articles, technical notes, work summaries, and long-form posts every day, and who want a good-looking tool with the essentials built in, fully local, no sign-up required, ready to open so they can simply write in peace.

### What it is not meant for

Blue Editor is a WYSIWYG editor built for everyday writing, and it is not meant to stretch far beyond that. It is not the right tool for opening huge Markdown or log files tens of megabytes, hundreds of megabytes, or even several gigabytes in size. The app does include tiered safeguards for large files so it will not simply freeze, but for reading and searching text that large, VS Code, Sublime Text, or a dedicated large-file viewer will serve you better. And to keep the interface clean and the installer small, we do not currently plan to build in AI chat or autocompletion, cloud sync accounts, or a Word-style permanent toolbar.

## Screenshots

<table>
  <tr>
    <td colspan="2" align="center"><img src="docs/screenshots/hero-editor.png" alt="Porcelain · Open-Book page with an article header and a frameless single-layer titlebar"><br><sub>Porcelain · Open-Book page with an article header and a frameless single-layer titlebar</sub></td>
  </tr>
  <tr>
    <td colspan="2" align="center"><img src="docs/screenshots/themes-gallery.png" alt="Six redesigned themes · Porcelain / Cinnabar / Gazette / Midnight / Basalt / Pine Ink with capsule switches in Settings"><br><sub>Six redesigned themes · Porcelain / Cinnabar / Gazette / Midnight / Basalt / Pine Ink with capsule switches in Settings</sub></td>
  </tr>
  <tr>
    <td width="50%" align="center"><img src="docs/screenshots/dark-split.png" alt="Midnight · live side-by-side split view"><br><sub>Midnight · live side-by-side split view</sub></td>
    <td width="50%" align="center"><img src="docs/screenshots/publish-workbench.png" alt="Multi-platform publishing · 375px phone-frame live preview and export"><br><sub>Multi-platform publishing · 375px phone-frame live preview and export</sub></td>
  </tr>
  <tr>
    <td width="50%" align="center"><img src="docs/screenshots/quote-card.png" alt="Pine Ink · 2× resolution quote cards in six styles"><br><sub>Pine Ink · 2× resolution quote cards in six styles</sub></td>
    <td width="50%" align="center"><img src="docs/screenshots/help-guide.png" alt="F1 interactive feature guide"><br><sub><code>F1</code> · interactive feature guide</sub></td>
  </tr>
</table>

## Download and Installation

You can also visit the [product website](https://betterblueblue.github.io/blue-editor/) to try the editor in your browser, switch between all six themes, and get the recommended installer for your OS.

### One-line install with a package manager (recommended)

**macOS (Homebrew)**

```bash
brew tap betterblueblue/tap
brew install --cask blue-editor
```

**Windows (Scoop)**

```powershell
scoop bucket add betterblueblue https://github.com/betterblueblue/scoop-bucket
scoop install betterblueblue/blue-editor
```

### Download manually

Get the latest build from [GitHub Releases](https://github.com/betterblueblue/blue-editor/releases/latest):

| Platform | Installer |
| --- | --- |
| Windows x64 | NSIS installer · portable `.exe` |
| macOS | Apple Silicon `.dmg` · Intel `.dmg` |

> macOS builds are ad-hoc signed and not yet Apple notarized. If Gatekeeper blocks the first launch, try opening the app once and then click **Open Anyway** in **System Settings → Privacy & Security** (or run `xattr -cr "/Applications/Blue Editor.app"` in Terminal). In-app updates do not require re-signing.

> Windows 11 and up-to-date Windows 10 include WebView2 Runtime; on stripped-down Windows builds without it, the installer will prompt to install it once.

## Keyboard Shortcuts

| Shortcut | Action |
| --- | --- |
| `F11` | Toggle immersive mode independently of focus mode |
| `Ctrl+J` / `Cmd+J` | Open the document outline |
| `Ctrl+B` | Toggle the sidebar outside the rich text editor; toggle bold inside it |
| `/` | Open the block menu |
| `Ctrl+K` / `Ctrl+Shift+P` | Open the command palette |
| `Ctrl+,` | Open Settings to import a CSS theme or edit custom styles |
| `Ctrl+Alt+Shift+0` | Clear custom themes and styles |
| `F1` | Open the feature and shortcut guide |
| `Ctrl+Shift+C` | Open the publishing / export workspace |
| `Ctrl+Shift+T` | Apply Chinese typography fixes (undo with `Ctrl+Z`) |
| `Ctrl+/` | Toggle WYSIWYG ↔ Markdown source |
| `Ctrl+\` | Toggle the side-by-side split view |
| `Ctrl+Shift+F` | Search the entire workspace |
| `Ctrl+Shift+D` | Toggle light / dark mode |
| `Ctrl+scroll` | Zoom document text (`Ctrl+0` resets to default) |
| `Ctrl+N` / `Ctrl+W` | New / close tab |

Press `F1` in the app for the full shortcut list and interactive demos.

<a id="development-and-build"></a>
<details>
<summary><b>Local development, builds, and cloud CI</b></summary>

Requirements: Node.js 22+, a Rust toolchain, Windows 10/11 (WebView2 included), or macOS 11+. `src-tauri/rust-toolchain.toml` uses the generic `stable` channel for cross-platform CI compatibility.

```powershell
npm install
npm run dev                 # Frontend-only preview
npx.cmd tauri dev           # Desktop development
npm test                    # Frontend regression tests
npm run build               # Type check + production build
Set-Location src-tauri; cargo test
npx.cmd tauri build         # Windows NSIS / portable build
npm run tauri:build:macos   # macOS dmg + app (run on macOS)
npm run tauri:release       # Signed release build
```

See [RELEASE_UPDATER.md](RELEASE_UPDATER.md) for release signing and updater configuration. GitHub Actions supports manual artifact builds and automatically publishes Windows / macOS installers when a `v*` tag is pushed.

</details>
<details>
<summary><b>v1.0 vs v0.5.6: architecture upgrade and performance comparison</b></summary>

Migrated from `Electron + Vditor` to `Tauri 2 + ProseMirror`: the installer shrank from about 111 MB to ~3.4 MB, a 175 KB document now loads in 283–435 ms instead of about 5000 ms, and per-key latency is about 4 ms.

![Performance and size comparison](docs/benchmark-compare.svg)

![Architecture and core experience upgrade](docs/capability-upgrade.svg)

The older version included heavier features such as ECharts and Pandoc-based academic import/export. The current version keeps startup light and fast while natively supporting math equations and 9 common Mermaid diagram types.

</details>
<details>
<summary><b>Security design and local data directory</b></summary>

- Least privilege and strict CSP: only the necessary Tauri capabilities are enabled, `object-src` and `frame-src` are disabled, and external links open in the system browser.
- Download safety: only `https://` and official GitHub domains are allowed, filenames are validated against path traversal, and downloads are written to `.part` before an atomic save.
- Fully local: no account, cloud sync, or telemetry. Settings, drafts, and version snapshots live in `%APPDATA%\blue.editor.v1\` (or `~/Library/Application Support/blue.editor.v1/` on macOS).

</details>

## License

MIT © betterblue
