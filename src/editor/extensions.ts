// 定制 ProseMirror / TipTap 扩展：KaTeX 行内/块级公式、Callout 提示框、增强代码块、可拖拽缩放图片、专业多格式剪贴板

import { type Command, type Editor, Extension, InputRule, Node, mergeAttributes, nodeInputRule } from '@tiptap/core';
import { textblockTypeInputRule } from '@tiptap/core';
import CodeBlock, { type CodeBlockOptions } from '@tiptap/extension-code-block';
import Heading from '@tiptap/extension-heading';
import { codeHighlight } from './codeHighlight';
import { inTableCell } from './mermaidInsert';
import { inInlineCode, isVsCodeSource } from './markdownPaste';
import { isMermaidLanguage } from '../services/mermaid';
import { createDiagramBlock, type DiagramBlock, type DiagramOptions } from './mermaidView';
import Image, { type ImageOptions } from '@tiptap/extension-image';
import { closeHistory, redo, undo } from '@tiptap/pm/history';
import { AllSelection, NodeSelection, Plugin, PluginKey, TextSelection, type EditorState, type Transaction } from '@tiptap/pm/state';
import { liftTarget } from '@tiptap/pm/transform';
import { DOMSerializer, type Node as PMNode } from '@tiptap/pm/model';
import { Decoration, DecorationSet } from '@tiptap/pm/view';
import katex from 'katex';
import { lowlight } from '../services/codeHighlighter';
import { resolveImageDisplaySrc } from '../services/bridge';
import { decodeRawHtmlB64, isAllowedImage, renderRawHtmlPreview } from '../services/markdown';
import { iconSvg } from '../utils/icons';
import { pairAlignBlocks } from '../utils/htmlAlign';

export { lowlight };
const languageName = (lang: string) => isMermaidLanguage(lang) ? 'Mermaid 流程图' : lang || 'plain text';

const CODE_LANGS = [
  '',
  'javascript',
  'typescript',
  'python',
  'bash',
  'shell',
  'yaml',
  'json',
  'html',
  'css',
  'scss',
  'rust',
  'go',
  'java',
  'c',
  'cpp',
  'csharp',
  'php',
  'ruby',
  'swift',
  'kotlin',
  'sql',
  'markdown',
  'mermaid',
  'xml',
  'plaintext',
];

function renderLatex(el: HTMLElement, latex: string, displayMode: boolean) {
  try {
    katex.render(latex || (displayMode ? 'E = mc^2' : 'x'), el, {
      displayMode,
      throwOnError: false,
      strict: false,
    });
  } catch {
    el.textContent = latex;
  }
}

interface MathPopoverSession {
  anchor: HTMLElement;
  displayMode: boolean;
  onSave: (latex: string) => void;
  onCancel?: () => void;
}

/**
 * 原位公式编辑浮层单实例控制器：避免重复绑定事件，支持实时 KaTeX 预览与上下翻转定位
 */
const mathPopoverCtrl = (() => {
  let initialized = false;
  let session: MathPopoverSession | null = null;
  let popoverEl: HTMLElement | null = null;
  let titleEl: HTMLElement | null = null;
  let inputEl: HTMLTextAreaElement | null = null;
  let previewEl: HTMLElement | null = null;
  let saveBtn: HTMLButtonElement | null = null;
  let cancelBtn: HTMLButtonElement | null = null;

  const renderPreview = () => {
    if (!previewEl || !inputEl) return;
    const raw = inputEl.value.trim();
    if (!raw) {
      previewEl.innerHTML = '';
      const tip = document.createElement('span');
      tip.style.cssText = 'color:var(--ui-muted);font-size:12px';
      tip.textContent = session?.displayMode ? '输入 LaTeX 公式实时预览；留空保存将移除公式' : '输入行内公式实时预览；留空保存将移除公式';
      previewEl.appendChild(tip);
      return;
    }
    try {
      katex.render(raw, previewEl, {
        displayMode: Boolean(session?.displayMode),
        throwOnError: true,
        strict: false,
      });
    } catch {
      previewEl.innerHTML = '';
      const err = document.createElement('span');
      err.style.cssText = 'color:var(--ui-muted);font-size:12px';
      err.textContent = 'LaTeX 语法有误，请检查括号或命令拼写';
      previewEl.appendChild(err);
    }
  };

  const close = (restoreFocus: boolean) => {
    const prev = session;
    session = null;
    popoverEl?.classList.add('hidden');
    if (restoreFocus) prev?.onCancel?.();
  };

  const commit = () => {
    if (!session || !inputEl) return;
    const val = inputEl.value;
    const current = session;
    session = null;
    popoverEl?.classList.add('hidden');
    current.onSave(val);
  };

  const ensureDom = (): boolean => {
    popoverEl = document.getElementById('math-popover');
    titleEl = document.getElementById('math-pop-title');
    inputEl = document.getElementById('math-input') as HTMLTextAreaElement | null;
    previewEl = document.getElementById('math-preview');
    saveBtn = document.getElementById('math-save') as HTMLButtonElement | null;
    cancelBtn = document.getElementById('math-cancel') as HTMLButtonElement | null;
    if (!popoverEl || !titleEl || !inputEl || !previewEl || !saveBtn || !cancelBtn) {
      return false;
    }

    if (!initialized) {
      initialized = true;
      inputEl.addEventListener('input', renderPreview);
      inputEl.addEventListener('keydown', (e) => {
        if (!session) return;
        e.stopPropagation();
        if (e.key === 'Escape') {
          e.preventDefault();
          close(true);
        } else if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
          e.preventDefault();
          commit();
        }
      });

      saveBtn.addEventListener('mousedown', (e) => e.preventDefault());
      saveBtn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        commit();
      });

      cancelBtn.addEventListener('mousedown', (e) => e.preventDefault());
      cancelBtn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        close(true);
      });

      document.addEventListener('mousedown', (e) => {
        if (!session || !popoverEl) return;
        const target = e.target;
        if (target instanceof globalThis.Node && popoverEl.contains(target)) return;
        // 点击公式节点自身时交由节点点击逻辑切换或关闭，不提前抢断
        if (target instanceof Element && target.closest('.math-inline, .math-block')) return;
        close(false);
      });

      document.addEventListener('keydown', (e) => {
        if (!session) return;
        if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          close(true);
        }
      });
    }

    return true;
  };

  const positionAt = (anchor: HTMLElement) => {
    if (!popoverEl) return;
    popoverEl.style.visibility = 'hidden';
    popoverEl.classList.remove('hidden');

    const popRect = popoverEl.getBoundingClientRect();
    const popW = popRect.width || 356;
    const popH = popRect.height || 230;
    const anchorRect = anchor.getBoundingClientRect();

    const belowTop = anchorRect.bottom + 8;
    const aboveTop = anchorRect.top - popH - 8;
    let top = belowTop;
    if (belowTop + popH > window.innerHeight - 12 && aboveTop >= 46) {
      top = aboveTop;
    }
    top = Math.max(46, Math.min(top, window.innerHeight - popH - 12));

    const centerLeft = anchorRect.left + anchorRect.width / 2 - popW / 2;
    const left = Math.max(12, Math.min(centerLeft, window.innerWidth - popW - 12));

    popoverEl.style.left = `${Math.round(left)}px`;
    popoverEl.style.top = `${Math.round(top)}px`;
    popoverEl.style.visibility = '';
  };

  return {
    open(next: MathPopoverSession, initialLatex: string) {
      if (!ensureDom() || !titleEl || !inputEl) return;
      session = next;
      titleEl.textContent = next.displayMode ? '块级 LaTeX 公式' : '行内 LaTeX 公式';
      inputEl.value = initialLatex;
      renderPreview();
      positionAt(next.anchor);
      inputEl.focus();
      inputEl.select();
    },
    closeIfAnchor(anchor: HTMLElement) {
      if (session?.anchor === anchor) {
        close(false);
      }
    },
  };
})();

