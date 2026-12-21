// AI 文本回写工具：在富文本（ProseMirror）与源码框中执行单次原子、可一键撤销的插入与替换

import { createDocument, type Editor } from '@tiptap/core';
import { closeHistory } from '@tiptap/pm/history';
import { TextSelection } from '@tiptap/pm/state';
import { editorJsonToMarkdown, markdownToEditorHtml } from '../services/markdown';
import { markSourceChanged } from '../ui/sourceMirror';

const BLOCK_MD_RE = /(?:^|\n)[ \t]*(?:#{1,6}\s|>\s|[-*+]\s|\d+[.)]\s|`{3,}|~{3,}|\|.*\|)|(?:\r?\n[ \t]*\r?\n)/;

/** 将 AI 输出的 Markdown 写入编辑器指定范围（空范围视为插入），严格合并为 1 条 Undo 记录 */
export function applyMarkdownRangeUndoable(
  editor: Editor,
  markdown: string,
  from: number,
  to: number,
  opts: { allowBlock?: boolean; focus?: boolean } = {}
): boolean {
  const { state, view } = editor;
  const safeFrom = Math.max(0, Math.min(from, state.doc.content.size));
  const safeTo = Math.max(safeFrom, Math.min(to, state.doc.content.size));
  const text = markdown.replace(/\r\n/g, '\n');
  if (!text) return false;

  const $from = state.doc.resolve(safeFrom);
  const $to = state.doc.resolve(safeTo);
  const sameTextblock = $from.sameParent($to) && $from.parent.isTextblock;
  const hasBlockMd = BLOCK_MD_RE.test(text);
  const allowBlock = opts.allowBlock ?? true;

  let tr = closeHistory(state.tr).setMeta('aiIgnoreGhost', true);

  if (sameTextblock && $from.parent.type.name === 'codeBlock') {
    tr = tr.insertText(text, safeFrom, safeTo);
  } else if (sameTextblock && (!hasBlockMd || !allowBlock)) {
    // 选区位于同一段落/标题内且回复为行内内容时，直接替换行内节点避免拆段
    const parsed = createDocument(markdownToEditorHtml(text), editor.schema);
    if (parsed.childCount === 1 && parsed.firstChild?.isTextblock) {
      const inlineContent = parsed.firstChild.content;
      tr = tr.replaceWith(safeFrom, safeTo, inlineContent);
    } else if (text.includes('\n')) {
      const lines = text.split('\n');
      const nodes = [];
      const hb = editor.schema.nodes.hardBreak;
      for (let i = 0; i < lines.length; i++) {
        if (lines[i]) nodes.push(editor.schema.text(lines[i]));
        if (i < lines.length - 1 && hb) nodes.push(hb.create());
      }
      tr = nodes.length ? tr.replaceWith(safeFrom, safeTo, nodes) : tr.insertText(text, safeFrom, safeTo);
    } else {
      tr = tr.insertText(text, safeFrom, safeTo);
    }
  } else {
    const parsed = createDocument(markdownToEditorHtml(text), editor.schema);
    // 整段选中时替换完整块范围；插入到空段或光标处时直接替换 Slice
    if (sameTextblock && safeFrom === $from.start() && safeTo === $from.end()) {
      const blockFrom = $from.before();
      const blockTo = $from.after();
      tr = tr.replaceWith(blockFrom, blockTo, parsed.content);
    } else {
      tr = tr.replaceWith(safeFrom, safeTo, parsed.content);
    }
  }

  tr = tr.scrollIntoView();
  if (tr.docChanged) {
    view.dispatch(tr);
    if (opts.focus !== false) view.focus();
    return true;
  }
  return false;
}

/** 将幽灵文本作为单次插入写入文档，保证按一次 Ctrl+Z 完整撤回 */
export function acceptGhostTextUndoable(editor: Editor, text: string, pos: number): boolean {
  const { state, view } = editor;
  const safePos = Math.max(0, Math.min(pos, state.doc.content.size));
  const normalized = text.replace(/\r\n/g, '\n');
  if (!normalized) return false;

  const $pos = state.doc.resolve(safePos);
  let tr = closeHistory(state.tr).setMeta('aiIgnoreGhost', true);

  if (!normalized.includes('\n')) {
    tr = tr.insertText(normalized, safePos, safePos);
  } else if ($pos.parent.isTextblock && !BLOCK_MD_RE.test(normalized)) {
    const lines = normalized.split('\n');
    const nodes = [];
    const hb = state.schema.nodes.hardBreak;
    for (let i = 0; i < lines.length; i++) {
      if (lines[i]) nodes.push(state.schema.text(lines[i]));
      if (i < lines.length - 1 && hb) nodes.push(hb.create());
    }
    tr = nodes.length ? tr.replaceWith(safePos, safePos, nodes) : tr.insertText(normalized, safePos, safePos);
  } else {
    const parsed = createDocument(markdownToEditorHtml(normalized), editor.schema);
    tr = tr.replaceWith(safePos, safePos, parsed.content);
  }

  if (!tr.docChanged) return false;
  const nextPos = Math.min(tr.mapping.map(safePos, 1), tr.doc.content.size);
  tr = tr.setSelection(TextSelection.near(tr.doc.resolve(nextPos), -1)).scrollIntoView();
  view.dispatch(tr);
  view.focus();
  return true;
}

/** 提取选区对应的 Markdown（保留加粗/链接等格式，供 AI 改写不丢格式） */
export function selectionToMarkdown(editor: Editor, from: number, to: number): string {
  const { state } = editor;
  const slice = state.doc.slice(from, to);
  const rawNodes = slice.content.toJSON();
  if (!Array.isArray(rawNodes) || !rawNodes.length) {
    return state.doc.textBetween(from, to, '\n\n');
  }
  const hasBlock = rawNodes.some((n) => n && typeof n === 'object' && 'type' in n && !['text', 'hardBreak', 'mathInline'].includes(String(n.type)));
  const docJson = hasBlock
    ? { type: 'doc', content: rawNodes }
    : { type: 'doc', content: [{ type: 'paragraph', content: rawNodes }] };
  try {
    const md = editorJsonToMarkdown(docJson).trim();
    if (md) return md;
  } catch {
    // 序列化兜底为纯文本
  }
  return state.doc.textBetween(from, to, '\n\n');
}

/** 向源码框插入或替换文本并触发 input 事件与撤销栈 */
export function applyTextToSource(
  src: HTMLTextAreaElement,
  text: string,
  mode: 'insert' | 'replace'
): boolean {
  const start = mode === 'replace' ? src.selectionStart : src.selectionEnd;
  const end = src.selectionEnd;
  if (mode === 'replace' && start === end) return false;

  src.focus({ preventScroll: true });
  src.setSelectionRange(start, end);
  const prev = src.value;
  let notified = false;
  const onInput = () => { notified = true; };
  src.addEventListener('input', onInput);
  try {
    document.execCommand?.('insertText', false, text);
  } catch {
    // 部分 WebView 禁用 execCommand，走 setRangeText 兜底
  } finally {
    src.removeEventListener('input', onInput);
  }
  if (src.value === prev) {
    src.setRangeText(text, start, end, 'end');
  }
  markSourceChanged(src);
  if (!notified) {
    src.dispatchEvent(new Event('input', { bubbles: true }));
  }
  return true;
}
