// 编辑器组装工厂：整合 TipTap 真所见即所得内核、图片自动压缩落盘、专注/打字机模式与大纲提取

import { createDocument, Editor, mergeAttributes, type Range } from '@tiptap/core';
import { closeHistory, isHistoryTransaction, redoDepth, undoDepth } from '@tiptap/pm/history';
import type { Node as PMNode } from '@tiptap/pm/model';
import { isBulkEdit } from './codeHighlight';
import { ReplaceStep } from '@tiptap/pm/transform';
import { EditorState, Plugin, PluginKey, Selection } from '@tiptap/pm/state';
import { Decoration, DecorationSet, type EditorView } from '@tiptap/pm/view';
import StarterKit from '@tiptap/starter-kit';
import Link, { isAllowedUri as defaultLinkIsAllowedUri } from '@tiptap/extension-link';
import Placeholder from '@tiptap/extension-placeholder';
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
import { isMermaidLanguage } from '../services/mermaid';
import { readDiagramTheme } from '../services/mermaidTheme';
import type { DiagramBlock } from './mermaidView';
import { SlashMenuController } from './slash';
import { BubbleToolbarController, TableToolbarController } from './table-bar';
import { bridge, type AppSettings } from '../services/bridge';
import { isAllowedImage, editorJsonToMarkdown, markdownToEditorHtml, type BlockLine, type PreviewAnchor } from '../services/markdown';
import { withImageValidationScope } from '../services/htmlSanitizer';

// 按原文读取图片属性和标题，避免把 001、false 等内容转成数字或布尔值。
function textAttribute(name: string) {
  return { default: null, parseHTML: (element: HTMLElement) => element.getAttribute(name) };
}

