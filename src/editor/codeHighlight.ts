import { isHistoryTransaction } from '@tiptap/pm/history';
import type { Node as PMNode } from '@tiptap/pm/model';
import { Plugin, PluginKey, TextSelection, type EditorState, type Transaction } from '@tiptap/pm/state';
import { AddMarkStep, Mapping, RemoveMarkStep, ReplaceStep } from '@tiptap/pm/transform';
import { Decoration, DecorationSet, type EditorView } from '@tiptap/pm/view';
import type { createLowlight } from 'lowlight';

type Highlighter = ReturnType<typeof createLowlight>;
export const codeHighlightKey = new PluginKey<DecorationSet>('codeHighlight');

/** 小文档同步高亮阈值：可高亮代码块数 < 80 且累计字符 < 80,000，严格保持同步高亮。 */
export const SMALL_DOC_BLOCK_LIMIT = 80;
export const SMALL_DOC_CHAR_LIMIT = 80_000;
/** 单个代码块超过该长度直接保留纯文本。 */
export const MAX_HIGHLIGHT_BLOCK_CHARS = 50_000;
/** 单个长代码块超过该长度后在打字期间改用防抖异步高亮。 */
export const LONG_BLOCK_TYPING_THRESHOLD = 4_000;
/** 大文档异步高亮每批最多块数、单批耗时预算（毫秒）。 */
export const HIGHLIGHT_BATCH_SIZE = 6;
export const HIGHLIGHT_BATCH_BUDGET_MS = 6;
/** 慢批次让出一帧，仍保持较大的提交量，减少 WebView2 重建辅助功能树的次数。 */
export const MAX_SPANS_PER_DISPATCH = 2_000;
export const MIN_SPANS_PER_DISPATCH = 1_600;
export const SLOW_BATCH_THRESHOLD_MS = 12;
export const SLOW_BATCH_YIELD_MS = 16;
/** 只回收已离开预取范围的块，当前窗口本身超过上限时允许暂时超出。 */
export const MAX_MOUNTED_SPANS = 20_000;
const FALLBACK_BLOCK_LIMIT = 20;
/** 长代码块打字后的轻防抖时长（毫秒）。 */
export const HIGHLIGHT_DEBOUNCE_MS = 100;
/** 无法判断可见性时，推迟未编辑块的高亮。离屏块即使停笔后也不派发。 */
export const TYPING_PAUSE_MS = 300;
/** 滚动停止后恢复派发的延时（毫秒）。 */
export const SCROLL_PAUSE_RESUME_MS = 120;

/** 纯文本语言、Mermaid（交给图表预览）与空语言一律不做文本高亮。 */
const PLAIN_TEXT_LANGUAGES = new Set(['', 'text', 'txt', 'plain', 'plaintext', 'log', 'mermaid']);
/** 仅用于查询 lowlight 语言，不回写到文档的 language 属性。 */
const LANGUAGE_READ_ALIASES: Record<string, string> = { py3: 'python', htm: 'xml' };

export interface RelativeHighlightRange {
  from: number;
  to: number;
  className: string;
}

// 不可变代码块节点 → 相对节点内容起点的着色区间。切标签或复用节点时只需按新基址平移。
const relativeHighlightCache = new WeakMap<PMNode, RelativeHighlightRange[]>();

/** 把文档 language 属性换算成 lowlight 已注册语言；纯文本/未知语言返回 null，绝不走自动检测。 */
export function highlightLanguageFor(node: PMNode, low: Highlighter): string | null {
  const raw = node.attrs?.language;
  if (typeof raw !== 'string') return null;
  const key = raw.trim().toLowerCase();
  if (PLAIN_TEXT_LANGUAGES.has(key)) return null;
  const resolved = Object.hasOwn(LANGUAGE_READ_ALIASES, key) ? LANGUAGE_READ_ALIASES[key] : key;
  return low.registered(resolved) ? resolved : null;
}

