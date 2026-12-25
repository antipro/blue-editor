// 发布工作台：一稿多发复制、金句卡片与 Word / PDF / HTML 导出
// 只通过 initPublishDialog 注入的 getter 访问编辑器，不反向依赖 main.ts

import { bridge, isMac, isTauri } from '../services/bridge';
import { attachOverlayScrollbar } from './overlayScrollbar';
import {
  buildPlatformArticle,
  buildPlatformHtml,
  type PlatformArticle,
  buildPrintHtml,
  buildStandaloneHtml,
  copyRichHtml,
  exportDocxBytes,
  renderQuoteCard,
  type PublishPlatform,
  type PublishThemeKey,
} from '../services/publish';
import type { ArticleImageHighlighter, ArticleImageSnapshot } from '../services/articleImage';
import { SKINS, migrateSkinId, type SkinId } from '../styles/skins';
import { $ } from './dom';
import {
  bindArticleImagePaneEvents,
  clearArticleImage,
  hideArticleImage,
  initArticleImagePane,
  setArticleWidthMode,
  showArticleImage,
  supportsArticleImage,
  syncArticleImageAvailability,
} from './articleImagePane';

export type PublishTab = 'wechat' | 'card' | 'image' | 'export';

export interface PublishDialogDeps {
  isLargeFile?: () => boolean;
  prepare?: () => boolean;
  getSoftLineBreaks?: () => boolean;
  getMarkdown: () => string;
  getActiveTab: () => { id?: string; title: string; path: string | null };
  getSelectionText: () => string;
  getEditorText: () => string;
  getEditorJson: () => Parameters<typeof exportDocxBytes>[0];
  getEditorDom: () => HTMLElement | null;
  isSourceMode: () => boolean;
  getFallbackSkin: () => SkinId | undefined;
  showToast: (msg: string) => void;
  /** 已有代码高亮实例，供长图导出复用 */
  highlighter?: ArticleImageHighlighter | null;
}

let deps: PublishDialogDeps | null = null;

function d(): PublishDialogDeps {
  if (!deps) throw new Error('发布弹窗尚未初始化');
  return deps;
}

export function initPublishDialog(next: PublishDialogDeps): void {
  deps = next;
  const stage = document.querySelector('.pub-preview-stage');
  if (stage instanceof HTMLElement) attachOverlayScrollbar(stage);
  initArticleImagePane({
    showToast: (msg) => d().showToast(msg),
    pickSavePath: pickExportPath,
    getHighlighter: () => next.highlighter ?? null,
  });
}

function renderCardSkinPicker(activeCardSkin: SkinId): void {
  const picker = $('card-skin-picker');
  const hidden = $<HTMLInputElement>('card-skin');
  const safeSkin = migrateSkinId(activeCardSkin);
  hidden.value = safeSkin;
  picker.innerHTML = '';
  for (const s of SKINS) {
    const btn = document.createElement('button');
    btn.type = 'button';
    const on = s.id === safeSkin;
    btn.className = `card-skin-opt${on ? ' active' : ''}`;
    btn.dataset.cardSkin = s.id;
    btn.setAttribute('role', 'radio');
    btn.setAttribute('aria-checked', String(on));
    btn.title = `${s.name} · ${s.desc}`;
    btn.innerHTML = `<span class="card-skin-swatch" style="background:linear-gradient(135deg, ${s.preview.bg} 50%, ${s.preview.accent} 50%)"></span><span>${s.name}</span>`;
    btn.addEventListener('click', () => {
      hidden.value = s.id;
      picker.querySelectorAll<HTMLElement>('.card-skin-opt').forEach((b) => {
        const active = b.dataset.cardSkin === s.id;
        b.classList.toggle('active', active);
        b.setAttribute('aria-checked', String(active));
      });
      refreshCardCanvas();
    });
    picker.appendChild(btn);
  }
}

let currentTab: PublishTab = 'wechat';