const LOCAL_DOC_LINK_RE = /\.(?:md|markdown|mdown|txt)(?:[?#].*)?$/i;

function linkHoverHint(href: string): string {
  return LOCAL_DOC_LINK_RE.test(href) ? 'Ctrl/Cmd + 点击打开文档' : 'Ctrl/Cmd + 点击打开链接';
}

const findHighlightKey = new PluginKey<DecorationSet>('findHighlight');
const imageAnchorKey = new PluginKey<Map<symbol, number>>('imageAnchors');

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

/** 将粘贴的大图在客户端压缩为轻量 WebP（小图或 GIF 保持原样） */
async function compressImageIfNeeded(file: File): Promise<{ name: string; bytes: Uint8Array }> {
  const raw = new Uint8Array(await file.arrayBuffer());
  if (file.type === 'image/gif' || file.type === 'image/svg+xml' || raw.byteLength < 180 * 1024) {
    return { name: file.name || 'image.png', bytes: raw };
  }
  try {
    const bmp = await createImageBitmap(file);
    const maxW = 1920;
    const scale = bmp.width > maxW ? maxW / bmp.width : 1;
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(bmp.width * scale);
    canvas.height = Math.round(bmp.height * scale);
    const ctx = canvas.getContext('2d');
    if (!ctx) return { name: file.name || 'image.png', bytes: raw };
    ctx.drawImage(bmp, 0, 0, canvas.width, canvas.height);
    bmp.close();
    const blob = await new Promise<Blob | null>((res) => canvas.toBlob(res, 'image/webp', 0.86));
    if (!blob || blob.size >= raw.byteLength) {
      return { name: file.name || 'image.png', bytes: raw };
    }
    const base = (file.name || 'image').replace(/\.[^.]+$/, '');
    return { name: `${base}.webp`, bytes: new Uint8Array(await blob.arrayBuffer()) };
  } catch {
    return { name: file.name || 'image.png', bytes: raw };
  }
}

const tableDiagramMessage = '请把光标移到正文再粘贴图表';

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
    loading = true;
    pauseDiagrams();
    documentGeneration++;
    generation++;
  }

  const imageTasks = new Set<Promise<boolean>>();
  async function insertImages(editor: Editor, files: File[], id: symbol) {
    const docPath = opts.getDocPath();
    const tabId = opts.getTabId?.();
    const started = generation;
    const asset = opts.getAssetOptions?.() ?? {};
    const checkTarget = () => {
      if (editor.isDestroyed || started !== generation || opts.getTabId?.() !== tabId || opts.getDocPath() !== docPath) {
        throw new Error('文档已切换，请回到原文重新插入图片');
      }
      const pos = imageAnchorKey.getState(editor.state)?.get(id);
      if (pos === undefined) throw new Error('原插入位置已删除，请重新插入图片');
      return pos;
    };
    const images = [];
    for (const f of files) {
      if (!f.type.startsWith('image/')) continue;
      const { name, bytes } = await compressImageIfNeeded(f);
      checkTarget();
      let src: string;
      if (docPath) {
        const raw = await bridge.saveAsset(docPath, name, bytes, asset);
        if (asset.assetDirMode === 'shared') opts.onSharedAsset?.(docPath);
        src = raw.split('/').map(part => encodeURIComponent(part).replace(/\(/g, '%28').replace(/\)/g, '%29')).join('/');
      } else {
        // 未保存文档先转为 data URL，保存后可继续使用
        const blob = new Blob([bytes as unknown as BlobPart], { type: name.endsWith('.webp') ? 'image/webp' : f.type });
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
    }
    if (!editor.commands.insertContentAt(checkTarget(), images, { updateSelection: false })) {
      throw new Error('请换个位置插入图片');
    }
  }

  function handleImageFiles(editor: Editor, files: File[], pos: number) {
    if (opts.canInsertImage?.() === false) return;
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
  }

  function refreshImages() {
    refreshEditorImages(editor.view.dom, opts.getDocPath());
  }

  const openEditorLink = (href: string) => {
    // 双斜杠链接按 HTTPS 打开，避免把网络地址当成本地共享路径。
    opts.onOpenLink(href.startsWith('//') ? `https:${href}` : href);
  };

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
      TableHeader,
      TableCell,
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
          const data = event.clipboardData;
          if (!opts.onLargePaste || !view.editable || !data?.getData || event.target instanceof HTMLInputElement
            || event.target instanceof HTMLTextAreaElement || Array.from(data.files ?? []).some(f => f.type.startsWith('image/'))) return false;
          const text = data.getData('text/plain');
          if (!text || !opts.onLargePaste(text, view)) return false;
          event.preventDefault();
          return true;
        },
        beforeinput(view, event): boolean {
          // 浏览器菜单触发的撤销和重做也走同一套 HTML 提交检查。
          if (!rawHtmlEdits.size || !view.editable || event.target instanceof HTMLTextAreaElement) return false;
          if (event.inputType !== 'historyUndo' && event.inputType !== 'historyRedo') return false;
          event.preventDefault();
          return event.inputType === 'historyUndo' ? editor.commands.undo() : editor.commands.redo();
        },
      },
      handleKeyDown(_view, event) {
        // 输入法组词期间的按键已在 handleDOMEvents.keydown 中跳过整个 ProseMirror 按键派发。
        if (slashCtrl?.handleKeyDown(event)) return true;
        // 代码块内按 Tab 插入两个空格，不再切走焦点
        if (event.key === 'Tab' && editor.isActive('codeBlock')) {
          event.preventDefault();
          editor.commands.insertContent('  ');
          return true;
        }
        return false;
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
      handlePaste(view, event) {
        const { $from, $to } = view.state.selection;
        if ((inTableCell($from) || inTableCell($to)) && event.clipboardData?.getData && containsDiagram(event.clipboardData)) {
          opts.onToast(tableDiagramMessage);
          return true;
        }
        const files = [...(event.clipboardData?.files || [])].filter((f) => f.type.startsWith('image/'));
        if (files.length) {
          event.preventDefault();
          handleImageFiles(editor, files, view.state.selection.from);
          return true;
        }
        return false;
      },
      handleDrop(view, event) {
        const files = [...(event.dataTransfer?.files || [])].filter((f) => f.type.startsWith('image/'));
        if (files.length) {
          event.preventDefault();
          const drop = view.posAtCoords({ left: event.clientX, top: event.clientY });
          if (drop) handleImageFiles(editor, files, drop.pos);
          return true;
        }
        return false;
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
      if (!suppressChange) {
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
  editor.registerPlugin(imageAnchors);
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
    cancelScroll,
    pauseDiagrams,
    refreshImages,
    hasPendingRawHtmlEdit: () => [...rawHtmlEdits].some(edit => edit.hasChanges()),
    commitPendingRawHtmlEdits: () => [...rawHtmlEdits].every(edit => edit.commit()),
    cancelPendingRawHtmlEdits,
    invalidateImages() { generation++; },
    async waitForImages() { return (await Promise.all(imageTasks)).every(Boolean); },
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
        if (!state.doc.eq(empty) || undoDepth(state) || redoDepth(state) || imageAnchorKey.getState(state)?.size) resetView(empty);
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
        const parsed = withImageValidationScope(() => createDocument(markdownToEditorHtml(md), editor.schema, {}, {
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
        const doc = withImageValidationScope(() => createDocument(markdownToEditorHtml(md), editor.schema));
        cancelScroll();
        // 单独记录这一次整篇替换，不和前后紧挨着的输入合并。
        const tr = closeHistory(editor.state.tr).setTime(0);
        tr.replaceWith(0, tr.doc.content.size, doc.content);
        tr.setSelection(startTextSelection(tr.doc));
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
      cancelPendingRawHtmlEdits();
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
