import { DOMParser, Fragment, Slice, type ResolvedPos } from '@tiptap/pm/model';
import { closeHistory } from '@tiptap/pm/history';
import { canSplit } from '@tiptap/pm/transform';
import { TextSelection, type EditorState, type Transaction } from '@tiptap/pm/state';
import { CellSelection, handlePaste as pasteCells } from '@tiptap/pm/tables';
import type { EditorView } from '@tiptap/pm/view';
import MarkdownIt from 'markdown-it';
import { normalizeReference } from 'markdown-it/lib/common/utils.mjs';
import { markdownToEditorHtml } from '../services/markdown';
import { withImageValidationScope } from '../services/htmlSanitizer';
import { inTableCell } from './mermaidInsert';

const block = /^ {0,3}(?:#{1,6}[ \t]+|`{3,}|~{3,}|(?:>|[-*+]|\d{1,9}[.)])[ \t]+|(?:-{3,}|\*{3,}|_{3,})[ \t]*$|\$\$[ \t]*$|\\\[(?:[^\r\n]+\\\])?[ \t]*$)/m;
// 引用和列表标记可交替嵌套。单独捕获正文，供解析后与可见文字比较。
const definition = /^[ \t]*(?:(?:>|(?:[-*+]|\d{1,9}[.)])(?=[ \t]))[ \t]*)*(\[([^\]\r\n]+)\]:[^\r\n]*)$/m;
const setext = /^ {0,3}\S[^\r\n]*\r?\n {0,3}=+[ \t]*$/m;
const divider = /^ {0,3}(?:\|[ \t]*:?-+:?[ \t]*\|[ \t]*|\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)+(?:\|[ \t]*)?)$/m;
const bold = /(?<!\\)\*\*(?!\s)[^*\r\n]+(?<!\s)\*\*|(?<![\\\w])__(?!\s)[^_\r\n]+(?<!\s)__(?!\w)/;
const emphasis = /(?<![\\*\w])\*(?![\s*])[^*\r\n]+(?<!\s)\*(?![\w*])|(?<!\\)~~(?!\s)[^~\r\n]+(?<!\s)~~/;
const inline = /(?<!\\)(?:`[^`\r\n]+`|\[[^\[\]\r\n]*\]\([^\[\r\n)]*\)|\\\([^\r\n]+?\\\)|\$(?!\s)[^$\r\n]+(?<!\s)\$(?!\d))/;

export function looksLikeMarkdown(text: string): boolean {
  // 单独的网址交给链接扩展，选中文字后粘贴网址仍能直接加链接。
  if (/^(?:[a-z][\w+.-]*:\/\/|www\.)\S+$/i.test(text.trim())) return false;
  return block.test(text) || definition.test(text) || setext.test(text) || divider.test(text) || bold.test(text) || emphasis.test(text) || inline.test(text);
}

// 只有明确标出编程语言时，才交给 TipTap 的 VS Code 插件生成代码块。
export function isVsCodeSource(event: ClipboardEvent): boolean {
  const raw = event.clipboardData?.getData?.('vscode-editor-data');
  if (!raw) return false;
  try {
    const mode = JSON.parse(raw)?.mode;
    return typeof mode === 'string' && !!mode && !/^(markdown|plaintext)$/i.test(mode);
  } catch {
    return false;
  }
}

function isTextWrapper(html: string, text: string, event: ClipboardEvent): boolean {
  const template = document.createElement('template');
  template.innerHTML = html;
  const root = template.content;
  // 只认高亮和换行用的标签。本应用复制的段落也带有 p，不能当成源码。
  const vscode = event.clipboardData?.getData('vscode-editor-data');
  if (!vscode && root.querySelector('pre')) return false;
  for (const element of root.querySelectorAll<HTMLElement>('*')) {
    if (!/^(DIV|SPAN|PRE|BR|META)$/.test(element.tagName)) return false;
    if (element.getAttributeNames().some(name => name.startsWith('data-'))) return false;
    if (/\b(?:Mso|lark-|docs-internal-)/i.test(element.className)) return false;
    // 网页也常用 span 的行内样式代替 strong、em 和 s。
    const { fontWeight, fontStyle, textDecoration, textDecorationLine } = element.style;
    if (!vscode && (/^bold(?:er)?$/i.test(fontWeight) || Number(fontWeight) >= 600 || fontStyle === 'italic'
      || textDecoration.includes('line-through') || textDecorationLine.includes('line-through'))) return false;
  }
  // 高亮会把一行拆成多个 span，也可能把空格换成不换行空格。
  const compact = (s: string) => s.replace(/\s/g, '');
  return compact(root.textContent || '') === compact(text);
}

export function inInlineCode({ schema, selection, storedMarks, doc }: EditorState): boolean {
  const { empty, $from, $to, from, to, ranges } = selection;
  const code = schema.marks.code;
  if (!code || ranges.length !== 1 || !$from.sameParent($to)) return false;
  if (empty) return !!code.isInSet(storedMarks ?? $from.marks());
  // 选区刚好贴住代码两端时，端点的 marks 可能来自旁边的普通文字。
  let allCode = true;
  doc.nodesBetween(from, to, node => {
    if (!node.isInline) return true;
    if (!node.isText || !code.isInSet(node.marks)) allCode = false;
    return false;
  });
  return allCode && $from.parent.inlineContent;
}

function literal(text: string, view: EditorView, context: ResolvedPos): Slice {
  const { schema, storedMarks } = view.state;
  if (inInlineCode(view.state)) {
    // 行内代码无法保存换行。保留单行代码本身的缩进，只去掉首尾的换行。
    const line = text.replace(/[\r\n]+/g, (breaks, offset) =>
      offset === 0 || offset + breaks.length === text.length ? '' : ' ');
    if (!line) return Slice.empty;
    const code = schema.text(line, [schema.marks.code.create()]);
    return new Slice(Fragment.from(code), 0, 0);
  }
  const marks = storedMarks ?? context.marks();
  const lines = text.split(/\r\n?|\n/).map(line =>
    schema.nodes.paragraph.create(null, line ? schema.text(line, marks) : null));
  return new Slice(Fragment.from(lines), 1, 1);
}

// 用解析器识别列表、引用中的围栏和缩进代码。遮住代码时保留换行和字符位置，
// 后续只按原文位置修复正文，避免相同的代码、转义文字和正文互相影响。
const sourceParser = new MarkdownIt({ html: true });
// 链接文字里也能放行内代码，扫描时不能让链接规则一次跳过整段文字。
sourceParser.inline.ruler.enableOnly(['text', 'escape', 'backticks']);

function maskCode(source: string): string {
  const blocks: ReturnType<typeof sourceParser.parse> = [];
  sourceParser.block.parse(source, sourceParser, {}, blocks);
  const lines = source.split('\n');
  const mask = (text: string) => text.replace(/[^\n]/g, '`');
  for (const { type, map } of blocks) {
    if (!map) continue;
    const [start, end] = map;
    if (type === 'fence' || type === 'code_block' || type === 'html_block') {
      for (let row = start; row < end; row++) lines[row] = mask(lines[row]);
    } else if (type === 'inline' || type === 'tr_open') {
      // 表格单元格没有自己的源码行号，按所在的行检查。
      const body = lines.slice(start, end).join('\n');
      if (!body.includes('`')) continue;
      // 行内代码可跨行，也可以用多个反引号包住单个反引号。
      const state = new sourceParser.inline.State(body, sourceParser, {}, []);
      let masked = '', last = 0;
      while (state.pos < state.posMax) {
        const pos = state.pos;
        sourceParser.inline.skipToken(state);
        if (body[pos] !== '`') continue;
        masked += body.slice(last, pos) + mask(body.slice(pos, state.pos));
        last = state.pos;
      }
      if (last) (masked + body.slice(last)).split('\n').forEach((line, i) => { lines[start + i] = line; });
    }
  }
  return lines.join('\n');
}