function currentPersistedSkin(): string {
  // 优先用已保存的皮肤，避开命令面板悬停预览时的临时皮肤
  const persisted = d().getFallbackSkin?.();
  const live = document.documentElement.dataset.skin;
  return migrateSkinId(persisted || live || 'porcelain');
}

function articleSnapshot(doc: PublishDocument): ArticleImageSnapshot {
  return {
    tabId: doc.tabId ?? '',
    title: doc.title,
    filePath: doc.filePath,
    markdown: doc.markdown,
    softLineBreaks: doc.softLineBreaks !== false,
    skin: currentPersistedSkin(),
  };
}

export function switchPublishTab(name: PublishTab): void {
  const target: PublishTab = name === 'image' && !supportsArticleImage() ? 'export' : name;
  if (currentTab === 'image' && target !== 'image') hideArticleImage();
  currentTab = target;
  document.querySelectorAll('.ptab').forEach((btn) => {
    const active = (btn as HTMLElement).dataset.pub === target;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-selected', String(active));
    if (active) (btn as HTMLElement).scrollIntoView?.({ inline: 'nearest', block: 'nearest' });
  });
  $('pub-pane-wechat').classList.toggle('hidden', target !== 'wechat');
  $('pub-pane-card').classList.toggle('hidden', target !== 'card');
  document.getElementById('pub-pane-image')?.classList.toggle('hidden', target !== 'image');
  $('pub-pane-export').classList.toggle('hidden', target !== 'export');
  if (target === 'wechat') {
    // 长图直达时没构建平台稿，真正切到「多平台复制」再补上
    if (preview && !preview.articleStarted) refreshPublishPreview(preview);
  } else if (target === 'image') {
    if (preview) showArticleImage(articleSnapshot(preview));
    else hideArticleImage();
  }
}

function captureDocument(includeDom = false) {
  const { id, title, path } = d().getActiveTab();
  const markdown = d().getMarkdown();
  // 富文本打印需要保留公式和代码高亮，不能在选择保存位置后再读编辑器。
  const editorDom = includeDom && !d().isSourceMode() ? d().getEditorDom()?.cloneNode(true) as HTMLElement : null;
  return { tabId: id, title, filePath: path, markdown, editorDom, softLineBreaks: d().getSoftLineBreaks?.() };
}

type PublishDocument = ReturnType<typeof captureDocument>;
let preview: (PublishDocument & { article: PlatformArticle | null; articleStarted: boolean }) | null = null;
let previewSequence = 0;
let previewController: AbortController | undefined;

export function invalidatePublish() {
  const dlg = document.getElementById('publish-dialog') as HTMLDialogElement | null;
  const hadPreview = preview !== null;
  previewSequence++;
  previewController?.abort();
  previewController = undefined;
  preview = null;
  clearArticleImage();
  if (!hadPreview && !dlg?.open) return;
  $('pub-preview')?.replaceChildren();
  if (dlg?.open) dlg.close();
}
function blocked() {
  if (!d().isLargeFile?.() && d().prepare?.() === false) return true;
  if (!d().isLargeFile?.()) return false;
  d().showToast('大文件暂不支持整篇导出或发布，请先拆分');
  return true;
}
function exportDocument(includeDom = false): PublishDocument {
  // 命令面板也能直接导出，关闭发布窗口后不能继续用上一次预览。
  const dlg = $<HTMLDialogElement>('publish-dialog');
  if (dlg.open && preview) {
    // 长图直达时没克隆富文本节点，打印 PDF 前再按需补上
    if (includeDom && !preview.editorDom && !d().isSourceMode()) {
      preview.editorDom = d().getEditorDom()?.cloneNode(true) as HTMLElement | null;
    }
    return preview;
  }
  return captureDocument(includeDom);
}

function breakArgs({ softLineBreaks }: PublishDocument): [] | [boolean] {
  return softLineBreaks === undefined ? [] : [softLineBreaks];
}

