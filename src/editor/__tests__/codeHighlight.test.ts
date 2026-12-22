import { afterEach, expect, it, describe, vi } from 'vitest';
import { getSchema } from '@tiptap/core';
import StarterKit from '@tiptap/starter-kit';
import { history, redo, undo, undoDepth } from '@tiptap/pm/history';
import type { Node as PMNode } from '@tiptap/pm/model';
import { EditorState, TextSelection, type Transaction } from '@tiptap/pm/state';
import { Decoration, DecorationSet, EditorView } from '@tiptap/pm/view';
import { common, createLowlight } from 'lowlight';
import {
  LONG_BLOCK_TYPING_THRESHOLD,
  HIGHLIGHT_DEBOUNCE_MS,
  MAX_HIGHLIGHT_BLOCK_CHARS,
  MAX_MOUNTED_SPANS,
  MAX_SPANS_PER_DISPATCH,
  MIN_SPANS_PER_DISPATCH,
  SCROLL_PAUSE_RESUME_MS,
  SLOW_BATCH_YIELD_MS,
  TYPING_PAUSE_MS,
  blockDecorations,
  codeHighlight,
  codeHighlightKey,
  fullHighlight,
  isLargeDocument,
} from '../codeHighlight';
import { lowlight } from '../extensions';

const schema = getSchema([StarterKit]);
const reference = createLowlight(common);
reference.registerAlias('plaintext', 'mermaid');
const code = (text: string, language = 'js') => schema.node('codeBlock', { language }, text ? schema.text(text) : null);
const paragraph = (text: string) => schema.node('paragraph', null, schema.text(text));
const ranges = (set: DecorationSet) => set.find().map(item => [item.from, item.to, Reflect.get(item, 'type').attrs.class]);
const views: EditorView[] = [];

afterEach(() => {
  views.splice(0).forEach(view => { if (!view.isDestroyed) view.destroy(); });
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.innerHTML = '';
});

function setup() {
  const doc = schema.node('doc', null, [code('const a = 1'), schema.node('paragraph', null, schema.text('正文')),
    schema.node('blockquote', null, [code('let b = 2')])]);
  let state = EditorState.create({ doc, plugins: [history(), codeHighlight(lowlight)] });
  const highlight = vi.spyOn(lowlight, 'highlight');
  const auto = vi.spyOn(lowlight, 'highlightAuto');
  function apply(tr: Transaction, count?: number) {
    highlight.mockClear();
    auto.mockClear();
    const previous = codeHighlightKey.getState(state);
    state = state.apply(tr);
    const actual = codeHighlightKey.getState(state)!;
    if (!tr.docChanged) expect(actual).toBe(previous);
    if (count !== undefined) expect(highlight.mock.calls.length + auto.mock.calls.length).toBe(count);
    expect(auto).not.toHaveBeenCalled();
    const expected = fullHighlight(state.doc, reference);
    // 当前版本的类型声明隐藏了运行时的 eq 方法。
    expect((actual as DecorationSet & { eq(other: DecorationSet): boolean }).eq(expected)).toBe(true);
    expect(ranges(actual)).toEqual(ranges(expected));
  }
  function select(from: number, to = from) {
    apply(state.tr.setSelection(TextSelection.create(state.doc, from, to)), 0);
  }
  return { get state() { return state; }, get tr() { return state.tr; }, apply, select };
}

/** 完全独立于生产 WeakMap 缓存的期望区间计算，用于校验停笔后高亮准确性。 */
function directRanges(doc: PMNode, resolveLanguage: (node: PMNode) => string): Array<[number, number, string]> {
  const out: Array<[number, number, string]> = [];
  doc.descendants((node, pos) => {
    if (node.type.name !== 'codeBlock') return;
    const tree = reference.highlight(resolveLanguage(node), node.textContent);
    let offset = pos + 1;
    function visit(children: typeof tree.children, classes: string[]) {
      for (const child of children) {
        if (child.type === 'element') {
          const names = child.properties.className;
          visit(child.children, Array.isArray(names) ? classes.concat(names.map(String)) : classes);
        } else if (child.type === 'text') {
          const end = offset + child.value.length;
          if (end > offset && classes.length) out.push([offset, end, classes.join(' ')]);
          offset = end;
        }
      }
    }
    visit(tree.children, []);
    return false;
  });
  return out;
}

/** 默认模拟全部块位于窗口内，便于逐批核对完整结果。视口移动和降级另测。 */
function useSequentialTimers() {
  vi.useFakeTimers();
  vi.stubGlobal('IntersectionObserver', class {
    constructor(private readonly callback: IntersectionObserverCallback) {}
    observe(target: Element) {
      this.callback([{ target, isIntersecting: true } as IntersectionObserverEntry], this as unknown as IntersectionObserver);
    }
    unobserve() {}
    disconnect() {}
  });
}

function mount(doc: PMNode, plugins: ReturnType<typeof history>[] = []) {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const state = EditorState.create({ doc, plugins: [history(), codeHighlight(lowlight), ...plugins] });
  const view = new EditorView(container, { state });
  views.push(view);
  return { view, state, container };
}

function mountInScroll(doc: PMNode) {
  const scroll = document.createElement('div');
  scroll.id = 'wysiwyg-scroll';
  const container = document.createElement('div');
  scroll.appendChild(container);
  document.body.appendChild(scroll);
  const state = EditorState.create({ doc, plugins: [history(), codeHighlight(lowlight)] });
  const view = new EditorView(container, { state });
  views.push(view);
  return { view, state, scroll, container };
}

/**
 * 直接填入前 count 个代码块的装饰再挂载视图，快速建立“这些块已全部上色并挂载完成”的基线，
 * 避免测试在准备阶段额外跑数千轮异步批次定时器，干扰对回收与输入调度的观察。
 */
function mountPrehighlightedInScroll(doc: PMNode, count: number) {
  let state = EditorState.create({ doc, plugins: [history(), codeHighlight(lowlight)] });
  const entries: Array<{ pos: number; node: PMNode; decorations: Decoration[] }> = [];
  doc.descendants((node, pos) => {
    if (entries.length >= count || node.type.name !== 'codeBlock') return;
    const decorations = blockDecorations(node, pos, lowlight);
    if (decorations.length) entries.push({ pos, node, decorations });
  });
  expect(entries).toHaveLength(count);
  state = state.apply(state.tr.setMeta(codeHighlightKey, { entries }).setMeta('addToHistory', false));
  const scroll = document.createElement('div');
  scroll.id = 'wysiwyg-scroll';
  const container = document.createElement('div');
  scroll.appendChild(container);
  document.body.appendChild(scroll);
  const view = new EditorView(container, { state });
  views.push(view);
  return { view, state, scroll, container };
}

function largeBlocks(count: number, prefix = 'const') {
  return schema.node('doc', null, Array.from({ length: count }, (_, i) => code(`${prefix} v${i} = ${i} + 1;`, 'js')));
}

function denseTs(lines = 300) {
  return Array.from({ length: lines }, (_, i) => `export const value${i}: number = compute(${i}, "item" + ${i}) + ${i};`).join('\n');
}

function trackMetaDispatches(view: EditorView) {
  const metas: Transaction[] = [];
  const original = view.dispatch.bind(view);
  vi.spyOn(view, 'dispatch').mockImplementation((tr: Transaction) => {
    if (tr.getMeta(codeHighlightKey)) metas.push(tr);
    original(tr);
  });
  return metas;
}

type DispatchedEntry = { pos: number; decorations: Decoration[] };

function dispatchedEntries(tr: Transaction): DispatchedEntry[] {
  return (tr.getMeta(codeHighlightKey) as { entries: DispatchedEntry[] }).entries;
}

function codePositions(doc: PMNode): number[] {
  const positions: number[] = [];
  doc.descendants((node, pos) => { if (node.type.name === 'codeBlock') positions.push(pos); });
  return positions;
}

it('块首、块尾、删空、表情和嵌套代码只重算当前块，正文和纯选区不高亮', () => {
  const ctx = setup();
  ctx.apply(ctx.tr.insertText('😀'), 1);
  ctx.select(ctx.state.doc.firstChild!.nodeSize - 1);
  ctx.apply(ctx.tr.insertText(';'), 1);
  // 删空后没有可着色文字，不再调用词法分析。
  ctx.apply(ctx.tr.delete(1, ctx.state.doc.firstChild!.nodeSize - 1), 0);
  ctx.apply(ctx.tr.insertText('let x = 3'), 1);
  ctx.select(ctx.state.doc.firstChild!.nodeSize + 1);
  ctx.apply(ctx.tr.insertText('甲'), 0);
  ctx.apply(ctx.tr.addMark(ctx.state.selection.from - 1, ctx.state.selection.from, schema.mark('bold')), 0);
  ctx.select(ctx.state.doc.content.size - 2);
  ctx.apply(ctx.tr.insertText('0'), 1);
});

