// 所有位置都是原始字符串的 UTF-16 偏移，区间左闭右开。不会重写换行或修改原稿。
export interface ReviewAnnotation {
  id: string;
  quote: string;
  prefix: string;
  suffix: string;
  sectionTitle: string;
  sectionPath?: string;
  comment: string;
  detached?: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface DocumentReviewState {
  docKey: string;
  annotations: ReviewAnnotation[];
  baselineMarkdown: string | null;
  baselineAt: number | null;
  /** 同名稿件合并时保留另一份对照原文及其时间。 */
  otherBaselines?: { baselineMarkdown: string; baselineAt: number }[];
  readOnly: boolean;
}

export interface ReviewStorageAdapter {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem?(key: string): void;
  readonly length?: number;
  key?(index: number): string | null;
  /** 挂载已打开的标签时，沿用它的只读状态，即使存储暂时不可用。 */
  readOnlyFor?(docKey: string): boolean | undefined;
}

const storagePrefix = 'blue_editor_review_v1:';
const localAdapter: ReviewStorageAdapter = {
  getItem: key => localStorage.getItem(key),
  setItem: (key, value) => localStorage.setItem(key, value),
  removeItem: key => localStorage.removeItem(key),
  get length() { return localStorage.length; },
  key: index => localStorage.key(index),
};
export function reviewPanelStorage(readOnlyFor: NonNullable<ReviewStorageAdapter['readOnlyFor']>): ReviewStorageAdapter {
  return { getItem: localAdapter.getItem, setItem: localAdapter.setItem, readOnlyFor };
}
const encoder = new TextEncoder();
// 与大文件模式共用 2 MB 边界。额外给序列化后的引号、换行与批注留出空间。
const recordLimit = 2_500_000;
function reaches(text: string, limit: number) {
  return text.length >= limit || (text.length * 3 >= limit && encoder.encode(text).length >= limit);
}
export const isLargeReviewText = (text: string) => reaches(text, 2_000_000);

// 与编辑器路径约定相同，盘符及共享路径忽略大小写，区分大小写的系统保留原样。
export function reviewDocKey(path: string): string {
  const key = path.replaceAll('\\', '/');
  return /^(?:[a-z]:\/|\/\/[^/])/i.test(key) ? key.toLowerCase() : key;
}

export function reviewDisplayPath(path: string, workspace: string | null): string {
  const normalized = path.replaceAll('\\', '/');
  const root = (workspace ?? '').replaceAll('\\', '/').replace(/\/+$/, '') + '/';
  if (workspace && reviewDocKey(normalized).startsWith(reviewDocKey(root))) {
    const relative = normalized.slice(root.length);
    if (relative && !relative.split('/').includes('..')) return relative;
  }
  return normalized.split('/').at(-1) || '未命名.md';
}

function validAnnotation(a: ReviewAnnotation): boolean {
  return !!a && [a.id, a.quote, a.prefix, a.suffix, a.sectionTitle, a.comment].every(s => typeof s === 'string')
    && !!a.id && !!a.quote.trim() && !!a.comment.trim() && a.prefix.length <= 48 && a.suffix.length <= 48
    && (a.sectionPath === undefined || typeof a.sectionPath === 'string')
    && (a.detached === undefined || typeof a.detached === 'boolean')
    && Number.isFinite(a.createdAt) && Number.isFinite(a.updatedAt);
}

function validState(s: DocumentReviewState): boolean {
  return !!s?.docKey && typeof s.readOnly === 'boolean' && Array.isArray(s.annotations)
    && s.annotations.every(validAnnotation) && new Set(s.annotations.map(a => a.id)).size === s.annotations.length
    && (s.otherBaselines === undefined || (Array.isArray(s.otherBaselines) && s.otherBaselines.every(base =>
      typeof base?.baselineMarkdown === 'string' && !isLargeReviewText(base.baselineMarkdown) && Number.isFinite(base.baselineAt))))
    && ((s.baselineMarkdown === null && s.baselineAt === null) || (typeof s.baselineMarkdown === 'string'
      && !isLargeReviewText(s.baselineMarkdown) && Number.isFinite(s.baselineAt)));
}

function parseRecord(raw: string | null, docKey: string): DocumentReviewState | null {
  if (!raw || reaches(raw, recordLimit)) return null;
  try {
    const state: DocumentReviewState = JSON.parse(raw);
    return state?.docKey === docKey && validState(state) ? state : null;
  } catch { return null; }
}

function mergeReviews(source: DocumentReviewState, target: DocumentReviewState): DocumentReviewState {
  const notes = new Map(target.annotations.map(note => [note.id, note]));
  for (const note of source.annotations) {
    const previous = notes.get(note.id);
    if (!previous || note.updatedAt >= previous.updatedAt) notes.set(note.id, note);
  }
  // 正文跟着源文件移动，优先沿用它的对照原文。目标原文另存，不能与另一份时间混用。
  const merged = { ...target, ...source, docKey: target.docKey, annotations: [...notes.values()],
    readOnly: source.readOnly || target.readOnly,
    baselineMarkdown: source.baselineMarkdown ?? target.baselineMarkdown, baselineAt: source.baselineAt ?? target.baselineAt };
  const others = [...(source.otherBaselines ?? []), ...(target.otherBaselines ?? [])];
  if (target.baselineMarkdown !== null && target.baselineAt !== null &&
      (target.baselineMarkdown !== merged.baselineMarkdown || target.baselineAt !== merged.baselineAt)) {
    others.push({ baselineMarkdown: target.baselineMarkdown, baselineAt: target.baselineAt });
  }
  if (others.length) merged.otherBaselines = others;
  return merged;
}

function movedRecord(raw: string, source: string, target: string, previous: string | null) {
  const record = parseRecord(raw, source);
  if (!record) return null;
  if (previous === null) return { ...record, docKey: target };
  const existing = parseRecord(previous, target);
  return existing && mergeReviews(record, existing);
}

export function createReviewStore(storage: ReviewStorageAdapter = localAdapter) {
  return {
    load(path: string): DocumentReviewState {
      const docKey = reviewDocKey(path);
      const empty: DocumentReviewState = { docKey, annotations: [], baselineMarkdown: null, baselineAt: null, readOnly: false };
      if (!docKey) return empty;
      let state = empty;
      try {
        state = parseRecord(storage.getItem(storagePrefix + docKey), docKey) ?? empty;
      } catch { /* 本机记录暂时不可读，仍须保留标签自身的只读状态。 */ }
      state.readOnly = storage.readOnlyFor?.(docKey) ?? state.readOnly;
      return state;
    },
    migrate(from: string, to: string, mode: 'rename' | 'saveAs'): boolean {
      const source = reviewDocKey(from), target = reviewDocKey(to);
      if (source === target) return true;
      try {
        const raw = storage.getItem(storagePrefix + source);
        if (raw === null) return true;
        const record = movedRecord(raw, source, target, storage.getItem(storagePrefix + target));
        if (!record || !this.save(record)) return false;
        if (mode === 'rename') {
          if (!storage.removeItem) return false;
          storage.removeItem(storagePrefix + source);
        }
        return true;
      } catch { return false; }
    },
    // 单条损坏或合并后超限时，两边都保留，通知调用方哪些文档仍使用原记录。
    migrateFolder(from: string, to: string, skipped = new Set<string>()): boolean {
      if (!from || !to) return false;
      const source = reviewDocKey(from).replace(/\/+$/, '') + '/';
      const target = reviewDocKey(to).replace(/\/+$/, '') + '/';
      if (source === target) return true;
      if (target.startsWith(source) || source.startsWith(target)) return false;
      const moves: { oldKey: string; newKey: string; raw: string; next: string; previous: string | null }[] = [];
      let written = 0, removed = 0;
      try {
        if (!storage.key || !storage.removeItem || storage.length === undefined) return false;
        // 先查完所有记录再写，避免增删键时跳过已关标签的批注。
        for (let i = 0, count = storage.length; i < count; i++) {
          const oldKey = storage.key(i);
          if (!oldKey?.startsWith(storagePrefix + source)) continue;
          const oldDocKey = oldKey.slice(storagePrefix.length);
          const docKey = target + oldDocKey.slice(source.length);
          const newKey = storagePrefix + docKey;
          const raw = storage.getItem(oldKey), previous = storage.getItem(newKey);
          const record = raw && movedRecord(raw, oldDocKey, docKey, previous);
          const next = record && JSON.stringify(record);
          if (!raw || !next || reaches(next, recordLimit)) {
            skipped.add(oldDocKey);
            continue;
          }
          moves.push({ oldKey, newKey, raw, next, previous });
        }
        // 所有新记录都写好后才删原件。空间不足时撤回这批已写的记录。
        for (const move of moves) {
          storage.setItem(move.newKey, move.next);
          written++;
        }
        for (const move of moves) {
          storage.removeItem(move.oldKey);
          removed++;
        }
        return true;
      } catch {
        try {
          for (let i = 0; i < removed; i++) storage.setItem(moves[i].oldKey, moves[i].raw);
          for (let i = written - 1; i >= 0; i--) {
            const { newKey, previous } = moves[i];
            if (previous === null) storage.removeItem!(newKey);
            else storage.setItem(newKey, previous);
          }
        } catch { /* 本机存储已不可用，交给界面提示迁移失败。 */ }
        return false;
      }
    },
    // 失败时保留上一次完整记录。只有写入成功，调用方才应更新已保存的界面状态。
    save(state: DocumentReviewState): boolean {
      try {
        if (!validState(state)) return false;
        const docKey = reviewDocKey(state.docKey);
        const value = JSON.stringify({ ...state, docKey });
        if (reaches(value, recordLimit)) return false;
        storage.setItem(storagePrefix + docKey, value);
        return true;
      } catch { return false; }
    },
  };
}

// 反复核对时只保留最近两版正文的标题索引，供基准和当前稿交替使用。
interface Section { start: number; title: string; sectionPath: string }
const sectionCache: { text: string; headings: Section[] }[] = [];
function sections(text: string) {
  const hit = sectionCache.findIndex(entry => entry.text === text);
  if (hit >= 0) {
    if (hit === 1) sectionCache.reverse();
    return sectionCache[0].headings;
  }
  // 只读识别常用的井号标题和下划线标题，跳过围栏代码中的示例。
  const result: Section[] = [];
  const stack: { level: number; sectionPath: string }[] = [];
  function addHeading(start: number, level: number, title: string) {
    while (stack.length && stack.at(-1)!.level >= level) stack.pop();
    // 标题本身也可能含路径分隔符，避免把单个标题误认成多级标题。
    const segment = title.replace(/[\\>]/g, '\\$&');
    const parent = stack.at(-1);
    const sectionPath = parent ? `${parent.sectionPath} > ${segment}` : segment;
    stack.push({ level, sectionPath });
    result.push({ start, title, sectionPath });
  }
  let fence = '', previous = '';
  for (const match of text.matchAll(/[^\r\n]*(?:\r\n?|\n|$)/g)) {
    const line = match[0].replace(/[\r\n]+$/, '');
    const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (fence || marker) {
      if (!fence) fence = marker!;
      else if (marker?.[0] === fence[0] && marker.length >= fence.length && line.trim() === marker) fence = '';
      previous = '';
      continue;
    }
    const atx = /^ {0,3}(#{1,6})(?:[ \t]+|$)(.*)/.exec(line);
    if (atx) addHeading(match.index!, atx[1].length, atx[2].trim().replace(/[ \t]+#+$/, ''));
    else if (previous.trim() && /^ {0,3}(?:=+|-+)[ \t]*$/.test(line)) {
      addHeading(match.index! - previous.length, line.trimStart()[0] === '=' ? 1 : 2, previous.trim());
      previous = '';
      continue;
    }
    previous = atx ? '' : match[0];
  }
  sectionCache.unshift({ text, headings: result });
  if (sectionCache.length > 2) sectionCache.pop();
  return result;
}

function sectionAt(headings: Section[], pos: number): Section | undefined {
  let lo = 0, hi = headings.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (headings[mid].start <= pos) lo = mid + 1;
    else hi = mid;
  }
  return headings[lo - 1];
}

export function createReviewAnnotation(text: string, start: number, end: number, comment: string): ReviewAnnotation {
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end > text.length || end <= start
    || !text.slice(start, end).trim() || !comment.trim()) throw new RangeError('请先选择原文并填写批注');
  const now = Date.now();
  const section = sectionAt(sections(text), start);
  return {
    id: crypto.randomUUID(), quote: text.slice(start, end), comment: comment.trim(),
    prefix: Array.from(text.slice(Math.max(0, start - 48), start)).slice(-24).join(''),
    suffix: Array.from(text.slice(end, end + 48)).slice(0, 24).join(''),
    sectionTitle: section?.title ?? '', sectionPath: section?.sectionPath ?? '',
    createdAt: now, updatedAt: now,
  };
}

export type AnnotationLocation = { status: 'found'; start: number; end: number } | { status: 'changed' };
type Anchor = Pick<ReviewAnnotation, 'quote' | 'prefix' | 'suffix' | 'sectionTitle' | 'sectionPath' | 'detached'>;
function unique(text: string, needle: string): number {
  const pos = text.indexOf(needle);
  return pos >= 0 && text.indexOf(needle, pos + 1) < 0 ? pos : -1;
}

// 同一版正文只建一次标题索引。二分找出每处原句所属的章节。
export function createAnnotationLocator(text: string) {
  const headings = sections(text);
  return ({ prefix, quote, suffix, sectionTitle, sectionPath, detached }: Anchor): AnnotationLocation => {
    const changed = { status: 'changed' } as const;
    if (!quote || detached) return changed;
    const hasSection = sectionPath || sectionTitle;
    const matchesSection = (pos: number) => {
      const section = sectionAt(headings, pos);
      return sectionPath ? section?.sectionPath === sectionPath : section?.title === sectionTitle;
    };
    const found = (start: number): AnnotationLocation => ({ status: 'found', start, end: start + quote.length });
    const first = text.indexOf(quote);
    if (first < 0) return changed;
    const second = text.indexOf(quote, first + 1);
    if (second < 0) {
      if (hasSection) return matchesSection(first) ? found(first) : changed;
      if ((!prefix && !suffix) || !sectionAt(headings, first)?.title
        || (prefix && text.slice(Math.max(0, first - prefix.length), first) === prefix)
        || (suffix && text.startsWith(suffix, first + quote.length))) return found(first);
      return changed;
    }
    const exact = unique(text, prefix + quote + suffix);
    if (exact >= 0 && (prefix || suffix)) {
      const start = exact + prefix.length;
      if (!hasSection || matchesSection(start)) return found(start);
    }
    if (!hasSection) return changed;
    let candidate = -1;
    for (let pos = first; pos >= 0; pos = text.indexOf(quote, pos + 1)) {
      if (!matchesSection(pos)) continue;
      if (candidate >= 0) return changed;
      candidate = pos;
    }
    return candidate >= 0 ? found(candidate) : changed;
  };
}

export function locateAnnotation(text: string, anchor: Anchor): AnnotationLocation {
  return createAnnotationLocator(text)(anchor);
}

export function formatReviewFeedback({ displayPath, annotations, text, locations }: {
  displayPath: string; annotations: readonly ReviewAnnotation[]; text: string;
  locations?: ReadonlyMap<string, AnnotationLocation>;
}): string {
  const path = displayPath.replaceAll('\\', '/').replace(/[\r\n]/g, ' ');
  const file = /^(?:\/|[a-z]:\/)/i.test(path) ? path.split('/').at(-1) : path;
  const locate = locations ? (ann: ReviewAnnotation) => locations.get(ann.id) : createAnnotationLocator(text);
  const items = annotations.map(ann => {
    const loc = locate(ann);
    return { ann, pos: loc?.status === 'found' ? loc.start : Infinity };
  }).sort((a, b) => a.pos - b.pos).map(({ ann, pos }, i) => {
    const label = Number.isFinite(pos) ? '原文' : '原文摘录（位置已变化，请核对）';
    return `## 意见 ${i + 1} · ${ann.sectionTitle || '正文'}\n> ${label}：${ann.quote.replace(/\r\n?|\n/g, '\n> ')}\n\n修改要求：${ann.comment}`;
  });
  return [`请按以下意见修改 \`${file || '未命名.md'}\`。`, ...items, '未提及部分保持原样。'].join('\n\n');
}

export interface ReviewDiffPart {
  type: 'equal' | 'delete' | 'insert';
  text: string;
}
export interface ReviewDiffHunk {
  id: string;
  baselineStart: number;
  baselineEnd: number;
  currentStart: number;
  currentEnd: number;
  parts: ReviewDiffPart[];
}
export interface ReviewDiff {
  hunks: ReviewDiffHunk[];
  changeCount: number;
  skippedReason?: 'too_large';
}

// 长文里相隔很远的几处小改动用 Myers 对齐，保存每一步的最远位置以回溯原始词序。
// 距离过大或比较次数耗尽时立即退出，不给整份文档分配二维表。
function sparseAlignment(a: string[], b: string[], budget: { cells: number }, add: (type: ReviewDiffPart['type'], text: string) => void) {
  const trace: Int32Array[] = [];
  for (let d = 0; d <= Math.min(512, a.length + b.length); d++) {
    const row = new Int32Array(d + 1), prev = trace[d - 1];
    trace.push(row);
    for (let j = 0; j <= d; j++) {
      const diagonal = 2 * j - d;
      let x = d === 0 ? 0 : j === 0 || (j < d && prev[j - 1] < prev[j]) ? prev[j] : prev[j - 1] + 1;
      let y = x - diagonal;
      if (--budget.cells < 0) return false;
      while (x < a.length && y < b.length && a[x] === b[y]) {
        if (--budget.cells < 0) return false;
        x++; y++;
      }
      row[j] = x;
      if (x !== a.length || y !== b.length) continue;
      const reversed: ReviewDiffPart[] = [];
      for (let step = d; step > 0; step--) {
        const last = trace[step - 1];
        const insert = j === 0 || (j < step && last[j - 1] < last[j]);
        if (!insert) j--;
        const start = last[j] + (insert ? 0 : 1);
        if (x > start) reversed.push({ type: 'equal', text: a.slice(start, x).join('') });
        y -= x - start;
        x = start;
        reversed.push(insert ? { type: 'insert', text: b[--y] } : { type: 'delete', text: a[--x] });
      }
      add('equal', a.slice(0, x).join(''));
      for (const part of reversed.reverse()) add(part.type, part.text);
      return true;
    }
  }
  return false;
}

// 先剥去相同首尾，再对中间部分求最长公共子序列。全篇共享计算额度，避免重复行或整篇重写耗尽内存。
function align(a: string[], b: string[], budget: { cells: number }): ReviewDiffPart[] | null {
  let start = 0, n = a.length, m = b.length;
  while (start < n && start < m && a[start] === b[start]) start++;
  while (n > start && m > start && a[n - 1] === b[m - 1]) { n--; m--; }
  const parts: ReviewDiffPart[] = [];
  function add(type: ReviewDiffPart['type'], text: string) {
    if (!text) return;
    const last = parts.at(-1);
    if (last?.type === type) last.text += text;
    else parts.push({ type, text });
  }
  add('equal', a.slice(0, start).join(''));
  if (start === n || start === m) {
    add('delete', a.slice(start, n).join(''));
    add('insert', b.slice(start, m).join(''));
  } else {
    const width = m - start + 1, size = (n - start + 1) * width;
    if (size > Math.min(100_000, budget.cells)) {
      if (!sparseAlignment(a.slice(start, n), b.slice(start, m), budget, add)) return null;
      add('equal', a.slice(n).join(''));
      return parts;
    }
    budget.cells -= size;
    const lengths = new Uint32Array(size);
    for (let i = n - 1; i >= start; i--) {
      let k = (i - start) * width + m - start - 1;
      for (let j = m - 1; j >= start; j--, k--) {
        lengths[k] = a[i] === b[j] ? lengths[k + width + 1] + 1 : Math.max(lengths[k + width], lengths[k + 1]);
      }
    }
    let i = start, j = start;
    while (i < n && j < m) {
      const k = (i - start) * width + j - start;
      if (a[i] === b[j]) { add('equal', a[i++]); j++; }
      else if (lengths[k + width] >= lengths[k + 1]) add('delete', a[i++]);
      else add('insert', b[j++]);
    }
    add('delete', a.slice(i, n).join(''));
    add('insert', b.slice(j, m).join(''));
  }
  add('equal', a.slice(n).join(''));
  return parts;
}

function splitLines(text: string) {
  const lines: string[] = [];
  for (const match of text.matchAll(/[^\r\n]*(?:\r\n?|\n|$)/g)) {
    if (!match[0]) break;
    if (lines.length >= 50_000) return null;
    lines.push(match[0]);
  }
  return lines;
}
const words = (line: string) => line.match(/[\p{Script=Latin}\p{M}\d_]+|[ \t]+|\r\n|[\s\S]/gu) ?? [];

export function computeReviewDiff(baseline: string, current: string): ReviewDiff {
  const skip: ReviewDiff = { skippedReason: 'too_large', hunks: [], changeCount: 0 };
  if (isLargeReviewText(baseline) || isLargeReviewText(current)) return skip;
  if (baseline === current) return { hunks: [], changeCount: 0 };
  const a = splitLines(baseline), b = splitLines(current);
  if (!a || !b) return skip;
  const budget = { cells: 2_000_000 };
  const blocks = align(a, b, budget);
  if (!blocks) return skip;
  const hunks: ReviewDiffHunk[] = [];
  let before = 0, after = 0, totalParts = 0;
  for (let i = 0; i < blocks.length; i++) {
    const block = blocks[i];
    if (block.type === 'equal') { before += block.text.length; after += block.text.length; continue; }
    const removed = block.type === 'delete' ? splitLines(block.text)! : [];
    const added = block.type === 'insert' ? splitLines(block.text)!
      : blocks[i + 1]?.type === 'insert' ? splitLines(blocks[++i].text)! : [];
    // 相邻的改行各有独立的跳转位置。纯增删保留完整原行和行尾。
    for (let j = 0; j < Math.max(removed.length, added.length); j++) {
      const oldLine = removed[j] ?? '', newLine = added[j] ?? '';
      if (hunks.length >= 1000 || oldLine.length + newLine.length > 100_000) return skip;
      const parts = align(words(oldLine), words(newLine), budget);
      if (!parts || (totalParts += parts.length) > 5000) return skip;
      const baselineStart = before, currentStart = after;
      before += oldLine.length;
      after += newLine.length;
      hunks.push({ id: `h${hunks.length + 1}`, baselineStart, baselineEnd: before, currentStart, currentEnd: after, parts });
    }
  }
  return { hunks, changeCount: hunks.length };
}

export type ReviewEvaluation = { id: string; status: 'pending' | 'changed' } | { id: string; status: 'updated'; hunkId: string };

export function evaluateAnnotationsAgainstDiff(annotations: readonly ReviewAnnotation[], baseline: string, current: string,
  diff = computeReviewDiff(baseline, current), locations?: Map<string, AnnotationLocation>): ReviewEvaluation[] {
  if (!annotations.length) return [];
  const locate = createAnnotationLocator(current);
  const original = diff.hunks.length && baseline !== current ? createAnnotationLocator(baseline) : undefined;
  return annotations.map(ann => {
    const id = ann.id;
    const anchor = original?.(ann);
    if (anchor?.status === 'found') {
      for (const hunk of diff.hunks) {
        if (hunk.baselineStart >= anchor.end) break;
        if (hunk.baselineEnd <= anchor.start) continue;
        // 同一行内改了别的词，不能把未动的批注误标成已更新。
        let pos = hunk.baselineStart;
        for (const part of hunk.parts) {
          const end = part.type === 'insert' ? pos : pos + part.text.length;
          if (part.type !== 'equal' && pos < anchor.end && end > anchor.start) {
            locations?.set(id, { status: 'changed' });
            return { id, status: 'updated', hunkId: hunk.id };
          }
          pos = end;
        }
      }
    }
    const location = locate(ann);
    locations?.set(id, location);
    return { id, status: location.status === 'found' ? 'pending' : 'changed' };
  });
}