export function refreshPublishLineBreaks(on: boolean) {
  if (!preview || !$<HTMLDialogElement>('publish-dialog').open) return;
  if (currentTab === 'wechat' || preview.articleStarted) {
    refreshPublishPreview({ ...preview, softLineBreaks: on, editorDom: null });
  } else {
    preview.softLineBreaks = on;
  }
}

// 发布预览和富文本复制使用同一份内联样式。
function platformArticle(result: PlatformArticle) {
  const tpl = document.createElement('template');
  tpl.innerHTML = result.html;
  tpl.content.querySelectorAll<HTMLElement>('h2').forEach((el) => {
    el.style.removeProperty('border-left');
    el.style.removeProperty('padding-left');
  });
  return { ...result, html: tpl.innerHTML };
}

function refreshPublishPreview(doc: PublishDocument): void {
  const sequence = ++previewSequence;
  previewController?.abort();
  previewController = new AbortController();
  const { signal } = previewController;
  const snapshot: NonNullable<typeof preview> = { ...doc, article: null, articleStarted: true };
  preview = snapshot;
  const platformSelect = $<HTMLSelectElement>('pub-platform');
  const themeSelect = $<HTMLSelectElement>('pub-theme');
  const platform = platformSelect.value as PublishPlatform;
  const theme = themeSelect.value as PublishThemeKey;
  const copy = $<HTMLButtonElement>('btn-pub-copy');
  const pane = $('pub-preview');
  const current = () => preview === snapshot && previewSequence === sequence && !signal.aborted
    && platform === platformSelect.value && theme === themeSelect.value;
  function display(result: PlatformArticle) {
    if (!current()) return;
    snapshot.article = platformArticle(result);
    pane.innerHTML = snapshot.article.html;
    copy.disabled = false;
    if (result.diagramFallbackCount) d().showToast(`有 ${result.diagramFallbackCount} 张图没画出来，已保留源码`);
  }
  const result = buildPlatformArticle(snapshot.markdown, platform, theme, signal, ...breakArgs(snapshot));
  if (!(result instanceof Promise)) {
    display(result);
    return;
  }
  pane.textContent = '正在准备图表…';
  copy.disabled = true;
  // 首次刷新早于 showModal，只有异步回调需要检查窗口是否仍打开。
  const active = () => current() && $<HTMLDialogElement>('publish-dialog').open;
  void result.then(article => {
    if (active()) display(article);
  }, () => {
    if (active()) display(buildPlatformHtml(snapshot.markdown, platform, theme, ...breakArgs(snapshot)));
  });
}

function refreshCardCanvas(): void {
  const { truncated } = renderQuoteCard(
    $<HTMLCanvasElement>('card-canvas'),
    $<HTMLTextAreaElement>('card-text').value,
    $<HTMLInputElement>('card-author').value,
    $<HTMLInputElement>('card-skin').value
  );
  let hint = document.getElementById('card-length-hint');
  if (!hint) {
    hint = document.createElement('small');
    hint.id = 'card-length-hint';
    hint.setAttribute('role', 'status');
    $('card-text').after(hint);
  }
  hint.hidden = !truncated;
  hint.textContent = truncated ? '文字较长，卡片已自动精简显示。' : '';
}

export function openPublishDialog(initialTab: PublishTab = 'wechat', seedText?: string): void {
  if (blocked()) return;
  syncArticleImageAvailability();
  const dlg = $<HTMLDialogElement>('publish-dialog');
  const tab: PublishTab = initialTab === 'image' && !supportsArticleImage() ? 'export' : initialTab;
  const imageFastPath = tab === 'image';
  // 长图直达只采集文字快照，不克隆富文本节点，也不提前构建平台稿件
  const doc = captureDocument(!imageFastPath);

  if (imageFastPath) {
    previewSequence++;
    previewController?.abort();
    previewController = undefined;
    preview = { ...doc, article: null, articleStarted: false };
  } else {
    refreshPublishPreview(doc);
    switchPublishTab(tab);
  }

  const cardTextEl = $<HTMLTextAreaElement>('card-text');
  const cardAuthorEl = $<HTMLInputElement>('card-author');
  const selected = seedText || d().getSelectionText();
  const fallback = d().getEditorText().split('\n').find((l) => l.trim().length > 8) || '';
  cardTextEl.value = (selected || fallback).trim();
  cardAuthorEl.value = `《${doc.title.replace(/\.[^.]+$/, '')}》`;
  renderCardSkinPicker(migrateSkinId(document.documentElement.dataset.skin || d().getFallbackSkin()));
  refreshCardCanvas();

  dlg.showModal();
  if (imageFastPath) switchPublishTab('image');
}