function relativeRangesFor(node: PMNode, low: Highlighter): RelativeHighlightRange[] {
  const cached = relativeHighlightCache.get(node);
  if (cached) return cached;
  const ranges: RelativeHighlightRange[] = [];
  const language = highlightLanguageFor(node, low);
  const text = node.textContent;
  if (language && text.length > 0 && text.length <= MAX_HIGHLIGHT_BLOCK_CHARS) {
    try {
      const tree = low.highlight(language, text);
      const collected: RelativeHighlightRange[] = [];
      let offset = 0;
      function visit(children: typeof tree.children, classes: string[]) {
        for (const child of children) {
          if (child.type === 'element') {
            const names = child.properties.className;
            visit(child.children, Array.isArray(names) ? classes.concat(names.map(String)) : classes);
          } else if (child.type === 'text') {
            // 未着色的文字也占用位置，和编辑器一样按 UTF-16 计数。
            const end = offset + child.value.length;
            if (end > offset && classes.length) collected.push({ from: offset, to: end, className: classes.join(' ') });
            offset = end;
          }
        }
      }
      visit(tree.children, []);
      if (offset === node.content.size) ranges.push(...collected);
    } catch {
      // 单块解析失败时保留纯文本，继续处理后面的代码块。
    }
  }
  relativeHighlightCache.set(node, ranges);
  return ranges;
}

function decorationsFromRanges(ranges: RelativeHighlightRange[], pos: number, start: number, end: number): Decoration[] {
  const fromIndex = Math.max(0, start);
  const toIndex = Math.min(ranges.length, Math.max(fromIndex, end));
  if (toIndex <= fromIndex) return [];
  const base = pos + 1;
  const result: Decoration[] = new Array(toIndex - fromIndex);
  for (let i = fromIndex; i < toIndex; i++) {
    const range = ranges[i];
    result[i - fromIndex] = Decoration.inline(base + range.from, base + range.to, { class: range.className });
  }
  return result;
}

export function blockDecorations(node: PMNode, pos: number, low: Highlighter): Decoration[] {
  const ranges = relativeRangesFor(node, low);
  return decorationsFromRanges(ranges, pos, 0, ranges.length);
}

function forEachCodeBlock(doc: PMNode, visit: (node: PMNode, pos: number) => boolean | void): void {
  const walk = (parent: PMNode, start: number): boolean => {
    let pos = start;
    for (let i = 0; i < parent.childCount; i++) {
      const child = parent.child(i);
      if (child.type.name === 'codeBlock') {
        if (visit(child, pos) === false) return true;
      } else if (child.childCount > 0) {
        if (walk(child, pos + 1)) return true;
      }
      pos += child.nodeSize;
    }
    return false;
  };
  walk(doc, 0);
}

function isHighlightableBlock(node: PMNode, low: Highlighter): boolean {
  if (!highlightLanguageFor(node, low)) return false;
  const length = node.textContent.length;
  return length > 0 && length <= MAX_HIGHLIGHT_BLOCK_CHARS;
}

/** 大文档门槛只统计已注册语言、非空且 ≤ 50,000 字符的代码块。 */
export function isLargeDocument(doc: PMNode, low: Highlighter): boolean {
  let count = 0;
  let chars = 0;
  let large = false;
  forEachCodeBlock(doc, node => {
    if (!isHighlightableBlock(node, low)) return;
    count++;
    chars += node.content.size;
    if (count >= SMALL_DOC_BLOCK_LIMIT || chars >= SMALL_DOC_CHAR_LIMIT) {
      large = true;
      return false;
    }
  });
  return large;
}

export function fullHighlight(doc: PMNode, low: Highlighter): DecorationSet {
  const all: Decoration[] = [];
  forEachCodeBlock(doc, (node, pos) => {
    for (const item of blockDecorations(node, pos, low)) all.push(item);
  });
  return DecorationSet.create(doc, all);
}

export function isBulkEdit(tr: Transaction): boolean {
  const event = tr.getMeta('uiEvent');
  return !!(tr.getMeta('paste') || event === 'paste' || event === 'drop' || tr.getMeta('blueBulkEdit'));
}

