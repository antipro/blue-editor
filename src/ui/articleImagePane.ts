// 整篇文档导出图片（长图）面板：桌面版 / 手机版切换、真实 PNG 预览、复制与保存
// 只通过 initArticleImagePane 注入的回调提示与选路径，不反向依赖 main.ts

import {
  ARTICLE_IMAGE_WIDTHS,
  buildArticleImage,
  type ArticleImageHighlighter,
  type ArticleImageMode,
  type ArticleImageSnapshot,
} from '../services/articleImage';
import { bridge } from '../services/bridge';
import { attachOverlayScrollbar } from './overlayScrollbar';

export interface ArticleImagePaneDeps {
  showToast: (msg: string) => void;
  pickSavePath: (name: string, filter: string, extension: string) => Promise<string | null>;
  getHighlighter: () => ArticleImageHighlighter | null;
}

let deps: ArticleImagePaneDeps | null = null;

function d(): ArticleImagePaneDeps {
  if (!deps) throw new Error('长图导出面板尚未初始化');
  return deps;
}

export function initArticleImagePane(next: ArticleImagePaneDeps): void {
  deps = next;
  const stage = byId('aimg-stage');
  if (stage) attachOverlayScrollbar(stage);
}

function byId<T extends HTMLElement = HTMLElement>(id: string): T | null {
  return document.getElementById(id) as T | null;
}

type PaneState = 'idle' | 'rendering' | 'ready' | 'error';
type StatusKind = 'hidden' | 'loading' | 'warn' | 'error';

let widthMode: ArticleImageMode = 'desktop';
let snapshot: ArticleImageSnapshot | null = null;
let paneActive = false;
let state: PaneState = 'idle';
let renderSeq = 0;
let jobCounter = 0;
let activeJobId: string | null = null;
let activeController: AbortController | null = null;
let activeDecodeCancel: (() => void) | null = null;
let objectUrl: string | null = null;
let resultBlob: Blob | null = null;
let resultBytes: Uint8Array | null = null;
let resultJobId: string | null = null;
let resultMode: ArticleImageMode = 'desktop';
let resultTitle = '';
let resultWarnings: string[] = [];
let copying = false;
let saving = false;

// ---------- 可用性：仅桌面端显示「导出图片」页签 ----------

export function supportsArticleImage(): boolean {
  return typeof bridge.supportsArticleImage === 'function' && bridge.supportsArticleImage() === true;
}

export function syncArticleImageAvailability(): void {
  const supported = supportsArticleImage();
  const tab = document.querySelector<HTMLElement>('.ptab[data-pub="image"]');
  if (tab) tab.hidden = !supported;
  const tip = byId('pub-export-tip');
  if (tip) tip.classList.toggle('hidden', supported);
  updateCopyVisibility();
}

// ---------- 桌面版 / 手机版共享宽度状态 ----------

export function getArticleWidthMode(): ArticleImageMode {
  return widthMode;
}

// 两组宽度按钮各管各的高亮，只共享同一份当前宽度
function applyWidthModeUi(): void {
  document.querySelectorAll<HTMLElement>('[data-pub-width]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.pubWidth === widthMode);
  });
  document.querySelectorAll<HTMLElement>('[data-aimg-width]').forEach((btn) => {
    const on = btn.dataset.aimgWidth === widthMode;
    btn.classList.toggle('active', on);
    btn.setAttribute('aria-pressed', String(on));
  });
  byId('pub-preview')?.classList.toggle('is-mobile', widthMode === 'mobile');
  byId('aimg-paper')?.classList.toggle('is-mobile', widthMode === 'mobile');
}

export function setArticleWidthMode(mode: ArticleImageMode): void {
  const next: ArticleImageMode = mode === 'mobile' ? 'mobile' : 'desktop';
  const changed = next !== widthMode;
  widthMode = next;
  applyWidthModeUi();
  if (changed && paneActive) void startRender();
}

// ---------- 面板显示 / 隐藏 / 清空 ----------

export function showArticleImage(next: ArticleImageSnapshot): void {
  snapshot = { ...next };
  paneActive = true;
  applyWidthModeUi();
  void startRender();
}