async function pickExportPath(name: string, filter: string, extension: string) {
  try {
    const path = await bridge.pickSaveFile(name, filter, [extension]);
    if (path && !path.toLowerCase().endsWith('.' + extension)) {
      d().showToast(`${extension === 'html' ? '网页' : filter}未保存，请检查保存位置后重试`);
      return null;
    }
    return path || (isTauri() ? null : name);
  } catch {
    d().showToast('无法打开保存窗口，请重试');
    return null;
  }
}

export async function handleExportDocx(): Promise<void> {
  if (blocked()) return;
  const tab = exportDocument();
  const defName = tab.title.replace(/\.[^.]+$/, '') + '.docx';
  const picked = await pickExportPath(defName, 'Word 文档', 'docx');
  if (!picked) return;
  try {
    const bytes = await exportDocxBytes(tab.markdown, tab.filePath, ...breakArgs(tab));
    await bridge.writeBinaryFile(picked, bytes);
    d().showToast('Word 文档已保存');
  } catch {
    d().showToast('Word 文档未保存，请检查保存位置后重试');
  }
}

export function showExportProgress(title: string, percent: number, text: string): void {
  const dlg = $<HTMLDialogElement>('progress-dialog');
  $('prog-title').textContent = title;
  $('prog-text').textContent = text;
  const pct = Math.max(0, Math.min(100, Math.round(percent)));
  $('prog-fill').style.width = `${pct}%`;
  $('prog-pct').textContent = `${pct}%`;
  if (!dlg.open) dlg.showModal();
}

export function hideExportProgress(): void {
  const dlg = $<HTMLDialogElement>('progress-dialog');
  if (dlg.open) dlg.close();
}

type PrintAbortReason = 'timeout' | 'superseded';

class PrintAbortedError extends Error {
  constructor(readonly reason: PrintAbortReason) {
    super(reason === 'timeout' ? '图片加载超时，已取消本次打印，请稍后重试' : '打印已取消');
    this.name = 'PrintAbortedError';
  }
}

const PRINT_PREPARE_TIMEOUT_MS = 10_000;
const PRINT_SHEET_FALLBACK_MS = 120_000;
const PRINT_TIMEOUT_MESSAGE = '图片加载超时，已取消本次打印，请稍后重试';
const PRINT_FAILED_MESSAGE = '无法打印，请检查系统打印设置后重试';

let cleanupPrint: (() => void) | null = null;
let cancelPrintRun: ((reason: PrintAbortReason) => void) | null = null;
let printRunSeq = 0;
// 已真正进入系统打印阶段（准备完成、即将或正在调用 window.print）的轮次编号，0 表示当前没有。
let activePrintRunId = 0;

