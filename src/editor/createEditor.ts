// 编辑器组装工厂：整合 TipTap 真所见即所得内核、图片自动压缩落盘、专注/打字机模式与大纲提取

import { createDocument, Editor, mergeAttributes, type Range } from '@tiptap/core';
import { closeHistory, isHistoryTransaction, redoDepth, undoDepth } from '@tiptap/pm/history';
import type { Node as PMNode } from '@tiptap/pm/model';
import { isBulkEdit } from './codeHighlight';
import { AddMarkStep, AttrStep, RemoveMarkStep, ReplaceAroundStep, ReplaceStep } from '@tiptap/pm/transform';
import { EditorState, Plugin, PluginKey, Selection, TextSelection, type Transaction } from '@tiptap/pm/state';
import { Decoration, DecorationSet, type EditorView } from '@tiptap/pm/view';
import StarterKit from '@tiptap/starter-kit';
import Link, { isAllowedUri as defaultLinkIsAllowedUri } from '@tiptap/extension-link';
import Placeholder from '@tiptap/extension-placeholder';
import { createFlashInterruptions, JUMP_FLASH_FADE, JUMP_FLASH_HOLD } from '../ui/jumpFlash';
import Table from '@tiptap/extension-table';
import TableRow from '@tiptap/extension-table-row';
import TableCell from '@tiptap/extension-table-cell';
import TableHeader from '@tiptap/extension-table-header';
import TaskList from '@tiptap/extension-task-list';
import TaskItem from '@tiptap/extension-task-item';
import {
  Callout,
  EnhancedCodeBlock,
  EnhancedHeading,
  HtmlAlignRegion,
  MathBlock,
  MathInline,
  LineBreakDisplay,
  type RawHtmlEdit,
  RawHtmlBlock,
  ResizableImage,
  refreshEditorImages,
  SmartClipboard,
  codeBlockImageBlockedEvent,
} from './extensions';
import { inTableCell } from './mermaidInsert';
import { createMarkdownPaste, editorMarkdownHtml } from './markdownPaste';
import { isMermaidLanguage } from '../services/mermaid';
import { readDiagramTheme } from '../services/mermaidTheme';
import type { DiagramBlock } from './mermaidView';
import { createReviewDecorationsPlugin } from './reviewDecorations';
import { SlashMenuController } from './slash';
import { BubbleToolbarController, TableToolbarController } from './table-bar';
import { bridge, type AppSettings, type SavedAssetForUpload } from '../services/bridge';
import { isAllowedImage, editorJsonToMarkdown, type BlockLine, type PreviewAnchor } from '../services/markdown';
import { withImageValidationScope } from '../services/htmlSanitizer';

// 按原文读取图片属性和标题，避免把 001、false 等内容转成数字或布尔值。
function textAttribute(name: string) {
  return { default: null, parseHTML: (element: HTMLElement) => element.getAttribute(name) };
}

function normalizeAlign(value: unknown): 'left' | 'center' | 'right' | null {
  const align = String(value ?? '').trim().toLowerCase();
  return align === 'left' || align === 'center' || align === 'right' ? align : null;
}

const cellAlignment = {
  default: null,
  parseHTML: (element: HTMLElement) => normalizeAlign(element.style.textAlign || element.getAttribute('align')),
  renderHTML(attrs: Record<string, unknown>) {
    const align = normalizeAlign(attrs.textAlign);
    return align ? { style: `text-align: ${align}` } : {};
  },
};

function indentCode(view: EditorView, outdent: boolean): boolean {
  const { selection, tr } = view.state;
  const { $from, $to, empty, anchor, head } = selection;
  if (!(selection instanceof TextSelection) || $from.parent.type.name !== 'codeBlock' || !$from.sameParent($to)) return false;
  if (empty && !outdent) {
    view.dispatch(tr.insertText('  ').scrollIntoView());
    return true;
  }
  const text = $from.parent.textContent;
  const start = $from.start();
  const first = $from.parentOffset ? text.lastIndexOf('\n', $from.parentOffset - 1) + 1 : 0;
  // 正好选到下一行的行首时，下一行不参与缩进。
  const end = text.indexOf('\n', Math.max($from.parentOffset, $to.parentOffset - 1));
  const last = end < 0 ? text.length : end;
  const lines = text.slice(first, last).split('\n');
  let offset = start + first;
  let nextAnchor = anchor, nextHead = head;
  // 一次替换整段，避免长代码逐行修改时反复复制整块文本。
  const updated = lines.map(line => {
    const remove = outdent ? line.match(/^(?: {1,2}|\t)/)?.[0].length ?? 0 : 0;
    const shift = (pos: number) => pos <= offset ? 0 : outdent ? -Math.min(remove, pos - offset) : 2;
    nextAnchor += shift(anchor);
    nextHead += shift(head);
    offset += line.length + 1;
    return outdent ? line.slice(remove) : `  ${line}`;
  }).join('\n');
  if (updated !== text.slice(first, last)) {
    closeHistory(tr).setTime(0).insertText(updated, start + first, start + last);
    tr.setSelection(TextSelection.create(tr.doc, nextAnchor, nextHead));
    view.dispatch(tr.scrollIntoView());
  }
  return true;
}

