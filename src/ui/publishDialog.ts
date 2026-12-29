// 发布工作台：一稿多发复制、金句卡片与 Word / EPUB / PDF / HTML 导出
// 只通过 initPublishDialog 注入的 getter 访问编辑器，不反向依赖 main.ts

import { bridge, isMac, isTauri } from '../services/bridge';
import { attachOverlayScrollbar } from './overlayScrollbar';
import {
  buildPlatformArticle,
  buildPlatformHtml,
  type PlatformArticle,
  buildPrintHtmlWithReport,
  buildStandaloneHtmlWithReport,
  copyRichHtml,
  countExternalImages,
  exportDocxBytes,
  renderQuoteCard,
  type PublishPlatform,
  type PublishThemeKey,
  type WordExportStats,
} from '../services/publish';
import type { ArticleImageHighlighter, ArticleImageSnapshot } from '../services/articleImage';
import {
  freezeLocalAssetSnapshot,
  getPendingImageUploads,
  subscribeImageUploadPending,
  type LocalAssetSnapshot,
} from './imageUpload';
import { SKINS, migrateSkinId, type SkinId } from '../styles/skins';
import { $ } from './dom';
import { destroyMultiCardPane, initMultiCardPane, mountMultiCardPane, updateMultiCardSource } from './multiCardPane';
import { sourcePlainText } from './tabSafety';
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
  /** 当前编辑器的文档加载代数，用于冻结本次导出可复用的本地副本 */
  getLoadGen?: () => number;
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
  initMultiCardPane({
    showToast: (msg) => d().showToast(msg),
    pickExportDir: async () => {
      if (!isTauri()) {
        d().showToast('批量导出请用桌面版，浏览器里可以点「保存当前页」逐张下载');
        return null;
      }
      try {
        return await bridge.pickFolder();
      } catch {
        d().showToast('无法打开文件夹选择窗口，请重试');
        return null;
      }
    },
    listDir: dir => bridge.listDir(dir),
    createDir: (dir, name) => bridge.createDir(dir, name),
    writeBinaryFile: (path, bytes) => bridge.writeBinaryFile(path, bytes),
    copyPngBlob: (blob) => navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]),
    pickSavePath: pickExportPath,
  });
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
      // 多页导出期间分页控件已锁定，外部风格选择器也要避免重排中断写入。
      if (cardSource && $('multi-card-mount').querySelector('.mc-tools select:disabled')) {
        d().showToast('请等当前操作完成后再切换卡片风格');
        return;
      }
      hidden.value = s.id;
      picker.querySelectorAll<HTMLElement>('.card-skin-opt').forEach((b) => {
        const active = b.dataset.cardSkin === s.id;
        b.classList.toggle('active', active);
        b.setAttribute('aria-checked', String(active));
      });
      refreshCardSkin();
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

type LocalCopyChoice = 'local' | 'remote';
// 只在本次打开发布弹窗期间有效，不写入任何全局设置；有本地副本候选时默认保持未选择，等用户当次明确选择
let documentLocalCopyChoice: LocalCopyChoice | null = null;
let aimgLocalCopyChoice: LocalCopyChoice | null = null;
let uploadPendingSubscribed = false;
let documentExporting = false;

function resetLocalCopyChoices(): void {
  documentLocalCopyChoice = null;
  aimgLocalCopyChoice = null;
  syncLocalCopyRadios();
  refreshExportChoiceStatus(null, 0);
}

function syncLocalCopyRadios(): void {
  document.querySelectorAll<HTMLInputElement>('input[name="docx-local-copy"]').forEach((input) => {
    input.checked = documentLocalCopyChoice !== null && input.value === documentLocalCopyChoice;
  });
  document.querySelectorAll<HTMLInputElement>('input[name="aimg-local-copy"]').forEach((input) => {
    input.checked = aimgLocalCopyChoice !== null && input.value === aimgLocalCopyChoice;
  });
}