// 系统打印读取整个页面。打印期间只显示快照，编辑器仍可正常切换标签。
async function printSnapshot(tab: PublishDocument): Promise<void> {
  // 新一轮打印开始前先作废上一轮还没收尾的任务：立刻清理旧快照并让旧等待返回，避免旧任务迟到调起系统打印。
  cancelPrintRun?.('superseded');
  const runId = ++printRunSeq;
  let sheet: HTMLElement | null = null;
  let prepareTimer: number | undefined;
  let fallbackTimer: number | undefined;
  let aborted: PrintAbortReason | null = null;
  let rejectCancelled: ((err: PrintAbortedError) => void) | null = null;

  const cleanup = () => {
    window.clearTimeout(prepareTimer);
    prepareTimer = undefined;
    window.clearTimeout(fallbackTimer);
    fallbackTimer = undefined;
    window.removeEventListener('afterprint', onAfterprint);
    sheet?.remove();
    sheet = null;
    document.body.classList.remove('printing-article');
    if (cleanupPrint === cleanup) cleanupPrint = null;
    if (cancelPrintRun === abort) cancelPrintRun = null;
    if (activePrintRunId === runId) activePrintRunId = 0;
  };
  // afterprint 是窗口级事件，分不清属于哪一轮：只有真正在打印的当轮才能清理自己，
  // 上一轮迟到的 afterprint 不能动新一轮的快照、定时器与打印锁。
  const onAfterprint = () => {
    if (activePrintRunId !== runId) return;
    cleanup();
  };
  const abort = (reason: PrintAbortReason) => {
    if (aborted) return;
    aborted = reason;
    cleanup();
    const reject = rejectCancelled;
    rejectCancelled = null;
    reject?.(new PrintAbortedError(reason));
  };
  cancelPrintRun = abort;
  const cancelled = new Promise<never>((_, reject) => { rejectCancelled = reject; });
  void cancelled.catch(() => {});

  try {
    // 整个准备阶段共用一个 10 秒超时：构建打印稿、插入快照到所有图片解码完成，任何一步卡住都能及时收尾。
    prepareTimer = window.setTimeout(() => abort('timeout'), PRINT_PREPARE_TIMEOUT_MS);
    const html = await Promise.race([
      buildPrintHtml(tab.title, tab.markdown, tab.filePath, tab.editorDom, ...breakArgs(tab)),
      cancelled,
    ]);
    if (aborted || runId !== printRunSeq) return;
    const page = new DOMParser().parseFromString(html, 'text/html');
    const next = document.createElement('section');
    next.id = 'publish-print';
    const style = document.createElement('style');
    style.media = 'print';
    style.textContent = page.head.querySelector('style')?.textContent ?? '';
    next.append(style, ...page.body.childNodes);
    cleanupPrint?.();
    sheet = next;
    document.body.append(next);
    document.body.classList.add('printing-article');
    cleanupPrint = cleanup;

    await Promise.race([
      Promise.all([...next.querySelectorAll('img')].map(img => Promise.resolve(img.decode?.()).catch(() => {}))),
      cancelled,
    ]);
    if (aborted || runId !== printRunSeq || !next.isConnected) return;
    // 准备完成，系统打印窗口可能停留任意长时间，不再受准备超时约束。
    window.clearTimeout(prepareTimer);
    prepareTimer = undefined;
    rejectCancelled = null;
    // 图片解码完成、真正调起系统打印前才登记 afterprint 与 120 秒兜底清理：
    // 准备阶段（尤其是图片解码等待期间）不监听 afterprint，上一轮迟到的事件清不掉本轮的 10 秒准备超时。
    activePrintRunId = runId;
    window.addEventListener('afterprint', onAfterprint, { once: true });
    // 部分系统打印窗口取消后不会发出结束事件。
    fallbackTimer = window.setTimeout(() => {
      if (activePrintRunId === runId) cleanup();
    }, PRINT_SHEET_FALLBACK_MS);
    // 浏览器同步返回 void，macOS 原生打印可能返回 Promise；异步拒绝也要捕获并清理快照。
    await window.print();
  } catch (err) {
    if (cleanupPrint === cleanup) cleanup();
    if (aborted === 'superseded') return;
    throw err;
  } finally {
    if (cleanupPrint !== cleanup) {
      // 未进入或已退出快照显示阶段：释放本轮定时器与取消入口，避免残留。
      window.clearTimeout(prepareTimer);
      prepareTimer = undefined;
      rejectCancelled = null;
      if (cancelPrintRun === abort) cancelPrintRun = null;
    }
  }
}

let printPreparing = false;
let printPrepareRun = 0;
let lastPrintTriggeredAt = Number.NEGATIVE_INFINITY;
const PRINT_REENTRY_WINDOW_MS = 400;