function editedBlock(tr: Transaction, state: EditorState) {
  const step = tr.steps[0];
  if (!(step instanceof ReplaceStep) || step.slice.openStart || step.slice.openEnd) return;
  for (let i = 0; i < step.slice.content.childCount; i++) if (!step.slice.content.child(i).isText) return;
  const old = state.doc.resolve(step.from);
  const next = tr.doc.resolve(tr.mapping.map(step.from, -1));
  if (!old.parent.isTextblock || !old.sameParent(state.doc.resolve(step.to))
    || !next.sameParent(tr.doc.resolve(tr.mapping.map(step.to, 1)))
    || old.start() !== next.start() || !old.parent.sameMarkup(next.parent)) return;
  if (!(state.selection instanceof TextSelection) || !state.selection.$cursor?.sameParent(old)
    || !(tr.selection instanceof TextSelection) || !tr.selection.$cursor?.sameParent(next)) return;
  return next;
}

export interface CodeHighlightEntry {
  pos: number;
  node: PMNode;
  decorations: Decoration[];
  /** 切片追加时保留之前的区间。整块替换时传空数组即可回收该块的装饰。 */
  partial?: boolean;
}

export interface CodeHighlightMeta {
  entries: CodeHighlightEntry[];
}

function applyCodeHighlightMeta(doc: PMNode, previous: DecorationSet, meta: CodeHighlightMeta): DecorationSet {
  let result = previous;
  for (const entry of meta.entries) {
    const node = entry.node;
    // 派发前已核对过，这里再按不可变节点身份兜底，避免旧任务污染新文档。
    if (!node || doc.nodeAt(entry.pos) !== node) continue;
    const from = entry.pos;
    const to = entry.pos + node.nodeSize;
    if (!entry.partial) {
      const existing = result.find(from, to).filter(item => item.from >= from && item.to <= to);
      if (existing.length) result = result.remove(existing);
    }
    if (entry.decorations.length) result = result.add(doc, entry.decorations.slice());
  }
  return result;
}

/**
 * 结构性事务（撤销/重做、批量替换等）后，只保留位置映射后仍落在同一不可变代码块节点上的装饰。
 * 被替换或改写的块绝不带着错位旧装饰出现，未改动的块也无需重新词法分析或延迟补画。
 */
function preservedDecorations(oldDoc: PMNode, newDoc: PMNode, previous: DecorationSet, tr: Transaction): Decoration[] {
  const kept: Decoration[] = [];
  forEachCodeBlock(oldDoc, (node, pos) => {
    const mappedPos = tr.mapping.mapResult(pos, 1);
    if (mappedPos.deleted) return;
    if (newDoc.nodeAt(mappedPos.pos) !== node) return;
    const from = pos;
    const to = pos + node.nodeSize;
    const newFrom = mappedPos.pos;
    const newTo = mappedPos.pos + node.nodeSize;
    for (const dec of previous.find(from, to)) {
      if (dec.from < from || dec.to > to) continue;
      const mappedFrom = tr.mapping.map(dec.from, 1);
      const mappedTo = tr.mapping.map(dec.to, -1);
      const attrs = Reflect.get(dec, 'type')?.attrs;
      if (attrs && mappedFrom < mappedTo && mappedFrom >= newFrom && mappedTo <= newTo) {
        kept.push(Decoration.inline(mappedFrom, mappedTo, attrs));
      }
    }
  });
  return kept;
}

interface BlockRef {
  pos: number;
  node: PMNode;
}

interface TrackedBlock extends BlockRef {
  element: Element | null;
  /** 撤销、重做后首次观察回调之前，尚未报告可见性的块不能当成离屏块回收。 */
  offscreen: boolean;
  /** 打字后暂留的旧装饰也计入 mounted，但新节点的第一批必须从 offset = 0 开始替换。 */
  mounted: number;
  offset: number;
  complete: boolean;
  editDue: number;
}