function hasLocalCopyCandidates(doc: { localAssets?: LocalAssetSnapshot }): boolean {
  return (doc.localAssets?.urls.length ?? 0) > 0;
}

function refreshExportChoiceStatus(choice: LocalCopyChoice | null, count: number): void {
  const text = count > 0 && choice !== null
    ? (choice === 'local' ? '本次使用本地原图' : '本次仅用外链')
    : '';
  for (const id of ['docx-export-choice-status', 'epub-export-choice-status']) {
    const el = document.getElementById(id);
    if (el) {
      el.textContent = text;
      el.classList.toggle('hidden', !text);
    }
  }
}

function refreshExportLocalCopyUi(doc: { localAssets?: LocalAssetSnapshot }): void {
  const count = doc.localAssets?.urls.length ?? 0;
  document.getElementById('docx-local-copy-choice')?.classList.toggle('hidden', count === 0);
  document.getElementById('aimg-local-copy-choice')?.classList.toggle('hidden', count === 0);
  const label = count > 0 ? `本次会话刚上传的 ${count} 张图片：使用上传前的本地图片` : '';
  const docxLabel = document.getElementById('docx-local-copy-label');
  const aimgLabel = document.getElementById('aimg-local-copy-label');
  if (docxLabel) docxLabel.textContent = label;
  if (aimgLabel) aimgLabel.textContent = label;
  // 有本地副本候选但用户还没选择：Word 与 EPUB 暂不可提交，并明确提示先选择图片方式
  const needChoice = count > 0 && documentLocalCopyChoice === null;
  for (const id of ['btn-export-docx', 'btn-export-epub']) {
    const btn = document.getElementById(id) as HTMLButtonElement | null;
    if (btn) btn.disabled = documentExporting || needChoice;
  }
  const hint = document.getElementById('docx-local-copy-hint');
  if (hint) {
    hint.textContent = needChoice ? '请先选择此次导出要使用的图片方式' : '';
    hint.classList.toggle('hidden', !needChoice);
  }
  refreshExportChoiceStatus(documentLocalCopyChoice, count);
  syncLocalCopyRadios();
}

function refreshUploadBusyTip(): void {
  const tip = document.getElementById('pub-upload-busy-tip');
  if (!tip) return;
  const pending = preview ? getPendingImageUploads(preview.tabId || undefined) : 0;
  tip.classList.toggle('hidden', pending === 0);
}

function refreshRemoteImageHint(remoteCount: number): void {
  const hint = document.getElementById('pub-remote-img-hint');
  if (!hint) return;
  if (remoteCount > 0) {
    hint.textContent = `正文里有 ${remoteCount} 张外链图片，复制到平台后请核对草稿是否正常显示。`;
    hint.classList.remove('hidden');
  } else {
    hint.textContent = '';
    hint.classList.add('hidden');
  }
}

function articleSnapshot(doc: PublishDocument): ArticleImageSnapshot {
  const snapshot: ArticleImageSnapshot = {
    tabId: doc.tabId ?? '',
    title: doc.title,
    filePath: doc.filePath,
    markdown: doc.markdown,
    softLineBreaks: doc.softLineBreaks !== false,
    skin: currentPersistedSkin(),
  };
  if (aimgLocalCopyChoice === 'local' && doc.localAssets && doc.localAssets.urls.length > 0) {
    snapshot.localAssets = doc.localAssets;
  }
  return snapshot;
}

/** 长图有本地副本候选但用户还没选择图片方式：不生成预览，明确提示先选择 */
function showArticleImageChoicePrompt(): void {
  hideArticleImage();
  const status = document.getElementById('aimg-status');
  if (!status) return;
  status.className = 'aimg-status is-warn';
  status.replaceChildren();
  const span = document.createElement('span');
  span.className = 'aimg-status-text';
  span.textContent = '请先选择此次长图要使用的图片方式，选定后会自动生成预览。';
  status.appendChild(span);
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
    // 长图、文档导出和多页卡片直达时，切到「多平台复制」再基于同一份快照构建平台稿。
    if (preview && !preview.articleStarted) refreshPublishPreview(preview);
  } else if (target === 'card' && cardMode === 'multi') {
    syncMultiCard();
  } else if (target === 'image') {
    if (preview) {
      if (hasLocalCopyCandidates(preview) && aimgLocalCopyChoice === null) showArticleImageChoicePrompt();
      else showArticleImage(articleSnapshot(preview));
    } else hideArticleImage();
  }
}