/**
 * 全局打印入口：Ctrl/⌘+P 与 macOS 原生「文件 → 打印…」共用，直接调起系统打印窗口。
 * 复用 printSnapshot 的排版快照（所见即所得 / 源码 / 分屏都按同一份正文重新构建），
 * 避免源码模式打出空白页或图表没有按印刷配色重绘。
 */
export async function printCurrentDocument(): Promise<void> {
  if (printPreparing || Date.now() - lastPrintTriggeredAt < PRINT_REENTRY_WINDOW_MS) return;
  if (blocked()) return;
  const run = ++printPrepareRun;
  printPreparing = true;
  lastPrintTriggeredAt = Date.now();
  try {
    const tab = exportDocument(true);
    if (!tab.markdown.trim() && !tab.editorDom?.textContent?.trim()) {
      d().showToast('当前文档为空，暂无可打印内容');
      return;
    }
    await printSnapshot(tab);
  } catch (err) {
    if (err instanceof PrintAbortedError) {
      if (err.reason === 'timeout') d().showToast(PRINT_TIMEOUT_MESSAGE);
    } else {
      d().showToast(PRINT_FAILED_MESSAGE);
    }
  } finally {
    // 只释放本轮持有的锁，避免被新一轮打印接管后误释放。
    if (printPrepareRun === run) printPreparing = false;
  }
}

export async function handleExportPdf(): Promise<void> {
  if (blocked()) return;
  const tab = exportDocument(true);
  const pubDlg = $<HTMLDialogElement>('publish-dialog');
  if (pubDlg.open) pubDlg.close();

  // macOS 无 Windows 专属的离屏 WebView2 打印能力，改走系统打印面板另存 PDF
  if (isMac() || !isTauri()) {
    if (isMac()) d().showToast('请在打印窗口左下角选择「PDF → 存储为 PDF」（建议取消页眉页脚）');
    try {
      await printSnapshot(tab);
    } catch (err) {
      const timeout = err instanceof PrintAbortedError && err.reason === 'timeout';
      d().showToast(timeout ? PRINT_TIMEOUT_MESSAGE : PRINT_FAILED_MESSAGE);
    }
    return;
  }

  const defName = tab.title.replace(/\.[^.]+$/, '') + '.pdf';
  // 先选保存路径，再开进度框：取消时不闪进度条，保存框也不遮挡进度框
  const picked = await pickExportPath(defName, 'PDF 文档', 'pdf');
  if (!picked) return;

  showExportProgress('正在导出 PDF', 12, '正在整理正文、代码高亮与公式…');
  let unlisten: (() => void) | null = null;
  try {
    unlisten = await bridge.onExportProgress((p) => {
      showExportProgress('正在导出 PDF', p.percent, p.text);
    });
    await new Promise((r) => setTimeout(r, 40));
    const html = await buildPrintHtml(tab.title, tab.markdown, tab.filePath, tab.editorDom, ...breakArgs(tab));
    await bridge.exportPdf(html, picked);
    showExportProgress('正在导出 PDF', 100, 'PDF 导出完成');
    await new Promise((r) => setTimeout(r, 260));
    const name = picked.replace(/\\/g, '/').split('/').pop() || defName;
    d().showToast(`无页眉页脚 PDF 已保存：${name}`);
  } catch {
    d().showToast('PDF 文件未保存，请检查保存位置后重试');
  } finally {
    hideExportProgress();
    unlisten?.();
  }
}

export async function handleExportHtml(): Promise<void> {
  if (blocked()) return;
  const tab = exportDocument();
  const defName = tab.title.replace(/\.[^.]+$/, '') + '.html';
  const picked = await pickExportPath(defName, 'HTML 网页', 'html');
  if (!picked) return;
  try {
    const html = await buildStandaloneHtml(tab.title, tab.markdown, tab.filePath, ...breakArgs(tab));
    await bridge.writeBinaryFile(picked, new TextEncoder().encode(html));
    d().showToast('单文件 HTML 导出完成');
  } catch {
    d().showToast('网页未保存，请检查保存位置后重试');
  }
}