const LOCAL_DOC_LINK_RE = /\.(?:md|markdown|mdown|txt)(?:[?#].*)?$/i;

function linkHoverHint(href: string): string {
  return LOCAL_DOC_LINK_RE.test(href) ? 'Ctrl/Cmd + 点击打开文档' : 'Ctrl/Cmd + 点击打开链接';
}

const findHighlightKey = new PluginKey<DecorationSet>('findHighlight');
const jumpFlashKey = new PluginKey<DecorationSet>('jumpFlash');
const imageAnchorKey = new PluginKey<Map<symbol, number>>('imageAnchors');

/** 插图成功后交给图床后台上传的一张图片：带着节点位置、本地相对路径与一次性凭据 */
export interface InsertedImageUploadItem {
  token: string;
  pos: number;
  src: string;
  relPath: string;
  sha1: string;
  size: number;
  mime: string;
  ticket: string;
  assetDirMode?: 'per-doc' | 'shared';
  assetDirName?: string;
  docPath: string;
  tabId: string;
  /** 本批插图开始时的文档加载代数与上传配置编号、端口，供上传队列核对是否已过期 */
  loadGen: number;
  configEpoch: number;
  port: number;
}

export interface UploadAnchorLost {
  token: string;
  phase: 'pending' | 'done';
}

interface UploadAnchorState {
  token: string;
  pos: number;
  node: PMNode;
  src: string;
  phase: 'pending' | 'done';
}

interface ImageUploadPluginState {
  anchors: Map<string, UploadAnchorState>;
  decorations: DecorationSet;
}

type ImageUploadPluginMeta =
  | { add: Array<{ token: string; pos: number; src: string }> }
  | { complete: { token: string; url: string } }
  | { remove: string[] }
  | { reset: true };

const imageUploadKey = new PluginKey<ImageUploadPluginState>('imageUploadAnchors');

/**
 * 沿一次事务逐步跟踪图片节点：只允许前面的普通编辑、宽度等非 src 属性修改和标记变化；
 * 节点被删除、整节点替换、剪切、撤销插图或 src 被改时立即判定失效（返回 null）。
 */
function trackUploadAnchor(tr: Transaction, anchor: UploadAnchorState): { pos: number; node: PMNode } | null {
  let pos = anchor.pos;
  const size = anchor.node.nodeSize;
  let attrTouched = false;
  let markTouched = false;
  for (let i = 0; i < tr.steps.length; i++) {
    const step = tr.steps[i];
    if (step instanceof AttrStep) {
      if (step.pos === pos) {
        if (step.attr === 'src') {
          if (String(step.value) !== anchor.src) return null;
        } else {
          attrTouched = true;
        }
      }
    } else if (step instanceof ReplaceStep) {
      if (step.from < pos + size && step.to > pos) return null;
    } else if (step instanceof ReplaceAroundStep) {
      const insideGap = pos >= step.gapFrom && pos + size <= step.gapTo;
      if (!insideGap && step.from < pos + size && step.to > pos) return null;
    } else if (step instanceof AddMarkStep || step instanceof RemoveMarkStep) {
      if (step.from <= pos && step.to >= pos + size) markTouched = true;
    }
    const mapped = tr.mapping.maps[i].mapResult(pos, 1);
    if (mapped.deleted) return null;
    pos = mapped.pos;
  }
  if (pos < 0 || pos + size > tr.doc.content.size) return null;
  const node = tr.doc.nodeAt(pos);
  if (!node || node.type.name !== 'image' || node.nodeSize !== size) return null;
  if (String(node.attrs.src || '') !== anchor.src) return null;
  if (node !== anchor.node && !attrTouched && !markTouched) return null;
  return { pos, node };
}

// 锚点只存在于插件状态里，不改动正文、选区和撤销历史。
const imageAnchors = new Plugin({
  key: imageAnchorKey,
  state: {
    init: () => new Map<symbol, number>(),
    apply(tr, previous: Map<symbol, number>) {
      const change: { id: symbol; pos?: number } | undefined = tr.getMeta(imageAnchorKey);
      if (!change && (!tr.docChanged || !previous.size)) return previous;
      const next = new Map<symbol, number>();
      for (const [id, pos] of previous) {
        if (change?.id === id) continue;
        const mapped = tr.mapping.mapResult(pos);
        if (!mapped.deleted) next.set(id, mapped.pos);
      }
      if (change?.pos !== undefined) next.set(change.id, change.pos);
      return next;
    },
  },
});

export interface HeadingItem {
  level: number;
  text: string;
  pos: number;
}

export interface EditorHostOptions {
  getSoftLineBreaks?: () => boolean;
  element: HTMLElement;
  scrollContainer: HTMLElement;
  slashMenuEl: HTMLElement;
  tableBarEl: HTMLElement;
  bubbleBarEl: HTMLElement;
  getDocPath: () => string | null;
  getTabId?: () => string;
  getAssetOptions?: () => Pick<AppSettings, 'assetDirMode' | 'assetDirName'>;
  onSharedAsset?: (docPath: string) => void;
  canInsertImage?: () => boolean;
  /** 当前是否开启本机图床自动上传及端口（在插图开始时读取一次；epoch/pending 用于识别批次过期） */
  getImageUploadConfig?: () => { enabled: boolean; port: number; epoch?: number; pending?: boolean };
  /** 当前文档此刻是否适合排队上传（关闭中、源码侧、恢复中等返回 false） */
  canUploadImage?: () => boolean;
  /** 本地插入成功后把新图片节点与一次性凭据交给上传控制器 */
  onImagesReadyForUpload?: (items: InsertedImageUploadItem[]) => void;
  /** 图片节点被删除、替换、改地址或文档重载时通知作废对应任务/元数据记录 */
  onUploadAnchorsLost?: (lost: UploadAnchorLost[]) => void;
  isTypewriter: () => boolean;
  isFocusMode: () => boolean;
  onLargePaste?: (text: string, view: EditorView) => boolean;
  onLargeCandidate?: (markdown: string, before: PMNode) => boolean;
  onChange: () => void;
  onSelectionChange: () => void;
  onOpenCard: (text: string) => void;
  onOpenLink: (href: string) => void;
  onToast: (msg: string) => void;
}

function isWebpBytes(bytes: Uint8Array): boolean {
  return bytes.byteLength >= 12
    && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46
    && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50;
}

function isPngBytes(bytes: Uint8Array): boolean {
  return bytes.byteLength >= 8
    && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47
    && bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a;
}

/** 将粘贴的大图在客户端压缩为轻量 WebP（小图或 GIF 保持原样）；编码器退回 PNG 时按实际 PNG 命名 */
async function compressImageIfNeeded(file: File): Promise<{ name: string; bytes: Uint8Array; mime: string }> {
  const raw = new Uint8Array(await file.arrayBuffer());
  const rawMime = file.type || (isPngBytes(raw) ? 'image/png' : isWebpBytes(raw) ? 'image/webp' : '');
  if (file.type === 'image/gif' || file.type === 'image/svg+xml' || raw.byteLength < 180 * 1024) {
    return { name: file.name || 'image.png', bytes: raw, mime: rawMime };
  }
  try {
    const bmp = await createImageBitmap(file);
    const maxW = 1920;
    const scale = bmp.width > maxW ? maxW / bmp.width : 1;
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(bmp.width * scale);
    canvas.height = Math.round(bmp.height * scale);
    const ctx = canvas.getContext('2d');
    if (!ctx) return { name: file.name || 'image.png', bytes: raw, mime: rawMime };
    ctx.drawImage(bmp, 0, 0, canvas.width, canvas.height);
    bmp.close();
    const blob = await new Promise<Blob | null>((res) => canvas.toBlob(res, 'image/webp', 0.86));
    if (!blob || blob.size >= raw.byteLength) {
      return { name: file.name || 'image.png', bytes: raw, mime: rawMime };
    }
    const out = new Uint8Array(await blob.arrayBuffer());
    const base = (file.name || 'image').replace(/\.[^.]+$/, '');
    // 核验实际二进制头：只有确实是 WebP 才标 .webp，编码器退回 PNG 时按 PNG 处理
    if (isWebpBytes(out)) return { name: `${base}.webp`, bytes: out, mime: 'image/webp' };
    if (isPngBytes(out)) return { name: `${base}.png`, bytes: out, mime: 'image/png' };
    return { name: file.name || 'image.png', bytes: raw, mime: rawMime };
  } catch {
    return { name: file.name || 'image.png', bytes: raw, mime: rawMime };
  }
}

function encodeAssetRef(raw: string): string {
  return raw.split('/').map(part => encodeURIComponent(part).replace(/\(/g, '%28').replace(/\)/g, '%29')).join('/');
}

const tableDiagramMessage = '请把光标移到正文再粘贴图表';

function hasMixedImagePayload(data: DataTransfer | null | undefined): boolean {
  if (!data?.getData) return false;
  try {
    return ['text/html', 'text/uri-list'].some(type => (data.getData(type) || '').trim().length > 0);
  } catch {
    // 无法确定来源时交给编辑器默认处理。
    return true;
  }
}

/** 未签发上传凭据时按已知原因给出简短中文说明，不暴露内部错误码或地址 */
function describeUploadSkip(reason: string, count: number): string {
  const label = `${count} 张图片`;
  switch (reason) {
    case 'too_large': return `${label}超过上传大小限制，已保留本地图片`;
    case 'quota_exceeded': return `${label}因本次上传数量已达上限未上传，已保留本地图片`;
    case 'unsupported_format': return `${label}格式不支持自动上传，已保留本地图片`;
    default: return `${label}未自动上传，已保留本地图片`;
  }
}

function containsDiagram(data: DataTransfer): boolean {
  const vscode = data.getData('vscode-editor-data');
  if (vscode) {
    try {
      if (isMermaidLanguage(JSON.parse(vscode)?.mode)) return true;
    } catch { /* 元数据损坏时继续检查纯文本和 HTML。 */ }
  }
  if (/^[\t ]*(?:`{3,}|~{3,})[\t ]*mermaid(?:[\t ]|$)/im.test(data.getData('text/plain'))) return true;
  const html = data.getData('text/html');
  if (!html) return false;
  const template = document.createElement('template');
  template.innerHTML = html;
  if (template.content.querySelector('[data-blue-diagram="mermaid"]')) return true;
  return [...template.content.querySelectorAll('code, pre, pre > :first-child')].some(code =>
    [...code.classList].some(name => name.startsWith('language-') && isMermaidLanguage(name.slice(9))));
}

export function createBlueEditor(opts: EditorHostOptions) {
  let slashCtrl: SlashMenuController;
  let tableCtrl: TableToolbarController;
  let bubbleCtrl: BubbleToolbarController;
  let suppressChange = false;
  // 滚动归位令牌：任何主动滚动都会让它自增，使旧的延后归位立即失效
  let scrollSyncToken = 0;
  let typewriterRafId = 0, restoreFrame = 0;
  function cancelScroll() {
    scrollSyncToken++;
    if (restoreFrame) cancelAnimationFrame(restoreFrame);
    if (typewriterRafId) cancelAnimationFrame(typewriterRafId);
    restoreFrame = typewriterRafId = 0;
  }
  const located = () => opts.scrollContainer.dispatchEvent(new Event('split-locate'));
  // 标题高亮的计时器与打断监听（手动滚动 / 编辑立即清除，跳转自身的滚动在宽限期内忽略）
  let headingFlashTimers: number[] = [];
  let headingFlashActive = false;
  function resetHeadingFlash(): boolean {
    const active = headingFlashActive;
    for (const t of headingFlashTimers) window.clearTimeout(t);
    headingFlashTimers = [];
    headingFlashActive = false;
    return active;
  }
  function cancelHeadingFlash(): void {
    if (!resetHeadingFlash() || editor.isDestroyed) return;
    editor.view.dispatch(editor.state.tr.setMeta(jumpFlashKey, null).setMeta('addToHistory', false));
  }
  const headingFlashInterrupts = createFlashInterruptions(cancelHeadingFlash);

  const getTopLevelBlockDom = (editor: Editor): HTMLElement | null => {
    const { from } = editor.state.selection;
    const $pos = editor.state.doc.resolve(from);
    if ($pos.depth < 1) return null;
    const domNode = editor.view.nodeDOM($pos.before(1));
    return domNode instanceof HTMLElement ? domNode : null;
  };

  const updateFocusBlock = (editor: Editor) => {
    const pm = editor.view.dom;
    pm.querySelectorAll('.is-active-block').forEach((el) => el.classList.remove('is-active-block'));
    if (!opts.isFocusMode()) return;
    getTopLevelBlockDom(editor)?.classList.add('is-active-block');
  };

  const updateTypewriterLine = (editor: Editor) => {
    const pm = editor.view.dom;
    pm.querySelectorAll('.is-typewriter-line').forEach((el) => el.classList.remove('is-typewriter-line'));
    if (!opts.isTypewriter()) return;
    getTopLevelBlockDom(editor)?.classList.add('is-typewriter-line');
  };

  const syncTypewriterScroll = (editor: Editor) => {
    if (suppressChange || !opts.isTypewriter()) return;
    if (typewriterRafId) cancelAnimationFrame(typewriterRafId);
    const token = scrollSyncToken;
    typewriterRafId = requestAnimationFrame(() => {
      typewriterRafId = 0;
      if (token !== scrollSyncToken || suppressChange || !opts.isTypewriter()) return;
      const { from } = editor.state.selection;
      try {
        const coords = editor.view.coordsAtPos(from);
        const box = opts.scrollContainer.getBoundingClientRect();
        // 顶部留白已扩至 38vh，按行中心对齐容器约 43% 视口高度，首段自然落于舒适甜点位
        const caretCenterY = (coords.top + coords.bottom) / 2;
        const targetY = box.top + box.height * 0.43;
        const delta = caretCenterY - targetY;
        const maxScroll = Math.max(0, opts.scrollContainer.scrollHeight - opts.scrollContainer.clientHeight);
        const currentTop = opts.scrollContainer.scrollTop;
        const desiredTop = Math.max(0, Math.min(maxScroll, currentTop + delta));
        if (Math.abs(desiredTop - currentTop) > 10) {
          opts.scrollContainer.scrollTop = desiredTop;
          located();
        }
      } catch {
        // 忽略离屏坐标异常
      }
    });
  };

  let generation = 0;
  let documentGeneration = 0;
  const rawHtmlEdits = new Set<RawHtmlEdit>();
  function cancelPendingRawHtmlEdits() {
    for (const edit of rawHtmlEdits) edit.cancel();
  }
  const diagramViews = new WeakMap<HTMLElement, DiagramBlock>();
  const diagrams = new Set<DiagramBlock>();
  let loading = false, paused = false;
  let found: DiagramBlock | undefined;
  let diagramSwitched = false;
  function syncDiagramSelection(blocks: Iterable<DiagramBlock> = diagrams) {
    let target: HTMLElement | undefined;
    for (const block of blocks) target = block.selection(true) ?? target;
    // 旧图折叠会改变新图的位置，等所有源码完成展开和折叠再滚动。
    target?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  }
  function blockAt(pos: number) {
    const $pos = editor.state.doc.resolve(pos);
    if ($pos.parent.type.name !== 'codeBlock') return;
    const dom = editor.view.nodeDOM($pos.before());
    if (dom instanceof HTMLElement) return diagramViews.get(dom);
  }
  function pauseDiagrams() {
    paused = true;
    found = undefined;
    for (const block of diagrams) block.pause();
  }
  function endDocumentLoad(reset: boolean) {
    loading = paused = false;
    if (!diagrams.size) return;
    const theme = readDiagramTheme();
    for (const block of diagrams) block.resume(reset, theme);
  }
  function beginDocumentLoad() {
    // 文档重载/切源码/恢复历史前，先让上传控制器作废仍在跟踪的图片节点
    const uploadState = imageUploadKey.getState(editor.state);
    if (uploadState?.anchors.size) {
      opts.onUploadAnchorsLost?.([...uploadState.anchors.values()].map(anchor => ({ token: anchor.token, phase: anchor.phase })));
    }
    loading = true;
    pauseDiagrams();
    documentGeneration++;
    generation++;
  }

  const imageTasks = new Set<Promise<boolean>>();
  let uploadSeq = 0;
  const nextUploadToken = () => `imgup-${++uploadSeq}-${Math.random().toString(36).slice(2, 8)}`;
  async function insertImages(editor: Editor, files: File[], id: symbol) {
    const docPath = opts.getDocPath();
    const tabId = opts.getTabId?.();
    const started = generation;
    const startLoadGen = documentGeneration;
    const asset = opts.getAssetOptions?.() ?? {};
    const uploadConfig = opts.getImageUploadConfig?.() ?? { enabled: false, port: 0 };
    const batchConfigEpoch = uploadConfig.epoch ?? 0;
    const startPort = uploadConfig.port;
    const uploadEligible = !!docPath && uploadConfig.enabled === true && uploadConfig.pending !== true
      && opts.canUploadImage?.() !== false;
    // 本地保存返回后与入队前都要复核：配置编号、端口、标签/路径、加载代数、关闭态与右侧未同步编辑任一项变化就放弃上传
    const uploadStillValid = () => {
      if (!uploadEligible) return false;
      if (started !== generation || documentGeneration !== startLoadGen) return false;
      if (opts.getTabId?.() !== tabId || opts.getDocPath() !== docPath) return false;
      if (opts.canUploadImage?.() === false) return false;
      const now = opts.getImageUploadConfig?.() ?? { enabled: false, port: 0 };
      return now.enabled === true && now.pending !== true && now.port === startPort && (now.epoch ?? 0) === batchConfigEpoch;
    };
    let targetError: Error | null = null;
    const checkTarget = () => {
      if (editor.isDestroyed || started !== generation || opts.getTabId?.() !== tabId || opts.getDocPath() !== docPath) {
        targetError = new Error('文档已切换，请回到原文重新插入图片');
        throw targetError;
      }
      if (!editor.isEditable) {
        targetError = new Error('文档已切换为只读，未插入图片');
        throw targetError;
      }
      const pos = imageAnchorKey.getState(editor.state)?.get(id);
      if (pos === undefined) {
        targetError = new Error('原插入位置已删除，请重新插入图片');
        throw targetError;
      }
      return pos;
    };
    const images: Array<{ type: string; attrs: { src: string; alt: string } }> = [];
    const uploadCandidates: Array<{
      src: string;
      saved: SavedAssetForUpload;
      assetDirMode?: 'per-doc' | 'shared';
      assetDirName?: string;
    }> = [];
    const failures: Array<{ name: string; reason: string }> = [];
    const skippedReasons = new Map<string, number>();
    // 本批已经拿到但尚未移交给上传队列的一次性凭据：无论成功、失败还是中途退出，都在 finally 统一丢弃
    const pendingTickets = new Set<string>();
    try {
      for (const f of files) {
        if (!f.type.startsWith('image/')) continue;
        const displayName = f.name || '未命名图片';
        try {
          const { name, bytes, mime } = await compressImageIfNeeded(f);
          checkTarget();
          let src: string;
          let saved: SavedAssetForUpload | null = null;
          let uploadReady = false;
          if (docPath) {
            if (uploadEligible) {
              saved = await bridge.saveAssetForUpload(docPath, name, bytes, {
                assetDirMode: asset.assetDirMode, assetDirName: asset.assetDirName, requestTicket: true,
              });
              if (asset.assetDirMode === 'shared') opts.onSharedAsset?.(docPath);
              const issued = saved && typeof saved.uploadTicket === 'string' ? saved.uploadTicket : '';
              if (issued) pendingTickets.add(issued);
              if (!saved || typeof saved.relPath !== 'string' || !saved.relPath
                || typeof saved.sha1 !== 'string' || typeof saved.size !== 'number') {
                throw new Error('图片保存结果异常，请重试');
              }
              src = encodeAssetRef(saved.relPath);
              if (issued) {
                if (uploadStillValid()) {
                  uploadReady = true;
                } else {
                  // 配置或文档归属已变化：立刻放弃上传并丢弃凭据，图片仍保留在本地
                  pendingTickets.delete(issued);
                  void bridge.discardImageUploadTickets([issued]).catch(() => {});
                }
              } else if (typeof saved.skipReason === 'string' && saved.skipReason) {
                skippedReasons.set(saved.skipReason, (skippedReasons.get(saved.skipReason) ?? 0) + 1);
              }
            } else {
              const raw = await bridge.saveAsset(docPath, name, bytes, asset);
              if (asset.assetDirMode === 'shared') opts.onSharedAsset?.(docPath);
              src = encodeAssetRef(raw);
            }
          } else {
            // 未保存文档先转为 data URL，保存后可继续使用
            const blob = new Blob([bytes as unknown as BlobPart], { type: mime || (name.endsWith('.webp') ? 'image/webp' : f.type) });
            src = await new Promise<string>((res, reject) => {
              const reader = new FileReader();
              reader.onerror = reader.onabort = () => reject(new Error('无法读取图片，请重试'));
              reader.onload = () => res(String(reader.result || ''));
              reader.readAsDataURL(blob);
            });
          }
          checkTarget();
          if (!src || !isAllowedImage(src)) throw new Error('未命名文档只能嵌入 PNG、JPEG、GIF 或 WebP 图片');
          images.push({ type: 'image', attrs: { src, alt: name } });
          if (saved && uploadReady) {
            uploadCandidates.push({ src, saved, assetDirMode: asset.assetDirMode, assetDirName: asset.assetDirName });
          }
        } catch (err) {
          // 整批目标丢失要中止整次插图；单张本地写入失败只跳过该张，不影响其余成功项按原顺序插入
          if (err === targetError) throw err;
          failures.push({ name: displayName, reason: err instanceof Error ? err.message : String(err) });
        }
      }
      if (!images.length) {
        if (failures.length === 1) throw new Error(`${failures[0].name}：${failures[0].reason}`);
        throw new Error(`有 ${failures.length} 张图片未能保存到本地，未插入`);
      }
      const insertAt = checkTarget();
      const before = editor.state.doc;
      // 一次粘贴只对应一条插图历史：插图前后都关闭历史分组
      editor.view.dispatch(closeHistory(editor.state.tr).setMeta('addToHistory', false));
      const ok = editor.commands.insertContentAt(insertAt, images, { updateSelection: false });
      editor.view.dispatch(closeHistory(editor.state.tr).setMeta('addToHistory', false));
      if (!ok) throw new Error('请换个位置插入图片');
      if (uploadCandidates.length) {
        const after = editor.state.doc;
        const bySrc = new Map(uploadCandidates.map(candidate => [candidate.src, candidate]));
        const start = before.content.findDiffStart(after.content) ?? 0;
        const endDiff = before.content.findDiffEnd(after.content);
        const end = endDiff ? Math.max(start, endDiff.b) : after.content.size;
        const used = new Set<string>();
        const items: InsertedImageUploadItem[] = [];
        after.nodesBetween(start, Math.min(end, after.content.size), (node, pos) => {
          if (node.type.name !== 'image') return;
          const src = String(node.attrs.src || '');
          const candidate = bySrc.get(src);
          if (!candidate || used.has(src)) return;
          const ticket = typeof candidate.saved.uploadTicket === 'string' ? candidate.saved.uploadTicket : '';
          if (!ticket) return;
          used.add(src);
          items.push({
            token: nextUploadToken(),
            pos,
            src,
            relPath: candidate.saved.relPath,
            sha1: candidate.saved.sha1,
            size: candidate.saved.size,
            mime: candidate.saved.mime,
            ticket,
            assetDirMode: candidate.assetDirMode,
            assetDirName: candidate.assetDirName,
            docPath: docPath!,
            tabId: tabId ?? '',
            loadGen: startLoadGen,
            configEpoch: batchConfigEpoch,
            port: startPort,
          });
        });
        const issuedCount = uploadCandidates.filter(candidate => typeof candidate.saved.uploadTicket === 'string' && candidate.saved.uploadTicket).length;
        if (uploadStillValid() && items.length && items.length === issuedCount) {
          editor.view.dispatch(editor.state.tr
            .setMeta(imageUploadKey, { add: items.map(item => ({ token: item.token, pos: item.pos, src: item.src })) })
            .setMeta('addToHistory', false));
          let handedOff = false;
          if (opts.onImagesReadyForUpload) {
            try {
              opts.onImagesReadyForUpload(items);
              handedOff = true;
            } catch {
              handedOff = false;
            }
          }
          if (handedOff) {
            // 已移交给上传队列：凭据从此由队列负责，不再在 finally 丢弃
            for (const item of items) pendingTickets.delete(item.ticket);
          } else {
            // 无法移交：撤销刚登记的待传锚点，凭据留给 finally 统一丢弃
            editor.view.dispatch(editor.state.tr
              .setMeta(imageUploadKey, { remove: items.map(item => item.token) })
              .setMeta('addToHistory', false));
          }
        }
        // 未移交的凭据（含入队前发现批次已过期的全部候选）统一在 finally 释放
      }
      if (failures.length) {
        const names = failures.slice(0, 3).map(item => item.name).join('、');
        const more = failures.length > 3 ? ` 等 ${failures.length} 张` : '';
        opts.onToast(`已插入 ${images.length} 张图片；${failures.length} 张未能保存到本地，未插入：${names}${more}`);
      }
      if (skippedReasons.size) {
        const notes: string[] = [];
        for (const [reason, count] of skippedReasons) notes.push(describeUploadSkip(reason, count));
        opts.onToast(notes.join('；'));
      }
    } finally {
      if (pendingTickets.size) {
        const leftover = [...pendingTickets];
        pendingTickets.clear();
        void bridge.discardImageUploadTickets(leftover).catch(() => {});
      }
    }
  }

  function handleImageFiles(editor: Editor, files: File[], pos: number): boolean {
    if (editor.isDestroyed || !editor.isEditable || !Number.isInteger(pos) || pos < 0
      || pos > editor.state.doc.content.size || opts.canInsertImage?.() === false) return false;
    const id = Symbol();
    editor.view.dispatch(editor.state.tr.setMeta(imageAnchorKey, { id, pos }));
    const task = insertImages(editor, files, id).then(() => true, err => {
      opts.onToast(`插入图片失败：${err instanceof Error ? err.message : String(err)}`);
      return false;
    });
    imageTasks.add(task);
    void task.finally(() => {
      imageTasks.delete(task);
      if (!editor.isDestroyed && imageAnchorKey.getState(editor.state)?.has(id)) {
        editor.view.dispatch(editor.state.tr.setMeta(imageAnchorKey, { id }));
      }
    });
    return true;
  }

  function refreshImages() {
    refreshEditorImages(editor.view.dom, opts.getDocPath());
  }

  const openEditorLink = (href: string) => {
    // 双斜杠链接按 HTTPS 打开，避免把网络地址当成本地共享路径。
    opts.onOpenLink(href.startsWith('//') ? `https:${href}` : href);
  };

  const markdownPaste = createMarkdownPaste();
  const editor = new Editor({
    element: opts.element,
    extensions: [
      StarterKit.configure({
        codeBlock: false,
        heading: false,
      }),
      EnhancedHeading,
      EnhancedCodeBlock.configure({
        getTabId: opts.getTabId,
        getGeneration: () => documentGeneration,
        diagramsPaused: () => loading || paused,
        onToast: opts.onToast,
        registerDiagram(dom, block, switched) {
          if (switched && !loading && !paused) diagramSwitched = true;
          diagramViews.set(dom, block);
          diagrams.add(block);
          return () => {
            diagramViews.delete(dom);
            diagrams.delete(block);
            if (found === block) found = undefined;
          };
        },
      }),
      Link.extend({
        addOptions() {
          return {
            ...this.parent?.(),
            // 去掉默认的 target="_blank"，避免点击文档链接时跳出新窗口或应用自身地址。
            HTMLAttributes: { target: null, rel: null, class: null },
          };
        },
        addAttributes() {
          const parent = this.parent?.() ?? {};
          const { target: _target, rel: _rel, class: _class, ...rest } = parent as Record<string, unknown>;
          return { ...rest, title: textAttribute('title') };
        },
        renderHTML({ HTMLAttributes }) {
          const attrs: Record<string, unknown> = { ...HTMLAttributes };
          const href = String(attrs.href ?? '');
          const allowed = this.options.isAllowedUri(href, {
            defaultValidate: url => !!defaultLinkIsAllowedUri(url, this.options.protocols),
            protocols: this.options.protocols,
            defaultProtocol: this.options.defaultProtocol,
          });
          if (!allowed) attrs.href = '';
          else if (!attrs.title && href) attrs.title = linkHoverHint(href);
          return ['a', mergeAttributes(this.options.HTMLAttributes, attrs), 0];
        },
      }).configure({
        openOnClick: false,
        autolink: true,
        isAllowedUri(url, { defaultValidate }) {
          if (!url || /[\x00-\x1f\x7f-\x9f]/.test(url)) return false;
          const trimmed = url.trim();
          const compact = trimmed.replace(/[\s\u180e\u2000-\u2029]/g, '');
          if (!compact) return false;
          if (trimmed.startsWith('//')) {
            if (!/^\/\/[^/?#\\\s]/.test(trimmed) || trimmed.includes('\\')) return false;
            try { return !!new URL(`https:${trimmed}`).hostname; }
            catch { return false; }
          }
          // 本地 file:// 文档链接交给编辑器内打开流程，不放给外部浏览器。
          if (/^file:\/\//i.test(trimmed)) return compact.length > 7;
          // Windows 盘符路径（C:\... 或 C:/...）允许空格和中文，排除多余冒号。
          if (/^[a-z]:[\\/]/i.test(trimmed)) return !trimmed.slice(2).includes(':');
          // 单斜杠开头的 Unix 绝对路径。
          if (trimmed.startsWith('/')) return true;
          // 只有首段不含冒号的相对地址可以跳过协议校验。
          if (/^[^/?#]*:/.test(compact)) return defaultValidate(compact);
          return !/^[\\/]{2}/.test(compact);
        },
      }),
      Placeholder.configure({
        placeholder: '开始写作，或输入 / 快速插入标题、代码块、表格、公式与提示框…',
      }),
      Table.configure({
        resizable: false,
        renderWrapper: true,
      }),
      TableRow,
      TableHeader.extend({
        addAttributes() { return { ...this.parent?.(), textAlign: cellAlignment }; },
      }),
      TableCell.extend({
        addAttributes() { return { ...this.parent?.(), textAlign: cellAlignment }; },
      }),
      TaskList,
      TaskItem.configure({ nested: true }),
      ResizableImage.extend({
        addAttributes() {
          return {
            ...this.parent?.(),
            src: textAttribute('src'),
            alt: textAttribute('alt'),
            title: textAttribute('title'),
          };
        },
      }).configure({
        // 行内图片：连续徽章/小图能留在同一段落横排，正文大图仍独占一行并可拖拽调宽。
        inline: true,
        allowBase64: true,
        getDocPath: opts.getDocPath,
      }),
      MathInline,
      MathBlock,
      LineBreakDisplay.configure({ getSoftLineBreaks: opts.getSoftLineBreaks }),
      HtmlAlignRegion,
      RawHtmlBlock.configure({
        getSoftLineBreaks: opts.getSoftLineBreaks,
        getDocPath: opts.getDocPath,
        getTabId: opts.getTabId,
        getGeneration: () => documentGeneration,
        edits: rawHtmlEdits,
        onEditChange: opts.onChange,
        onOpenLink: opts.onOpenLink,
      }),
      Callout,
      SmartClipboard,
    ],
    editorProps: {
      clipboardTextParser: markdownPaste.clipboardTextParser,
      handleDOMEvents: {
        keydown(_view, event) {
          // 输入法组词期间的按键（部分浏览器只给出 keyCode 229）可能先于 view.composing 更新到达。
          // 返回 true 只让 ProseMirror 跳过自己的键盘命令派发（不会自动 preventDefault），
          // 避免 joinBackward 等键位把光标所在的非首段标题并入前文，同时保留输入法默认行为。
          return event.isComposing || event.keyCode === 229;
        },
        mousedown(_view, event) {
          // 中键或 Ctrl/Cmd 点击链接：只拦住浏览器默认动作，真正打开放在 click/auxclick，避免重复触发。
          if (event.button !== 1 && !((event.ctrlKey || event.metaKey) && event.button === 0)) return false;
          const a = (event.target as HTMLElement | null)?.closest?.('a');
          if (!a?.getAttribute('href')) return false;
          event.preventDefault();
          return true;
        },
        click(view, event) {
          const a = (event.target as HTMLElement | null)?.closest?.('a');
          if (!a) return false;
          const href = a.getAttribute('href') || '';
          // 无论是否打开，都拦住 <a> 的浏览器原生导航（尤其是相对路径跳到应用自身页面）。
          event.preventDefault();
          if (!href) return false;
          if (event.ctrlKey || event.metaKey || !view.editable) {
            openEditorLink(href);
            return true;
          }
          // 编辑态普通左键点击保留光标进入链接文字，方便直接修改。
          return false;
        },
        auxclick(_view, event) {
          if (event.button !== 1) return false;
          const a = (event.target as HTMLElement | null)?.closest?.('a');
          if (!a) return false;
          const href = a.getAttribute('href') || '';
          event.preventDefault();
          if (href) openEditorLink(href);
          return true;
        },
        paste(view, event) {
          markdownPaste.take(event);
          const data = event.clipboardData;
          if (!view.editable || !data?.getData || event.target instanceof HTMLInputElement
            || event.target instanceof HTMLTextAreaElement || Array.from(data.files ?? []).some(f => f.type.startsWith('image/'))) return false;
          const text = data.getData('text/plain');
          if (text && opts.onLargePaste?.(text, view)) {
            event.preventDefault();
            return true;
          }
          markdownPaste.prepare(event);
          return false;
        },
        beforeinput(view, event): boolean {
          // 浏览器菜单触发的撤销和重做也走同一套 HTML 提交检查。
          if (!rawHtmlEdits.size || !view.editable || event.target instanceof HTMLTextAreaElement) return false;
          if (event.inputType !== 'historyUndo' && event.inputType !== 'historyRedo') return false;
          event.preventDefault();
          return event.inputType === 'historyUndo' ? editor.commands.undo() : editor.commands.redo();
        },
      },
      handleKeyDown(view, event) {
        // 输入法组词期间的按键已在 handleDOMEvents.keydown 中跳过整个 ProseMirror 按键派发。
        if (slashCtrl?.handleKeyDown(event)) return true;
        return event.key === 'Tab' && view.editable && indentCode(view, event.shiftKey);
      },
      handleClick(_view, _pos, event) {
        const target = event.target as HTMLElement | null;
        const a = target?.closest('a');
        if (a && (event.ctrlKey || event.metaKey || !editor.isEditable)) {
          event.preventDefault();
          const href = a.getAttribute('href') || '';
          if (href) openEditorLink(href);
          return true;
        }
        return false;
      },
      handlePaste(view, event, slice) {
        const current = markdownPaste.take(event);
        if (!view.editable) return true;
        const { $from, $to } = view.state.selection;
        if ((inTableCell($from) || inTableCell($to)) && event.clipboardData?.getData && containsDiagram(event.clipboardData)) {
          opts.onToast(tableDiagramMessage);
          return true;
        }
        const data = event.clipboardData;
        const files = [...(data?.files || [])].filter((f) => f.type.startsWith('image/'));
        if (files.length && !hasMixedImagePayload(data)) {
          event.preventDefault();
          handleImageFiles(editor, files, view.state.selection.from);
          return true;
        }
        return !files.length && markdownPaste.handlePaste(view, event, slice, current);
      },
      handleDrop(view, event, _slice, moved) {
        if (!view.editable) return true;
        // 仅处理外部拖入的纯图片文件
        if (moved || view.dragging) return false;
        const data = event.dataTransfer;
        const files = [...(data?.files || [])].filter((f) => f.type.startsWith('image/'));
        if (!files.length || hasMixedImagePayload(data)) return false;
        event.preventDefault();
        const drop = view.posAtCoords({ left: event.clientX, top: event.clientY });
        if (drop) handleImageFiles(editor, files, drop.pos);
        return true;
      },
    },
    onUpdate({ editor: ed }) {
      if (!suppressChange) {
        slashCtrl?.update();
        tableCtrl?.update();
        bubbleCtrl?.update();
        opts.onChange();
      }
      updateFocusBlock(ed);
      updateTypewriterLine(ed);
      syncTypewriterScroll(ed);
    },
    onTransaction({ transaction }) {
      const switched = diagramSwitched;
      diagramSwitched = false;
      if (loading || paused || !diagrams.size || !transaction.docChanged) return;
      if (isHistoryTransaction(transaction) && transaction.steps.some((step, i) =>
        step instanceof ReplaceStep && step.from === 0 && step.to === transaction.docs[i].content.size)) {
        found = undefined;
        const theme = readDiagramTheme();
        for (const block of diagrams) block.resume(true, theme);
        syncDiagramSelection();
      } else if (transaction.selectionSet || switched) {
        // 空段插图或切换语言后光标可能仍在原坐标，此时不会收到 selectionUpdate。
        syncDiagramSelection();
      }
    },
    onSelectionUpdate({ editor: ed }) {
      if (!loading && !paused) syncDiagramSelection();
      if (!suppressChange && ed.isEditable) {
        slashCtrl?.update();
        tableCtrl?.update();
        bubbleCtrl?.update();
      }
      updateFocusBlock(ed);
      updateTypewriterLine(ed);
      syncTypewriterScroll(ed);
      opts.onSelectionChange();
    },
    onBlur() {
      setTimeout(() => {
        slashCtrl?.close();
        if (!opts.bubbleBarEl.contains(document.activeElement)) {
          bubbleCtrl?.hide();
        }
      }, 160);
    },
  });

  // 首块的默认选区可能藏在预览下，输入前同步显示源码，保留浏览器原事件。
  const captureInput = (event: Event) => {
    if (paused || !diagrams.size || !editor.isEditable || event.target instanceof HTMLInputElement
      || event.target instanceof HTMLTextAreaElement || (event.target instanceof Element
        && event.target.closest('.code-block-head, .blue-diagram, .blue-diagram-status'))) return;
    if (event instanceof KeyboardEvent && (event.metaKey || event.ctrlKey || event.altKey
      || ['Shift', 'Control', 'Alt', 'Meta', 'Escape'].includes(event.key))) return;
    const block = blockAt(editor.state.selection.from);
    if (block) syncDiagramSelection([block]);
    if (event.type === 'compositionstart') block?.composition(true);
  };
  const compositionEnd = () => {
    queueMicrotask(() => {
      if (!paused && !editor.isDestroyed) for (const block of diagrams) block.composition(false);
    });
  };
  const inputEvents = ['keydown', 'beforeinput', 'paste', 'compositionstart'];
  for (const name of inputEvents) editor.view.dom.addEventListener(name, captureInput, true);
  editor.view.dom.addEventListener('compositionend', compositionEnd, true);
  const onDiagramToast = () => opts.onToast('请把光标移到正文再插入');
  editor.view.dom.addEventListener('blue-diagram-insert-failed', onDiagramToast);
  const onCodeBlockImageBlocked = () => opts.onToast('当前段落包含图片，不能直接转为代码块，请另起一段后再试');
  editor.view.dom.addEventListener(codeBlockImageBlockedEvent, onCodeBlockImageBlocked);
  editor.registerPlugin(createReviewDecorationsPlugin());
  editor.registerPlugin(imageAnchors);
  // 上传节点追踪：不改正文、不碰选区，只在插件状态里跟随图片节点位置并给待上传图片加轻量装饰
  editor.registerPlugin(new Plugin<ImageUploadPluginState>({
    key: imageUploadKey,
    state: {
      init: () => ({ anchors: new Map<string, UploadAnchorState>(), decorations: DecorationSet.empty }),
      apply(tr, previous) {
        const meta = tr.getMeta(imageUploadKey) as ImageUploadPluginMeta | undefined;
        if (!tr.docChanged && !meta) return previous;
        if (meta && 'reset' in meta) return { anchors: new Map<string, UploadAnchorState>(), decorations: DecorationSet.empty };
        const next = new Map<string, UploadAnchorState>();
        const lost: UploadAnchorLost[] = [];
        const completed = meta && 'complete' in meta ? meta.complete : null;
        const removed = new Set(meta && 'remove' in meta ? meta.remove : []);
        for (const [token, anchor] of previous.anchors) {
          if (removed.has(token)) continue;
          if (completed && completed.token === token) {
            const mapped = tr.mapping.mapResult(anchor.pos, 1);
            const node = mapped.deleted ? null : tr.doc.nodeAt(mapped.pos);
            if (node && node.type.name === 'image' && String(node.attrs.src || '') === completed.url) {
              next.set(token, { token, pos: mapped.pos, node, src: completed.url, phase: 'done' });
            } else {
              lost.push({ token, phase: 'pending' });
            }
            continue;
          }
          if (!tr.docChanged) {
            next.set(token, anchor);
            continue;
          }
          const tracked = trackUploadAnchor(tr, anchor);
          if (tracked) next.set(token, { ...anchor, pos: tracked.pos, node: tracked.node });
          else lost.push({ token, phase: anchor.phase });
        }
        if (meta && 'add' in meta) {
          for (const item of meta.add) {
            const node = tr.doc.nodeAt(item.pos);
            if (node && node.type.name === 'image' && String(node.attrs.src || '') === item.src) {
              next.set(item.token, { token: item.token, pos: item.pos, node, src: item.src, phase: 'pending' });
            }
          }
        }
        if (lost.length) queueMicrotask(() => opts.onUploadAnchorsLost?.(lost));
        const decorations: Decoration[] = [];
        for (const anchor of next.values()) {
          if (anchor.phase === 'pending') {
            decorations.push(Decoration.node(anchor.pos, anchor.pos + anchor.node.nodeSize, { class: 'img-upload-pending' }));
          }
        }
        return { anchors: next, decorations: DecorationSet.create(tr.doc, decorations) };
      },
    },
    props: {
      decorations: state => imageUploadKey.getState(state)?.decorations ?? DecorationSet.empty,
    },
  }));
  editor.registerPlugin(new Plugin({
    filterTransaction(tr, state) {
      const root = tr.getMeta('appendedTransaction');
      if (loading || !tr.docChanged || isHistoryTransaction(tr) || (root && isHistoryTransaction(root))) return true;
      const before = state.doc.content, after = tr.doc.content;
      const start = before.findDiffStart(after);
      if (start === null) return true;
      const end = before.findDiffEnd(after)!;
      // 相邻内容相同时首尾差异可能重叠，检查整个可能的插入区间。
      const from = Math.min(start, end.a, end.b);
      const to = Math.max(end.b, start + Math.max(0, end.b - end.a));
      let added = false;
      tr.doc.nodesBetween(from, to, (node, pos) => {
        if (added) return false;
        if (node.type.name !== 'codeBlock') return !node.isTextblock;
        if (!isMermaidLanguage(node.attrs.language) || !inTableCell(tr.doc.resolve(pos))) return false;
        // 反查旧位置，允许编辑已有图表，不能用别处删除的图表抵消新增。
        const old = tr.mapping.invert().mapResult(pos);
        const previous = state.doc.nodeAt(old.pos);
        added = old.deleted || previous?.type !== node.type || !isMermaidLanguage(previous.attrs.language)
          || !inTableCell(state.doc.resolve(old.pos));
        return false;
      });
      // 主控只安排后续切换，过滤期间不能重新更新视图。
      const bulk = isBulkEdit(tr) || tr.steps.some(step => step instanceof ReplaceStep && step.slice.size >= 4096);
      if (!added && !(bulk && opts.onLargeCandidate?.(editorJsonToMarkdown(tr.doc.toJSON()), state.doc))) return true;
      // TipTap 仍按原事务的 docChanged 发出更新通知。
      tr.setMeta('preventUpdate', true);
      if (added) opts.onToast(tableDiagramMessage);
      return false;
    },
  }));
  editor.registerPlugin(new Plugin({
    key: findHighlightKey,
    state: {
      init: () => DecorationSet.empty,
      apply(tr, previous) {
        const hit: Range | null | undefined = tr.getMeta(findHighlightKey);
        if (hit) return DecorationSet.create(tr.doc, [Decoration.inline(hit.from, hit.to, { class: 'find-match' })]);
        return hit === null || tr.docChanged ? DecorationSet.empty : previous;
      },
    },
    props: { decorations: (state) => findHighlightKey.getState(state) },
  }));
  // 大纲跳转后的标题高亮：独立 node 装饰，重绘时由 PM 自动保持，不进撤销、不碰查找高亮
  editor.registerPlugin(new Plugin({
    key: jumpFlashKey,
    state: {
      init: () => DecorationSet.empty,
      apply(tr, previous) {
        const flash: { from: number; to: number; phase: 'on' | 'out' } | null | undefined = tr.getMeta(jumpFlashKey);
        if (flash) {
          const cls = flash.phase === 'out' ? 'jump-flash jump-flash-out' : 'jump-flash';
          return DecorationSet.create(tr.doc, [Decoration.node(flash.from, flash.to, { class: cls })]);
        }
        if (flash === null || tr.docChanged) {
          // 编辑/撤销改动文档即清除：同步取消未触发的相位计时器，避免过期相位落在偏移后的错误标题上
          resetHeadingFlash();
          return DecorationSet.empty;
        }
        return previous;
      },
    },
    props: { decorations: (state) => jumpFlashKey.getState(state) },
  }));

  slashCtrl = new SlashMenuController(opts.slashMenuEl, editor);
  tableCtrl = new TableToolbarController(opts.tableBarEl, editor);
  bubbleCtrl = new BubbleToolbarController(opts.bubbleBarEl, editor, {
    onCard: opts.onOpenCard,
    onOpenLink: opts.onOpenLink,
  });

  const onScrollContainerScroll = () => {
    tableCtrl.update();
    bubbleCtrl.hide();
    slashCtrl.close();
  };
  const onScrollContainerWheel = (event: WheelEvent) => {
    if (!event.ctrlKey && !event.metaKey && !event.shiftKey && event.deltaY) cancelScroll();
  };

  opts.scrollContainer.addEventListener('scroll', onScrollContainerScroll);
  opts.scrollContainer.addEventListener('wheel', onScrollContainerWheel, { passive: true });
  opts.scrollContainer.addEventListener('pointerdown', cancelScroll);

  // 文档可能以原子块（原始 HTML、图片等）开头，Selection.atStart 会变成选中它的 NodeSelection，
  // 在空块上渲染出一条细蓝框。用 textOnly 查找把光标放进第一个文本块。
  function startTextSelection(doc: PMNode): Selection {
    return Selection.findFrom(doc.resolve(0), 1, true) ?? Selection.atStart(doc);
  }

  function resetView(doc: PMNode) {
    // 重建 EditorState 会绕过插件 apply 的 docChanged 清理，必须先取消未触发的旧计时器，
    // 否则切稿后旧定时器仍会向新文档同位置派发 out 事务
    resetHeadingFlash();
    const fresh = EditorState.create({ doc, selection: startTextSelection(doc), plugins: editor.state.plugins });
    editor.view.updateState(fresh);
    // 失焦切稿时 ProseMirror 不会改写浏览器原生选区，主动清掉残留高亮避免带进新文档
    const domSel = !editor.view.hasFocus() ? window.getSelection() : null;
    if (domSel && domSel.rangeCount > 0 && !domSel.isCollapsed
      && (editor.view.dom.contains(domSel.anchorNode) || editor.view.dom.contains(domSel.focusNode))) {
      domSel.removeAllRanges();
    }
  }

  function hideTools() {
    bubbleCtrl.hide();
    tableCtrl.hide();
    slashCtrl.close();
  }

  return {
    editor,
    setReviewReadOnly(locked: boolean) {
      // 同步 Tiptap 的命令可用性，禁止 setEditable 自行派发正文更新。
      if (locked) hideTools();
      if (editor.options.editable === locked) editor.setEditable(!locked, false);
      editor.view.dom.setAttribute('aria-readonly', String(locked));
    },
    cancelScroll,
    pauseDiagrams,
    refreshImages,
    insertImageFiles(files: File[], pos?: number): boolean {
      if (editor.isDestroyed || !files.length) return false;
      const imageFiles = files.filter(file => file.type.startsWith('image/'));
      return !!imageFiles.length && handleImageFiles(editor, imageFiles, pos ?? editor.state.selection.from);
    },
    hasPendingRawHtmlEdit: () => [...rawHtmlEdits].some(edit => edit.hasChanges()),
    commitPendingRawHtmlEdits: () => [...rawHtmlEdits].every(edit => edit.commit()),
    cancelPendingRawHtmlEdits,
    invalidateImages(options: { bumpLoadGen?: boolean } = {}) {
      generation++;
      // 改名、另存为等文档路径变化时同步递增加载代数：旧任务与迟到回包立即失效，改回原名也不会复活
      if (options.bumpLoadGen) documentGeneration++;
      const state = imageUploadKey.getState(editor.state);
      const anchors = state ? [...state.anchors.values()] : [];
      if (anchors.length) {
        editor.view.dispatch(editor.state.tr.setMeta(imageUploadKey, { reset: true }).setMeta('addToHistory', false));
        opts.onUploadAnchorsLost?.(anchors.map(anchor => ({ token: anchor.token, phase: anchor.phase })));
      }
    },
    async waitForImages() { return (await Promise.all(imageTasks)).every(Boolean); },
    getDocumentGeneration: () => documentGeneration,
    getImageUploadAnchor(token: string): 'pending' | 'done' | null {
      return imageUploadKey.getState(editor.state)?.anchors.get(token)?.phase ?? null;
    },
    /** 只改 src 属性、不进撤销历史、不抢焦点；节点已变返回 stale，输入法组词中返回 deferred */
    applyImageUploadSrc(token: string, expectedSrc: string, url: string): 'ok' | 'stale' | 'deferred' {
      if (editor.isDestroyed) return 'stale';
      const anchor = imageUploadKey.getState(editor.state)?.anchors.get(token);
      if (!anchor || anchor.phase !== 'pending') return 'stale';
      const node = editor.state.doc.nodeAt(anchor.pos);
      if (!node || node.type.name !== 'image' || String(node.attrs.src || '') !== expectedSrc) return 'stale';
      if (editor.view.composing) return 'deferred';
      const tr = editor.state.tr.setNodeAttribute(anchor.pos, 'src', url)
        .setMeta('addToHistory', false)
        .setMeta(imageUploadKey, { complete: { token, url } });
      editor.view.dispatch(tr);
      return 'ok';
    },
    dropImageUploadAnchors(tokens: string[]) {
      if (editor.isDestroyed || !tokens.length) return;
      const state = imageUploadKey.getState(editor.state);
      if (!state || !tokens.some(token => state.anchors.has(token))) return;
      editor.view.dispatch(editor.state.tr.setMeta(imageUploadKey, { remove: tokens }).setMeta('addToHistory', false));
    },
    blockAnchors(lines: BlockLine[]): PreviewAnchor[] {
      const selected = new Map<number, number>();
      for (let i = 0; i < lines.length; i += Math.ceil(lines.length / 500)) selected.set(lines[i].index, lines[i].line);
      const anchors: PreviewAnchor[] = [];
      editor.state.doc.forEach((_node, offset, index) => {
        const line = selected.get(index);
        if (line === undefined) return;
        const element = editor.view.nodeDOM(offset);
        if (element instanceof Element) anchors.push({ element, line });
      });
      return anchors;
    },
    suspendDocument(): void {
      cancelPendingRawHtmlEdits();
      beginDocumentLoad();
      cancelScroll();
      suppressChange = true;
      try {
        hideTools();
        const state = editor.state;
        const empty = editor.schema.topNodeType.createAndFill()!;
        // 删空的稿件仍可能通过撤销栈或图片锚点引用旧内容。
        if (!state.doc.eq(empty) || undoDepth(state) || redoDepth(state) || imageAnchorKey.getState(state)?.size
          || imageUploadKey.getState(state)?.anchors.size) resetView(empty);
      } finally {
        suppressChange = loading = false;
      }
    },
    /** 毫秒级载入 Markdown 并重置撤销栈，返回耗时(ms) */
    setMarkdown(md: string, targetScrollTop = 0, cachedDoc?: PMNode): number {
      const t0 = performance.now();
      let doc = cachedDoc;
      if (!doc || doc.type.schema !== editor.schema) {
        // Markdown 解析与 TipTap 建树共用一次图片校验作用域，同一 data:image 不重复扫描，结束后立即释放。
        const parsed = withImageValidationScope(() => createDocument(editorMarkdownHtml(md), editor.schema, {}, {
          errorOnInvalidContent: editor.options.enableContentCheck,
        }));
        // 只在内存中修表、补链接，避免高亮和历史插件处理整篇替换。
        const previous = editor.state;
        const normalizer = previous.reconfigure({ plugins: previous.plugins.filter(p => !!p.spec.appendTransaction) });
        const tr = normalizer.tr.replaceWith(0, normalizer.doc.content.size, parsed)
          .setMeta('preventUpdate', true).setMeta('addToHistory', false);
        doc = normalizer.apply(tr).doc;
      }
      // 新文档准备好后再停用旧表单和图表，解析失败时原视图仍可编辑。
      beginDocumentLoad();
      cancelScroll();
      suppressChange = true;
      try {
        cancelPendingRawHtmlEdits();
        resetView(doc);
        refreshImages();
      } finally {
        suppressChange = false;
        endDocumentLoad(false);
      }
      hideTools();
      const safeTop = Math.max(0, targetScrollTop);
      opts.scrollContainer.scrollTop = safeTop;
      const appliedTop = opts.scrollContainer.scrollTop;
      const token = ++scrollSyncToken;
      updateFocusBlock(editor);
      updateTypewriterLine(editor);
      // 等字体/表格/代码块布局完成后再校正一次，期间用户一旦滚动即放弃
      restoreFrame = requestAnimationFrame(() => {
        restoreFrame = 0;
        if (token === scrollSyncToken && opts.scrollContainer.scrollTop === appliedTop) opts.scrollContainer.scrollTop = safeTop;
      });
      return Math.round((performance.now() - t0) * 10) / 10;
    },
    replaceMarkdownUndoable(md: string): void {
      cancelPendingRawHtmlEdits();
      beginDocumentLoad();
      try {
        const doc = withImageValidationScope(() => createDocument(editorMarkdownHtml(md), editor.schema));
        cancelScroll();
        // 单独记录这一次整篇替换，不和前后紧挨着的输入合并。
        const tr = closeHistory(editor.state.tr).setTime(0);
        tr.replaceWith(0, tr.doc.content.size, doc.content);
        tr.setSelection(startTextSelection(tr.doc));
        tr.setMeta(imageUploadKey, { reset: true });
        editor.view.dispatch(tr);
      } finally {
        endDocumentLoad(true);
      }
    },
    getMarkdown(): string {
      return editorJsonToMarkdown(editor.getJSON());
    },
    getHeadings(): HeadingItem[] {
      const out: HeadingItem[] = [];
      editor.state.doc.descendants((node, pos) => {
        if (node.type.name === 'heading') {
          const text = node.textBetween(0, node.content.size, ' ', leaf => leaf.type.name === 'hardBreak' ? ' ' : '')
            .replace(/\s+/g, ' ').trim();
          if (text) out.push({ level: Number(node.attrs.level || 1), text, pos });
        }
      });
      return out;
    },
    showFindMatch(hit: Range | null): void {
      if (hit) cancelScroll();
      const next = hit ? blockAt(hit.from) : undefined;
      if (found !== next) {
        found?.find(false);
        found = next;
        found?.find(true);
      }
      editor.view.dispatch(editor.state.tr.setMeta(findHighlightKey, hit));
      if (hit) {
        editor.view.dom.querySelector('.find-match')?.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
        located();
      }
    },
    scrollToPos(pos: number): void {
      cancelScroll();
      editor.chain().focus(null, { scrollIntoView: false }).setTextSelection(Math.min(pos + 1, editor.state.doc.content.size)).run();
      try {
        const domAt = editor.view.domAtPos(Math.min(pos + 1, editor.state.doc.content.size));
        const el = domAt.node.nodeType === 1 ? (domAt.node as HTMLElement) : domAt.node.parentElement;
        el?.scrollIntoView({ behavior: 'instant', block: 'center' });
        located();
      } catch {
        // 忽略边界定位异常
      }
    },
    flashHeading(pos: number): void {
      const doc = editor.state.doc;
      if (typeof pos !== 'number' || !Number.isInteger(pos) || pos < 0 || pos >= doc.content.size) return;
      const node = doc.nodeAt(pos);
      if (!node || node.type.name !== 'heading') return; // 无精确锚点就跳过，不按文字猜
      cancelHeadingFlash();
      headingFlashActive = true;
      headingFlashInterrupts.start();
      const range = { from: pos, to: pos + node.nodeSize };
      const setPhase = (phase: 'on' | 'out') => {
        editor.view.dispatch(editor.state.tr.setMeta(jumpFlashKey, { ...range, phase }).setMeta('addToHistory', false));
      };
      setPhase('on');
      headingFlashTimers.push(window.setTimeout(() => {
        if (!headingFlashActive || editor.isDestroyed) return; // 已被编辑/滚动打断
        setPhase('out');
        headingFlashTimers.push(window.setTimeout(() => {
          if (!headingFlashActive || editor.isDestroyed) return;
          headingFlashActive = false;
          headingFlashTimers = [];
          editor.view.dispatch(editor.state.tr.setMeta(jumpFlashKey, null).setMeta('addToHistory', false));
        }, JUMP_FLASH_FADE));
      }, JUMP_FLASH_HOLD));
    },
    clearJumpFlash(): void {
      cancelHeadingFlash();
    },
    refreshFloatingTools(): void {
      tableCtrl.update();
      if (editor.view.hasFocus()) bubbleCtrl.update();
      else bubbleCtrl.hide();
    },
    refreshFocusBlock(): void {
      updateFocusBlock(editor);
      updateTypewriterLine(editor);
    },
    destroy(): void {
      cancelHeadingFlash();
      headingFlashInterrupts.dispose();
      cancelPendingRawHtmlEdits();
      const uploadState = imageUploadKey.getState(editor.state);
      if (uploadState?.anchors.size) {
        opts.onUploadAnchorsLost?.([...uploadState.anchors.values()].map(anchor => ({ token: anchor.token, phase: anchor.phase })));
      }
      cancelScroll();
      opts.scrollContainer.removeEventListener('scroll', onScrollContainerScroll);
      opts.scrollContainer.removeEventListener('wheel', onScrollContainerWheel);
      opts.scrollContainer.removeEventListener('pointerdown', cancelScroll);
      slashCtrl.close();
      tableCtrl.destroy();
      bubbleCtrl.destroy();
      for (const name of inputEvents) editor.view.dom.removeEventListener(name, captureInput, true);
      editor.view.dom.removeEventListener('compositionend', compositionEnd, true);
      editor.view.dom.removeEventListener('blue-diagram-insert-failed', onDiagramToast);
      editor.view.dom.removeEventListener(codeBlockImageBlockedEvent, onCodeBlockImageBlocked);
      editor.destroy();
    },
  };
}