interface HighlightSignals {
  getEpoch(): number;
  isLarge(): boolean;
  takePendingEdit(): BlockRef | null;
  takeMapping(): Mapping | null;
}

/** 每个位置独立记录提交进度。观察器持续跟踪已完成块，只有窗口内的未完成块能唤醒调度器。 */
class CodeHighlightView {
  private readonly scrollEl: HTMLElement | null;
  private doc: PMNode;
  private epoch: number;
  private large = false;
  private observer: IntersectionObserver | null = null;
  private readonly observed = new Map<Element, TrackedBlock>();
  private blocks = new Map<number, TrackedBlock>();
  private readonly nearby = new Set<TrackedBlock>();
  private mounted = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private scrollUntil = 0;
  private typingUntil = 0;
  private composing = false;
  private destroyed = false;
  private spanBudget = MAX_SPANS_PER_DISPATCH;
  private yieldUntil = 0;

  constructor(private readonly view: EditorView, private readonly low: Highlighter, private readonly signals: HighlightSignals) {
    this.doc = view.state.doc;
    this.epoch = signals.getEpoch();
    signals.takePendingEdit();
    signals.takeMapping();
    this.scrollEl = view.dom.closest<HTMLElement>('#wysiwyg-scroll');
    this.scrollEl?.addEventListener('scroll', this.onScroll, { passive: true });
    view.dom.addEventListener('compositionstart', this.onCompositionStart);
    view.dom.addEventListener('compositionend', this.onCompositionEnd);
    this.reset();
  }

  update(): void {
    if (this.destroyed || this.view.isDestroyed) return;
    const edit = this.signals.takePendingEdit();
    const mapping = this.signals.takeMapping();
    const doc = this.view.state.doc;
    if (this.epoch !== this.signals.getEpoch() || this.large !== this.signals.isLarge()) {
      this.doc = doc;
      this.epoch = this.signals.getEpoch();
      this.reset(edit);
      return;
    }
    if (doc === this.doc) return;
    this.doc = doc;
    if (this.large) this.typingUntil = Date.now() + TYPING_PAUSE_MS;
    // 正文或单块打字只平移已有位置，原来的 DOM 和观察器通常都能复用。
    const next = new Map<number, TrackedBlock>();
    for (const item of this.blocks.values()) {
      const mapped = mapping?.mapResult(item.pos, 1);
      const pos = mapped?.pos ?? item.pos;
      if (mapped?.deleted || (!this.large && pos !== edit?.pos && doc.nodeAt(pos) !== item.node)) {
        this.forget(item);
        continue;
      }
      item.pos = pos;
      next.set(pos, item);
    }
    this.blocks = next;
    if (edit && doc.nodeAt(edit.pos) === edit.node) this.trackEdit(edit);
    this.schedule();
  }

  destroy(): void {
    this.destroyed = true;
    this.clear();
    this.scrollEl?.removeEventListener('scroll', this.onScroll);
    this.view.dom.removeEventListener('compositionstart', this.onCompositionStart);
    this.view.dom.removeEventListener('compositionend', this.onCompositionEnd);
  }

  private clear(): void {
    this.cancelTimer();
    this.observer?.disconnect();
    this.observer = null;
    this.observed.clear();
    this.nearby.clear();
    this.blocks.clear();
    this.mounted = 0;
  }

  private reset(edit: BlockRef | null = null): void {
    this.clear();
    this.large = this.signals.isLarge();
    this.typingUntil = this.yieldUntil = 0;
    this.spanBudget = MAX_SPANS_PER_DISPATCH;
    if (this.large) {
      if (typeof IntersectionObserver === 'function') {
        try {
          const observer = new IntersectionObserver(entries => {
            if (this.destroyed || observer !== this.observer) return;
            for (const entry of entries) {
              const item = this.observed.get(entry.target);
              if (!item) continue;
              item.offscreen = !entry.isIntersecting;
              if (entry.isIntersecting) this.nearby.add(item);
              else this.nearby.delete(item);
            }
            this.schedule();
          }, { root: this.scrollEl, rootMargin: '120% 0px 120% 0px', threshold: 0 });
          this.observer = observer;
        } catch {
          // 不支持观察器的旧 WebView 与测试环境只显示文档开头的有限窗口。
        }
      }
      forEachCodeBlock(this.doc, (node, pos) => {
        if (!isHighlightableBlock(node, this.low)) return;
        this.track({ node, pos });
      });
      if (!this.observer) this.setFallbackWindow();
    }
    if (edit && this.doc.nodeAt(edit.pos) === edit.node) this.trackEdit(edit);
    this.schedule();
  }