it('语言、分拆、合并、跨块、选区替换、异块写入和多步编辑都全算（未变节点命中缓存不重复分析）', () => {
  const ctx = setup();
  ctx.apply(ctx.tr.setNodeMarkup(0, undefined, { language: 'python' }), 1);
  ctx.apply(ctx.tr.split(5), 2);
  ctx.apply(ctx.tr.join(ctx.state.doc.firstChild!.nodeSize), 1);
  ctx.select(1, 3);
  ctx.apply(ctx.tr.insertText('x'), 1);
  ctx.apply(ctx.tr.insertText('a', 2).insertText('b', 3), 1);
  ctx.apply(ctx.tr.insertText('x', ctx.state.doc.content.size - 2), 1);
  ctx.apply(ctx.tr.delete(2, ctx.state.doc.firstChild!.nodeSize + 2), 1);
});

it('粘贴、拖放、批量、历史和历史附加事务都全算（未变节点命中缓存）', () => {
  const ctx = setup();
  for (const [key, value] of [['paste', true], ['uiEvent', 'paste'], ['uiEvent', 'drop'], ['blueBulkEdit', true]] as const) {
    ctx.apply(ctx.tr.insertText('a').setMeta(key, value), 1);
  }
  let root: Transaction | undefined;
  expect(undo(ctx.state, tr => { root = tr; ctx.apply(tr, 1); })).toBe(true);
  expect(redo(ctx.state, tr => ctx.apply(tr, 1))).toBe(true);
  ctx.apply(ctx.tr.insertText('x').setMeta('appendedTransaction', root), 1);
});

it('无语言、纯文本别名、Mermaid 与未知语言保持纯文本，永不调用 highlightAuto', () => {
  const known = vi.spyOn(lowlight, 'highlight');
  const auto = vi.spyOn(lowlight, 'highlightAuto');
  const plainLanguages = [
    '', 'text', 'txt', 'plain', 'plaintext', 'log', 'mermaid', 'MERMAID', 'PlainText',
    'nginx', 'dockerfile', 'conf', 'env', 'http', 'csv', 'blue-unknown',
  ];
  for (const language of plainLanguages) {
    const node = code('const a = 1', language);
    expect(blockDecorations(node, 0, lowlight), language).toEqual([]);
    expect(node.attrs.language).toBe(language);
  }
  const missing = schema.node('codeBlock', null, schema.text('const a = 1'));
  expect(blockDecorations(missing, 0, lowlight)).toEqual([]);
  expect(known).not.toHaveBeenCalled();
  expect(auto).not.toHaveBeenCalled();
});

it('py3 映射 python、htm 映射 xml 正常高亮，且不改写节点原始语言属性', () => {
  const known = vi.spyOn(lowlight, 'highlight');
  const auto = vi.spyOn(lowlight, 'highlightAuto');
  const py = code('def greet(name):\n    return name', 'py3');
  const htm = code('<div class="x">hi</div>', 'htm');
  const pyDecos = blockDecorations(py, 10, lowlight);
  const htmDecos = blockDecorations(htm, 20, lowlight);
  expect(auto).not.toHaveBeenCalled();
  expect(known.mock.calls.map(call => call[0])).toEqual(['python', 'xml']);
  expect(pyDecos.length).toBeGreaterThan(0);
  expect(htmDecos.length).toBeGreaterThan(0);
  expect(Reflect.get(pyDecos[0], 'type').attrs.class).toContain('hljs-keyword');
  expect(Reflect.get(htmDecos[0], 'type').attrs.class).toContain('hljs-tag');
  expect(py.attrs.language).toBe('py3');
  expect(htm.attrs.language).toBe('htm');
  const doc = schema.node('doc', null, [py, htm]);
  fullHighlight(doc, lowlight);
  expect(doc.child(0).attrs.language).toBe('py3');
  expect(doc.child(1).attrs.language).toBe('htm');
});

it('单个代码块超过 50,000 字符直接保留纯文本', () => {
  const known = vi.spyOn(lowlight, 'highlight');
  const huge = code('a'.repeat(MAX_HIGHLIGHT_BLOCK_CHARS + 1), 'js');
  expect(blockDecorations(huge, 0, lowlight)).toEqual([]);
  expect(known).not.toHaveBeenCalled();
  const doc = schema.node('doc', null, [huge, code('const a = 1')]);
  const set = fullHighlight(doc, lowlight);
  expect(known).toHaveBeenCalledTimes(1);
  expect(set.find().length).toBeGreaterThan(0);
  expect(set.find().every(item => item.from > huge.nodeSize)).toBe(true);
});

it('WeakMap 按不可变节点缓存相对区间：换位置、复用节点不重复词法分析', () => {
  const known = vi.spyOn(lowlight, 'highlight');
  const node = code('const value = "blue";', 'js');
  const first = blockDecorations(node, 5, lowlight);
  expect(known).toHaveBeenCalledTimes(1);
  expect(first.length).toBeGreaterThan(0);
  const second = blockDecorations(node, 105, lowlight);
  expect(known).toHaveBeenCalledTimes(1);
  const shift = (items: Decoration[]) => items.map(item => [item.from, item.to, Reflect.get(item, 'type').attrs.class]);
  expect(shift(second)).toEqual(shift(first).map(([from, to, cls]) => [from + 100, to + 100, cls]));

  known.mockClear();
  const doc1 = schema.node('doc', null, [node]);
  const r1 = ranges(fullHighlight(doc1, lowlight));
  expect(known).toHaveBeenCalledTimes(0);
  const doc2 = schema.node('doc', null, [paragraph('前言'), node]);
  const r2 = ranges(fullHighlight(doc2, lowlight));
  expect(known).toHaveBeenCalledTimes(0);
  const offset = r2[0][0] - r1[0][0];
  expect(offset).toBeGreaterThan(0);
  expect(r2.map(([from, to, cls]) => [from - offset, to - offset, cls])).toEqual(r1);
});

it('文档阈值：<80 块且 <80,000 字符同步高亮；达到任一阈值即大文档首帧返回空集合', () => {
  const smallDoc = schema.node('doc', null, Array.from({ length: 79 }, (_, i) => code(`const s${i} = ${i};`, 'js')));
  expect(isLargeDocument(smallDoc, lowlight)).toBe(false);
  const smallState = EditorState.create({ doc: smallDoc, plugins: [codeHighlight(lowlight)] });
  const smallSet = codeHighlightKey.getState(smallState)!;
  expect(ranges(smallSet).length).toBeGreaterThan(0);
  expect(ranges(smallSet)).toEqual(directRanges(smallDoc, () => 'js'));

  const manyDoc = schema.node('doc', null, Array.from({ length: 80 }, (_, i) => code(`const m${i} = ${i};`, 'js')));
  expect(isLargeDocument(manyDoc, lowlight)).toBe(true);
  const manyState = EditorState.create({ doc: manyDoc, plugins: [codeHighlight(lowlight)] });
  expect(codeHighlightKey.getState(manyState)).toBe(DecorationSet.empty);

  const heavyDoc = schema.node('doc', null, Array.from({ length: 79 }, (_, i) => code(`${i}\n${'a'.repeat(1030)}`, 'js')));
  expect(isLargeDocument(heavyDoc, lowlight)).toBe(true);
  const heavyState = EditorState.create({ doc: heavyDoc, plugins: [codeHighlight(lowlight)] });
  expect(codeHighlightKey.getState(heavyState)).toBe(DecorationSet.empty);
});