/** 行内数学公式：$E=mc^2$ 所见即所得，点击原地编辑 */
export const MathInline = Node.create({
  name: 'mathInline',
  group: 'inline',
  inline: true,
  atom: true,

  addAttributes() {
    return {
      delim: {
        default: null,
        parseHTML: (el) => el.dataset.delim === 'paren' ? 'paren' : null,
        renderHTML: (attrs) => attrs.delim === 'paren' ? { 'data-delim': 'paren' } : {},
      },
      latex: {
        default: 'E = mc^2',
        parseHTML: (el) => el.getAttribute('data-latex') || el.textContent || '',
        renderHTML: (attrs) => ({ 'data-type': 'math-inline', 'data-latex': attrs.latex }),
      },
    };
  },

  parseHTML() {
    return [{ tag: 'span[data-type="math-inline"]' }];
  },

  renderHTML({ HTMLAttributes }) {
    return ['span', mergeAttributes(HTMLAttributes, { class: 'math-inline' })];
  },

  addInputRules() {
    return [
      nodeInputRule({
        find: /(?<!\$)\$([^$\n]+)\$$/,
        type: this.type,
        getAttributes: (m) => ({ latex: m[1].trim() }),
      }),
    ];
  },

  addNodeView() {
    return ({ node, editor, getPos }) => {
      let currentNode = node;
      const dom = document.createElement('span');
      dom.className = 'math-inline';
      dom.contentEditable = 'false';
      dom.title = '点击编辑行内公式';
      let currentLatex = String(node.attrs.latex || '');
      renderLatex(dom, currentLatex, false);

      dom.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        mathPopoverCtrl.open(
          {
            anchor: dom,
            displayMode: false,
            onSave: (next) => {
              const pos = typeof getPos === 'function' ? getPos() : null;
              if (pos === null || pos === undefined) return;
              const trimmed = next.trim();
              if (!trimmed) {
                editor.chain().focus().deleteRange({ from: pos, to: pos + currentNode.nodeSize }).run();
              } else {
                editor.view.dispatch(
                  editor.state.tr.setNodeMarkup(pos, undefined, { ...currentNode.attrs, latex: trimmed })
                );
                editor.commands.focus();
              }
            },
            onCancel: () => editor.commands.focus(),
          },
          currentLatex
        );
      });

      return {
        dom,
        update(updatedNode) {
          if (updatedNode.type.name !== 'mathInline') return false;
          currentNode = updatedNode;
          const nextLatex = String(updatedNode.attrs.latex || '');
          // 仅位置或选区变化而公式内容未变时跳过重复的 KaTeX DOM 重建。
          if (nextLatex === currentLatex) return true;
          currentLatex = nextLatex;
          renderLatex(dom, currentLatex, false);
          return true;
        },
        destroy() {
          mathPopoverCtrl.closeIfAnchor(dom);
        },
      };
    };
  },
});

/** 块级数学公式：$$...$$ 所见即所得，点击原地编辑 */
export const MathBlock = Node.create({
  name: 'mathBlock',
  group: 'block',
  atom: true,

  addAttributes() {
    return {
      delim: {
        default: null,
        parseHTML: (el) => el.dataset.delim === 'bracket' ? 'bracket' : null,
        renderHTML: (attrs) => attrs.delim === 'bracket' ? { 'data-delim': 'bracket' } : {},
      },
      latex: {
        default: '\\int_{-\\infty}^{+\\infty} e^{-x^2} dx = \\sqrt{\\pi}',
        parseHTML: (el) => el.getAttribute('data-latex') || el.textContent || '',
        renderHTML: (attrs) => ({ 'data-type': 'math-block', 'data-latex': attrs.latex }),
      },
    };
  },

  parseHTML() {
    return [{ tag: 'div[data-type="math-block"]' }];
  },

  renderHTML({ HTMLAttributes }) {
    return ['div', mergeAttributes(HTMLAttributes, { class: 'math-block' })];
  },

  addNodeView() {
    return ({ node, editor, getPos }) => {
      let currentNode = node;
      const dom = document.createElement('div');
      dom.className = 'math-block';
      dom.contentEditable = 'false';
      dom.title = '点击编辑块级公式';
      let currentLatex = String(node.attrs.latex || '');
      renderLatex(dom, currentLatex, true);

      dom.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        mathPopoverCtrl.open(
          {
            anchor: dom,
            displayMode: true,
            onSave: (next) => {
              const pos = typeof getPos === 'function' ? getPos() : null;
              if (pos === null || pos === undefined) return;
              const trimmed = next.trim();
              if (!trimmed) {
                editor.chain().focus().deleteRange({ from: pos, to: pos + currentNode.nodeSize }).run();
              } else {
                editor.view.dispatch(
                  editor.state.tr.setNodeMarkup(pos, undefined, { ...currentNode.attrs, latex: trimmed })
                );
                editor.commands.focus();
              }
            },
            onCancel: () => editor.commands.focus(),
          },
          currentLatex
        );
      });

      return {
        dom,
        update(updatedNode) {
          if (updatedNode.type.name !== 'mathBlock') return false;
          currentNode = updatedNode;
          const nextLatex = String(updatedNode.attrs.latex || '');
          // 仅位置或选区变化而公式内容未变时跳过重复的 KaTeX DOM 重建。
          if (nextLatex === currentLatex) return true;
          currentLatex = nextLatex;
          renderLatex(dom, currentLatex, true);
          return true;
        },
        destroy() {
          mathPopoverCtrl.closeIfAnchor(dom);
        },
      };
    };
  },
});

/* Callout 标签：纯中文，克制优雅 */
const CALLOUT_KINDS = ['note', 'tip', 'warning', 'important', 'caution'] as const;
const CALLOUT_LABELS: Record<string, string> = {
  note: '说明',
  tip: '提示',
  warning: '注意',
  important: '重点',
  caution: '警示',
};
const CALLOUT_ORDER = ['note', 'tip', 'warning', 'important', 'caution'];
const CALLOUT_MARKER_LINE = /^\s*\[!(NOTE|TIP|WARNING|IMPORTANT|CAUTION)\]\s*$/i;

function normalizeCalloutKind(value: unknown): string {
  const kind = String(value ?? '').trim().toLowerCase();
  return (CALLOUT_KINDS as readonly string[]).includes(kind) ? kind : 'note';
}

// 整段标记都在行内代码里时不触发手打转换。
function calloutRangeHasCodeMark(doc: PMNode, from: number, to: number): boolean {
  let found = false;
  doc.nodesBetween(from, to, (node) => {
    if (found) return false;
    if (node.isText && node.marks.some(mark => mark.type.name === 'code' || mark.type.spec.code)) found = true;
    return !node.isText;
  });
  return found;
}

// 首段必须全是普通文字：含图片、公式、硬换行等非文本节点，或行内代码、链接时，不能当作纯标记段处理。
function calloutMarkerParagraphIsPlain(node: PMNode): boolean {
  let plain = true;
  node.forEach(child => {
    if (!child.isText || child.marks.some(mark =>
      mark.type.name === 'code' || mark.type.spec.code || mark.type.name === 'link')) plain = false;
  });
  return plain;
}