  private track(ref: BlockRef): TrackedBlock {
    const { node, pos } = ref;
    // 历史事务保留的完整块或半块直接续用，不重新提交已存在的装饰。
    const set = codeHighlightKey.getState(this.view.state)!;
    const mounted = set === DecorationSet.empty ? 0 : set.find(pos, pos + node.nodeSize).length;
    const cached = relativeHighlightCache.get(node);
    const item: TrackedBlock = {
      node, pos, element: null, offscreen: false, mounted, offset: cached ? mounted : 0,
      complete: cached?.length === mounted, editDue: 0,
    };
    this.blocks.set(pos, item);
    this.mounted += mounted;
    this.observe(item);
    return item;
  }

  private observe(item: TrackedBlock): void {
    if (!this.observer) return;
    const element = this.view.nodeDOM(item.pos);
    if (element === item.element) return;
    this.unobserve(item);
    if (!(element instanceof Element)) return;
    item.element = element;
    this.observed.set(element, item);
    this.observer.observe(element);
  }

  private unobserve(item: TrackedBlock): void {
    this.nearby.delete(item);
    item.offscreen = false;
    if (item.element) {
      this.observer?.unobserve(item.element);
      this.observed.delete(item.element);
      item.element = null;
    }
  }

  private forget(item: TrackedBlock): void {
    this.unobserve(item);
    this.mounted -= item.mounted;
    this.blocks.delete(item.pos);
  }

  private setFallbackWindow(): void {
    this.nearby.clear();
    const ordered = [...this.blocks.values()].sort((a, b) => a.pos - b.pos);
    for (const item of ordered) {
      item.offscreen = this.nearby.size >= FALLBACK_BLOCK_LIMIT;
      if (!item.offscreen) this.nearby.add(item);
    }
  }

  private trackEdit(edit: BlockRef): void {
    const { node, pos } = edit;
    const previous = this.blocks.get(pos);
    if (!isHighlightableBlock(node, this.low)) {
      if (previous) this.forget(previous);
    } else {
      const item = previous ?? this.track(edit);
      if (previous) {
        this.mounted -= item.mounted;
        item.mounted = codeHighlightKey.getState(this.view.state)!.find(pos, pos + node.nodeSize).length;
        this.mounted += item.mounted;
        item.node = node;
        this.observe(item);
      }
      item.offset = 0;
      item.complete = false;
      item.editDue = Date.now() + HIGHLIGHT_DEBOUNCE_MS;
      if (!this.large) this.nearby.add(item);
    }
    if (this.large && !this.observer) this.setFallbackWindow();
  }

  private onScroll = (): void => {
    this.scrollUntil = Date.now() + SCROLL_PAUSE_RESUME_MS;
    this.schedule();
  };

  private onCompositionStart = (): void => {
    this.composing = true;
    this.cancelTimer();
  };

  private onCompositionEnd = (): void => {
    this.composing = false;
    this.schedule();
  };

  private cancelTimer(): void {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
  }

  private due(item: TrackedBlock): number {
    return item.editDue || (this.large && !this.observer ? this.typingUntil : 0);
  }

  private canRecycle(): boolean {
    if (!this.large || this.mounted <= MAX_MOUNTED_SPANS) return false;
    for (const item of this.blocks.values()) {
      if (item.mounted && item.offscreen) return true;
    }
    return false;
  }