/** 绑定发布弹窗内全部交互（main 的 bindEvents 调用一次） */
export function bindPublishDialogEvents(): void {
  syncArticleImageAvailability();
  bindArticleImagePaneEvents();
  document.querySelectorAll<HTMLElement>('.ptab').forEach((btn) => {
    btn.addEventListener('click', () => switchPublishTab(btn.dataset.pub as PublishTab));
  });
  document.querySelectorAll<HTMLElement>('[data-pub-width]').forEach((btn) => {
    btn.addEventListener('click', () => {
      setArticleWidthMode(btn.dataset.pubWidth === 'mobile' ? 'mobile' : 'desktop');
    });
  });
  const dialog = $<HTMLDialogElement>('publish-dialog');
  dialog.addEventListener('close', () => {
    if (dialog.open) return;
    previewSequence++;
    previewController?.abort();
    previewController = undefined;
    preview = null;
    clearArticleImage();
    currentTab = 'wechat';
  });
  const sameTab = () => {
    if (!preview) return false;
    const active = d().getActiveTab();
    return preview.tabId != null ? preview.tabId === active.id
      : active.id == null && preview.filePath === active.path && preview.title === active.title;
  };
  // main.ts 在排版后触发平台 change。切换标签后不能让排版按钮改到另一篇。
  $('btn-cn-fix')?.addEventListener('click', (event) => {
    if (sameTab()) return;
    event.stopImmediatePropagation();
    d().showToast('当前文档已切换，请重新打开发布窗口后再整理排版');
  }, true);
  $('pub-platform').addEventListener('change', () => {
    if (preview) refreshPublishPreview(sameTab() ? captureDocument(true) : preview);
  });
  $('pub-theme').addEventListener('change', () => {
    if (preview) refreshPublishPreview(preview);
  });
  $('btn-pub-copy').addEventListener('click', async () => {
    if (!preview?.article) return;
    const res = preview.article;
    const ok = await copyRichHtml(res.html, res.plain);
    if (!ok) {
      d().showToast('复制失败，请重试');
      return;
    }
    const extra = res.refCount ? `（含 ${res.refCount} 个文末外链脚注）` : '';
    d().showToast(`已复制，可直接到目标平台粘贴${extra}`);
  });

  // 金句卡片实时绘制与导出
  ['card-text', 'card-author', 'card-skin'].forEach((id) => {
    $(id).addEventListener('input', refreshCardCanvas);
    $(id).addEventListener('change', refreshCardCanvas);
  });
  $('btn-card-copy').addEventListener('click', async () => {
    const canvas = $<HTMLCanvasElement>('card-canvas');
    const blob = await new Promise<Blob | null>((res) => canvas.toBlob(res, 'image/png'));
    if (!blob) return;
    try {
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
      d().showToast('高清金句卡片已复制到剪贴板！');
    } catch {
      d().showToast('当前环境不支持剪贴板写图，请点「保存 PNG」');
    }
  });
  $('btn-card-save').addEventListener('click', async () => {
    if (!preview) return;
    const defName = `${preview.title.replace(/\.[^.]+$/, '')}-金句卡片.png`;
    const canvas = $<HTMLCanvasElement>('card-canvas');
    const blob = await new Promise<Blob | null>((res) => canvas.toBlob(res, 'image/png'));
    if (!blob) return;
    const picked = await pickExportPath(defName, 'PNG 图片', 'png');
    if (!picked) return;
    await bridge.writeBinaryFile(picked || defName, new Uint8Array(await blob.arrayBuffer()));
    d().showToast('高清金句卡片 PNG 已保存');
  });

  $('btn-export-docx').addEventListener('click', () => void handleExportDocx());
  $('btn-export-html').addEventListener('click', () => void handleExportHtml());
  $('btn-export-pdf').addEventListener('click', () => void handleExportPdf());
}