/** 精美 Callout 提示框（对应 Markdown `> [!TIP]` 等语法） */
export const Callout = Node.create({
  name: 'callout',
  group: 'block',
  content: 'block+',
  defining: true,

  addAttributes() {
    return {
      kind: {
        default: 'tip',
        parseHTML: (el) => normalizeCalloutKind(el.getAttribute('data-kind')),
        renderHTML: (attrs) => ({ 'data-type': 'callout', 'data-kind': attrs.kind }),
      },
    };
  },

  parseHTML() {
    return [{ tag: 'div[data-type="callout"]' }];
  },

  renderHTML({ HTMLAttributes }) {
    return ['div', mergeAttributes(HTMLAttributes, { class: 'callout-box' }), 0];
  },

  addInputRules() {
    const marker = '(NOTE|TIP|WARNING|IMPORTANT|CAUTION)';
    // 引用块第一段开头输入 `[!KIND] `：把整个引用块原位升级为提示框。
    const convertBlockquote = (props: { state: EditorState; range: { from: number; to: number }; match: RegExpMatchArray }) => {
      const { state, range, match } = props;
      const editor = this.editor;
      if (!editor?.isEditable || editor.view.composing) return null;
      const calloutType = state.schema.nodes.callout;
      if (!calloutType) return null;
      const $start = state.doc.resolve(range.from);
      if ($start.parent.type.name !== 'paragraph') return null;
      if (!calloutMarkerParagraphIsPlain($start.parent)) return null;
      const container = $start.node(-1);
      if (container.type.name !== 'blockquote' || $start.index(-1) !== 0) return null;
      if (inTableCell($start)) return null;
      if (calloutRangeHasCodeMark(state.doc, range.from, range.to)) return null;
      const parent = $start.node(-2);
      const index = $start.index(-2);
      if (!parent.canReplaceWith(index, index + 1, calloutType)) return null;
      const kind = normalizeCalloutKind(match[1]);
      const tr = closeHistory(state.tr).setTime(0);
      const bqPos = $start.before(-1);
      tr.delete(range.from, range.to);
      const blockquote = tr.doc.nodeAt(bqPos);
      if (!blockquote || blockquote.type.name !== 'blockquote') return null;
      tr.replaceWith(bqPos, bqPos + blockquote.nodeSize, calloutType.create({ kind }, blockquote.content));
      tr.setSelection(TextSelection.near(tr.doc.resolve(Math.min(bqPos + 2, tr.doc.content.size)), 1));
      return;
    };
    // 普通段落一次性输入 `> [!KIND] `：直接替换为提示框，不经过引用块。
    const convertParagraph = (props: { state: EditorState; range: { from: number; to: number }; match: RegExpMatchArray }) => {
      const { state, range, match } = props;
      const editor = this.editor;
      if (!editor?.isEditable || editor.view.composing) return null;
      const calloutType = state.schema.nodes.callout;
      if (!calloutType) return null;
      const $start = state.doc.resolve(range.from);
      if ($start.parent.type.name !== 'paragraph') return null;
      if (!calloutMarkerParagraphIsPlain($start.parent)) return null;
      for (let depth = $start.depth - 1; depth > 0; depth--) {
        const name = $start.node(depth).type.name;
        if (name === 'blockquote' || name === 'callout') return null;
      }
      if (inTableCell($start)) return null;
      if (calloutRangeHasCodeMark(state.doc, range.from, range.to)) return null;
      const container = $start.node(-1);
      const index = $start.index(-1);
      if (!container.canReplaceWith(index, index + 1, calloutType)) return null;
      const kind = normalizeCalloutKind(match[1]);
      const tr = closeHistory(state.tr).setTime(0);
      const paraPos = $start.before();
      tr.delete(range.from, range.to);
      const paragraph = tr.doc.nodeAt(paraPos);
      if (!paragraph || paragraph.type.name !== 'paragraph') return null;
      tr.replaceWith(paraPos, paraPos + paragraph.nodeSize, calloutType.create({ kind }, paragraph));
      tr.setSelection(TextSelection.near(tr.doc.resolve(Math.min(paraPos + 2, tr.doc.content.size)), 1));
      return;
    };
    return [
      new InputRule({ find: new RegExp(`^\\[!${marker}\\] $`, 'i'), handler: convertBlockquote }),
      new InputRule({ find: new RegExp(`^> \\[!${marker}\\] $`, 'i'), handler: convertParagraph }),
    ];
  },

  addKeyboardShortcuts() {
    return {
      // 引用块第一段只有 `[!KIND]` 时按回车：升级为提示框，标记段清空或移除。
      Enter: () => {
        const { editor } = this;
        if (!editor.isEditable || editor.view.composing) return false;
        const { state } = editor;
        const { selection } = state;
        if (!selection.empty) return false;
        const { $from } = selection;
        if ($from.parent.type.name !== 'paragraph') return false;
        if ($from.parentOffset !== $from.parent.content.size) return false;
        const container = $from.node(-1);
        if (container.type.name !== 'blockquote' || $from.index(-1) !== 0) return false;
        if (inTableCell($from)) return false;
        if (!calloutMarkerParagraphIsPlain($from.parent)) return false;
        const match = CALLOUT_MARKER_LINE.exec($from.parent.textContent);
        if (!match) return false;
        if (calloutRangeHasCodeMark(state.doc, $from.start(), $from.end())) return false;
        const calloutType = state.schema.nodes.callout;
        const paragraphType = state.schema.nodes.paragraph;
        if (!calloutType || !paragraphType) return false;
        const parent = $from.node(-2);
        const index = $from.index(-2);
        if (!parent.canReplaceWith(index, index + 1, calloutType)) return false;
        const kind = normalizeCalloutKind(match[1]);
        const blockquote = $from.node(-1);
        const bqPos = $from.before(-1);
        const content: PMNode[] = [];
        if (blockquote.childCount === 1) content.push(paragraphType.create());
        else {
          const nextNode = blockquote.child(1);
          // 只有紧跟的节点能直接放文本光标（段落、标题等）才移除标记段；
          // 公式、分隔线、列表、表格等非文本块前面保留一个空段落承接光标，避免覆盖内容或跳出提示框。
          if (!nextNode.isTextblock) content.push(paragraphType.create());
          for (let i = 1; i < blockquote.childCount; i++) content.push(blockquote.child(i));
        }
        const tr = closeHistory(state.tr).setTime(0);
        tr.replaceWith(bqPos, bqPos + blockquote.nodeSize, calloutType.create({ kind }, content));
        tr.setSelection(TextSelection.near(tr.doc.resolve(Math.min(bqPos + 2, tr.doc.content.size)), 1));
        editor.view.dispatch(tr.scrollIntoView());
        return true;
      },
    };
  },

  addNodeView() {
    return ({ node, editor, getPos }) => {
      const dom = document.createElement('div');
      dom.className = 'callout-box';
      let kind = normalizeCalloutKind(node.attrs.kind);
      dom.dataset.kind = kind;

      const head = document.createElement('div');
      head.className = 'callout-head';
      head.contentEditable = 'false';
      head.title = '点击切换提示框类型';
      head.style.cursor = 'pointer';
      head.textContent = CALLOUT_LABELS[kind] || CALLOUT_LABELS.note;
      head.addEventListener('click', () => {
        const pos = typeof getPos === 'function' ? getPos() : null;
        if (pos === null) return;
        const nextKind = CALLOUT_ORDER[(CALLOUT_ORDER.indexOf(kind) + 1) % CALLOUT_ORDER.length];
        editor.view.dispatch(
          editor.state.tr.setNodeMarkup(pos, undefined, { ...node.attrs, kind: nextKind })
        );
      });

      const contentDOM = document.createElement('div');
      dom.append(head, contentDOM);

      return {
        dom,
        contentDOM,
        update(updatedNode) {
          if (updatedNode.type.name !== 'callout') return false;
          kind = normalizeCalloutKind(updatedNode.attrs.kind);
          dom.dataset.kind = kind;
          head.textContent = CALLOUT_LABELS[kind] || CALLOUT_LABELS.note;
          return true;
        },
      };
    };
  },
});

/**
 * 增强标题：沿用 @tiptap/extension-heading 的全部级别、快捷键与输入规则，
 * 额外支持在标题最开头按 Backspace 逐级退回（H6→…→H1→普通段落），其余情况交还原生 Backspace。
 * 输入法组词期间（含 view.composing 尚未翻转的按键）由编辑器宿主在 handleDOMEvents 中整体跳过按键派发。
 */
export const EnhancedHeading = Heading.extend({
  addKeyboardShortcuts() {
    return {
      ...this.parent?.(),
      Backspace: () => {
        const { editor } = this;
        if (!editor.isEditable || editor.view.composing) return false;
        const { state } = editor;
        const { selection } = state;
        const { $from, $to } = selection;
        // 仅接管：折叠选区、光标位于标题最开头，其余（删字、删选区、IME 组词等）一律交还原生行为。
        if (!selection.empty || !$from.sameParent($to)) return false;
        if ($from.parent.type.name !== 'heading' || $from.parentOffset !== 0) return false;
        const level = Number($from.parent.attrs.level) || 1;
        const pos = $from.before();
        if (level > 1) {
          // 只改当前标题节点自身：在引用块/列表等容器里原位降级，不拆外层容器、不并入上一段。
          // closeHistory + setTime(0) 让降级单独成一步撤销记录，不和紧接着输入的文字合并。
          const tr = closeHistory(state.tr).setTime(0);
          tr.setNodeMarkup(pos, undefined, { ...$from.parent.attrs, level: level - 1 });
          editor.view.dispatch(tr);
          return true;
        }
        const paragraph = state.schema.nodes.paragraph;
        if (!paragraph) return false;
        // 确认父容器允许把当前标题原位替换为普通段落，异常 schema 下交还原生处理，避免抛错。
        const container = $from.node($from.depth - 1);
        const index = $from.index($from.depth - 1);
        if (!container.canReplaceWith(index, index + 1, paragraph)) return false;
        editor.view.dispatch(closeHistory(state.tr).setTime(0).setNodeMarkup(pos, paragraph));
        return true;
      },
    };
  },
});

/** 记录当前展开的代码语言下拉关闭回调，确保同一时刻最多展开一个菜单 */
let activeCodeLangClose: (() => void) | null = null;

/** 判断一个文本块内部是否含有图片节点 */
function blockHasImage(block: PMNode): boolean {
  let found = false;
  block.descendants(node => {
    if (node.type.name === 'image') found = true;
  });
  return found;
}