// 按原文从左到右配对。和保存时一样，把紧跟闭合标记的汉字写成字符实体，
// 让 markdown-it 能认出标点后的闭合标记。转义星号还没解码，不会参与配对。
function restoreBold(source: string, body: string): string {
  const pattern = /(?<![\\*])\*\*(?![\s*])[^*`\r\n]+?(?<![\\\s])\*\*(?!\*)|(?<![\\_\w])__(?![\s_])[^_`\r\n]+?(?<![\\\s])__(?!\w)/gu;
  let result = '', last = 0;
  for (const match of body.matchAll(pattern)) {
    const end = match.index + match[0].length;
    if (!/[\p{P}\p{S}]$/u.test(match[0].slice(2, -2))) continue;
    const next = String.fromCodePoint(body.codePointAt(end) ?? 0);
    if (!/\p{Script=Han}/u.test(next)) continue;
    result += source.slice(last, match.index) + `**${source.slice(match.index + 2, end - 2)}**&#${next.codePointAt(0)};`;
    last = end + next.length;
  }
  return last ? result + source.slice(last) : source;
}

// 相邻的普通列表和任务列表都用「-」保存，紧排列表不含 p，松散列表含 p。
// 按原来的勾选标记把同一 ul 里混排的普通项和任务项拆成相邻列表。
export function editorMarkdownHtml(text: string): string {
  const html = markdownToEditorHtml(text);
  if (!/<(?:p|li)>\s*\[[ xX]\]\s/.test(html)) return html;
  const template = document.createElement('template');
  template.innerHTML = html;
  const firstContent = (el: Element) => [...el.childNodes].find(node =>
    node.nodeType !== Node.TEXT_NODE || node.nodeValue?.trim()
  );
  for (const list of template.content.querySelectorAll('ul:not([data-type])')) {
    const items = [...list.children];
    const tasks = items.map(item => {
      const first = firstContent(item);
      const text = first?.nodeName === 'P' ? firstContent(first as Element) : first;
      if (text?.nodeType !== Node.TEXT_NODE) return null;
      const marker = /^\s*\[([ xX])\]\s+/.exec(text.nodeValue ?? '');
      return marker ? { text, marker } : null;
    });
    if (!tasks.some(Boolean) || tasks.every(Boolean)) continue;
    // 同一紧排列表里若有不带空格的残缺复选框（如 [ ]正文），保持原样，避免拆表后保存多出空行。
    if (items.some(item => {
      const first = firstContent(item);
      const text = first?.nodeName === 'P' ? firstContent(first as Element) : first;
      return text?.nodeType === Node.TEXT_NODE && /^\[[ xX]\](?![ \t])/.test((text.nodeValue ?? '').trimStart());
    })) continue;
    const groups = document.createDocumentFragment();
    let group: HTMLUListElement;
    items.forEach((item, index) => {
      const task = tasks[index];
      if (!index || !!task !== !!tasks[index - 1]) {
        group = document.createElement('ul');
        if (task) group.dataset.type = 'taskList';
        groups.append(group);
      }
      // 子列表已由 markdownToEditorHtml 处理过，只剥掉本项开头的勾选标记。
      if (task) {
        item.setAttribute('data-type', 'taskItem');
        item.setAttribute('data-checked', String(task.marker[1].toLowerCase() === 'x'));
        task.text.nodeValue = task.text.nodeValue.slice(task.marker[0].length);
      }
      group.append(item);
    });
    list.replaceWith(groups);
  }
  return template.innerHTML;
}