it('大文档门槛只统计真正可高亮的代码块：纯文本、无语言、未知语言、空块与超长块都不计入', () => {
  const many = (make: (i: number) => PMNode, count = 120) => schema.node('doc', null, Array.from({ length: count }, (_, i) => make(i)));
  expect(isLargeDocument(many(i => code(`纯文本 $x$ 第 ${i} 行`, 'text')), lowlight)).toBe(false);
  expect(isLargeDocument(many(i => code(`说明文字 ${i}`, 'plaintext')), lowlight)).toBe(false);
  expect(isLargeDocument(many(i => schema.node('codeBlock', null, schema.text(`未标语言 ${i}`))), lowlight)).toBe(false);
  expect(isLargeDocument(many(i => code(`未知语言 ${i}`, 'blue-unknown')), lowlight)).toBe(false);
  expect(isLargeDocument(many(() => code('', 'js')), lowlight)).toBe(false);
  // 纯文本块累计字符远超 80,000 也不推进异步门槛
  const heavyPlain = many(i => code(`纯文本 ${i} ${'a'.repeat(5_000)}`, 'text'), 30);
  expect(isLargeDocument(heavyPlain, lowlight)).toBe(false);
  // 超过 50,000 字符的超长代码块直接保留纯文本，同样不计入门槛
  const huge = many(i => code(`${i}${'a'.repeat(MAX_HIGHLIGHT_BLOCK_CHARS)}`, 'js'), 3);
  expect(isLargeDocument(huge, lowlight)).toBe(false);

  const highlightable = (count: number) => Array.from({ length: count }, (_, i) => code(`const v${i} = ${i};`, 'js'));
  const mixedChildren = [
    ...Array.from({ length: 120 }, (_, i) => code(`说明文字 ${i}\n第二行`, 'plaintext')),
    ...highlightable(79),
  ];
  const mixed = schema.node('doc', null, mixedChildren);
  expect(isLargeDocument(mixed, lowlight)).toBe(false);
  const mixedState = EditorState.create({ doc: mixed, plugins: [codeHighlight(lowlight)] });
  expect(codeHighlightKey.getState(mixedState)).not.toBe(DecorationSet.empty);
  expect(ranges(codeHighlightKey.getState(mixedState)!).length).toBeGreaterThan(0);

  // 真正可高亮的块达到 80 个才进入大文档异步路径
  const over = schema.node('doc', null, [...mixedChildren, code('const extra = 1;', 'js')]);
  expect(isLargeDocument(over, lowlight)).toBe(true);
  const overState = EditorState.create({ doc: over, plugins: [codeHighlight(lowlight)] });
  expect(codeHighlightKey.getState(overState)).toBe(DecorationSet.empty);
});

it('单个高密度代码块按单批 span 上限切片提交，每次 dispatch 绝不超过上限且最终完整', () => {
  useSequentialTimers();
  const denseText = denseTs();
  const dense = code(denseText, 'typescript');
  const totalSpans = directRanges(schema.node('doc', null, [dense]), node => String(node.attrs.language)).length;
  expect(totalSpans).toBeGreaterThan(2_500);
  const doc = schema.node('doc', null, [dense, ...Array.from({ length: 79 }, (_, i) => code(`const tail${i} = ${i};`, 'js'))]);
  expect(isLargeDocument(doc, lowlight)).toBe(true);
  const known = vi.spyOn(lowlight, 'highlight');
  const auto = vi.spyOn(lowlight, 'highlightAuto');
  const { view } = mount(doc);
  const metas = trackMetaDispatches(view);
  vi.runAllTimers();
  expect(metas.length).toBeGreaterThanOrEqual(Math.ceil(totalSpans / MAX_SPANS_PER_DISPATCH));
  let total = 0;
  const counts: number[] = [];
  for (const tr of metas) {
    const meta = tr.getMeta(codeHighlightKey) as { entries: Array<{ decorations: Decoration[] }> };
    const count = meta.entries.reduce((sum, entry) => sum + entry.decorations.length, 0);
    counts.push(count);
    expect(count).toBeLessThanOrEqual(MAX_SPANS_PER_DISPATCH);
    total += count;
  }
  // 第一片恰好是单批硬上限，超密块剩余的 span 分后续批次补齐
  expect(counts[0]).toBe(MAX_SPANS_PER_DISPATCH);
  expect(counts.filter(count => count === MAX_SPANS_PER_DISPATCH)).toHaveLength(1);
  expect(total).toBeGreaterThanOrEqual(totalSpans);
  // 高密度块只做一次词法分析，缓存区间供各切片复用
  expect(known.mock.calls.filter(call => call[1] === denseText)).toHaveLength(1);
  expect(auto).not.toHaveBeenCalled();
  expect(ranges(codeHighlightKey.getState(view.state)!)).toEqual(directRanges(view.state.doc, node => String(node.attrs.language)));
}, 15000);

it('单批真实提交耗时超过 12ms 时下一批缩减预算并让出一帧，避免连续卡顿', () => {
  useSequentialTimers();
  const dense = code(denseTs(500), 'typescript');
  const doc = schema.node('doc', null, [dense, ...Array.from({ length: 79 }, (_, i) => code(`const tail${i} = ${i};`, 'js'))]);
  let clock = 0;
  vi.spyOn(performance, 'now').mockImplementation(() => clock);
  const { view } = mount(doc);
  const metas: Transaction[] = [];
  const original = view.dispatch.bind(view);
  vi.spyOn(view, 'dispatch').mockImplementation((tr: Transaction) => {
    if (tr.getMeta(codeHighlightKey)) {
      metas.push(tr);
      clock += 20; // 模拟本批含 DOM 提交真实耗时 20ms（> 12ms 阈值）
    }
    original(tr);
  });
  const decorationCount = (tr: Transaction) => {
    const meta = tr.getMeta(codeHighlightKey) as { entries: Array<{ decorations: Decoration[] }> };
    return meta.entries.reduce((sum, entry) => sum + entry.decorations.length, 0);
  };
  vi.advanceTimersToNextTimer();
  expect(metas).toHaveLength(1);
  expect(decorationCount(metas[0])).toBe(MAX_SPANS_PER_DISPATCH);
  // 慢批后先让出一整帧（16ms），期间不再抢主线程
  vi.advanceTimersByTime(SLOW_BATCH_YIELD_MS - 1);
  expect(metas).toHaveLength(1);
  vi.advanceTimersByTime(1);
  expect(metas).toHaveLength(2);
  expect(decorationCount(metas[1])).toBe(MIN_SPANS_PER_DISPATCH);
  vi.runAllTimers();
  expect(metas.slice(1).every(tr => decorationCount(tr) <= MIN_SPANS_PER_DISPATCH)).toBe(true);
  expect(ranges(codeHighlightKey.getState(view.state)!)).toEqual(directRanges(view.state.doc, node => String(node.attrs.language)));
}, 15000);

it('同一不可变代码块节点出现在文档两处位置时两处都能正常着色', () => {
  useSequentialTimers();
  const shared = code('const shared = 1 + 2;', 'js');
  const others = Array.from({ length: 78 }, (_, i) => code(`const o${i} = ${i};`, 'js'));
  const doc = schema.node('doc', null, [shared, ...others, shared]);
  expect(isLargeDocument(doc, lowlight)).toBe(true);
  const known = vi.spyOn(lowlight, 'highlight');
  const { view } = mount(doc);
  vi.runAllTimers();
  const actual = ranges(codeHighlightKey.getState(view.state)!);
  expect(actual).toEqual(directRanges(view.state.doc, () => 'js'));
  const lastPos = shared.nodeSize + others.reduce((sum, node) => sum + node.nodeSize, 0);
  expect(actual.filter(([from]) => from > 0 && from < shared.nodeSize).length).toBeGreaterThan(0);
  expect(actual.filter(([from]) => from > lastPos && from < lastPos + shared.nodeSize).length).toBeGreaterThan(0);
  // 相对区间按不可变节点缓存：同一节点只词法分析一次，但两处位置都要提交装饰。
  expect(known.mock.calls.filter(call => call[1] === 'const shared = 1 + 2;')).toHaveLength(1);
}, 15000);

it('没有观察器时只处理前 20 个有效块，连续输入后静默 300ms 且完成后没有后台任务', () => {
  vi.useFakeTimers();
  vi.stubGlobal('IntersectionObserver', undefined);
  const doc = schema.node('doc', null, [paragraph('前言'), ...Array.from({ length: 80 }, (_, i) => code(`const p${i} = ${i};`, 'js'))]);
  const known = vi.spyOn(lowlight, 'highlight');
  const { view } = mount(doc);
  expect(known).not.toHaveBeenCalled();
  view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, 1)));
  view.dispatch(view.state.tr.insertText('甲'));
  expect(known).not.toHaveBeenCalled();
  vi.advanceTimersByTime(200);
  view.dispatch(view.state.tr.insertText('乙'));
  vi.advanceTimersByTime(TYPING_PAUSE_MS - 1);
  expect(known).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1);
  expect(known.mock.calls.length).toBeGreaterThan(0);
  vi.runAllTimers();
  expect(known).toHaveBeenCalledTimes(20);
  const firstWindow = schema.node('doc', null, Array.from({ length: 21 }, (_, i) => view.state.doc.child(i)));
  expect(ranges(codeHighlightKey.getState(view.state)!)).toEqual(directRanges(firstWindow, () => 'js'));
  expect(vi.getTimerCount()).toBe(0);
}, 15000);