/**
 * 判断文档中 [from, to] 范围所在的文本块里是否含有图片。
 * 光标折叠时检查光标所在的整个文本块；非折叠时逐个检查覆盖到的每个文本块，
 * 遇到非文本块容器继续向下找。
 */
export function rangeHasImageInTextblock(doc: PMNode, from: number, to: number): boolean {
  if (from === to) {
    const $from = doc.resolve(from);
    return $from.parent.isTextblock && blockHasImage($from.parent);
  }
  let found = false;
  doc.nodesBetween(from, to, node => {
    if (found) return false;
    // 非文本块的容器继续向下找，文本块检查内部是否含图片后不再深入。
    if (!node.isTextblock) return true;
    if (blockHasImage(node)) found = true;
    return false;
  });
  return found;
}

/**
 * 判断选区将要转换为代码块的文本块里是否含有图片。
 * 多范围选区（如表格多格选择）逐个检查每一个范围，避免只查主选区漏掉其它单元格；
 * 直接选中图片节点自身时也视为包含图片。
 */
export function selectionHasImageInTextblock(state: EditorState): boolean {
  const { doc, selection } = state;
  if (selection instanceof NodeSelection && selection.node.type.name === 'image') return true;
  return selection.ranges.some(range => rangeHasImageInTextblock(doc, range.$from.pos, range.$to.pos));
}

export function plainLeafText(node: PMNode): string {
  switch (node.type.name) {
    case 'mathInline': return `$${node.attrs.latex ?? ''}$`;
    case 'mathBlock': return `$$${node.attrs.latex ?? ''}$$`;
    case 'rawHtmlBlock': return String(node.attrs.raw ?? '');
    default: return '\n';
  }
}

// 列表项的首段不能直接改成代码块。先把这一项的内容提升一层，保留同级的
// 前后项和本项的子列表，再按事务中更新后的选区查找公式，避免重复映射位置。
function prepareCodeBlock(tr: Transaction) {
  const { $from, $to } = tr.selection;
  if ($from.sameParent($to) && $from.depth >= 2 && !$from.index(-1)
    && ['listItem', 'taskItem'].includes($from.node(-1).type.name)) {
    const range = $from.blockRange(tr.doc.resolve($from.end(-1)));
    const target = range && liftTarget(range);
    if (target == null) return false;
    tr.lift(range, target);
  }
  preserveInlineMath(tr);
  return true;
}

// 命令和围栏输入规则都会转换整个段落，包括光标或选区以外的公式。
function preserveInlineMath(tr: Transaction) {
  const formulas = new Map<number, PMNode>();
  for (const { $from, $to } of tr.selection.ranges) {
    tr.doc.nodesBetween($from.pos, $to.pos, (node, pos) => {
      if (!node.isTextblock) return true;
      node.forEach((child, offset) => {
        if (child.type.name === 'mathInline') formulas.set(pos + 1 + offset, child);
      });
      return false;
    });
  }
  for (const pos of [...formulas.keys()].sort((a, b) => b - a)) {
    const node = formulas.get(pos)!;
    tr.replaceWith(pos, pos + node.nodeSize, tr.doc.type.schema.text(plainLeafText(node)));
  }
}

/** 含图片段落拒绝转代码块时的轻提示事件，由编辑器宿主统一转成提示条 */
export const codeBlockImageBlockedEvent = 'blue-codeblock-image-blocked';