function cloneEditorDom(): HTMLElement | null {
  const dom = d().isSourceMode() ? null : d().getEditorDom();
  // 在惰性文档里保留打印内容，避免活动文档为克隆的破图重发请求。
  return dom ? document.createElement('template').content.ownerDocument.importNode(dom, true) as HTMLElement : null;
}

function captureDocument(includeDom = false) {
  const { id, title, path } = d().getActiveTab();
  const markdown = d().getMarkdown();
  // 富文本打印需要保留公式和代码高亮，不能在选择保存位置后再读编辑器。
  const editorDom = includeDom ? cloneEditorDom() : null;
  // 随当前导出正文冻结一份只读候选记录：之后继续改稿不会影响本次导出
  const localAssets = freezeLocalAssetSnapshot({
    tabId: id ?? '',
    docPath: path,
    loadGen: d().getLoadGen ? d().getLoadGen() : -1,
    markdown,
  });
  return { tabId: id, title, filePath: path, markdown, editorDom, softLineBreaks: d().getSoftLineBreaks?.(), localAssets };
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
  resetLocalCopyChoices();
  clearArticleImage();
  clearMultiCard();
  refreshRemoteImageHint(0);
  refreshUploadBusyTip();
  if (!hadPreview && !dlg?.open) return;
  $('pub-preview')?.replaceChildren();
  if (dlg?.open) dlg.close();
}
function blocked(prepare = true) {
  if (prepare && !d().isLargeFile?.() && d().prepare?.() === false) return true;
  if (!d().isLargeFile?.()) return false;
  d().showToast('大文件暂不支持整篇导出或发布，请先拆分');
  return true;
}
function exportDocument(includeDom = true): PublishDocument {
  // 弹窗打开时始终沿用打开时冻结的同一份快照，绝不回头读取实时编辑区补取 DOM 或正文
  const dlg = $<HTMLDialogElement>('publish-dialog');
  if (dlg.open && preview) return preview;
  // 命令面板或快捷键直出：在当次操作开始时一次性冻结正文与渲染 DOM
  return captureDocument(includeDom);
}

function breakArgs({ softLineBreaks }: PublishDocument): [] | [boolean] {
  return softLineBreaks === undefined ? [] : [softLineBreaks];
}

