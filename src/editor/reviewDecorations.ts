import type { Node as PMNode } from '@tiptap/pm/model';
import { Plugin, PluginKey } from '@tiptap/pm/state';
import { Decoration, DecorationSet, type EditorView } from '@tiptap/pm/view';
import { createAnnotationLocator, type AnnotationLocation, type ReviewAnnotation, type ReviewDiffHunk } from '../services/reviewStore';

export interface ReviewDecorationState {
  readOnly: boolean;
  /** 原稿及差异共用相同偏移。省略时按排版纯文本计算，段落间一个换行。 */
  text?: string;
  annotations?: readonly ReviewAnnotation[];
  hunks?: readonly ReviewDiffHunk[];
  activeHunkId?: string;
  activeAnnotationId?: string;
  /** 基准中的原句已经被改动，不能把批注挪到别处残留的同名原句。 */
  locations?: ReadonlyMap<string, AnnotationLocation>;
  updatedAnnotationIds?: ReadonlySet<string>;
  onSelectAnnotation?: (id: string) => void;
}

type Run = { value: string; pos: number; start: number; end: number };

// 每段先试排全部文字，再确认反向查找得到的位置一致。失败的段落不能推进后面段落的起点。
function matchBlock(block: Run[], source: string, from: number, to: number, reverse: boolean) {
  let cursor = reverse ? to : from;
  const starts: number[] = [];
  for (let i = 0; i < block.length; i++) {
    const j = reverse ? block.length - 1 - i : i;
    const value = block[j].value;
    if (reverse && cursor - value.length < from) return;
    const pos = reverse ? source.lastIndexOf(value, cursor - value.length) : source.indexOf(value, cursor);
    if (pos < from || pos + value.length > to) return;
    starts[j] = pos;
    cursor = reverse ? pos : pos + value.length;
  }
  return { starts, cursor };
}

function mapBlocks(blocks: Run[][], text: string) {
  const rows = Array.from(text.matchAll(/[^\r\n]+/g)).filter(row => row[0].trim());
  const separate = blocks.length === rows.length;
  let cursor = 0;
  for (const [i, block] of blocks.entries()) {
    const row = separate ? rows[i] : undefined;
    const forward = matchBlock(block, row?.[0] ?? text, row ? 0 : cursor, row?.[0].length ?? text.length, false);
    for (const [j, run] of block.entries()) {
      run.start = forward ? (row?.index ?? 0) + forward.starts[j] : -1;
      run.end = run.start + run.value.length;
    }
    if (forward) cursor = forward.cursor;
  }
  cursor = text.length;
  for (let i = blocks.length - 1; i >= 0; i--) {
    const block = blocks[i];
    if (block[0].start < 0) continue;
    const row = separate ? rows[i] : undefined;
    const backward = matchBlock(block, row?.[0] ?? text, 0, row?.[0].length ?? cursor, true);
    if (!backward || block.some((run, j) => run.start !== (row?.index ?? 0) + backward.starts[j])) {
      for (const run of block) run.start = -1;
    }
    if (backward) cursor = backward.cursor;
  }
}

// 正向和反向都能确认的文字才参与映射。格式符、节点边界、图片和旧稿小部件都不占可选正文位置。
function textIndex(doc: PMNode, source?: string) {
  let plain = '', firstBlock = true;
  const runs: Run[] = [], blocks: Run[][] = [];
  let block: Run[] = [];
  doc.descendants((node, pos) => {
    if (node.isTextblock) {
      if (!firstBlock) plain += '\n';
      firstBlock = false;
      block = [];
    }
    if (node.isText) {
      const value = node.text!;
      const run = { value, pos, start: plain.length, end: plain.length + value.length };
      if (!block.length) blocks.push(block);
      block.push(run);
      runs.push(run);
      plain += value;
    } else if (node.type.name === 'hardBreak') { plain += '\n'; block = []; }
  });
  const text = source ?? plain;
  if (text !== plain) mapBlocks(blocks, text);
  const visible = runs.filter(run => run.start >= 0);
  function lowerBound(offset: number) {
    let lo = 0, hi = visible.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (visible[mid].end <= offset) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }
  function range(start: number, end: number) {
    const i = lowerBound(start), first = visible[i];
    let j = lowerBound(end - 1);
    if (!visible[j] || visible[j].start >= end) j--;
    const last = visible[j];
    if (!first || !last || i > j || first.start >= end) return;
    return { from: first.pos + Math.max(0, start - first.start), to: last.pos + Math.min(last.end, end) - last.start };
  }
  function point(at: number) {
    const i = lowerBound(at), run = visible[i], prev = visible[i - 1];
    if (run && run.start <= at) return run.pos + at - run.start;
    if (prev && (!run || at - prev.end <= run.start - at)) return prev.pos + prev.value.length;
    return run?.pos ?? (doc.firstChild?.isTextblock ? 1 : 0);
  }
  return { text, visible, point, range };
}