it('大文档首帧不高亮，异步每批最多 6 块，以无历史元数据事务补齐，不改正文也不污染撤销栈', () => {
  useSequentialTimers();
  const doc = largeBlocks(80);
  const known = vi.spyOn(lowlight, 'highlight');
  const auto = vi.spyOn(lowlight, 'highlightAuto');
  const container = document.createElement('div');
  document.body.appendChild(container);
  const state = EditorState.create({ doc, plugins: [history(), codeHighlight(lowlight)] });
  expect(codeHighlightKey.getState(state)).toBe(DecorationSet.empty);
  expect(known).not.toHaveBeenCalled();
  const view = new EditorView(container, { state });
  views.push(view);
  const metas = trackMetaDispatches(view);
  expect(known).not.toHaveBeenCalled();

  vi.advanceTimersToNextTimer();
  expect(known).toHaveBeenCalledTimes(6);
  expect(metas).toHaveLength(1);
  expect(metas[0].docChanged).toBe(false);
  expect(metas[0].steps).toHaveLength(0);
  expect(metas[0].getMeta('addToHistory')).toBe(false);
  expect(metas[0].getMeta(codeHighlightKey)).toBeTruthy();
  expect(ranges(codeHighlightKey.getState(view.state)!).length).toBeGreaterThan(0);
  expect(view.state.doc).toBe(doc);
  expect(undoDepth(view.state)).toBe(0);

  vi.advanceTimersToNextTimer();
  expect(known).toHaveBeenCalledTimes(12);
  expect(metas).toHaveLength(2);
  vi.runAllTimers();
  expect(known).toHaveBeenCalledTimes(80);
  expect(auto).not.toHaveBeenCalled();
  expect(undoDepth(view.state)).toBe(0);
  expect(view.state.doc).toBe(doc);
  expect(ranges(codeHighlightKey.getState(view.state)!)).toEqual(directRanges(doc, () => 'js'));
}, 15000);

it('单批受 6ms 耗时预算限制，超预算立即收手并留到下一批', () => {
  useSequentialTimers();
  const doc = largeBlocks(80);
  const known = vi.spyOn(lowlight, 'highlight');
  const { view } = mount(doc);
  let clock = 0;
  vi.spyOn(performance, 'now').mockImplementation(() => {
    clock += 4;
    return clock;
  });
  vi.advanceTimersToNextTimer();
  // 每处理一块前查一次耗时：start=4，第二块前 8-4=4<6 继续，第三块前 12-4=8>=6 停止。
  expect(known).toHaveBeenCalledTimes(2);
  expect(ranges(codeHighlightKey.getState(view.state)!).length).toBeGreaterThan(0);
});