/** 增强代码块：轻量 lowlight 语法高亮 + 可搜索语言弹窗 + 永远复制干净纯代码的一键复制按钮 */
export const EnhancedCodeBlock = CodeBlock.extend<CodeBlockOptions & DiagramOptions>({
  addCommands() {
    const parent = this.parent?.() ?? {};
    const refuse = (editor: Editor, notify: boolean) => {
      if (notify) editor.view.dom.dispatchEvent(new Event(codeBlockImageBlockedEvent));
      return false;
    };
    return {
      ...parent,
      setCodeBlock: attributes => props => {
        // 转成代码块会丢掉段落里的图片，先拒绝并完整保留原文。
        if (selectionHasImageInTextblock(props.state)) return refuse(props.editor, !!props.dispatch);
        if (props.dispatch && !prepareCodeBlock(props.tr)) return false;
        return props.chain().setNode(this.name, attributes).run();
      },
      toggleCodeBlock: attributes => props => {
        // 多范围选区（如表格多格）不视为已在代码块内，仍需按全部选中文本块检查图片；
        // 已在代码块中时是切回普通段落，直接放行。
        const { $from, $to, ranges } = props.state.selection;
        const inCodeBlock = ranges.length === 1 && $from.parent.type.name === 'codeBlock' && $from.sameParent($to);
        if (!inCodeBlock && selectionHasImageInTextblock(props.state)) return refuse(props.editor, !!props.dispatch);
        if (!inCodeBlock && props.dispatch && !prepareCodeBlock(props.tr)) return false;
        return props.chain().toggleNode(this.name, 'paragraph', attributes).run();
      },
    };
  },
  addKeyboardShortcuts() {
    return {
      ...this.parent?.(),
      ArrowUp: () => {
        const { state, view } = this.editor;
        const { $from, empty } = state.selection;
        if (!view.editable || !empty || $from.pos !== 1 || $from.parent.type !== this.type) return false;
        const tr = closeHistory(state.tr).setTime(0).insert(0, state.schema.nodes.paragraph.create());
        view.dispatch(tr.setSelection(TextSelection.create(tr.doc, 1)).scrollIntoView());
        return true;
      },
      'Mod-a': () => {
        const { state, view } = this.editor;
        const { $from, $to, from, to } = state.selection;
        if ($from.parent.type !== this.type || !$from.sameParent($to)) return false;
        const block = view.nodeDOM($from.before());
        if (block instanceof HTMLElement && block.querySelector('pre')?.hidden) return false;
        const start = $from.start(), end = $from.end();
        if (start === end || (from === start && to === end)) return false;
        view.dispatch(state.tr.setSelection(TextSelection.create(state.doc, start, end)));
        return true;
      },
    };
  },
  addProseMirrorPlugins() {
    const plugins = this.parent?.() ?? [];
    for (const plugin of plugins) {
      const pasteCode = plugin.props.handlePaste;
      if (pasteCode) plugin.props.handlePaste = (view, event, slice) =>
        isVsCodeSource(event) && pasteCode.call(plugin, view, event, slice);
    }
    return [...plugins, codeHighlight(lowlight)];
  },
  addInputRules() {
    // 内建围栏规则只认全小写语言名（```([a-z]+)? 与 ~~~([a-z]+)?），已完整覆盖小写 mermaid；
    // 附带的大小写不敏感规则只负责混合大小写写法，避免小写输入被拦下后两条规则各提示一次。
    const builtIn = this.parent?.() ?? [];
    const rules = [...builtIn, textblockTypeInputRule({
      find: /^(?:```|~~~)(mermaid)\s$/i,
      type: this.type,
      getAttributes: match => ({ language: match[1] }),
    })];
    return rules.map((rule, index) => new InputRule({
      find: rule.find,
      handler: props => {
        if (index >= builtIn.length && props.match[1] === 'mermaid') return null;
        // 表格内禁止用输入规则直接生成 Mermaid 代码块。
        if (isMermaidLanguage(props.match[1]) && inTableCell(props.state.selection.$from)) return null;
        // 输入围栏符号会把当前段落转成代码块，段内含图片时必须拦下，保留刚输入的内容和图片。
        if (rangeHasImageInTextblock(props.state.doc, props.range.from, props.range.to)) {
          this.editor?.view?.dom.dispatchEvent(new Event(codeBlockImageBlockedEvent));
          return null;
        }
        // 围栏在段首，后面的公式替换成文字不改变围栏的坐标。
        preserveInlineMath(props.state.tr);
        return rule.handler(props);
      },
    }));
  },
  addNodeView() {
    return ({ node, editor, getPos }) => {
      let currentNode = node;
      let menuOpen = false;
      let filteredLangs: string[] = [];
      let selIdx = 0;

      const dom = document.createElement('div');
      dom.className = 'code-block-wrap';

      const head = document.createElement('div');
      head.className = 'code-block-head';
      head.contentEditable = 'false';

      // 自绘可搜索代码语言弹出菜单（结构严格匹配 .code-lang-wrap -> .code-lang-btn + .code-lang-menu）
      const langWrap = document.createElement('div');
      langWrap.className = 'code-lang-wrap';

      const langBtn = document.createElement('button');
      langBtn.type = 'button';
      langBtn.className = 'code-lang-btn';
      langBtn.setAttribute('aria-haspopup', 'listbox');
      langBtn.setAttribute('aria-expanded', 'false');
      langBtn.setAttribute('aria-label', '选择代码语言');

      const langLabel = document.createElement('span');
      const langChevron = document.createElement('span');
      langChevron.innerHTML = iconSvg('chevronDown', 12);
      langBtn.append(langLabel, langChevron);

      const syncLangBtnText = (lang: string) => {
        langLabel.textContent = languageName(lang);
      };
      syncLangBtnText(String(node.attrs.language || ''));

      const langMenu = document.createElement('div');
      langMenu.className = 'code-lang-menu hidden';
      langMenu.setAttribute('role', 'listbox');
      langMenu.setAttribute('aria-label', '代码语言列表');

      const searchInput = document.createElement('input');
      searchInput.type = 'search';
      searchInput.className = 'code-lang-search';
      searchInput.placeholder = '搜索语言…';
      searchInput.setAttribute('aria-label', '搜索代码语言');
      searchInput.style.flexShrink = '0';
      langMenu.appendChild(searchInput);

      const getAllLangs = (): string[] => {
        const cur = String(currentNode.attrs.language || '');
        return cur && !isMermaidLanguage(cur) && !CODE_LANGS.includes(cur) ? [cur, ...CODE_LANGS] : CODE_LANGS;
      };

      const updateOptionHighlight = () => {
        const optEls = langMenu.querySelectorAll<HTMLButtonElement>('.code-lang-opt');
        optEls.forEach((btn, idx) => {
          btn.classList.toggle('sel', idx === selIdx);
        });
        optEls[selIdx]?.scrollIntoView({ block: 'nearest' });
      };

      const closeMenu = (restoreEditorFocus = false) => {
        if (!menuOpen) return;
        menuOpen = false;
        langMenu.classList.add('hidden');
        langBtn.setAttribute('aria-expanded', 'false');
        document.removeEventListener('mousedown', onDocMouseDown);
        if (activeCodeLangClose === closeCurrent) {
          activeCodeLangClose = null;
        }
        if (restoreEditorFocus) {
          editor.commands.focus();
        }
      };

      const closeCurrent = () => closeMenu(false);

      const applyLanguage = (lang: string) => {
        const pos = getPos();
        closeMenu(false);
        if (pos == null || !editor.isEditable || lang === (currentNode.attrs.language || '')
          || (lang === 'mermaid' && isMermaidLanguage(currentNode.attrs.language))) return;
        if (isMermaidLanguage(lang) && inTableCell(editor.state.doc.resolve(pos))) {
          editor.view.dom.dispatchEvent(new Event('blue-diagram-insert-failed'));
          return;
        }
        editor.view.focus();
        editor.view.dispatch(
          editor.state.tr.setNodeMarkup(pos, undefined, { ...currentNode.attrs, language: lang })
        );
      };

      const renderOptions = (query: string) => {
        langMenu.querySelectorAll('.code-lang-opt').forEach((el) => el.remove());
        const q = query.trim().toLowerCase();
        const curLang = isMermaidLanguage(currentNode.attrs.language) ? 'mermaid' : String(currentNode.attrs.language || '');
        const base = getAllLangs();
        filteredLangs = q
          ? base.filter(l => (l === 'mermaid' ? 'mermaid 流程图 图表' : languageName(l).toLowerCase()).includes(q))
          : base;

        // 若用户输入了列表中没有的语言名称，允许直接按输入应用
        if (q && !/\p{Script=Han}/u.test(q) && !filteredLangs.includes(q)) {
          filteredLangs = [...filteredLangs, q];
        }

        const activeIdx = filteredLangs.indexOf(curLang);
        selIdx = activeIdx >= 0 ? activeIdx : 0;

        filteredLangs.forEach((l, idx) => {
          const opt = document.createElement('button');
          opt.type = 'button';
          opt.className = 'code-lang-opt';
          if (l === curLang) opt.classList.add('active');
          if (idx === selIdx) opt.classList.add('sel');
          opt.style.flexShrink = '0';
          opt.setAttribute('role', 'option');
          opt.setAttribute('aria-selected', String(l === curLang));
          opt.textContent = languageName(l);
          opt.addEventListener('mousedown', (e) => {
            e.preventDefault();
            e.stopPropagation();
            applyLanguage(l);
          });
          langMenu.appendChild(opt);
        });
      };

      const onDocMouseDown = (e: MouseEvent) => {
        const target = e.target;
        if (target instanceof globalThis.Node && langWrap.contains(target)) return;
        closeMenu(false);
      };

      const openMenu = () => {
        if (activeCodeLangClose && activeCodeLangClose !== closeCurrent) {
          activeCodeLangClose();
        }
        menuOpen = true;
        activeCodeLangClose = closeCurrent;
        searchInput.value = '';
        renderOptions('');
        langMenu.classList.remove('hidden');
        langBtn.setAttribute('aria-expanded', 'true');
        document.addEventListener('mousedown', onDocMouseDown);
        searchInput.focus();
        langMenu.querySelector<HTMLElement>('.code-lang-opt.active')?.scrollIntoView({ block: 'nearest' });
      };

      langBtn.addEventListener('mousedown', (e) => {
        e.preventDefault();
        e.stopPropagation();
      });
      langBtn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        if (!editor.isEditable) return;
        if (menuOpen) closeMenu(false);
        else openMenu();
      });

      searchInput.addEventListener('input', () => {
        renderOptions(searchInput.value);
      });
      searchInput.addEventListener('keydown', (e) => {
        e.stopPropagation();
        if (e.key === 'ArrowDown') {
          e.preventDefault();
          if (filteredLangs.length) {
            selIdx = (selIdx + 1) % filteredLangs.length;
            updateOptionHighlight();
          }
        } else if (e.key === 'ArrowUp') {
          e.preventDefault();
          if (filteredLangs.length) {
            selIdx = (selIdx - 1 + filteredLangs.length) % filteredLangs.length;
            updateOptionHighlight();
          }
        } else if (e.key === 'Enter') {
          e.preventDefault();
          if (filteredLangs.length) {
            applyLanguage(filteredLangs[selIdx] ?? '');
          }
        } else if (e.key === 'Escape') {
          e.preventDefault();
          closeMenu(true);
        }
      });

      langWrap.append(langBtn, langMenu);

      // 复制按钮带 SVG 图标状态切换
      const copyBtn = document.createElement('button');
      copyBtn.type = 'button';
      copyBtn.className = 'code-copy-btn';
      copyBtn.setAttribute('aria-label', '复制代码');
      copyBtn.title = '复制代码';
      // 纯图标：成功/失败瞬时切换图标，文字保留在 title 与 aria 上。
      const setCopyState = (state: 'idle' | 'ok' | 'err') => {
        copyBtn.innerHTML = iconSvg(state === 'ok' ? 'check' : state === 'err' ? 'close' : 'copy', 13);
      };
      setCopyState('idle');

      let resetTimer: number | undefined;
      copyBtn.addEventListener('mousedown', (e) => e.preventDefault());
      copyBtn.addEventListener('click', async (e) => {
        e.preventDefault();
        e.stopPropagation();
        const codeText = currentNode.textContent.replace(/\n$/, '');
        try {
          await navigator.clipboard.writeText(codeText);
          setCopyState('ok');
        } catch {
          setCopyState('err');
        }
        window.clearTimeout(resetTimer);
        resetTimer = window.setTimeout(() => setCopyState('idle'), 1600);
      });

      head.append(langWrap, copyBtn);

      const pre = document.createElement('pre');
      const code = document.createElement('code');
      pre.appendChild(code);
      dom.append(head, pre);

      let diagram: DiagramBlock | undefined;
      const syncDiagram = (first: boolean) => {
        const lang = currentNode.attrs.language;
        if (isMermaidLanguage(lang)) {
          if (diagram) diagram.update(currentNode.textContent, lang);
          else {
            diagram = createDiagramBlock(editor, getPos, dom, head, pre, this.options, currentNode.textContent, lang, !first);
            // 全文全选时保留预览，普通跨块选区仍可临时显示源码。
            const select = diagram.selection;
            diagram.selection = entering => pre.hidden && editor.state.selection instanceof AllSelection
              ? undefined : select(entering);
          }
        } else if (diagram) {
          closeCurrent();
          diagram.destroy();
          diagram = undefined;
        }
      };
      syncDiagram(true);
      const control = (target: globalThis.Node) => head.contains(target)
        || (target instanceof Element && !!target.closest('.blue-diagram, .blue-diagram-status'));
      return {
        dom,
        contentDOM: code,
        stopEvent: event => event.target instanceof globalThis.Node && control(event.target),
        ignoreMutation: m => m.type !== 'selection' && !code.contains(m.target) && (control(m.target)
          || (m.type === 'attributes' && ((m.target === pre && m.attributeName === 'hidden')
            || (m.target === dom && ['class', 'data-blue-diagram'].includes(m.attributeName || ''))))),
        update(updatedNode) {
          if (updatedNode.type.name !== 'codeBlock') return false;
          currentNode = updatedNode;
          syncDiagram(false);
          syncLangBtnText(String(updatedNode.attrs.language || ''));
          return true;
        },
        destroy() {
          diagram?.destroy();
          window.clearTimeout(resetTimer);
          closeMenu(false);
        },
      };
    };
  },
});

/** 可拖拽缩放图片（支持本地相对路径解析 + 右下角拖动实时调宽） */
// 编辑器可能复用上篇文档的节点。只刷新显示地址，不把绝对路径写回正文。
const imageSources = new WeakMap<HTMLImageElement, string>();
function displayImage(img: HTMLImageElement, src: string, path: string | null) {
  imageSources.set(img, src);
  if (!isAllowedImage(src)) return img.removeAttribute('src');
  const url = resolveImageDisplaySrc(src, path);
  if (url !== img.getAttribute('src')) img.src = url;
}

export function refreshEditorImages(root: HTMLElement, path: string | null) {
  root.querySelectorAll('img').forEach(img => {
    const src = imageSources.get(img);
    if (src) displayImage(img, src, path);
  });
}

export const ResizableImage = Image.extend<ImageOptions & { getDocPath?: () => string | null }>({
  addInputRules() {
    // Tiptap 的图片规则第 3 个捕获组是 src。建节点前拒绝，才能保留原文。
    return this.parent().map(rule => new InputRule({
      find: rule.find,
      handler: props => isAllowedImage(props.match[3]) ? rule.handler(props) : null,
    }));
  },
  parseHTML() {
    return [{ tag: 'img[src]', getAttrs: el => isAllowedImage(el.getAttribute('src') || '') ? {} : false }];
  },
  renderHTML({ HTMLAttributes }) {
    // 复制或导出时也校验，避免手输的图片语法绕过粘贴检查。
    if (!isAllowedImage(String(HTMLAttributes.src || ''))) return ['span', {}, String(HTMLAttributes.alt || '')];
    return ['img', mergeAttributes(this.options.HTMLAttributes, HTMLAttributes)];
  },
  addOptions() {
    return {
      ...this.parent?.(),
      getDocPath: (): string | null => null,
    };
  },

  addAttributes() {
    return {
      ...this.parent?.(),
      width: {
        default: null,
        parseHTML: (el) => el.getAttribute('width') || el.style.width || null,
        renderHTML: (attrs) => (attrs.width ? { width: attrs.width } : {}),
      },
    };
  },

  addNodeView() {
    return ({ node, editor, getPos }) => {
      let currentNode = node;
      const wrap = document.createElement('span');
      wrap.className = 'resizable-img-wrap';
      wrap.contentEditable = 'false';

      const img = document.createElement('img');
      const applySrc = (n: typeof node) => {
        const rawSrc = String(n.attrs.src || '');
        const docPath = this.options.getDocPath?.() ?? null;
        displayImage(img, rawSrc, docPath);
        img.alt = String(n.attrs.alt || '');
        if (n.attrs.width) img.style.width = `${parseInt(String(n.attrs.width), 10)}px`;
        else img.style.width = '';
      };
      applySrc(node);

      const handle = document.createElement('span');
      handle.className = 'img-resize-handle';
      handle.title = '拖动缩放图片宽度';

      handle.addEventListener('mousedown', (e) => {
        e.preventDefault();
        e.stopPropagation();
        const startX = e.clientX;
        const startW = img.getBoundingClientRect().width || 320;
        let finalW = Math.round(startW);

        const onMove = (mv: MouseEvent) => {
          finalW = Math.max(80, Math.min(760, Math.round(startW + (mv.clientX - startX))));
          img.style.width = `${finalW}px`;
        };
        const onUp = () => {
          window.removeEventListener('mousemove', onMove);
          window.removeEventListener('mouseup', onUp);
          const pos = typeof getPos === 'function' ? getPos() : null;
          if (pos !== null) {
            // 只改 width 属性，不整节点替换：异步回填外链后再撤销缩放，不会把 src 滚回旧本地路径
            editor.view.dispatch(editor.state.tr.setNodeAttribute(pos, 'width', String(finalW)));
          }
        };
        window.addEventListener('mousemove', onMove);
        window.addEventListener('mouseup', onUp);
      });

      wrap.append(img, handle);

      return {
        dom: wrap,
        update(updatedNode) {
          if (updatedNode.type.name !== 'image') return false;
          currentNode = updatedNode;
          applySrc(updatedNode);
          return true;
        },
      };
    };
  },
});

interface BreakOptions { getSoftLineBreaks?: () => boolean }
const breakKey = new PluginKey<{ on: boolean; decorations: DecorationSet }>('lineBreakDisplay');

// 连续徽章/小图段落：只含行内图片与软换行（或纯空白文本），至少两张图才按横排处理。
function isBadgeRow(node: PMNode): boolean {
  if (node.type.name !== 'paragraph') return false;
  let images = 0;
  for (const child of node.content.content) {
    if (child.type.name === 'image') images++;
    else if (child.type.name === 'hardBreak' && child.attrs.soft === true) continue;
    else if (child.type.name === 'text' && !String(child.text ?? '').trim()) continue;
    else return false;
  }
  return images >= 2;
}

function blockDecorations(doc: PMNode, join: boolean, from = 0, to = doc.content.size) {
  const items: Decoration[] = [];
  doc.nodesBetween(from, to, (node, pos) => {
    if (node.type.name === 'hardBreak') {
      if (join && node.attrs.soft === true) {
        items.push(Decoration.node(pos, pos + node.nodeSize, { class: 'blue-soft-joined' }, { join: true }));
      }
    } else if (node.type.name === 'rawHtmlBlock') {
      if (join && /<details\b/i.test(node.attrs.raw)) {
        items.push(Decoration.node(pos, pos + node.nodeSize, { class: 'blue-details-joined' }, { details: true }));
      }
    } else if (isBadgeRow(node)) {
      items.push(Decoration.node(pos, pos + node.nodeSize, { class: 'blue-img-row' }, { row: true }));
    }
  });
  return items;
}

// README 的 <div align="center"> 与 </div> 常被空行拆成两个原始 HTML 块。
// 浏览器会按未闭合标签把中间内容归入居中区域，这里在编辑器里还原同一语义：
// 与发布/导出共用 pairAlignBlocks（按真实 HTML 词法扫描块内全部结构性标签并栈式配对）：
// 块内混入正文的内层开标签（如 <div>\n内层\n）同样入栈消耗后面的 </div>，不会错关外层；
// 只有确实闭合的居中标签才给中间块加居中装饰，未闭合的不影响后文。
function alignDecorations(doc: PMNode): DecorationSet {
  const blocks: { node: PMNode; pos: number }[] = [];
  const raws: (string | undefined)[] = [];
  doc.forEach((node, pos) => {
    blocks.push({ node, pos });
    raws.push(node.type.name === 'rawHtmlBlock' ? String(node.attrs.raw ?? '') : undefined);
  });
  const regions = pairAlignBlocks(raws);
  const items: Decoration[] = [];
  if (!regions.length) return DecorationSet.create(doc, items);
  // 用差分数组一次扫描标记所有被任一已闭合居中区间覆盖的顶层块（含嵌套区间）。
  const diff = new Int32Array(blocks.length + 1);
  for (const region of regions) {
    if (region.close <= region.open + 1) continue;
    diff[region.open + 1]++;
    diff[region.close]--;
  }
  let depth = 0;
  for (let i = 0; i < blocks.length; i++) {
    depth += diff[i];
    if (depth <= 0) continue;
    const { node, pos } = blocks[i];
    items.push(Decoration.node(pos, pos + node.nodeSize, { class: 'blue-align-center' }));
  }
  return DecorationSet.create(doc, items);
}

const alignKey = new PluginKey<DecorationSet>('htmlAlignRegion');
export const HtmlAlignRegion = Extension.create({
  name: 'htmlAlignRegion',
  addProseMirrorPlugins() {
    return [new Plugin({
      key: alignKey,
      state: {
        init: (_, state) => alignDecorations(state.doc),
        apply(tr, prev) { return tr.docChanged ? alignDecorations(tr.doc) : prev; },
      },
      props: { decorations: state => alignKey.getState(state) },
    })];
  },
});

function mapBlockDecorations(tr: Transaction, old: DecorationSet, join: boolean) {
  const { doc, mapping } = tr;
  // 每步的位置先映射到最终文档，扩到完整文本块（含块本身）后再重扫。属性变更可能没有映射范围。
  const ranges: { from: number; to: number }[] = [];
  mapping.maps.forEach((map, i) => {
    const rest = mapping.slice(i + 1);
    map.forEach((_a, _b, start, end) => {
      const left = doc.resolve(rest.map(start, -1));
      const right = doc.resolve(rest.map(end, 1));
      ranges.push({ from: left.parent.isTextblock ? left.before() : left.pos, to: right.parent.isTextblock ? right.after() : right.pos });
    });
  });
  if (!ranges.length || ranges.some(r => r.from > r.to || (!r.from && r.to === doc.content.size))) {
    return DecorationSet.create(doc, blockDecorations(doc, join));
  }
  let mapped = old.map(mapping, doc);
  for (const { from, to } of ranges) {
    if (from === to) continue;
    mapped = mapped.remove(mapped.find(from, to).filter(d => d.from < to && d.to > from));
    mapped = mapped.add(doc, blockDecorations(doc, join, from, to));
  }
  return mapped;
}

// 保留 StarterKit 的换行命令、快捷键和剪贴板序列化，只切换节点的显示方式。
export const LineBreakDisplay = Extension.create<BreakOptions>({
  name: 'lineBreakDisplay',
  addGlobalAttributes() {
    return [{ types: ['hardBreak'], attributes: {
      soft: {
        default: false,
        parseHTML: el => el.getAttribute('data-blue-soft') === '1',
        renderHTML: attrs => attrs.soft === true ? { 'data-blue-soft': '1' } : {},
      },
    } }];
  },
  addProseMirrorPlugins() {
    // on = 保留软换行（默认）。徽章行装饰在两种模式下都需要：preserve 隐藏软换行折行，join 本就同排。
    const initial = (doc: PMNode, on: boolean) => ({
      on, decorations: DecorationSet.create(doc, blockDecorations(doc, !on)),
    });
    return [new Plugin({
      key: breakKey,
      state: {
        init: (_, state) => initial(state.doc, this.options.getSoftLineBreaks?.() !== false),
        apply(tr, prev) {
          const change = tr.getMeta(breakKey);
          if (change) return initial(tr.doc, change.on);
          if (!tr.docChanged) return prev;
          return { on: prev.on, decorations: mapBlockDecorations(tr, prev.decorations, !prev.on) };
        },
      },
      props: {
        decorations: state => breakKey.getState(state)?.decorations,
        nodeViews: {
          hardBreak(node, _view, _pos, decorations) {
            const joined = decorations.some(d => d.spec.join);
            const dom = document.createElement(joined ? 'span' : 'br');
            if (node.attrs.soft === true) dom.dataset.blueSoft = '1';
            if (joined) {
              dom.contentEditable = 'false';
              dom.textContent = ' ';
            }
            return { dom, update: (next, decos) => node.sameMarkup(next) && joined === decos.some(d => d.spec.join) };
          },
        },
      },
    })];
  },
});

const pendingBreakMode = new WeakMap<Editor, boolean>();
export function refreshLineBreakDisplay(editor: Editor, on: boolean) {
  if (editor.isDestroyed) return;
  if (editor.view.composing) {
    if (!pendingBreakMode.has(editor)) {
      editor.view.dom.addEventListener('compositionend', () => queueMicrotask(() => {
        const last = pendingBreakMode.get(editor);
        if (last !== undefined) refreshLineBreakDisplay(editor, last);
      }), { once: true });
    }
    pendingBreakMode.set(editor, on);
    return;
  }
  pendingBreakMode.delete(editor);
  editor.view.dispatch(editor.state.tr.setMeta(breakKey, { on }).setMeta('addToHistory', false));
}

export interface RawHtmlEdit {
  hasChanges(): boolean;
  affectedBy(tr: Transaction): boolean;
  commit(): boolean;
  cancel(): void;
}

export interface RawHtmlBlockOptions extends BreakOptions {
  getTabId?: () => string;
  getGeneration?: () => number;
  edits?: Set<RawHtmlEdit>;
  onEditChange?: () => void;
  getDocPath?: () => string | null;
  onOpenLink?: (href: string) => void;
}

/** 安全内嵌 HTML 块：默认渲染白名单预览，悬停可切到源码编辑，原始 HTML 无损回写 */
export const RawHtmlBlock = Node.create<RawHtmlBlockOptions>({
  name: 'rawHtmlBlock',
  group: 'block',
  atom: true,
  selectable: true,
  isolating: true,

  addOptions() {
    return {
      getDocPath: () => null,
    };
  },

  addAttributes() {
    return {
      raw: {
        default: '',
        parseHTML: (el: HTMLElement) => {
          const b64 = el.getAttribute('data-raw-b64');
          if (b64) return decodeRawHtmlB64(b64);
          return el.getAttribute('data-raw') || '';
        },
        renderHTML: (attrs: Record<string, unknown>) => ({ 'data-raw': attrs.raw ?? '' }),
      },
    };
  },

  parseHTML() {
    return [{ tag: 'div[data-type="raw-html-block"]' }];
  },

  renderHTML({ HTMLAttributes }) {
    return ['div', mergeAttributes(HTMLAttributes, {
      'data-type': 'raw-html-block',
      class: 'raw-html-block',
    })];
  },

  addCommands() {
    const { edits } = this.options;
    const history = (command: typeof undo): Command => ({ editor, state, tr, dispatch, view }) => {
      if (!dispatch || !edits?.size) return command(state, dispatch);
      // 先看历史操作会替换哪些块，其他段落的撤销不打断源码编辑。
      tr.setMeta('preventDispatch', true);
      return command(editor.state, change => {
        const affected = [...edits].filter(edit => edit.hasChanges() && edit.affectedBy(change));
        if (!affected.length) return view.dispatch(change);
        // 提交会改变历史，旧事务不能再用。新输入会取代原来的重做分支。
        if (affected.every(edit => edit.commit()) && command === undo) undo(editor.state, view.dispatch);
      });
    };
    return { undo: () => history(undo), redo: () => history(redo) };
  },

  addNodeView() {
    const nodeOptions = this.options;
    return ({ node, editor, getPos }) => {
      let currentNode = node;

      const dom = document.createElement('div');
      dom.className = 'raw-html-block';
      dom.dataset.type = 'raw-html-block';
      dom.contentEditable = 'false';

      const preview = document.createElement('div');
      preview.className = 'raw-html-block-preview';

      const editBtn = document.createElement('button');
      editBtn.type = 'button';
      editBtn.className = 'raw-html-edit-btn';
      editBtn.textContent = 'HTML';
      editBtn.title = '编辑 HTML 源码';

      const editWrap = document.createElement('div');
      editWrap.className = 'raw-html-editor';
      editWrap.hidden = true;

      let active: (RawHtmlEdit & { isCurrent(): boolean }) | undefined;
      let destroyed = false;
      dom.append(preview, editBtn, editWrap);

      let deferredPreview = false;
      const renderPreview = () => {
        deferredPreview = false;
        const raw = String(currentNode.attrs.raw || '');
        const open = preview.querySelector('details')?.open;
        preview.innerHTML = renderRawHtmlPreview(raw, undefined, nodeOptions.getSoftLineBreaks?.() !== false);
        const details = preview.querySelector('details');
        if (details && open !== undefined) details.open = open;
        preview.querySelectorAll<HTMLImageElement>('img[src]').forEach(img =>
          displayImage(img, img.getAttribute('src')!, nodeOptions.getDocPath?.() ?? null));
        // 纯不可见锚点不留大空白，方便阅读又保留锚点能力
        dom.classList.toggle('is-anchor-only', /^(?:\s*<a\b[^>]*>\s*<\/a>\s*)+$/i.test(raw));
      };
      renderPreview();

      const enterEdit = () => {
        if (active || destroyed) return;
        const owner = nodeOptions.getTabId?.() ?? nodeOptions.getDocPath?.();
        const generation = nodeOptions.getGeneration?.();
        const original = currentNode;
        const textarea = document.createElement('textarea');
        textarea.className = 'raw-html-source';
        textarea.spellcheck = false;
        textarea.setAttribute('aria-label', 'HTML 源码');
        textarea.value = String(original.attrs.raw || '');
        const initial = textarea.value;

        // 每次打开都用新控件，旧按钮和延迟到达的输入事件不能操作下一次编辑。
        const isCurrent = () => active === edit && original === currentNode &&
          generation === nodeOptions.getGeneration?.() && owner === (nodeOptions.getTabId?.() ?? nodeOptions.getDocPath?.());
        const cancel = () => {
          if (active !== edit) return;
          active = undefined;
          nodeOptions.edits?.delete(edit);
          textarea.value = '';
          editWrap.replaceChildren();
          dom.classList.remove('is-editing');
          editWrap.hidden = true;
          preview.hidden = false;
          editBtn.hidden = false;
          if (deferredPreview && !destroyed) renderPreview();
        };
        const hasChanges = () => isCurrent() && textarea.value !== initial;
        const affectedBy = (tr: Transaction) => {
          const pos = typeof getPos === 'function' ? getPos() : null;
          if (pos == null) return true;
          const mapped = tr.mapping.mapResult(pos);
          return mapped.deleted || tr.doc.nodeAt(mapped.pos) !== tr.before.nodeAt(pos);
        };
        const commit = () => {
          const pos = isCurrent() && typeof getPos === 'function' ? getPos() : null;
          if (pos == null || !editor.state.doc.nodeAt(pos)?.eq(original)) {
            cancel();
            return false;
          }
          const raw = textarea.value;
          cancel();
          if (raw !== initial) {
            const tr = closeHistory(editor.state.tr).setTime(0);
            editor.view.dispatch(tr.setNodeMarkup(pos, undefined, { ...original.attrs, raw }));
          }
          return true;
        };
        const edit = { isCurrent, hasChanges, affectedBy, commit, cancel };
        active = edit;
        nodeOptions.edits?.add(edit);
        const discard = () => {
          const changed = hasChanges();
          cancel();
          if (changed) nodeOptions.onEditChange?.();
        };
        textarea.addEventListener('input', () => {
          if (isCurrent()) nodeOptions.onEditChange?.();
        });
        textarea.addEventListener('keydown', (e) => {
          e.stopPropagation();
          if (e.isComposing || e.keyCode === 229) return;
          if (e.key === 'Escape' || ((e.ctrlKey || e.metaKey) && e.key === 'Enter')) {
            e.preventDefault();
            if (e.key === 'Escape') discard();
            else commit();
          }
        });
        const actions = document.createElement('div');
        actions.className = 'raw-html-actions';
        for (const [name, label, action] of [['save', '完成', commit], ['cancel', '取消', discard]] as const) {
          const button = document.createElement('button');
          button.type = 'button';
          button.className = `raw-html-${name}`;
          button.textContent = label;
          button.addEventListener('mousedown', e => e.preventDefault());
          button.addEventListener('click', action);
          actions.append(button);
        }
        editWrap.append(textarea, actions);
        dom.classList.add('is-editing');
        editWrap.hidden = false;
        preview.hidden = true;
        editBtn.hidden = true;
        textarea.focus();
      };

      editBtn.addEventListener('mousedown', (e) => e.preventDefault());
      editBtn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        enterEdit();
      });
      const scrollToAnchor = (id: string) => {
        let decoded = id;
        try {
          decoded = decodeURIComponent(id);
        } catch {
          decoded = id;
        }
        let target: HTMLElement | null = null;
        try {
          target = editor.view.dom.querySelector(`#${CSS.escape(decoded)}`) as HTMLElement | null;
        } catch {
          target = null;
        }
        if (!target) target = document.getElementById(decoded);
        if (!target) {
          const headings = [...editor.view.dom.querySelectorAll<HTMLElement>('h1,h2,h3,h4,h5,h6')];
          target = headings.find((h) => (h.textContent || '').trim() === decoded) || null;
        }
        target?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      };

      const openPreviewLink = (anchor: HTMLElement | null, e: Event) => {
        const href = anchor?.getAttribute('href') || '';
        if (!href) return false;
        e.preventDefault();
        e.stopPropagation();
        if (href.startsWith('#')) {
          // 有主控回调时走统一标题定位，支持空格、大小写、slug 与中文编码；独立编辑器保留本地查找兜底。
          if (nodeOptions.onOpenLink) nodeOptions.onOpenLink(href);
          else scrollToAnchor(href.slice(1));
        } else {
          nodeOptions.onOpenLink?.(href.startsWith('//') ? `https:${href}` : href);
        }
        return true;
      };

      // details/summary 保留原生点击展开；链接（包括折叠标题里的链接）统一交给编辑器打开
      preview.addEventListener('mousedown', (e) => {
        const target = e.target as HTMLElement | null;
        if (e.button === 1 && target?.closest('a')) e.preventDefault();
        if (target?.closest('summary')) e.stopPropagation();
      });
      preview.addEventListener('click', (e) => {
        const target = e.target as HTMLElement | null;
        const link = target?.closest('a') as HTMLElement | null;
        if (link) {
          openPreviewLink(link, e);
          return;
        }
        if (target?.closest('summary')) e.stopPropagation();
      });
      preview.addEventListener('auxclick', (e) => {
        if (e.button !== 1) return;
        const target = e.target as HTMLElement | null;
        const link = target?.closest('a') as HTMLElement | null;
        if (link) {
          openPreviewLink(link, e);
          return;
        }
        if (target?.closest('summary')) return;
      });

      return {
        dom,
        // 源码编辑态与内部交互控件（summary / 链接 / 按钮）完全交给原生 DOM，避免被 ProseMirror 与剪贴板插件抢事件
        stopEvent: (event) =>
          dom.classList.contains('is-editing') ||
          !!(event.target as HTMLElement | null)?.closest('summary, a, .raw-html-edit-btn, .raw-html-editor'),
        ignoreMutation: () => true,
        update(updatedNode) {
          if (updatedNode.type.name !== 'rawHtmlBlock') return false;
          currentNode = updatedNode;
          if (active?.isCurrent()) {
            deferredPreview = true;
            return true;
          }
          active?.cancel();
          renderPreview();
          return true;
        },
        destroy() {
          destroyed = true;
          active?.cancel();
        },
      };
    };
  },
});

/**
 * 专业多格式剪贴板插件：
 * - 代码块内 / 行内代码内：只输出干净纯文本（text/html 置空，绝不包反引号）
 * - 正文 / 富文本选区：text/plain 输出无 Markdown 符号的干净纯文本，text/html 输出语义 HTML
 */
export const SmartClipboard = Extension.create({
  name: 'smartClipboard',

  addProseMirrorPlugins() {
    return [
      new Plugin({
        key: new PluginKey('smartClipboard'),
        props: {
          handleDOMEvents: {
            copy(view, event) {
              const { state } = view;
              const { from, to, empty } = state.selection;
              if (empty || !event.clipboardData) return false;

              const $from = state.doc.resolve(from);
              const $to = state.doc.resolve(to);
              // 只有单范围选区才能走纯文本分支；表格多格选择会包含多个范围，必须走完整选区。
              const singleRange = state.selection.ranges.length === 1;

              // 1. 单范围选区完全落在同一个代码块内 → 仅写纯代码文本
              if (singleRange && $from.parent.type.name === 'codeBlock' && $from.sameParent($to)) {
                const text = state.doc.textBetween(from, to, '\n', '\n');
                event.clipboardData.setData('text/plain', text);
                event.clipboardData.setData('text/html', '');
                event.preventDefault();
                return true;
              }

              // 2. 单范围选区完全落在行内代码 mark 内 → 仅写纯文本，不加反引号
              if (inInlineCode(state)) {
                event.clipboardData.setData('text/plain', state.doc.textBetween(from, to, '\n', '\n'));
                event.clipboardData.setData('text/html', '');
                event.preventDefault();
                return true;
              }

              // 3. 普通富文本 / 跨块 / 多范围选区（如表格多格）→ 干净纯文本 + 语义 HTML
              const slice = state.selection.content();
              const serializer = DOMSerializer.fromSchema(state.schema);
              const box = document.createElement('div');
              box.appendChild(serializer.serializeFragment(slice.content));
              const html = box.innerHTML;
              // 多范围选区的 from/to 只覆盖主选区，纯文本改从完整选区内容生成，避免丢失其它单元格。
              const plain = singleRange
                ? state.doc.textBetween(from, to, '\n\n', plainLeafText)
                : slice.content.textBetween(0, slice.content.size, '\n\n', plainLeafText);
              event.clipboardData.setData('text/plain', plain);
              event.clipboardData.setData('text/html', html);
              event.preventDefault();
              return true;
            },
          },
        },
      }),
    ];
  },
});