function parseMarkdown(text: string, view: EditorView, context: ResolvedPos): Slice {
  const { schema, selection } = view.state;
  text = text.replace(/\r\n?/g, '\n');
  const hasDefinitions = definition.test(text);
  const hasBold = /[\p{P}\p{S}](?:\*\*|__)(?=\p{Script=Han})/u.test(text);
  const body = hasBold || hasDefinitions ? maskCode(text) : text;
  const parse = (source: string, prose: string) => withImageValidationScope(() => {
    const template = document.createElement('template');
    template.innerHTML = editorMarkdownHtml(hasBold ? restoreBold(source, prose) : source);
    return DOMParser.fromSchema(schema).parse(template.content);
  });
  let doc = parse(text, body);
  // 未引用的链接定义会被解析器吃掉。保留原文，避免脚注、作者名等内容消失。
  if (hasDefinitions) {
    const definitionLines = new RegExp(definition.source, 'gm');
    // 和 markdown-it 一样合并标签空白并忽略大小写，排除代码、转义文字和普通链接。
    const labels = new Set([...body.replace(definitionLines, '').matchAll(/(?<!\\)\[([^\]\r\n]+)\](?!\(|\[[^\]])/g)]
      .map(match => normalizeReference(match[1])));
    const lines = new Set<string>();
    let hasLink = false;
    let line = '';
    const flushLine = () => {
      if (line.trim()) lines.add(line.trim());
      line = '';
    };
    doc.descendants(node => {
      if (node.type.name === 'codeBlock') return false;
      if (node.type.name === 'image' || node.marks.some(mark => mark.type.name === 'link')) hasLink = true;
      if (node.isText && !node.marks.some(mark => mark.type.name === 'code')) line += node.text;
      else flushLine();
    });
    flushLine();
    // 仅转义被吞掉的定义开头，保留容器结构和同一批粘贴中已生效的链接。
    const protectedText = text.replace(definitionLines, (full, line, label, offset) => {
      const prefix = full.length - line.length;
      if (body[offset + prefix] !== '[' || lines.has(full.trim()) || lines.has(line.trim())
        || (hasLink && labels.delete(normalizeReference(label)))) return full;
      return full.slice(0, prefix) + '\\' + line;
    });
    if (protectedText !== text) doc = parse(protectedText, hasBold ? maskCode(protectedText) : protectedText);
  }
  const paragraph = doc.childCount === 1 && doc.firstChild.type === schema.nodes.paragraph;
  if (paragraph && doc.firstChild.content.size) return new Slice(doc.content, 1, 1);
  // 单元格允许嵌套块，但保存成 Markdown 时只能写出行内内容。
  if (paragraph || inTableCell(context) || inTableCell(selection.$to)) return literal(text, view, context);
  return new Slice(doc.content, 0, 0);
}