describe('大文档视口优先与暂停调度', () => {
  class FakeIntersectionObserver {
    static instances: FakeIntersectionObserver[] = [];
    callback: IntersectionObserverCallback;
    options: IntersectionObserverInit;
    observed: Element[] = [];
    unobserved: Element[] = [];
    disconnected = false;
    constructor(callback: IntersectionObserverCallback, options: IntersectionObserverInit = {}) {
      this.callback = callback;
      this.options = options;
      FakeIntersectionObserver.instances.push(this);
    }
    observe(target: Element) { this.observed.push(target); }
    unobserve(target: Element) { this.unobserved.push(target); }
    disconnect() { this.disconnected = true; }
    takeRecords(): IntersectionObserverEntry[] { return []; }
    trigger(target: Element, isIntersecting: boolean) {
      this.callback([{ target, isIntersecting } as IntersectionObserverEntry], this as unknown as IntersectionObserver);
    }
    triggerMany(changes: Array<readonly [Element, boolean]>) {
      this.callback(changes.map(([target, isIntersecting]) => ({ target, isIntersecting } as IntersectionObserverEntry)), this as unknown as IntersectionObserver);
    }
  }

  it('90 个高密度块只处理窗口内 3 块，回收远端后滚回直接复用缓存', () => {
    vi.useFakeTimers();
    FakeIntersectionObserver.instances = [];
    vi.stubGlobal('IntersectionObserver', FakeIntersectionObserver);
    const source = denseTs(300);
    const blocks = Array.from({ length: 90 }, (_, i) => code(`${source}\n// block ${i}`, 'typescript'));
    const doc = schema.node('doc', null, blocks);
    const known = vi.spyOn(lowlight, 'highlight');
    const { view, scroll } = mountInScroll(doc);
    const metas = trackMetaDispatches(view);
    const io = FakeIntersectionObserver.instances[0];
    const enter = (index: number) => io.trigger(io.observed[index], true);
    const leave = (index: number) => io.trigger(io.observed[index], false);
    const mounted = () => codeHighlightKey.getState(view.state)!.find().length;
    const colored = (index: number) => io.observed[index].querySelectorAll('span').length;
    const perBlock = directRanges(schema.node('doc', null, [blocks[0]]), () => 'typescript').length;
    expect(perBlock).toBeGreaterThan(2_500);
    expect(io.observed).toHaveLength(90);
    expect(vi.getTimerCount()).toBe(0);
    [0, 1, 2].forEach(enter);
    vi.runAllTimers();
    expect(known).toHaveBeenCalledTimes(3);
    expect(metas).toHaveLength(5);
    expect(mounted()).toBe(3 * perBlock);
    expect(mounted()).toBeLessThan(MAX_MOUNTED_SPANS / 2);
    expect(io.observed.slice(3).every(el => !el.querySelector('span'))).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    const initial = metas.length;
    vi.advanceTimersByTime(15_000);
    expect(metas).toHaveLength(initial);
    expect(known).toHaveBeenCalledTimes(3);

    [0, 1, 2].forEach(leave);
    scroll.dispatchEvent(new Event('scroll'));
    [3, 4, 5].forEach(enter);
    vi.advanceTimersByTime(SCROLL_PAUSE_RESUME_MS - 1);
    expect(metas).toHaveLength(initial);
    vi.advanceTimersByTime(1);
    expect(colored(3)).toBeGreaterThan(0);
    vi.runAllTimers();
    [3, 4, 5].forEach(leave);
    [6, 7, 8].forEach(enter);
    vi.runAllTimers();
    expect(mounted()).toBeLessThanOrEqual(MAX_MOUNTED_SPANS);
    expect([0, 1].map(colored)).toEqual([0, 0]);
    expect([2, 3, 4, 5, 6, 7, 8].every(i => colored(i) > 0)).toBe(true);
    const removed = metas.filter(tr => tr.getMeta(codeHighlightKey).entries.some((e: { decorations: Decoration[] }) => !e.decorations.length));
    expect(removed.length).toBeGreaterThan(0);
    expect(removed.every(tr => tr.getMeta(codeHighlightKey).entries.some((e: { decorations: Decoration[] }) => e.decorations.length))).toBe(true);
    expect(known).toHaveBeenCalledTimes(9);
    [6, 7, 8].forEach(leave);
    [0, 1, 2].forEach(enter);
    vi.runAllTimers();
    expect(known).toHaveBeenCalledTimes(9);
    expect(mounted()).toBe(7 * perBlock);
    expect([0, 1, 2].every(i => colored(i) > 0)).toBe(true);
    expect([7, 8].map(colored)).toEqual([0, 0]);
    // 窗口本身超过限额，仍保留所有可见块。只要有一块离开就能回收，无需等待新块进入。
    [3, 4, 5, 6, 7].forEach(enter);
    vi.runAllTimers();
    expect(mounted()).toBe(8 * perBlock);
    expect(mounted()).toBeGreaterThan(MAX_MOUNTED_SPANS);
    expect(vi.getTimerCount()).toBe(0);
    leave(7);
    vi.runAllTimers();
    expect(mounted()).toBe(7 * perBlock);
    expect(colored(7)).toBe(0);
    expect(known).toHaveBeenCalledTimes(9);
    expect(io.observed).toHaveLength(90);
    expect(io.unobserved).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
    expect(undoDepth(view.state)).toBe(0);
  }, 60000);

  it('滚出时取消编辑防抖和未提交切片，滚回后从正确位置继续', () => {
    vi.useFakeTimers();
    FakeIntersectionObserver.instances = [];
    vi.stubGlobal('IntersectionObserver', FakeIntersectionObserver);
    const head = code(denseTs(), 'typescript');
    const doc = schema.node('doc', null, [head, ...Array.from({ length: 79 }, () => code('let n = 1;'))]);
    const { view } = mountInScroll(doc);
    const io = FakeIntersectionObserver.instances[0];
    const target = io.observed[0];
    const metas = trackMetaDispatches(view);
    const known = vi.spyOn(lowlight, 'highlight');
    io.trigger(target, true);
    vi.advanceTimersToNextTimer();
    io.trigger(target, false);
    vi.advanceTimersByTime(1_000);
    expect(metas).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
    io.trigger(target, true);
    vi.runAllTimers();
    expect(known).toHaveBeenCalledTimes(1);
    expect(ranges(codeHighlightKey.getState(view.state)!)).toEqual(directRanges(schema.node('doc', null, [head]), () => 'typescript'));
    view.dispatch(view.state.tr.insertText('x'));
    io.trigger(target, false);
    vi.advanceTimersByTime(5_000);
    expect(metas).toHaveLength(2);
    expect(known).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
    io.trigger(target, true);
    vi.runAllTimers();
    expect(known).toHaveBeenCalledTimes(2);
    expect(ranges(codeHighlightKey.getState(view.state)!)).toEqual(directRanges(schema.node('doc', null, [view.state.doc.firstChild!]), () => 'typescript'));
  }, 15000);

  it('存在 #wysiwyg-scroll 时使用 120% 上下余量，未进入窗口的块不分析也不挂载', () => {
    useSequentialTimers();
    FakeIntersectionObserver.instances = [];
    vi.stubGlobal('IntersectionObserver', FakeIntersectionObserver);
    const doc = largeBlocks(80);
    const known = vi.spyOn(lowlight, 'highlight');
    const { view, scroll } = mountInScroll(doc);
    expect(FakeIntersectionObserver.instances).toHaveLength(1);
    const io = FakeIntersectionObserver.instances[0];
    expect(io.options.root).toBe(scroll);
    expect(io.options.rootMargin).toBe('120% 0px 120% 0px');
    expect(io.observed).toHaveLength(80);

    let lastPos = 0;
    doc.descendants((node, pos) => { if (node.type.name === 'codeBlock') lastPos = pos; });
    const lastElement = view.nodeDOM(lastPos) as Element;
    expect(lastElement).toBeTruthy();
    expect(io.observed).toContain(lastElement);
    io.trigger(lastElement, true);
    expect(io.unobserved).not.toContain(lastElement);

    vi.advanceTimersToNextTimer();
    expect(io.unobserved).not.toContain(lastElement);
    expect(known).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
    expect(known.mock.calls[0][1]).toBe(doc.nodeAt(lastPos)!.textContent);
  }, 15000);

  it('滚离后正文输入 300ms 内不派发，停笔数秒仍不补色，滚回时才开始', () => {
    useSequentialTimers();
    FakeIntersectionObserver.instances = [];
    vi.stubGlobal('IntersectionObserver', FakeIntersectionObserver);
    const firstBlock = code('const item = 42;\n'.repeat(1_200), 'js');
    const doc = schema.node('doc', null, [paragraph('正文'), firstBlock,
      ...Array.from({ length: 79 }, (_, i) => code(`const v${i} = ${i};`, 'js'))]);
    const { view, scroll } = mountInScroll(doc);
    const metas = trackMetaDispatches(view);
    const io = FakeIntersectionObserver.instances[0];
    const first = io.observed[0];
    scroll.dispatchEvent(new Event('scroll'));
    io.trigger(first, true);
    vi.advanceTimersByTime(80);
    scroll.dispatchEvent(new Event('scroll'));
    expect(io.unobserved).not.toContain(first);
    io.trigger(first, false);
    view.dispatch(view.state.tr.insertText('新', 1));
    for (const ms of [125, 125, 49]) {
      vi.advanceTimersByTime(ms);
      expect(metas).toHaveLength(0);
    }
    vi.advanceTimersByTime(5_000);
    expect(metas).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
    io.trigger(first, true);
    vi.advanceTimersToNextTimer();
    const entry = metas[0].getMeta(codeHighlightKey).entries[0];
    expect(entry.node).toBe(firstBlock);
    expect(entry.decorations).toHaveLength(MAX_SPANS_PER_DISPATCH);
    expect(io.unobserved).not.toContain(first);
    vi.runAllTimers();
    expect(io.unobserved).not.toContain(first);
    const visibleDoc = schema.node('doc', null, [view.state.doc.firstChild!, firstBlock]);
    expect(ranges(codeHighlightKey.getState(view.state)!)).toEqual(directRanges(visibleDoc, () => 'js'));
  }, 15000);

  it('在 #wysiwyg-scroll 上挂 passive 滚动监听：滚动期间暂停，停止 120ms 后恢复', () => {
    useSequentialTimers();
    const doc = largeBlocks(80);
    const known = vi.spyOn(lowlight, 'highlight');
    const scroll = document.createElement('div');
    scroll.id = 'wysiwyg-scroll';
    const container = document.createElement('div');
    scroll.appendChild(container);
    document.body.appendChild(scroll);
    const addListener = vi.spyOn(scroll, 'addEventListener');
    const state = EditorState.create({ doc, plugins: [codeHighlight(lowlight)] });
    const view = new EditorView(container, { state });
    views.push(view);
    expect(addListener).toHaveBeenCalledWith('scroll', expect.any(Function), { passive: true });

    // 初始批次定时器到点前先滚动：必须暂停。
    scroll.dispatchEvent(new Event('scroll'));
    vi.advanceTimersByTime(SCROLL_PAUSE_RESUME_MS - 1);
    expect(known).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(known).toHaveBeenCalledTimes(6);

    // 连续滚动会重置 120ms 计时。
    scroll.dispatchEvent(new Event('scroll'));
    vi.advanceTimersByTime(100);
    scroll.dispatchEvent(new Event('scroll'));
    vi.advanceTimersByTime(100);
    expect(known).toHaveBeenCalledTimes(6);
    vi.advanceTimersByTime(20);
    expect(known).toHaveBeenCalledTimes(12);
  });

  it('中文组词期间暂停派发，compositionend 后继续补齐', () => {
    useSequentialTimers();
    const doc = largeBlocks(80);
    const known = vi.spyOn(lowlight, 'highlight');
    const { view } = mount(doc);
    view.dom.dispatchEvent(new Event('compositionstart'));
    vi.runAllTimers();
    expect(known).not.toHaveBeenCalled();
    view.dom.dispatchEvent(new Event('compositionend'));
    expect(known).not.toHaveBeenCalled();
    vi.advanceTimersToNextTimer();
    expect(known).toHaveBeenCalledTimes(6);
    vi.runAllTimers();
    expect(known).toHaveBeenCalledTimes(80);
    expect(ranges(codeHighlightKey.getState(view.state)!)).toEqual(directRanges(doc, () => 'js'));
  });

  it('单块普通打字只更新当前块防抖任务，不重扫全文档也不重建 IntersectionObserver', () => {
    useSequentialTimers();
    FakeIntersectionObserver.instances = [];
    vi.stubGlobal('IntersectionObserver', FakeIntersectionObserver);
    const doc = largeBlocks(80);
    const known = vi.spyOn(lowlight, 'highlight');
    const { view } = mountInScroll(doc);
    expect(FakeIntersectionObserver.instances).toHaveLength(1);
    const io = FakeIntersectionObserver.instances[0];
    expect(io.observed).toHaveLength(80);

    io.trigger(io.observed[0], true);
    view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, 3)));
    for (const ch of ['a', 'b', 'c']) view.dispatch(view.state.tr.insertText(ch));
    expect(known).not.toHaveBeenCalled();
    // 原来的 DOM 没变，继续复用同一个观察目标。
    expect(FakeIntersectionObserver.instances).toHaveLength(1);
    expect(io.disconnected).toBe(false);
    expect(io.observed).toHaveLength(80);
    expect(io.unobserved).toHaveLength(0);

    vi.advanceTimersByTime(HIGHLIGHT_DEBOUNCE_MS - 1);
    expect(known).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    // 只有窗口内的编辑块按 100ms 防抖重算一次。
    expect(known).toHaveBeenCalledTimes(1);
    expect(known.mock.calls[0][1]).toContain('abc');
    expect(FakeIntersectionObserver.instances).toHaveLength(1);
    expect(io.disconnected).toBe(false);

    vi.runAllTimers();
    expect(known).toHaveBeenCalledTimes(1);
    const visibleDoc = schema.node('doc', null, [view.state.doc.firstChild!]);
    expect(ranges(codeHighlightKey.getState(view.state)!)).toEqual(directRanges(visibleDoc, () => 'js'));
    expect(FakeIntersectionObserver.instances).toHaveLength(1);
    expect(io.disconnected).toBe(false);
  }, 15000);

  it('打字静默期内 19,999 块滚离后新块进入：120ms 只派发新块，299ms 内不回收离屏块，300ms 后才回收', () => {
    vi.useFakeTimers();
    FakeIntersectionObserver.instances = [];
    vi.stubGlobal('IntersectionObserver', FakeIntersectionObserver);
    const N = 19_999;
    const oldNode = code('0', 'js');
    const oldBlocks = Array.from({ length: N }, () => oldNode);
    const incoming = code('const x = 1;', 'js');
    const doc = schema.node('doc', null, [paragraph('正文'), ...oldBlocks, incoming]);
    const { view, scroll } = mountPrehighlightedInScroll(doc, N);
    const io = FakeIntersectionObserver.instances[0];
    const mounted = () => codeHighlightKey.getState(view.state)!.find().length;
    expect(io.observed).toHaveLength(N + 1);
    expect(mounted()).toBe(N);
    expect(vi.getTimerCount()).toBe(0);
    io.triggerMany(io.observed.slice(0, N).map(target => [target, true] as const));
    io.triggerMany(io.observed.slice(0, N).map(target => [target, false] as const));
    const metas = trackMetaDispatches(view);

    // 旧块全部滚离后，新块先进入窗口，随后在正文里打字。
    io.trigger(io.observed[N], true);
    scroll.dispatchEvent(new Event('scroll'));
    view.dispatch(view.state.tr.insertText('新', 1));
    const incomingPos = view.state.doc.content.size - incoming.nodeSize;

    vi.advanceTimersByTime(SCROLL_PAUSE_RESUME_MS - 1);
    expect(metas).toHaveLength(0);
    expect(mounted()).toBe(N);
    vi.advanceTimersByTime(1);
    expect(metas).toHaveLength(1);
    const at120 = dispatchedEntries(metas[0]);
    expect(at120).toHaveLength(1);
    expect(at120[0].pos).toBe(incomingPos);
    expect(at120[0].decorations).toHaveLength(2);
    expect(mounted()).toBe(N + 2);
    expect(mounted()).toBeGreaterThan(MAX_MOUNTED_SPANS);

    // 299ms 前只派发过新块颜色，没有任何离屏回收空条目。
    vi.advanceTimersByTime(TYPING_PAUSE_MS - SCROLL_PAUSE_RESUME_MS - 1);
    expect(metas).toHaveLength(1);
    expect(metas.flatMap(dispatchedEntries).every(entry => entry.decorations.length > 0)).toBe(true);
    expect(mounted()).toBe(N + 2);

    vi.advanceTimersByTime(1);
    expect(metas).toHaveLength(2);
    const recycled = dispatchedEntries(metas[1]);
    expect(recycled.length).toBeGreaterThan(0);
    expect(recycled.every(entry => entry.decorations.length === 0)).toBe(true);
    expect(recycled.map(entry => entry.pos)).not.toContain(incomingPos);
    expect(mounted()).toBe(MAX_MOUNTED_SPANS);
    expect(vi.getTimerCount()).toBe(0);
  }, 120000);

  it('打字静默期内 20,001 块滚离后输入再进入新块：299ms 内不回收离屏块，300ms 后才回收', () => {
    vi.useFakeTimers();
    FakeIntersectionObserver.instances = [];
    vi.stubGlobal('IntersectionObserver', FakeIntersectionObserver);
    const N = 20_001;
    const oldNode = code('0', 'js');
    const oldBlocks = Array.from({ length: N }, () => oldNode);
    const incoming = code('const x = 1;', 'js');
    const doc = schema.node('doc', null, [paragraph('正文'), ...oldBlocks, incoming]);
    const { view, scroll } = mountPrehighlightedInScroll(doc, N);
    const io = FakeIntersectionObserver.instances[0];
    const mounted = () => codeHighlightKey.getState(view.state)!.find().length;
    expect(io.observed).toHaveLength(N + 1);
    expect(mounted()).toBe(N);
    expect(mounted()).toBeGreaterThan(MAX_MOUNTED_SPANS);
    expect(vi.getTimerCount()).toBe(0);
    io.triggerMany(io.observed.slice(0, N).map(target => [target, true] as const));
    io.triggerMany(io.observed.slice(0, N).map(target => [target, false] as const));
    const metas = trackMetaDispatches(view);

    // 旧块全部滚离后先在正文输入，再让新块进入窗口。
    scroll.dispatchEvent(new Event('scroll'));
    view.dispatch(view.state.tr.insertText('新', 1));
    io.trigger(io.observed[N], true);
    const incomingPos = view.state.doc.content.size - incoming.nodeSize;

    vi.advanceTimersByTime(SCROLL_PAUSE_RESUME_MS - 1);
    expect(metas).toHaveLength(0);
    expect(mounted()).toBe(N);
    vi.advanceTimersByTime(1);
    expect(metas).toHaveLength(1);
    const at120 = dispatchedEntries(metas[0]);
    expect(at120).toHaveLength(1);
    expect(at120[0].pos).toBe(incomingPos);
    expect(at120[0].decorations).toHaveLength(2);
    expect(mounted()).toBe(N + 2);
    expect(mounted()).toBeGreaterThan(MAX_MOUNTED_SPANS);

    vi.advanceTimersByTime(TYPING_PAUSE_MS - SCROLL_PAUSE_RESUME_MS - 1);
    expect(metas).toHaveLength(1);
    expect(metas.flatMap(dispatchedEntries).every(entry => entry.decorations.length > 0)).toBe(true);
    expect(mounted()).toBe(N + 2);

    vi.advanceTimersByTime(1);
    expect(metas).toHaveLength(2);
    const recycled = dispatchedEntries(metas[1]);
    expect(recycled).toHaveLength(3);
    expect(recycled.every(entry => entry.decorations.length === 0)).toBe(true);
    expect(recycled.map(entry => entry.pos)).not.toContain(incomingPos);
    expect(mounted()).toBe(MAX_MOUNTED_SPANS);
    expect(vi.getTimerCount()).toBe(0);
  }, 120000);

  it('打字静默期内离屏块重新滚回可见区，静默期结束后不会被卸载', () => {
    vi.useFakeTimers();
    FakeIntersectionObserver.instances = [];
    vi.stubGlobal('IntersectionObserver', FakeIntersectionObserver);
    const N = 20_001;
    const oldNode = code('0', 'js');
    const oldBlocks = Array.from({ length: N }, () => oldNode);
    const doc = schema.node('doc', null, [paragraph('正文'), ...oldBlocks]);
    const { view, scroll } = mountPrehighlightedInScroll(doc, N);
    const io = FakeIntersectionObserver.instances[0];
    const mounted = () => codeHighlightKey.getState(view.state)!.find().length;
    expect(mounted()).toBe(N);
    expect(vi.getTimerCount()).toBe(0);
    io.triggerMany(io.observed.map(target => [target, true] as const));
    io.triggerMany(io.observed.map(target => [target, false] as const));
    const metas = trackMetaDispatches(view);

    scroll.dispatchEvent(new Event('scroll'));
    view.dispatch(view.state.tr.insertText('新', 1));
    vi.advanceTimersByTime(50);
    // 静默期内把原本最远、会被优先回收的最后一块滚回可见区。
    const lastIndex = N - 1;
    io.trigger(io.observed[lastIndex], true);
    expect(io.observed[lastIndex].querySelectorAll('span')).toHaveLength(1);

    vi.advanceTimersByTime(TYPING_PAUSE_MS - 50 - 1);
    expect(metas).toHaveLength(0);
    expect(mounted()).toBe(N);
    vi.advanceTimersByTime(1);
    expect(metas).toHaveLength(1);
    const recycled = dispatchedEntries(metas[0]);
    expect(recycled).toHaveLength(1);
    expect(recycled[0].decorations).toHaveLength(0);
    const positions = codePositions(view.state.doc);
    const lastPos = positions[positions.length - 1];
    expect(recycled[0].pos).not.toBe(lastPos);
    expect(mounted()).toBe(MAX_MOUNTED_SPANS);
    const lastNode = view.state.doc.nodeAt(lastPos)!;
    expect(codeHighlightKey.getState(view.state)!.find(lastPos, lastPos + lastNode.nodeSize)).toHaveLength(1);
    expect(io.observed[lastIndex].querySelectorAll('span')).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  }, 120000);

  it('静默期内连续输入时，离屏回收推迟到最后一次输入满 300ms 后执行，当前编辑块仍按 100ms 防抖更新', () => {
    vi.useFakeTimers();
    FakeIntersectionObserver.instances = [];
    vi.stubGlobal('IntersectionObserver', FakeIntersectionObserver);
    const N = 19_999;
    const oldNode = code('0', 'js');
    const oldBlocks = Array.from({ length: N }, () => oldNode);
    const incoming = code('const x = 1;', 'js');
    const doc = schema.node('doc', null, [paragraph('正文'), ...oldBlocks, incoming]);
    const { view } = mountPrehighlightedInScroll(doc, N);
    const io = FakeIntersectionObserver.instances[0];
    const mounted = () => codeHighlightKey.getState(view.state)!.find().length;
    expect(mounted()).toBe(N);
    expect(vi.getTimerCount()).toBe(0);
    io.triggerMany(io.observed.slice(0, N).map(target => [target, true] as const));
    io.triggerMany(io.observed.slice(0, N).map(target => [target, false] as const));
    const metas = trackMetaDispatches(view);

    const incomingPos = doc.content.size - incoming.nodeSize;
    io.trigger(io.observed[N], true);
    view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, incomingPos + 8)));
    view.dispatch(view.state.tr.insertText('a'));

    // 第一次输入后 100ms：当前编辑块照常更新，回收因静默期跳过。
    vi.advanceTimersByTime(HIGHLIGHT_DEBOUNCE_MS - 1);
    expect(metas).toHaveLength(0);
    vi.advanceTimersByTime(1);
    expect(metas).toHaveLength(1);
    const first = dispatchedEntries(metas[0]);
    expect(first).toHaveLength(1);
    expect(first[0].pos).toBe(incomingPos);
    expect(first[0].decorations).toHaveLength(2);
    expect(mounted()).toBe(N + 2);
    expect(mounted()).toBeGreaterThan(MAX_MOUNTED_SPANS);

    // 150ms 时再次输入：静默期重置到最后一次输入后的 300ms（450ms）。
    vi.advanceTimersByTime(50);
    view.dispatch(view.state.tr.insertText('b'));
    vi.advanceTimersByTime(HIGHLIGHT_DEBOUNCE_MS - 1);
    expect(metas).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(metas).toHaveLength(2);
    const second = dispatchedEntries(metas[1]);
    expect(second).toHaveLength(1);
    expect(second[0].pos).toBe(incomingPos);
    expect(second[0].decorations).toHaveLength(2);
    expect(mounted()).toBe(N + 2);

    // 第一次输入的 300ms 已到也不回收，继续顺延。
    vi.advanceTimersByTime(50);
    expect(metas).toHaveLength(2);
    vi.advanceTimersByTime(149);
    expect(metas).toHaveLength(2);
    expect(metas.flatMap(dispatchedEntries).every(entry => entry.decorations.length > 0)).toBe(true);

    vi.advanceTimersByTime(1);
    expect(metas).toHaveLength(3);
    const recycled = dispatchedEntries(metas[2]);
    expect(recycled).toHaveLength(1);
    expect(recycled[0].decorations).toHaveLength(0);
    expect(recycled[0].pos).not.toBe(incomingPos);
    expect(mounted()).toBe(MAX_MOUNTED_SPANS);
    expect(vi.getTimerCount()).toBe(0);
  }, 120000);
});