  /** 只设一个唤醒时间。窗口为空或全部画完时，连滚动和停笔的定时器都不留。 */
  private schedule(): void {
    this.cancelTimer();
    if (this.destroyed || this.composing) return;
    const now = Date.now();
    // 超限且存在可回收离屏块时，若仍在打字静默期，必须安排在静默期结束后再唤醒回收。
    let next = this.canRecycle() ? Math.max(this.typingUntil, now) : Infinity;
    for (const item of this.nearby) {
      if (!item.complete) next = Math.min(next, this.due(item));
    }
    if (next === Infinity) return;
    const delay = Math.max(next, this.scrollUntil, this.yieldUntil) - now;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.runBatch();
    }, Math.max(0, delay));
  }

  /** 按文档位置计算到窗口的距离，不读取布局。清除装饰后仍观察原元素并保留节点的词法缓存。 */
  private recycle(entries: CodeHighlightEntry[]): void {
    // 打字后的 300ms 静默期内绝不顺带卸载离屏区间，避免和当前编辑块的新颜色挤在同一次提交里。
    if (Date.now() < this.typingUntil || !this.canRecycle()) return;
    const positions = Array.from(this.nearby, item => item.pos);
    const candidates = [];
    for (const item of this.blocks.values()) {
      if (!item.mounted || !item.offscreen) continue;
      let distance = Infinity;
      for (const pos of positions) distance = Math.min(distance, Math.abs(item.pos - pos));
      candidates.push({ item, distance });
    }
    candidates.sort((a, b) => b.distance - a.distance);
    for (const { item } of candidates) {
      entries.push({ pos: item.pos, node: item.node, decorations: [] });
      this.mounted -= item.mounted;
      item.mounted = item.offset = 0;
      item.complete = false;
      if (this.mounted <= MAX_MOUNTED_SPANS) break;
    }
  }

  private runBatch(): void {
    const { view, doc } = this;
    if (this.destroyed || view.isDestroyed || view.state.doc !== doc || this.composing) return;
    const started = performance.now();
    const now = Date.now();
    const plans: Array<{ item: TrackedBlock; entry: CodeHighlightEntry; end: number; complete: boolean }> = [];
    let remaining = this.spanBudget;
    for (const item of this.nearby) {
      if (item.complete || this.due(item) > now) continue;
      if (plans.length && performance.now() - started >= HIGHLIGHT_BATCH_BUDGET_MS) break;
      const { node, pos, offset } = item;
      if (doc.nodeAt(pos) !== node) {
        this.forget(item);
        continue;
      }
      const ranges = relativeRangesFor(node, this.low);
      // 词法分析期间可能同步换稿，不能继续消费新窗口或提交旧区间。
      if (this.destroyed || this.doc !== doc || view.state.doc !== doc) return;
      const end = Math.min(ranges.length, offset + remaining);
      const decorations = decorationsFromRanges(ranges, pos, offset, end);
      plans.push({ item, entry: { pos, node, decorations, partial: offset > 0 }, end, complete: end === ranges.length });
      remaining -= decorations.length;
      if (!remaining || plans.length === HIGHLIGHT_BATCH_SIZE) break;
    }
    const entries: CodeHighlightEntry[] = [];
    for (const { item, entry, end, complete } of plans) {
      if (entry.decorations.length || item.mounted) entries.push(entry);
      this.mounted += end - item.mounted;
      item.mounted = item.offset = end;
      item.complete = complete;
      if (complete && !this.large) this.forget(item);
    }
    this.recycle(entries);
    if (entries.length) {
      view.dispatch(view.state.tr.setMeta(codeHighlightKey, { entries }).setMeta('addToHistory', false));
      if (this.destroyed || this.doc !== doc || view.state.doc !== doc) return;
      const slow = performance.now() - started > SLOW_BATCH_THRESHOLD_MS;
      this.spanBudget = slow ? MIN_SPANS_PER_DISPATCH : MAX_SPANS_PER_DISPATCH;
      this.yieldUntil = slow ? Date.now() + SLOW_BATCH_YIELD_MS : 0;
    }
    this.schedule();
  }
}