export function hideArticleImage(): void {
  clearArticleImage();
}

export function clearArticleImage(): void {
  paneActive = false;
  snapshot = null;
  stopActiveJob();
  releaseObjectUrl();
  clearResult();
  state = 'idle';
  resetPaneUi();
  updateButtons();
}

// ---------- 状态与预览 ----------

function clearResult(): void {
  resultBlob = null;
  resultBytes = null;
  resultJobId = null;
  resultWarnings = [];
  resultTitle = '';
}

function resetPaneUi(): void {
  showSkeleton(false);
  byId('aimg-paper')?.classList.add('hidden');
  const img = byId<HTMLImageElement>('aimg-preview');
  if (img) img.removeAttribute('src');
  setStatus('hidden');
}

function showSkeleton(on: boolean): void {
  byId('aimg-skeleton')?.classList.toggle('hidden', !on);
}

function setStatus(kind: StatusKind, text = '', opts: { spinner?: boolean; retry?: boolean } = {}): void {
  const el = byId('aimg-status');
  if (!el) return;
  el.replaceChildren();
  el.classList.remove('is-loading', 'is-warn', 'is-error');
  if (kind === 'hidden') {
    el.classList.add('hidden');
    return;
  }
  el.classList.remove('hidden');
  el.classList.add(`is-${kind}`);
  if (opts.spinner) {
    const spinner = document.createElement('span');
    spinner.className = 'aimg-spinner';
    spinner.setAttribute('aria-hidden', 'true');
    el.appendChild(spinner);
  }
  const span = document.createElement('span');
  span.className = 'aimg-status-text';
  span.textContent = text;
  el.appendChild(span);
  if (opts.retry) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.id = 'btn-aimg-retry';
    btn.className = 'mini-btn';
    btn.textContent = '重试';
    btn.addEventListener('click', () => { void startRender(); });
    el.appendChild(btn);
  }
}

function canCopyImage(): boolean {
  return typeof ClipboardItem !== 'undefined'
    && typeof navigator !== 'undefined'
    && typeof navigator.clipboard?.write === 'function';
}

function updateCopyVisibility(): void {
  const btn = byId<HTMLButtonElement>('btn-aimg-copy');
  if (btn) btn.hidden = !canCopyImage();
}

function updateButtons(): void {
  const ready = state === 'ready' && !!resultBlob && !!resultBytes;
  updateCopyVisibility();
  const copy = byId<HTMLButtonElement>('btn-aimg-copy');
  if (copy) copy.disabled = !ready || copying;
  const save = byId<HTMLButtonElement>('btn-aimg-save');
  if (save) save.disabled = !ready || saving;
}

// ---------- 任务取消与 Object URL 释放 ----------

function cancelBackendJob(jobId: string): void {
  try {
    void Promise.resolve(bridge.cancelArticlePng(jobId)).catch(() => {});
  } catch {
    // 取消失败不影响前端丢弃过期结果
  }
}

function stopActiveJob(): void {
  renderSeq++;
  const controller = activeController;
  const jobId = activeJobId;
  activeController = null;
  activeJobId = null;
  controller?.abort();
  const cancelDecode = activeDecodeCancel;
  activeDecodeCancel = null;
  cancelDecode?.();
  if (jobId) cancelBackendJob(jobId);
}

function releaseObjectUrl(): void {
  const url = objectUrl;
  objectUrl = null;
  if (url) {
    try {
      URL.revokeObjectURL(url);
    } catch {
      // 忽略释放失败，旧地址不再使用
    }
  }
  const img = byId<HTMLImageElement>('aimg-preview');
  if (img) img.removeAttribute('src');
}

// ---------- 文案：只给普通用户能看懂的大白话 ----------