describe('大文档换稿/撤销/重做取消旧任务与防串台', () => {
  it('批量替换立即清空并取消旧队列，只对新文档重新分批高亮', () => {
    useSequentialTimers();
    const docA = largeBlocks(80, 'let a');
    const docB = schema.node('doc', null, Array.from({ length: 80 }, (_, i) => code(`const b${i} = ${i};`, 'js')));
    const known = vi.spyOn(lowlight, 'highlight');
    const { view } = mount(docA);
    const metas = trackMetaDispatches(view);
    vi.advanceTimersToNextTimer();
    expect(known).toHaveBeenCalledTimes(6);
    expect(metas).toHaveLength(1);

    const tr = view.state.tr.replaceWith(0, view.state.doc.content.size, docB.content);
    tr.setMeta('blueBulkEdit', true);
    view.dispatch(tr);
    expect(codeHighlightKey.getState(view.state)).toBe(DecorationSet.empty);
    expect(known).toHaveBeenCalledTimes(6);
    vi.runAllTimers();
    expect(known).toHaveBeenCalledTimes(86);
    expect(known.mock.calls.slice(6).every(call => String(call[1]).startsWith('const b'))).toBe(true);
    expect(ranges(codeHighlightKey.getState(view.state)!)).toEqual(directRanges(view.state.doc, () => 'js'));
    expect(metas.every(tr => !tr.docChanged && tr.getMeta('addToHistory') === false)).toBe(true);
  }, 15000);

  it('撤销与重做保留未改动代码块高亮不归零，只补算未完成块且不再重复派发', () => {
    useSequentialTimers();
    const doc = schema.node('doc', null, [paragraph('前言'), ...Array.from({ length: 80 }, (_, i) => code(`let u${i} = ${i};`, 'js'))]);
    const known = vi.spyOn(lowlight, 'highlight');
    const { view } = mount(doc);
    const metas = trackMetaDispatches(view);
    const entryPositions = (tr: Transaction) => {
      const meta = tr.getMeta(codeHighlightKey) as { entries: Array<{ pos: number }> };
      return meta.entries.map(entry => entry.pos);
    };
    vi.advanceTimersToNextTimer();
    expect(known).toHaveBeenCalledTimes(6);
    expect(metas).toHaveLength(1);
    const preservedBefore = ranges(codeHighlightKey.getState(view.state)!);
    expect(preservedBefore.length).toBeGreaterThan(0);
    const preservedPositions = entryPositions(metas[0]);
    expect(preservedPositions).toHaveLength(6);

    // 正文普通输入：已高亮块按映射保留。
    view.dispatch(view.state.tr.insertText('新', 1));
    expect(known).toHaveBeenCalledTimes(6);
    expect(metas).toHaveLength(1);
    expect(ranges(codeHighlightKey.getState(view.state)!)).toHaveLength(preservedBefore.length);

    // 紧接着撤销（历史事务）必须立刻取消旧队列与定时器；未改动块的高亮立即保留，不闪成空集合。
    expect(undo(view.state, tr => view.dispatch(tr))).toBe(true);
    expect(ranges(codeHighlightKey.getState(view.state)!)).toEqual(preservedBefore);
    expect(known).toHaveBeenCalledTimes(6);
    expect(metas).toHaveLength(1);
    vi.runAllTimers();
    // 已缓存分析结果的 6 个不可变节点不再调用 lowlight，仅剩余 74 个未完成块补算一次。
    expect(known).toHaveBeenCalledTimes(80);
    expect(ranges(codeHighlightKey.getState(view.state)!)).toEqual(directRanges(view.state.doc, () => 'js'));
    // 保留的 6 块不再重复派发，只补 74 块：12 批 × 6 + 1 批 × 2 = 13 批，加初始 1 批共 14 次。
    expect(metas).toHaveLength(14);
    const recomputedPositions = metas.slice(1).flatMap(entryPositions);
    for (const pos of preservedPositions) expect(recomputedPositions).not.toContain(pos);

    // 重做：80 块高亮全部按映射保留，无需再派发任何批次。
    expect(redo(view.state, tr => view.dispatch(tr))).toBe(true);
    expect(ranges(codeHighlightKey.getState(view.state)!)).toEqual(directRanges(view.state.doc, () => 'js'));
    expect(metas).toHaveLength(14);
    vi.runAllTimers();
    expect(metas).toHaveLength(14);
    expect(known).toHaveBeenCalledTimes(80);
    expect(ranges(codeHighlightKey.getState(view.state)!)).toEqual(directRanges(view.state.doc, () => 'js'));
  }, 20000);

  it('词法分析期间同步换稿时旧批次立刻作废，不会写入新文档', () => {
    useSequentialTimers();
    const docA = largeBlocks(80, 'let a');
    const docB = schema.node('doc', null, Array.from({ length: 80 }, (_, i) => code(`const b${i} = ${i};`, 'js')));
    let view!: EditorView;
    let replaced = false;
    const known = vi.spyOn(lowlight, 'highlight').mockImplementation((language, text) => {
      if (!replaced) {
        replaced = true;
        const tr = view.state.tr.replaceWith(0, view.state.doc.content.size, docB.content);
        tr.setMeta('blueBulkEdit', true);
        view.dispatch(tr);
      }
      return reference.highlight(language as never, text as never) as never;
    });
    const container = document.createElement('div');
    document.body.appendChild(container);
    const state = EditorState.create({ doc: docA, plugins: [codeHighlight(lowlight)] });
    view = new EditorView(container, { state });
    views.push(view);
    vi.advanceTimersToNextTimer();
    // 旧批次只算了第一块就被换稿打断，没有把旧文档任何装饰写入新状态。
    expect(replaced).toBe(true);
    expect(view.state.doc.eq(docB)).toBe(true);
    expect(ranges(codeHighlightKey.getState(view.state)!)).toEqual([]);
    vi.runAllTimers();
    expect(ranges(codeHighlightKey.getState(view.state)!)).toEqual(directRanges(view.state.doc, () => 'js'));
    expect(known.mock.calls.slice(1).every(call => String(call[1]).startsWith('const b'))).toBe(true);
  }, 15000);

  it('专用元数据事务按不可变节点身份核对，过期节点/偏移直接被忽略', () => {
    const doc = schema.node('doc', null, [code('const a = 1')]);
    let state = EditorState.create({ doc, plugins: [codeHighlight(lowlight)] });
    const before = codeHighlightKey.getState(state)!;
    const stale = code('const a = 1');
    const tr = state.tr.setMeta(codeHighlightKey, {
      entries: [{ pos: 0, node: stale, decorations: [Decoration.inline(1, 3, { class: 'stale' })] }],
    }).setMeta('addToHistory', false);
    state = state.apply(tr);
    const after = codeHighlightKey.getState(state)!;
    expect((after as DecorationSet & { eq(other: DecorationSet): boolean }).eq(before)).toBe(true);
    expect(ranges(after)).not.toContainEqual([1, 3, 'stale']);
  });
});