export function codeHighlight(low: Highlighter): Plugin<DecorationSet> {
  let epoch = 0;
  let large = false;
  let pendingEdit: BlockRef | null = null;
  let pendingMapping: Mapping | null = null;
  const takePendingEdit = () => {
    const edit = pendingEdit;
    pendingEdit = null;
    return edit;
  };
  const takeMapping = () => {
    const mapping = pendingMapping;
    pendingMapping = null;
    return mapping;
  };
  const resetFor = (doc: PMNode, previous: DecorationSet, tr: Transaction, oldDoc: PMNode): DecorationSet => {
    epoch++;
    pendingEdit = null;
    large = isLargeDocument(doc, low);
    if (!large) return fullHighlight(doc, low);
    // 大文档保留映射后仍绑定同一不可变代码块节点的既有装饰：撤销/重做或局部批量替换时未变块不闪白，只补算变化块。
    const kept = previous === DecorationSet.empty ? [] : preservedDecorations(oldDoc, doc, previous, tr);
    return kept.length ? DecorationSet.create(doc, kept) : DecorationSet.empty;
  };
  return new Plugin<DecorationSet>({
    key: codeHighlightKey,
    state: {
      init: (_, state) => {
        epoch++;
        pendingEdit = null;
        pendingMapping = null;
        large = isLargeDocument(state.doc, low);
        return large ? DecorationSet.empty : fullHighlight(state.doc, low);
      },
      apply(tr, previous, state) {
        // 必须先处理自己的专用高亮元数据事务，再判断文档是否变化。
        const meta = tr.getMeta(codeHighlightKey) as CodeHighlightMeta | undefined;
        if (meta) return applyCodeHighlightMeta(tr.doc, previous, meta);
        if (!tr.docChanged) return previous;
        if (!pendingMapping) pendingMapping = new Mapping();
        pendingMapping.appendMapping(tr.mapping);
        if (pendingEdit) {
          const mappedEdit = tr.mapping.mapResult(pendingEdit.pos, 1);
          pendingEdit = mappedEdit.deleted ? null : { node: pendingEdit.node, pos: mappedEdit.pos };
        }
        const root = tr.getMeta('appendedTransaction');
        if (tr.steps.length !== 1 || isBulkEdit(tr) || isHistoryTransaction(tr)
          || (root && (isHistoryTransaction(root) || isBulkEdit(root)))) return resetFor(tr.doc, previous, tr, state.doc);
        if (tr.steps[0] instanceof AddMarkStep || tr.steps[0] instanceof RemoveMarkStep) {
          return previous.map(tr.mapping, tr.doc);
        }
        const block = editedBlock(tr, state);
        if (!block) return resetFor(tr.doc, previous, tr, state.doc);
        const mapped = previous.map(tr.mapping, tr.doc);
        if (block.parent.type.name !== 'codeBlock') return mapped;
        const wasLarge = large;
        large = isLargeDocument(tr.doc, low);
        if (wasLarge && !large) return fullHighlight(tr.doc, low);
        // 长代码块或大文档里的代码块打字：先保留映射后的旧高亮，由视图调度器防抖异步更新。
        if (large || block.parent.textContent.length > LONG_BLOCK_TYPING_THRESHOLD) {
          pendingEdit = { node: block.parent, pos: block.before() };
          if (isHighlightableBlock(block.parent, low)) return mapped;
          // 删空或跨过单块上限时不再观察，立即清除旧颜色。
          return mapped.remove(mapped.find(block.start(), block.end()));
        }
        const from = block.start(), to = block.end();
        const old = mapped.find(from, to).filter(item => item.from >= from && item.to <= to);
        return mapped.remove(old).add(tr.doc, blockDecorations(block.parent, block.before(), low));
      },
    },
    view(editorView) {
      return new CodeHighlightView(editorView, low, {
        getEpoch: () => epoch,
        isLarge: () => large,
        takePendingEdit,
        takeMapping,
      });
    },
    props: { decorations: state => codeHighlightKey.getState(state) },
  });
}