const ALLOWED_LATIN = /\b(?:PDF|PNG|JPG|JPEG|GIF|WebP|SVG|Word|HTML|WPS|Markdown|Windows|macOS|Mermaid|LaTeX|KaTeX|MB|KB|GB)\b/gi;
const TECH_TERMS = /WebView|WKWebView|\bCDP\b|\bIPC\b|ArrayBuffer|jobId|job_id|IHDR|base64|UTF-?8|\bJSON\b|\bDOM\b|\bCORS\b|\bCSP\b|Tauri|Rust|stack|undefined|null|invoke/i;
// 内部流程用词换成普通用户能直接看懂的说法
const PLAIN_WORDING: Array<[RegExp, string]> = [
  [/离屏(?:页面|窗口|视图)?/g, '图片'],
];

function plainWording(text: string): string {
  return PLAIN_WORDING.reduce((out, [pattern, replacement]) => out.replace(pattern, replacement), text);
}

function readableReason(err: unknown): string {
  const raw = (err instanceof Error ? err.message : typeof err === 'string' ? err : '').trim();
  const text = plainWording(raw.replace(/^Error:\s*/i, '').replace(/^\[[A-Z0-9_]+\]\s*/, '').trim());
  if (!text || !/[\u4e00-\u9fff]/.test(text) || TECH_TERMS.test(text)) return '';
  const rest = text.replace(ALLOWED_LATIN, '');
  if (/[A-Za-z]{2,}/.test(rest)) return '';
  return text;
}

function errorText(err: unknown): string {
  const raw = (err instanceof Error ? err.message : typeof err === 'string' ? err : '').trim();
  if (/TOO[_ -]?(?:LONG|TALL)|TOO[_ -]?LARGE|too (?:long|tall)|过长|太长|超过.{0,8}(?:上限|高度|限制)/i.test(raw)) {
    return widthMode === 'mobile'
      ? '这篇内容太长，试试切换桌面版，或改用导出 PDF'
      : '文章太长，请分篇保存或改用导出 PDF';
  }
  return readableReason(err) || '长图没能生成，请稍后重试。';
}

function friendlyWarning(raw: unknown): string {
  const text = plainWording(String(raw ?? '').trim());
  if (!text) return '';
  return TECH_TERMS.test(text) ? '部分内容未能完整显示，已尽量保留原样。' : text;
}

// ---------- 图片解码核验 ----------

function loadPreviewImage(img: HTMLImageElement, url: string): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    const cleanup = () => {
      img.removeEventListener('load', onLoad);
      img.removeEventListener('error', onError);
      if (activeDecodeCancel === cancel) activeDecodeCancel = null;
    };
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(ok);
    };
    const cancel = () => finish(false);
    const decodeAndCheck = async () => {
      if (settled) return;
      try {
        if (typeof img.decode === 'function') await img.decode();
      } catch {
        finish(false);
        return;
      }
      if (settled) return;
      finish(img.naturalWidth > 0 && img.naturalHeight > 0);
    };
    const onLoad = () => { void decodeAndCheck(); };
    const onError = () => finish(false);
    img.addEventListener('load', onLoad);
    img.addEventListener('error', onError);
    activeDecodeCancel = cancel;
    img.src = url;
    if (typeof img.decode === 'function') {
      void decodeAndCheck();
    } else if (img.complete && img.naturalWidth > 0) {
      finish(true);
    }
  });
}

// ---------- 渲染主流程 ----------