// 列表项首段必须是正文。从内到外找能容纳这些块的父节点，优先保留原来的缩进。
function insertBeforeListItem(tr: Transaction, $from: ResolvedPos, content: Fragment) {
  for (let depth = $from.depth - 1; depth >= 2; depth--) {
    const item = $from.node(depth);
    if (item.type.name !== 'listItem' && item.type.name !== 'taskItem') continue;
    const parent = $from.node(depth - 2);
    const split = $from.index(depth - 1) > 0;
    const index = $from.index(depth - 2) + Number(split);
    if (!parent.canReplace(index, index, content)) continue;
    if (!split) {
      tr.insert($from.before(depth - 1), content);
      return;
    }
    const pos = $from.before(depth);
    if (!canSplit(tr.doc, pos)) continue;
    tr.split(pos).insert(pos + 1, content);
    return;
  }
}

function insert(view: EditorView, event: ClipboardEvent, slice: Slice) {
  if (!slice.size) return true;
  // 多格选择沿用表格插件的填充逻辑，避免只写第一格、清空其余格。
  if (view.state.selection instanceof CellSelection) return pasteCells(view, event, slice);
  const tr = closeHistory(view.state.tr).setTime(0);
  const { $from, empty } = tr.selection;
  if (empty && !$from.parentOffset && !slice.openStart && slice.content.firstChild?.isBlock && $from.parent.isTextblock) {
    const container = $from.node(-1);
    const index = $from.index(-1);
    if (!index && (container.type.name === 'listItem' || container.type.name === 'taskItem')) {
      insertBeforeListItem(tr, $from, slice.content);
    } else if (!$from.parent.content.size && container.canReplace(index, index + 1, slice.content)) {
      tr.replaceWith($from.before(), $from.after(), slice.content);
      tr.setSelection(TextSelection.near(tr.doc.resolve($from.before() + slice.content.size), -1));
    } else if (container.canReplace(index, index, slice.content)) {
      tr.insert($from.before(), slice.content);
    }
  }
  if (!tr.docChanged) tr.replaceSelection(slice);
  // 保留批量粘贴标记。若再设 uiEvent=paste，TipTap 会把原文中的星号等再转换一次。
  view.dispatch(tr.setMeta('paste', true).setMeta('preventAutolink', true).scrollIntoView());
  return true;
}

