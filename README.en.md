<p align="center">
  <img src="src-tauri/icons/app-icon.svg" width="64" alt="Blue Editor">
</p>

<h1 align="center">Blue Editor</h1>

<p align="center">
  A fast, local Markdown editor for WYSIWYG writing and publishing<br>
  Tauri 2 + Rust + ProseMirror · 3.37 MiB Windows Installer · Windows &amp; macOS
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

**New in v1.15.0** · [Review and annotate AI drafts](docs/USER_GUIDE.md#ai-稿件审阅与批注) · [Multi-page 3:4 cards](docs/USER_GUIDE.md#多页-34-图文卡片)

![Blue Editor v1.9.9 demo: the main editor in Porcelain, large Mermaid diagram preview, switching between six themes, Midnight split view, a Pine Ink quote card, and the WeChat 375 px phone preview](docs/screenshots/demo.gif)

## Features

Blue Editor reads and writes local Markdown files. You can work offline without an account. Using the system webview keeps the Windows installer at 3.37 MiB.

### Review and annotate AI drafts

Click the lock in the top bar to review a draft in read-only mode. Select a passage and add a comment. From **批注** next to the outline, copy all feedback in one click and paste it into your external agent. Each request includes the original passage and its section heading, with the file name or workspace-relative path at the top. Once the agent edits the same file, choose **查看本轮差异** to step through word-level changes. Mark the draft as reviewed to compare the next round against this version.

Review works locally without an AI model. Blue Editor stores comments separately on your device and leaves them out of the Markdown file, published text, and exports.

### Multi-page 3:4 cards

Open **发布 / 导出 → 金句卡 → 多页图文** to turn the whole article into a set of 900 × 1200 PNGs. Pick one of six themes with distinct vector patterns, add a cover and byline, and let the text flow across pages. You can also start a new page at each `##` heading or `---` divider. Each PNG matches its preview pixel for pixel. Copy one page or export the numbered set to a new subfolder. Repeat exports get a unique folder name so earlier sets stay intact.

### Two writing modes

In a music player, you browse playlists and organize your library in one view. When you just want to listen, you switch to a view of the record spinning on a turntable. The song keeps playing. Blue Editor borrows that idea: the tools you need to sort through your notes can step aside once you get writing.

**The everyday workspace** is your playlist view. A compact toolbar keeps common actions handy. A single row at the top of the sidebar gives you access to a nested file tree, workspace search, and a collapsible outline. Look up a note as you write, or jump between sections as you rework a long draft.

Open writing preferences in the bottom right to adjust line spacing, choose a text width (Compact 680 px, Medium 780 px, or Wide 1080 px, or a custom width from 560 to 1600 px, or fill the full width), use A- / A+ to scale body text from 11 to 32 px, and toggle focus and typewriter modes independently. The font-size slider in Settings covers 12 to 28 px in 0.5 px steps. Press `Ctrl+\` to view the document and Markdown source side by side. Both panes scroll together. Drag the divider to give the left pane 28–72% of the space, or double-click to return to a 50/50 split.

Press `F11` to enter **immersive mode**, the editor’s version of the turntable view. The sidebar folds away and the page glides to the center. The line you’re typing stays at the same height on screen, so you can keep writing. Switching either way preserves your text width and split ratio and leaves focus mode alone.

On wide screens, choose Morning Mist (晨雾) or Writing Desk (书案) for the margins. As you scroll, only the text moves. The scrollbar hides automatically when you stop. Wide tables and very long lines of code scroll sideways inside their own area, so the page layout stays intact. Dark themes add a soft, steady glow beneath the top bar.

### Look back without losing your place

- **Document outline**: Press `Ctrl+J` (`Cmd+J` on macOS) in any mode, or click **大纲目录** at the top left in immersive mode. Click a heading to jump to it. Notes without headings show the opening words of each paragraph instead. Use `↑` and `↓` to select, `Enter` to jump, or `Esc` to close. When you open a single `.md` file, the sidebar temporarily switches to the outline, and you can open the containing folder or close the current folder in one click.

### Six built-in light and dark themes

The light themes are Porcelain (青瓷), Cinnabar (笺纸), and Gazette (刊物). The dark themes range from cool to warm: Midnight (深靛) uses deep blues, Basalt (玄石) a neutral matte charcoal, and Pine Ink (松烟) a warm tea-brown ink with amber accents inspired by pine resin. Hover over the palette in the bottom bar to preview a theme, or follow the system appearance.

### From draft to publication

- **Local history**: Blue Editor saves drafts automatically, keeps up to 100 snapshots, and watches for changes made by other apps. Compare edits line by line before restoring a version.
- **WYSIWYG editing**: Type `/` to insert a block or select text to add a link. Preview equations live with KaTeX and read code with syntax highlighting. Fix Chinese punctuation and spacing in one click, then undo the entire pass with `Ctrl+Z`.
- **Native Mermaid diagrams**: Write a `` ```mermaid `` code block directly in your document to draw 9 common diagram types, including flowcharts, sequence diagrams, state diagrams, class diagrams, ER diagrams, Gantt charts, mind maps, Git graphs, and pie charts. You can also insert ready-made examples from the `/` menu or the `Ctrl+K` command palette. Diagrams load on demand, so documents without diagrams stay light and open instantly, and their colors follow all six themes as well as the system light/dark mode. Wide diagrams scale to fit by default, and you can zoom in and drag to pan. Open any diagram in a separate dialog for a large preview, or export a single diagram as SVG or PNG with the current theme's background; whole documents can also be exported to images, PDF, single-file HTML, Word, and EPUB 3. EPUB books include diagrams as PNG images for offline reading.
- **Publish across platforms**: Check the layout in a 375 px mobile preview, then copy formatted text for WeChat Official Accounts, Zhihu, or Juejin in one click. The WeChat format turns external links into footnotes. Turn a selection into a 2× PNG quote card for Xiaohongshu or WeChat Moments.
- **External changes and image uploads**: Open files and the folder tree refresh automatically when you make changes in another app. Optional uploads through a local PicGo or PicList client are off by default and apply to newly pasted or dropped images.
- **Export**: Save as an HD long image (PNG, with desktop and mobile layouts), Word (`.docx`), EPUB 3 (`.epub`), single-file HTML, or PDF without headers or footers. No Office or Pandoc required. EPUB books work offline. Long documents split into chapters automatically, with both EPUB 3 and NCX tables of contents for newer and older readers. Plain Markdown badges are laid out in a centered row that stays aligned in the editor, publish preview, and print. For very long articles, long-image export automatically steps down the scale between 1× and 2×.

## Design Philosophy and Boundaries

### Why we moved from Electron to Tauri 2

The earliest v0.5.x releases were built with Electron and Vditor. The installer came in at over 110 MB, even moderately long documents felt sluggish to open, and maintaining a full bundled rendering engine over the long run was costly. So we started over with Tauri 2, the system WebView (Windows reuses system WebView2 and macOS reuses WKWebView, shared across the OS rather than bundling another 100+ MB Chromium per app), and ProseMirror. That brought the installer down to about 3.4 MB and made opening files and writing feel much more responsive. Relying on the system WebView does mean a few rendering differences from one system to another, but for a lightweight, free, open-source local writing tool, it is the most practical trade-off.

### How it differs from Typora

Typora is a classic, mature paid editor, polished over many years with a strong ecosystem around it. Blue Editor is not meant to replace it. It leans instead toward being ready out of the box for everyday writing and publishing: it is free and open source under the MIT license, easy on the eyes, and ships with six built-in light and dark themes, one-click Chinese typography cleanup, math formulas, nine Mermaid diagram types, and a local version history. When a draft is done, you can copy it straight to WeChat Official Accounts, Zhihu, or Juejin in one click, or export it as an HD long image, Word, PDF, single-file HTML, an offline EPUB 3 book (no Pandoc required), or a quote card, without hunting for themes, installing plugins, or fighting with formatting.

### Who it is for

People who write articles, technical notes, work summaries, and long-form posts every day, and who want a good-looking tool with the essentials built in, fully local, no sign-up required, ready to open so they can simply write in peace.

### What it is not meant for

Blue Editor is a WYSIWYG editor built for everyday writing, and it is not meant to stretch far beyond that. It is not the right tool for opening huge Markdown or log files tens of megabytes, hundreds of megabytes, or even several gigabytes in size. The app does include tiered safeguards for large files so it will not simply freeze, but for reading and searching text that large, VS Code, Sublime Text, or a dedicated large-file viewer will serve you better. And to keep the interface clean and the installer small, we do not currently plan to build in AI chat or autocompletion, cloud sync accounts, a Word-style permanent toolbar, or a universal importer that converts complex Word, PDF, or HTML documents into Markdown. That kind of format conversion and layout cleanup is better left to an external AI agent working with tools like MarkItDown or Pandoc; once the resulting `.md` file is written back into the folder, Blue Editor picks it up through automatic external file refresh and takes over writing and publishing. Each tool does what it does best.

## Screenshots

<table>
  <tr>
    <td colspan="2" align="center"><img src="docs/screenshots/hero-editor.png" alt="Porcelain · centered badges, tip callout, Mermaid flowchart, and table"><br><sub>Porcelain · centered badges, tip callout, Mermaid flowchart, and table</sub></td>
  </tr>
  <tr>
    <td colspan="2" align="center"><img src="docs/screenshots/themes-gallery.png" alt="Six themes · Porcelain / Cinnabar / Gazette / Midnight / Basalt / Pine Ink (warm tea-brown ink with pine-resin amber accents) and the redesigned three-tab Settings dialog"><br><sub>Six themes · Porcelain / Cinnabar / Gazette / Midnight / Basalt / Pine Ink (warm tea-brown ink with pine-resin amber accents) and the redesigned three-tab Settings dialog</sub></td>
  </tr>
  <tr>
    <td width="50%" align="center"><img src="docs/screenshots/dark-split.png" alt="Midnight · live side-by-side split view with a code block and Mermaid flowchart"><br><sub>Midnight · live side-by-side split view with a code block and Mermaid flowchart</sub></td>
    <td width="50%" align="center"><img src="docs/screenshots/publish-workbench.png" alt="Multi-platform publishing · 375px phone-frame live preview and export"><br><sub>Multi-platform publishing · 375px phone-frame live preview and export</sub></td>
  </tr>
  <tr>
    <td colspan="2" align="center"><img src="docs/screenshots/diagram-viewer.png" alt="Mermaid diagram preview · enlarge a flowchart in a dedicated dialog, zoom, and export as SVG or PNG"><br><sub>Mermaid diagram preview · enlarge a flowchart in a dedicated dialog, zoom, and export as SVG or PNG</sub></td>
  </tr>
  <tr>
    <td width="50%" align="center"><img src="docs/screenshots/quote-card.png" alt="Pine Ink · warm-ink quote card with six theme styles, ready for 2× HD export"><br><sub>Pine Ink · warm-ink quote card with six theme styles, ready for 2× HD export</sub></td>
    <td width="50%" align="center"><img src="docs/screenshots/help-guide.png" alt="F1 · nine-card interactive feature guide, including heading-level changes"><br><sub><code>F1</code> · nine-card interactive feature guide, including heading-level changes</sub></td>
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

Download v1.15.0 from [GitHub Releases](https://github.com/betterblueblue/blue-editor/releases/tag/v1.15.0):

| Platform | Installer |
| --- | --- |
| Windows x64 | NSIS installer (3.37 MiB) · portable `.exe` (6.47 MiB) |
| macOS | Apple Silicon `.dmg` (5.49 MiB) · Intel `.dmg` (5.65 MiB) |

> macOS builds are ad-hoc signed and not yet Apple notarized. If Gatekeeper blocks the first launch, try opening the app once and then click **Open Anyway** in **System Settings → Privacy & Security** (or run `xattr -cr "/Applications/Blue Editor.app"` in Terminal). In-app updates do not require re-signing.

> Windows 11 and up-to-date Windows 10 include WebView2 Runtime; on stripped-down Windows builds without it, the installer will prompt to install it once.

> New to Blue Editor? Try the [interactive online guide](https://betterblueblue.github.io/blue-editor/guide/) or read the [Chinese user guide and FAQ](docs/USER_GUIDE.md) (简体中文).

## Keyboard Shortcuts

| Shortcut | Action |
| --- | --- |
| `F11` | Toggle immersive mode independently of focus mode |
| `Ctrl+J` / `Cmd+J` | Open the document outline |
| `Ctrl+B` / `Cmd+B` | Toggle the sidebar outside the rich text editor; toggle bold inside it |
| `Ctrl+Shift+B` / `Cmd+Shift+B` | Toggle blockquote |
| `Ctrl+Shift+7` / `Ctrl+Shift+8` / `Ctrl+Shift+9` | Toggle ordered list / bullet list / task list (use `Cmd` on macOS) |
| `Ctrl+Alt+0` / `Cmd+Alt+0` | Turn the current heading or paragraph into body text |
| `Ctrl+Shift+S` / `Cmd+Shift+S` | Toggle strikethrough inside the rich-text editor; outside the editor or in source mode it is Save As |
| `/` | Open the block menu |
| `Ctrl+Alt+1–6` / `Cmd+Alt+1–6` | Set heading level 1–6; press `Backspace` at the start of a heading to step it back down to body text |
| `Ctrl+P` / `Cmd+P` | Print the current document with the page layout and print colors (works in source mode too) |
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
| `Ctrl+scroll` | Zoom document text from 11 to 32 px (`Ctrl+0` resets to the default 15.5 px; the Settings font-size slider covers 12 to 28 px) |
| `Ctrl+N` / `Ctrl+W` | New / close tab |

> Text width options live in Writing Preferences in the bottom bar and in Settings: Compact 680 px, Medium 780 px, Wide 1080 px, a custom width from 560 to 1600 px in 20 px steps, or full width.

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

See [RELEASE_UPDATER.md](docs/RELEASE_UPDATER.md) for release signing and updater configuration. GitHub Actions supports manual artifact builds and automatically publishes Windows / macOS installers when a `v*` tag is pushed.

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

## Contributors

- **[@Ahaxzh](https://github.com/Ahaxzh)**: contributed through PR #18 — inline centered layout for plain Markdown badges, fit-to-width zoom and drag-to-pan for Mermaid diagrams, and a fix for the stray outline when a document opens with a centered HTML block; through PR #22 — bringing badged rows and centered blocks to multi-platform copy, split preview, HTML and long-image export, automatic downscaling for very long image exports, and draggable floating scroll indicators; through PR #23 — expanding the macOS native menu bar with common File, Edit, View, and Help actions; and through PR #26 — adding a brief highlight on the target heading after outline jumps.
- **[@canvascat](https://github.com/canvascat)**: contributed through PR #24 — unified task-list checkbox and syntax-highlighting styles across split preview, multi-platform publishing, single-file HTML export, and source printing by reusing the existing highlighter with no new dependencies. PR #27 vertically centered the native macOS traffic lights and adjusted the left padding in the title bar.
- **[@HEOJUNFO](https://github.com/HEOJUNFO)**: reported and reproduced the adjacent-line formatted span spacing bug via PR #10 and contributed regression test cases (fixed in v1.9.1).

Issues and pull requests are always welcome.

## License

MIT © betterblue