describe('长代码块与防抖高亮', () => {
  const longCodeText = Array.from({ length: 300 }, (_, i) => `const value${i} = ${i + 1};`).join('\n');

  function longDoc() {
    return schema.node('doc', null, [paragraph('正文'), code(longCodeText, 'js')]);
  }

  it('普通短代码块（≤4,000 字符且非大文档）仍实时同步更新', () => {
    const text = 'const a = 1;\nconst b = 2;';
    expect(text.length).toBeLessThanOrEqual(LONG_BLOCK_TYPING_THRESHOLD);
    let state = EditorState.create({ doc: schema.node('doc', null, [code(text, 'js')]), plugins: [codeHighlight(lowlight)] });
    const known = vi.spyOn(lowlight, 'highlight');
    state = state.apply(state.tr.setSelection(TextSelection.create(state.doc, 3)));
    state = state.apply(state.tr.insertText('x'));
    expect(known).toHaveBeenCalledTimes(1);
    expect(ranges(codeHighlightKey.getState(state)!)).toEqual(directRanges(state.doc, () => 'js'));
  });

  it('300 行长代码块打字同步不重算，保留映射高亮，停笔约 100ms 后异步合并一次且结果准确', () => {
    useSequentialTimers();
    expect(longCodeText.length).toBeGreaterThan(LONG_BLOCK_TYPING_THRESHOLD);
    const state = EditorState.create({ doc: longDoc(), plugins: [history(), codeHighlight(lowlight)] });
    const known = vi.spyOn(lowlight, 'highlight');
    const container = document.createElement('div');
    document.body.appendChild(container);
    const view = new EditorView(container, { state });
    views.push(view);
    const blockPos = longDoc().firstChild!.nodeSize;
    view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, blockPos + 12)));
    const before = ranges(codeHighlightKey.getState(view.state)!);
    expect(before.length).toBeGreaterThan(0);
    const metas = trackMetaDispatches(view);

    view.dispatch(view.state.tr.insertText('a'));
    expect(known).not.toHaveBeenCalled();
    expect(metas).toHaveLength(0);
    // 立即保留映射后的旧高亮，不闪空。
    expect(ranges(codeHighlightKey.getState(view.state)!).length).toBeGreaterThan(0);
    vi.advanceTimersByTime(HIGHLIGHT_DEBOUNCE_MS - 1);
    expect(known).not.toHaveBeenCalled();

    // 连续输入会重置计时，不会每敲一个字同步重跑整块。
    view.dispatch(view.state.tr.insertText('b'));
    vi.advanceTimersByTime(HIGHLIGHT_DEBOUNCE_MS - 1);
    expect(known).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(known).toHaveBeenCalledTimes(1);
    expect(metas).toHaveLength(1);
    expect(metas[0].docChanged).toBe(false);
    expect(metas[0].getMeta('addToHistory')).toBe(false);
    const actual = ranges(codeHighlightKey.getState(view.state)!);
    expect(actual).toEqual(directRanges(view.state.doc, () => 'js'));
    expect(actual.some(([, , cls]) => String(cls).includes('hljs-keyword'))).toBe(true);
  });

  it('中文组词期间防抖到期也不派发，compositionend 后立即补上', () => {
    useSequentialTimers();
    const state = EditorState.create({ doc: longDoc(), plugins: [codeHighlight(lowlight)] });
    const known = vi.spyOn(lowlight, 'highlight');
    const container = document.createElement('div');
    document.body.appendChild(container);
    const view = new EditorView(container, { state });
    views.push(view);
    const blockPos = longDoc().firstChild!.nodeSize;
    view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, blockPos + 5)));
    view.dom.dispatchEvent(new Event('compositionstart'));
    view.dispatch(view.state.tr.insertText('中'));
    vi.advanceTimersByTime(HIGHLIGHT_DEBOUNCE_MS + 200);
    expect(known).not.toHaveBeenCalled();
    view.dom.dispatchEvent(new Event('compositionend'));
    vi.advanceTimersByTime(0);
    expect(known).toHaveBeenCalledTimes(1);
    expect(ranges(codeHighlightKey.getState(view.state)!)).toEqual(directRanges(view.state.doc, () => 'js'));
  });

  it('大文档模式下短代码块打字同样先保留映射旧高亮并防抖合并更新', () => {
    useSequentialTimers();
    const doc = largeBlocks(80);
    const known = vi.spyOn(lowlight, 'highlight');
    const { view } = mount(doc);
    vi.runAllTimers();
    expect(known).toHaveBeenCalledTimes(80);
    known.mockClear();
    const metas = trackMetaDispatches(view);
    view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, 3)));
    view.dispatch(view.state.tr.insertText('z'));
    expect(known).not.toHaveBeenCalled();
    expect(metas).toHaveLength(0);
    expect(ranges(codeHighlightKey.getState(view.state)!).length).toBeGreaterThan(0);
    vi.advanceTimersByTime(HIGHLIGHT_DEBOUNCE_MS - 1);
    expect(known).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(known).toHaveBeenCalledTimes(1);
    expect(metas).toHaveLength(1);
    expect(ranges(codeHighlightKey.getState(view.state)!)).toEqual(directRanges(view.state.doc, () => 'js'));
  }, 15000);

  it('长块防抖在换稿时立即取消，destroy 清理所有定时器与监听', () => {
    useSequentialTimers();
    const state = EditorState.create({ doc: longDoc(), plugins: [codeHighlight(lowlight)] });
    const known = vi.spyOn(lowlight, 'highlight');
    const container = document.createElement('div');
    document.body.appendChild(container);
    const view = new EditorView(container, { state });
    views.push(view);
    const blockPos = longDoc().firstChild!.nodeSize;
    view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, blockPos + 5)));
    const removeComp = vi.spyOn(view.dom, 'removeEventListener');
    view.dispatch(view.state.tr.insertText('新'));
    view.destroy();
    expect(removeComp).toHaveBeenCalledWith('compositionstart', expect.any(Function));
    expect(removeComp).toHaveBeenCalledWith('compositionend', expect.any(Function));
    vi.runAllTimers();
    expect(known).not.toHaveBeenCalled();
    expect(() => view.dom.dispatchEvent(new Event('compositionstart'))).not.toThrow();
  });
});