// 只读时浏览器选区可能先于编辑器选区变化，允许调用方通过 posAtDOM 提供实时端点。
export function reviewSelection(view: EditorView, text: string, from = view.state.selection.from, to = view.state.selection.to) {
  if (from >= to || from < 0 || to > view.state.doc.content.size) return null;
  const { visible } = textIndex(view.state.doc, text);
  const first = visible.find(r => r.pos <= from && from < r.pos + r.value.length);
  const last = visible.find(r => r.pos < to && to <= r.pos + r.value.length);
  if (!first || !last) return null;
  const start = first.start + from - first.pos, end = last.start + to - last.pos;
  const plain = view.state.doc.textBetween(from, to, '\n', node => node.type.name === 'hardBreak' ? '\n' : '');
  return plain.trim() ? { start, end, plain } : null;
}

export function reviewNumber(index: number) {
  return index < 20 ? String.fromCodePoint(9312 + index) : `(${index + 1})`;
}

function draw(doc: PMNode, state: ReviewDecorationState): DecorationSet {
  if (!state.annotations?.length && !state.hunks?.length) return DecorationSet.empty;
  const index = textIndex(doc, state.text);
  if (!index.visible.length && doc.textContent) return DecorationSet.empty;
  const decorations: Decoration[] = [];
  const locate = state.locations || !state.annotations?.length ? undefined : createAnnotationLocator(index.text);
  state.annotations?.forEach((ann, i) => {
    if (ann.detached || state.updatedAnnotationIds?.has(ann.id)) return;
    const loc = state.locations?.get(ann.id) ?? locate?.(ann);
    if (loc?.status !== 'found') return;
    const span = index.range(loc.start, loc.end);
    if (!span || doc.textBetween(span.from, span.to, '\n').trim() === '') return;
    const active = ann.id === state.activeAnnotationId ? ' review-current' : '';
    decorations.push(Decoration.inline(span.from, span.to, { class: `review-quote${active}`, 'data-review-note': ann.id }));
    decorations.push(Decoration.widget(span.to, () => {
      const pin = document.createElement('button');
      pin.type = 'button';
      pin.className = 'review-pin';
      pin.dataset.reviewNote = ann.id;
      pin.textContent = reviewNumber(i);
      pin.setAttribute('aria-label', `查看第 ${i + 1} 条批注`);
      pin.addEventListener('click', event => {
        event.stopPropagation();
        state.onSelectAnnotation?.(ann.id);
      });
      return pin;
    }, { side: -1, marks: [], stopEvent: () => true, ignoreSelection: true }));
  });
  for (const hunk of state.hunks ?? []) {
    const active = hunk.id === state.activeHunkId ? ' review-current' : '';
    let start = hunk.currentStart;
    for (const part of hunk.parts) {
      const end = part.type === 'delete' ? start : start + part.text.length;
      if (part.type === 'insert') {
        const span = index.range(start, end);
        if (span) decorations.push(Decoration.inline(span.from, span.to, {
          class: `review-insert${active}`, 'data-review-hunk': hunk.id,
        }));
        else decorations.push(changeWidget(index.point(start), hunk.id, part.text, 'insert', active));
      } else if (part.type === 'delete') {
        decorations.push(changeWidget(index.point(start), hunk.id, part.text, 'delete', active));
      }
      start = end;
    }
  }
  return DecorationSet.create(doc, decorations);
}

// 纯删除、换行和不可见的格式符也需要可跳转的位置。
function changeWidget(pos: number, id: string, value: string, type: 'delete' | 'insert', active: string) {
  return Decoration.widget(pos, () => {
    const el = document.createElement(type === 'delete' ? 'del' : 'span');
    el.className = `review-${type} review-widget${active}`;
    el.dataset.reviewHunk = id;
    el.textContent = value.replace(/\r\n?|\n/g, '↵');
    return el;
  }, { marks: [], side: -1, ignoreSelection: true });
}

interface PluginState { readOnly: boolean; decorations: DecorationSet }
const key = new PluginKey<PluginState>('blueReview');

/** 通过 editor.registerPlugin 注册。在整篇重载、重建 EditorState 后重新下发审阅状态。 */
export function createReviewDecorationsPlugin() {
  return new Plugin<PluginState>({
    key,
    state: {
      init: () => ({ readOnly: false, decorations: DecorationSet.empty }),
      apply(tr, previous) {
        const state: ReviewDecorationState | undefined = tr.getMeta(key);
        if (state) return { readOnly: state.readOnly, decorations: draw(tr.doc, state) };
        return tr.docChanged ? { ...previous, decorations: DecorationSet.empty } : previous;
      },
    },
    props: {
      decorations: state => key.getState(state)?.decorations,
      editable: state => !key.getState(state)?.readOnly,
    },
    filterTransaction(tr, state) {
      if (!tr.docChanged || !key.getState(state)?.readOnly) return true;
      // Tiptap 仍可能根据被拒绝的原事务派发更新，禁止误触发保存。
      tr.setMeta('preventUpdate', true);
      return false;
    },
  });
}

export function setReviewDecorationState(view: EditorView, state: ReviewDecorationState) {
  view.dispatch(view.state.tr.setMeta(key, state).setMeta('addToHistory', false));
}

export function scrollToReviewHunk(view: EditorView, id: string) {
  const el = Array.from(view.dom.querySelectorAll<HTMLElement>('[data-review-hunk]')).find(n => n.dataset.reviewHunk === id);
  el?.scrollIntoView?.({ block: 'center', inline: 'nearest' });
  return !!el;
}