async function startRender(): Promise<void> {
  const snap = snapshot;
  if (!snap || !paneActive) return;
  stopActiveJob();
  releaseObjectUrl();
  clearResult();
  state = 'rendering';
  const seq = ++renderSeq;
  const controller = new AbortController();
  const jobId = `img-${Date.now()}-${++jobCounter}`;
  activeJobId = jobId;
  activeController = controller;
  const mode = widthMode;
  const current = () => seq === renderSeq && paneActive && !controller.signal.aborted;

  updateCopyVisibility();
  updateButtons();
  byId('aimg-paper')?.classList.add('hidden');
  const previewImg = byId<HTMLImageElement>('aimg-preview');
  if (previewImg) previewImg.removeAttribute('src');
  showSkeleton(true);
  setStatus('loading', '正在生成高清长图…', { spinner: true });

  try {
    const highlighter = deps ? deps.getHighlighter() : null;
    const built = await buildArticleImage(snap, mode, highlighter, controller.signal);
    if (!current()) return;
    const width = built.width === 375 || built.width === 800 ? built.width : ARTICLE_IMAGE_WIDTHS[mode];
    const bytes = await bridge.renderArticlePng({ jobId, width, body: built.body, css: built.css });
    if (!current()) return;
    if (!(bytes instanceof Uint8Array) || bytes.byteLength === 0) throw new Error('长图没能生成，请稍后重试。');
    const blob = new Blob([bytes as unknown as BlobPart], { type: 'image/png' });
    const url = URL.createObjectURL(blob);
    objectUrl = url;
    resultBlob = blob;
    resultBytes = bytes;
    resultJobId = jobId;
    resultMode = mode;
    resultTitle = snap.title;
    resultWarnings = (built.warnings ?? []).map(friendlyWarning).filter(Boolean);

    const img = byId<HTMLImageElement>('aimg-preview');
    if (!img) throw new Error('长图没能生成，请稍后重试。');
    const decoded = await loadPreviewImage(img, url);
    if (!current()) return;
    if (!decoded) {
      releaseObjectUrl();
      clearResult();
      state = 'error';
      showSkeleton(false);
      setStatus('error', '长图没能正常显示，请重试。', { retry: true });
      updateButtons();
      return;
    }
    state = 'ready';
    showSkeleton(false);
    byId('aimg-paper')?.classList.remove('hidden');
    if (resultWarnings.length) setStatus('warn', resultWarnings.join('；'));
    else setStatus('hidden');
    updateButtons();
  } catch (err) {
    if (!current()) return;
    releaseObjectUrl();
    clearResult();
    state = 'error';
    showSkeleton(false);
    byId('aimg-paper')?.classList.add('hidden');
    setStatus('error', errorText(err), { retry: true });
    updateButtons();
  }
}

// ---------- 复制与保存 ----------

async function copyImage(): Promise<void> {
  const blob = resultBlob;
  if (state !== 'ready' || !blob || copying) return;
  if (!canCopyImage()) {
    updateCopyVisibility();
    return;
  }
  copying = true;
  updateButtons();
  try {
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
    if (paneActive) d().showToast('图片已复制，可直接粘贴');
  } catch {
    if (paneActive) d().showToast('复制失败，请点击保存 PNG');
  } finally {
    copying = false;
    updateButtons();
  }
}

async function saveImage(): Promise<void> {
  const bytes = resultBytes;
  const blob = resultBlob;
  if (state !== 'ready' || !bytes || !blob || saving) return;
  const jobId = resultJobId;
  const title = resultTitle || snapshot?.title || '未命名';
  const mode = resultMode;
  const defName = `${title.replace(/\.[^.]+$/, '')}-${mode === 'mobile' ? '手机版' : '桌面版'}.png`;
  saving = true;
  updateButtons();
  try {
    const picked = await d().pickSavePath(defName, 'PNG 图片', 'png');
    if (!picked) return;
    if (!paneActive || state !== 'ready' || resultJobId !== jobId || resultBytes !== bytes) return;
    try {
      await bridge.saveArticlePng(picked, bytes);
      if (paneActive) d().showToast('已保存图片');
    } catch (err) {
      if (paneActive) {
        const reason = readableReason(err);
        d().showToast(reason ? `图片未保存：${reason}` : '图片未保存，请检查保存位置后重试');
      }
    }
  } finally {
    saving = false;
    updateButtons();
  }
}

// ---------- 事件绑定 ----------

export function bindArticleImagePaneEvents(): void {
  document.querySelectorAll<HTMLElement>('[data-aimg-width]').forEach((btn) => {
    btn.addEventListener('click', () => {
      setArticleWidthMode(btn.dataset.aimgWidth === 'mobile' ? 'mobile' : 'desktop');
    });
  });
  byId<HTMLButtonElement>('btn-aimg-copy')?.addEventListener('click', () => void copyImage());
  byId<HTMLButtonElement>('btn-aimg-save')?.addEventListener('click', () => void saveImage());
  applyWidthModeUi();
  updateCopyVisibility();
  updateButtons();
}