it('销毁大文档视图时彻底断开 IntersectionObserver、移除滚动监听并清理全部定时器', () => {
  useSequentialTimers();
  const disconnected: boolean[] = [];
  const ioInstances: Array<{ observe: (el: Element) => void }> = [];
  class DisposeObserver {
    observe = vi.fn();
    unobserve = vi.fn();
    takeRecords = () => [];
    constructor(_cb: IntersectionObserverCallback) { ioInstances.push(this); }
    disconnect() { disconnected.push(true); }
  }
  vi.stubGlobal('IntersectionObserver', DisposeObserver);
  const doc = largeBlocks(80);
  const known = vi.spyOn(lowlight, 'highlight');
  const { view, scroll } = mountInScroll(doc);
  expect(ioInstances).toHaveLength(1);
  const removeScroll = vi.spyOn(scroll, 'removeEventListener');
  const removeComp = vi.spyOn(view.dom, 'removeEventListener');
  view.destroy();
  expect(disconnected).toEqual([true]);
  expect(removeScroll).toHaveBeenCalledWith('scroll', expect.any(Function));
  expect(removeComp).toHaveBeenCalledWith('compositionstart', expect.any(Function));
  expect(removeComp).toHaveBeenCalledWith('compositionend', expect.any(Function));
  vi.runAllTimers();
  expect(known).not.toHaveBeenCalled();
  expect(() => scroll.dispatchEvent(new Event('scroll'))).not.toThrow();
  expect(() => view.dom.dispatchEvent(new Event('compositionstart'))).not.toThrow();
});