export function refreshPublishLineBreaks(on: boolean) {
  if (!preview || !$<HTMLDialogElement>('publish-dialog').open) return;
  if (currentTab === 'wechat' || preview.articleStarted) {
    // 保留打开时冻结的克隆 DOM，打印/PDF 仍基于同一份快照
    refreshPublishPreview({ ...preview, softLineBreaks: on });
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
  refreshExportLocalCopyUi(snapshot);
  refreshUploadBusyTip();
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
    refreshRemoteImageHint(result.remoteImgCount ?? 0);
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

type CardMode = 'single' | 'multi';
let cardMode: CardMode = 'single';
type CardDocument = Pick<PublishDocument, 'tabId' | 'title' | 'filePath' | 'markdown'>;
let cardSource: (CardDocument & { skin: string; docKey?: string }) | null = null;
let cardTabObserver: MutationObserver | undefined;

function setCardMode(mode: CardMode): void {
  cardMode = mode;
  $('pub-pane-card').classList.toggle('is-multi', mode === 'multi');
  $('multi-card-mount').classList.toggle('hidden', mode !== 'multi');
  document.querySelectorAll<HTMLButtonElement>('[data-card-mode]').forEach(btn => {
    const active = btn.dataset.cardMode === mode;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-pressed', String(active));
  });
  if (mode === 'multi') syncMultiCard();
}

function clearMultiCard(): void {
  cardTabObserver?.disconnect();
  cardTabObserver = undefined;
  cardSource = null;
  destroyMultiCardPane();
  if (cardMode !== 'single') setCardMode('single');
}

function syncMultiCard(snapshot?: PublishDocument): void {
  if (!preview || (cardMode !== 'multi' && !cardSource)) return;
  // 只在换文档或明确刷新时重取正文，其他发布页签仍沿用打开时的快照。
  let doc: CardDocument = snapshot ?? cardSource ?? preview;
  const active = d().getActiveTab();
  const changed = doc.tabId !== active.id || (active.id == null && (doc.filePath !== active.path || doc.title !== active.title));
  if (changed) {
    try {
      if (blocked()) return clearMultiCard();
      doc = { tabId: active.id, title: active.title, filePath: active.path, markdown: d().getMarkdown() };
    } catch {
      clearMultiCard();
      d().showToast('暂时无法读取当前文档，请重新打开多页图文');
      return;
    }
  }
  const skin = $<HTMLInputElement>('card-skin').value;
  const docKey = doc.filePath || doc.tabId;
  // 重复切换模式时保留页码、署名和正在进行的导出。
  if (cardSource && cardSource.tabId === doc.tabId && cardSource.filePath === doc.filePath
    && cardSource.docKey === docKey
    && cardSource.title === doc.title && cardSource.markdown === doc.markdown && cardSource.skin === skin) return;
  if (!cardSource) {
    mountMultiCardPane($('multi-card-mount'));
    const bar = document.getElementById('tabbar');
    if (bar) {
      cardTabObserver = new MutationObserver(() => syncMultiCard());
      cardTabObserver.observe(bar, { attributeFilter: ['data-active-id'] });
    }
  }
  cardSource = { tabId: doc.tabId, title: doc.title, filePath: doc.filePath, markdown: doc.markdown, skin, docKey };
  updateMultiCardSource(cardSource);
}

function refreshCardSkin(): void {
  refreshCardCanvas();
  syncMultiCard();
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

export function openPublishDialog(initialTab: PublishTab = 'wechat', seedText?: string, mode: CardMode = 'single'): void {
  if (blocked()) return;
  openPublishDialogWithSnapshot(initialTab, captureDocument(true), seedText, mode);
}

function openPublishDialogWithSnapshot(initialTab: PublishTab, doc: PublishDocument, seedText?: string, mode: CardMode = 'single'): void {
  clearMultiCard();
  syncArticleImageAvailability();
  const dlg = $<HTMLDialogElement>('publish-dialog');
  const tab = initialTab === 'image' && !supportsArticleImage() ? 'export' : initialTab;
  const fastPath = tab === 'image' || tab === 'export' || (tab === 'card' && mode === 'multi');
  // 每次打开都回到未选择状态：有本地副本候选时保持未选择，必须由用户当次明确选择图片方式
  resetLocalCopyChoices();
  refreshExportLocalCopyUi(doc);

  if (fastPath) {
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
  const fallback = selected ? '' : (d().isSourceMode() ? sourcePlainText(doc.markdown) : d().getEditorText())
    .split('\n').find((l) => l.trim().length > 8) || '';
  cardTextEl.value = (selected || fallback).trim();
  cardAuthorEl.value = `《${doc.title.replace(/\.[^.]+$/, '')}》`;
  renderCardSkinPicker(migrateSkinId(document.documentElement.dataset.skin || d().getFallbackSkin()));
  refreshCardCanvas();

  dlg.showModal();
  refreshUploadBusyTip();
  if (fastPath) switchPublishTab(tab);
  if (tab === 'card' && mode === 'multi') setCardMode(mode);
}

/** 仅当用户明确点击「整理排版」时才重新采集当前文档；其它页签切换一律沿用打开时的冻结快照 */
export function recapturePublishSnapshot(): void {
  const dlg = $<HTMLDialogElement>('publish-dialog');
  if (!dlg.open || !preview) return;
  const doc = captureDocument(true);
  syncMultiCard(doc);
  // 换新快照时先清零所有当次同意（哪怕候选数没变），避免把旧稿的同意套给新稿
  resetLocalCopyChoices();
  refreshExportLocalCopyUi(doc);
  if (currentTab === 'wechat' || preview.articleStarted) {
    refreshPublishPreview(doc);
  } else {
    preview = { ...preview, ...doc, article: null };
    if (currentTab === 'image') {
      if (hasLocalCopyCandidates(doc) && aimgLocalCopyChoice === null) showArticleImageChoicePrompt();
      else showArticleImage(articleSnapshot(preview));
    }
  }
}

function defaultExportBase(title: string): string {
  const trimmed = title.trim().replace(/^.*[\\/]/, '').replace(/[:*?"<>|]/g, '_').replace(/\.(md|markdown|mdown|txt)$/i, '').trim();
  return trimmed || '未命名';
}

function epubErrorMessage(error: unknown): string {
  const msg = error instanceof Error ? error.message : '';
  if (msg.includes('当前文档为空')) return '当前文档为空，暂无可导出的内容';
  if (msg.includes('过大') || msg.includes('内容过多')) return '电子书过大，请压缩图片或分篇导出';
  return '导出 EPUB 失败，请重试';
}

function epubSuccessMessage(stats: {
  reusedLocalCount: number;
  missingImageCount: number;
  diagramFallbackCount: number;
  mathFallbackCount: number;
}, saved: boolean): string {
  let message = saved ? 'EPUB 电子书已保存' : 'EPUB 电子书已开始下载';
  message += `，复用了 ${stats.reusedLocalCount} 张本地副本，${stats.missingImageCount} 张图片未能嵌入`;
  if (stats.diagramFallbackCount > 0) message += `，${stats.diagramFallbackCount} 张图表保留源码`;
  if (stats.mathFallbackCount > 0) message += `，${stats.mathFallbackCount} 个公式保留原文`;
  return message;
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

/** 命令面板直达文档导出：先冻结一次同一时点的稿件与候选，再决定直达还是打开导出页选择图片方式 */
function prepareDocumentExport(): PublishDocument | null {
  const dlg = $<HTMLDialogElement>('publish-dialog');
  if (dlg.open) return preview;
  let probe: PublishDocument;
  try {
    probe = captureDocument(false);
  } catch (error) {
    // committedMarkdown 在准备失败时已提示用户，直接停止本次命令。
    if (error instanceof Error && error.message === '请先完成当前编辑') return null;
    throw error;
  }
  if (hasLocalCopyCandidates(probe)) {
    openPublishDialogWithSnapshot('export', { ...probe, editorDom: cloneEditorDom() });
    const options = document.getElementById('docx-local-copy-options');
    options?.focus();
    d().showToast('请先选择此次导出要使用的图片方式');
    return null;
  }
  return probe;
}

async function handleDocumentExport(format: 'docx' | 'epub'): Promise<void> {
  if (documentExporting) return;
  const dlg = $<HTMLDialogElement>('publish-dialog');
  const dialogOpen = dlg.open;
  // 直达命令采集正文时由 committedMarkdown 准备编辑器，沿用弹窗快照时才需单独准备。
  if (blocked(dialogOpen)) return;
  const doc = prepareDocumentExport();
  if (!doc) return;
  const hasCandidates = hasLocalCopyCandidates(doc);
  const choice = dialogOpen ? documentLocalCopyChoice : null;
  if (hasCandidates && choice === null) {
    d().showToast('请先选择此次导出要使用的图片方式');
    return;
  }
  // 第一次 await 之前逐字段冻结本次任务：之后弹窗关闭、切换文稿、改选择或迟到上传都不影响已启动的任务
  const task = {
    title: doc.title,
    markdown: doc.markdown,
    filePath: doc.filePath,
    softLineBreaks: doc.softLineBreaks,
    choice: hasCandidates ? choice : null,
    localAssets: hasCandidates && choice === 'local' ? doc.localAssets : undefined,
  } as const;
  documentExporting = true;
  refreshExportLocalCopyUi(doc);
  try {
    const isEpub = format === 'epub';
    const defName = `${defaultExportBase(task.title)}.${format}`;
    const picked = await pickExportPath(defName, isEpub ? 'EPUB 电子书' : 'Word 文档', format);
    if (!picked) return;
    if (isEpub) {
      const { exportEpubBytes } = await import('../services/epub');
      const { bytes, stats } = await exportEpubBytes({
        title: task.title,
        markdown: task.markdown,
        filePath: task.filePath,
        softLineBreaks: task.softLineBreaks === true,
      }, task.localAssets ? { localAssets: task.localAssets } : undefined);
      await bridge.writeBinaryFile(picked, bytes);
      d().showToast(epubSuccessMessage(stats, isTauri()));
    } else {
      const stats: WordExportStats = { reusedLocalCount: 0, missingImageCount: 0 };
      const bytes = await exportDocxBytes(task.markdown, task.filePath, task.softLineBreaks, {
        ...(task.localAssets ? { localAssets: task.localAssets } : {}),
        stats,
      });
      await bridge.writeBinaryFile(picked, bytes);
      let message = 'Word 文档已保存';
      if (stats.reusedLocalCount > 0 && stats.missingImageCount > 0) {
        message = `Word 文档已保存：复用 ${stats.reusedLocalCount} 张本地副本，${stats.missingImageCount} 张图片未能嵌入`;
      } else if (stats.reusedLocalCount > 0) {
        message = `Word 文档已保存：复用了 ${stats.reusedLocalCount} 张本地副本`;
      } else if (stats.missingImageCount > 0) {
        message = `Word 文档已保存，但有 ${stats.missingImageCount} 张图片未能嵌入`;
      }
      d().showToast(message);
    }
  } catch (error) {
    d().showToast(format === 'epub' ? epubErrorMessage(error) : 'Word 文档未保存，请检查保存位置后重试');
  } finally {
    documentExporting = false;
    // 按当前最新弹窗状态重新同步按钮，绝不把旧选择恢复到新打开的弹窗里
    refreshExportLocalCopyUi(preview ?? {});
  }
}

export async function handleExportDocx(): Promise<void> {
  await handleDocumentExport('docx');
}

export async function handleExportEpub(): Promise<void> {
  await handleDocumentExport('epub');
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
interface PrintSnapshotNotice {
  /** 打印前提示的开头，例如 macOS 另存 PDF 的操作指引 */
  lead?: string;
  /** 需要一并展示的其它提示，例如外链图片数量 */
  extra?: string[];
}

function missingLocalImagesNote(count: number): string {
  return `有 ${count} 张本地图片未能嵌入（文件不存在或超过 10 MB）`;
}

function externalImagesNote(count: number): string {
  return `有 ${count} 张外链图片需要联网才能显示`;
}

function joinExportNotes(base: string, separator: string, notes: string[]): string {
  return notes.length ? `${base}${separator}${notes.join('；')}` : base;
}

/** rAF 在绘制前执行，等到第二帧再打印，给浏览器留出一次绘制提示的机会。 */
function waitForNextPaintFrame(): Promise<void> {
  // 假定时器不会自行推进，缺少 rAF 时也直接放行。
  if (Object.prototype.hasOwnProperty.call(window.setTimeout, 'clock') || typeof requestAnimationFrame !== 'function') {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      resolve();
    };
    const requestFrame = (callback: FrameRequestCallback) => {
      if (settled) return;
      try { requestAnimationFrame(callback); } catch { finish(); }
    };
    // 后台窗口可能暂停绘制，两帧共用一次超时。
    const timer = window.setTimeout(finish, 160);
    requestFrame(() => requestFrame(finish));
  });
}

async function printSnapshot(tab: PublishDocument, notice?: PrintSnapshotNotice): Promise<void> {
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
    const printResult = await Promise.race([
      buildPrintHtmlWithReport(tab.title, tab.markdown, tab.filePath, tab.editorDom, ...breakArgs(tab)),
      cancelled,
    ]);
    if (aborted || runId !== printRunSeq) return;
    const { html, missingLocalImages } = printResult;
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
    // 调起系统打印前，把未能内嵌的本地图片张数与其它提示合并告知用户
    let toastShown = Boolean(notice?.lead || (notice?.extra && notice.extra.length > 0));
    if (missingLocalImages > 0) {
      const parts = [notice?.lead, missingLocalImagesNote(missingLocalImages), ...(notice?.extra ?? [])]
        .filter((part): part is string => Boolean(part));
      if (parts.length) {
        d().showToast(parts.join('；'));
        toastShown = true;
      }
    }
    if (toastShown) {
      // 提示缺图、外链或 macOS 操作指引后，等到第二帧再调起系统打印。
      await Promise.race([waitForNextPaintFrame(), cancelled]);
      if (aborted || runId !== printRunSeq || !next.isConnected) return;
    }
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
  // 外链图片仍需联网渲染，只提前告知数量，不把它们误算成缺图
  const remoteCount = countExternalImages(tab.markdown, tab.softLineBreaks);
  const remoteNote = remoteCount > 0 ? externalImagesNote(remoteCount) : '';
  const pubDlg = $<HTMLDialogElement>('publish-dialog');
  if (pubDlg.open) pubDlg.close();

  // macOS 无 Windows 专属的离屏 WebView2 打印能力，改走系统打印面板另存 PDF
  if (isMac() || !isTauri()) {
    const macTip = '请在打印窗口左下角选择「PDF → 存储为 PDF」（建议取消页眉页脚）';
    const preNote = [isMac() ? macTip : '', remoteNote].filter(Boolean).join('；');
    if (preNote) d().showToast(preNote);
    try {
      await printSnapshot(tab, {
        lead: isMac() ? macTip : undefined,
        extra: remoteNote ? [remoteNote] : [],
      });
    } catch (err) {
      const timeout = err instanceof PrintAbortedError && err.reason === 'timeout';
      d().showToast(timeout ? PRINT_TIMEOUT_MESSAGE : PRINT_FAILED_MESSAGE);
    }
    return;
  }
  if (remoteNote) d().showToast(remoteNote);

  const defName = tab.title.replace(/\.[^.]+$/, '') + '.pdf';
  // 先选保存路径，再开进度框：取消时不闪进度条，保存框也不遮挡进度框
  const picked = await pickExportPath(defName, 'PDF 文档', 'pdf');
  if (!picked) return;

  showExportProgress('正在导出 PDF', 12, '正在整理正文、代码高亮与公式…');
  let unlisten: (() => void) | null = null;
  let savedMessage = '';
  try {
    unlisten = await bridge.onExportProgress((p) => {
      showExportProgress('正在导出 PDF', p.percent, p.text);
    });
    await new Promise((r) => setTimeout(r, 40));
    const { html, missingLocalImages } = await buildPrintHtmlWithReport(tab.title, tab.markdown, tab.filePath, tab.editorDom, ...breakArgs(tab));
    await bridge.exportPdf(html, picked);
    showExportProgress('正在导出 PDF', 100, 'PDF 导出完成');
    await new Promise((r) => setTimeout(r, 260));
    const name = picked.replace(/\\/g, '/').split('/').pop() || defName;
    const notes: string[] = [];
    if (missingLocalImages > 0) notes.push(missingLocalImagesNote(missingLocalImages));
    if (remoteCount > 0) notes.push(remoteNote);
    savedMessage = joinExportNotes(`无页眉页脚 PDF 已保存：${name}`, '；', notes);
  } catch {
    d().showToast('PDF 文件未保存，请检查保存位置后重试');
  } finally {
    hideExportProgress();
    unlisten?.();
  }
  // 进度框关闭后再提示最终结果，避免被进度条或保存框挡住
  if (savedMessage) d().showToast(savedMessage);
}

export async function handleExportHtml(): Promise<void> {
  if (blocked()) return;
  const tab = exportDocument();
  const defName = tab.title.replace(/\.[^.]+$/, '') + '.html';
  const picked = await pickExportPath(defName, 'HTML 网页', 'html');
  if (!picked) return;
  try {
    const { html, missingLocalImages } = await buildStandaloneHtmlWithReport(tab.title, tab.markdown, tab.filePath, ...breakArgs(tab));
    await bridge.writeBinaryFile(picked, new TextEncoder().encode(html));
    const remoteCount = countExternalImages(tab.markdown, tab.softLineBreaks);
    const notes: string[] = [];
    if (missingLocalImages > 0) notes.push(missingLocalImagesNote(missingLocalImages));
    if (remoteCount > 0) notes.push(externalImagesNote(remoteCount));
    d().showToast(joinExportNotes('单文件 HTML 导出完成', '：', notes));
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
    resetLocalCopyChoices();
    clearArticleImage();
    clearMultiCard();
    refreshRemoteImageHint(0);
    refreshUploadBusyTip();
    currentTab = 'wechat';
  });
  if (!uploadPendingSubscribed) {
    uploadPendingSubscribed = true;
    subscribeImageUploadPending(() => refreshUploadBusyTip());
  }
  document.querySelectorAll<HTMLInputElement>('input[name="docx-local-copy"]').forEach((input) => {
    input.addEventListener('change', () => {
      const dlg = $<HTMLDialogElement>('publish-dialog');
      if (!dlg.open || !input.checked || !preview || !hasLocalCopyCandidates(preview)) return;
      documentLocalCopyChoice = input.value === 'remote' ? 'remote' : input.value === 'local' ? 'local' : null;
      refreshExportLocalCopyUi(preview);
    });
  });
  document.querySelectorAll<HTMLInputElement>('input[name="aimg-local-copy"]').forEach((input) => {
    input.addEventListener('change', () => {
      if (!input.checked) return;
      aimgLocalCopyChoice = input.value === 'remote' ? 'remote' : 'local';
      syncLocalCopyRadios();
      // 选定图片方式后立即按所选方式，基于同一份冻结快照生成预览
      if (preview && currentTab === 'image') showArticleImage(articleSnapshot(preview));
    });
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
    // 切换平台沿用打开时冻结的同一份快照，不重新读取实时编辑区；只有明确点击「整理排版」才会重新采集
    if (preview) refreshPublishPreview(preview);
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
    const remoteNote = (res.remoteImgCount ?? 0) > 0 ? `；含 ${res.remoteImgCount} 张外链图片，请核对平台草稿显示` : '';
    d().showToast(`已复制，可直接到目标平台粘贴${extra}${remoteNote}`);
  });

  // 金句卡片实时绘制与导出
  document.querySelectorAll<HTMLButtonElement>('[data-card-mode]').forEach(btn => {
    btn.addEventListener('click', () => setCardMode(btn.dataset.cardMode === 'multi' ? 'multi' : 'single'));
  });
  ['card-text', 'card-author', 'card-skin'].forEach((id) => {
    const refresh = id === 'card-skin' ? refreshCardSkin : refreshCardCanvas;
    $(id).addEventListener('input', refresh);
    $(id).addEventListener('change', refresh);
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
  $('btn-export-epub').addEventListener('click', () => void handleExportEpub());
  $('btn-export-html').addEventListener('click', () => void handleExportHtml());
  $('btn-export-pdf').addEventListener('click', () => void handleExportPdf());
}