export function createMarkdownPaste() {
  // 三个回调在同一次粘贴中同步执行。按事件保存原切片，避免 ProseMirror 的
  // Slice.maxOpen 把标题、列表等块的首尾与光标所在段落合并。
  type Paste = { event?: ClipboardEvent; slice?: Slice };
  let pending: Paste | undefined;
  function prepare(event?: ClipboardEvent) {
    const current = pending = { event };
    // 输入法组词期间浏览器可能接管粘贴，ProseMirror 不会再调用 handlePaste。
    queueMicrotask(() => { if (pending === current) pending = undefined; });
  }
  return {
    prepare,
    // 即使图片、图表或只读检查提前返回，也不能让下一次同步调用取到上次的内容。
    take(event: ClipboardEvent) {
      const current = pending;
      pending = undefined;
      return current?.event && current.event !== event ? undefined : current;
    },
    clipboardTextParser(text: string, context: ResolvedPos, plainText: boolean, view: EditorView): Slice | null {
      if (!view.editable || context.parent.type.spec.code) return null;
      // view.pasteText 直接调用文本解析器，没有前面的 DOM 事件。拖放不走这里。
      if (!pending && plainText) prepare();
      if (!pending || (!pending.event && !plainText)) return null;
      if (plainText || inInlineCode(view.state)) {
        pending.slice = literal(text, view, context);
        return pending.slice;
      }
      if (pending.event && !isVsCodeSource(pending.event) && looksLikeMarkdown(text)) {
        pending.slice = parseMarkdown(text, view, context);
        return pending.slice;
      }
      // ProseMirror 的默认文本解析器只看光标左侧，可能重新加回刚关闭的代码格式。
      if (view.state.storedMarks && view.state.schema.marks.code?.isInSet(context.marks())) {
        pending.slice = literal(text, view, context);
        return pending.slice;
      }
      return null;
    },
    handlePaste(view: EditorView, event: ClipboardEvent, slice: Slice, current?: Paste): boolean {
      const data = event.clipboardData;
      if (!current) return false;
      if (current.slice) return insert(view, event, current.slice);
      const { $from } = view.state.selection;
      const text = data?.getData?.('text/plain');
      if (!text || $from.parent.type.spec.code) return false;
      if (inInlineCode(view.state)) return insert(view, event, literal(text, view, $from));
      if (isVsCodeSource(event)) return false;
      const html = data.getData('text/html');
      if (html && looksLikeMarkdown(text) && isTextWrapper(html, text, event)) {
        return insert(view, event, parseMarkdown(text, view, $from));
      }
      // 普通网页的 pre 保留代码块边界，避免首尾被当前段落合并。
      if (html && slice.content.childCount === 1 && slice.content.firstChild.type.name === 'codeBlock') {
        return insert(view, event, new Slice(slice.content, 0, 0));
      }
      // TipTap 自带的斜体规则也会匹配「2 * 3 * 4」。保持原文，别删掉乘号。
      if (/(?:^|\s)\*(?=\s)[^*\r\n]+\*/.test(text) && (!html || isTextWrapper(html, text, event))) {
        return insert(view, event, slice);
      }
      return false;
    },
  };
}
