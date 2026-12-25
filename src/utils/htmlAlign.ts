// 编辑器与发布/导出共用的 HTML 居中标签识别与栈式配对。
// 整块恰好为一个 <div>/<p>/<center> 标签时可作为居中区域边界；块内混入正文或多标签时
// 仍按真实 HTML 词法扫描其中的结构性标签参与栈深度配对，避免内层 <div>\n正文\n 漏扫后
// 错关外层。属性按 HTML 属性边界逐字符解析，正确区分引号内字符串，不会把
// data-align="center"、title="align=center" 误判为居中。

export type AlignTagKind = 'open' | 'close';

export interface AlignTagAttribute {
  /** 小写属性名 */
  name: string;
  /** 引号内或未加引号的原始属性值（不解码实体） */
  value: string;
}

export interface AlignTag {
  kind: AlignTagKind;
  /** 小写标签名：div / p / center */
  tag: string;
  /** 自闭合写法（如 <div align="center" />、<center />），不会开启或入栈 */
  selfClosing: boolean;
  /** 按出现顺序排列的属性 */
  attributes: AlignTagAttribute[];
  /** 是否为居中开始标签：center 标签本身，或带独立 align="center" 属性 */
  center: boolean;
}

const ALIGN_TAGS = new Set(['div', 'p', 'center']);

function isHtmlSpace(ch: string): boolean {
  return ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f';
}

function isNameChar(ch: string): boolean {
  return (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || (ch >= '0' && ch <= '9') || ch === '-';
}

/**
 * 解析单独成块的居中候选标签。只接受完整的单个 <div>/<p>/<center> 开标签或闭标签，
 * 末尾不允许跟其他内容；解析失败返回 undefined。
 */
export function parseAlignTag(raw: string): AlignTag | undefined {
  const text = raw.trim();
  const len = text.length;
  if (len < 3 || text[0] !== '<' || text[len - 1] !== '>') return undefined;

  let i = 1;
  let kind: AlignTagKind = 'open';
  if (text[i] === '/') {
    kind = 'close';
    i++;
  }
  const nameStart = i;
  while (i < len && isNameChar(text[i])) i++;
  if (i === nameStart) return undefined;
  const tag = text.slice(nameStart, i).toLowerCase();
  if (!ALIGN_TAGS.has(tag)) return undefined;

  if (kind === 'close') {
    // 结束标签只允许标签名后带空白再闭合：</div>、</div >、</DIV>
    while (i < len - 1 && isHtmlSpace(text[i])) i++;
    if (i !== len - 1 || text[i] !== '>') return undefined;
    return { kind, tag, selfClosing: false, attributes: [], center: false };
  }

  const attributes: AlignTagAttribute[] = [];
  let selfClosing = false;
  while (true) {
    while (i < len && isHtmlSpace(text[i])) i++;
    if (i >= len) return undefined;
    if (text[i] === '>') {
      if (i !== len - 1) return undefined;
      break;
    }
    if (text[i] === '/') {
      // 只接受紧邻结尾 > 的自闭合斜杠（中间可有空白）
      let j = i + 1;
      while (j < len && isHtmlSpace(text[j])) j++;
      if (j !== len - 1 || text[j] !== '>') return undefined;
      selfClosing = true;
      i = j;
      continue;
    }
    // 属性名：直到空白、=、>、/ 或引号等分隔符
    const attrStart = i;
    while (i < len) {
      const ch = text[i];
      if (isHtmlSpace(ch) || ch === '=' || ch === '>' || ch === '/' || ch === '"' || ch === "'" || ch === '<' || ch === '`') break;
      i++;
    }
    if (i === attrStart) return undefined;
    const name = text.slice(attrStart, i).toLowerCase();
    let j = i;
    while (j < len && isHtmlSpace(text[j])) j++;
    let value = '';
    if (text[j] === '=') {
      j++;
      while (j < len && isHtmlSpace(text[j])) j++;
      if (j >= len) return undefined;
      const quote = text[j];
      if (quote === '"' || quote === "'") {
        // 引号内原样读取，可包含空白、>、= 等字符
        const end = text.indexOf(quote, j + 1);
        if (end < 0) return undefined;
        value = text.slice(j + 1, end);
        i = end + 1;
      } else {
        // 无引号属性值：读到空白、> 或紧贴结尾 > 的自闭合 / 为止
        const valueStart = j;
        while (j < len) {
          const ch = text[j];
          if (isHtmlSpace(ch) || ch === '>') break;
          if (ch === '/') {
            let k = j + 1;
            while (k < len && isHtmlSpace(text[k])) k++;
            if (k === len - 1 && text[k] === '>') break;
          }
          if (ch === '"' || ch === "'" || ch === '<' || ch === '=' || ch === '`') return undefined;
          j++;
        }
        if (j === valueStart) return undefined;
        value = text.slice(valueStart, j);
        i = j;
      }
    }
    attributes.push({ name, value });
    // 属性结束后必须紧跟空白、/ 或 >
    if (i < len - 1 && !isHtmlSpace(text[i]) && text[i] !== '/' && text[i] !== '>') return undefined;
  }

  // 与浏览器一致：同名属性以第一个 align 为准；只有独立的 align="center" 才算居中。
  const align = attributes.find((attr) => attr.name === 'align');
  const center = tag === 'center' || (align !== undefined && align.value.toLowerCase() === 'center');
  return { kind: 'open', tag, selfClosing, attributes, center };
}

export interface AlignRegion {
  /** 居中开始标签在输入序列中的下标 */
  open: number;
  /** 与之配对的结束标签下标 */
  close: number;
}

const SKIP_CONTENT_TAGS = new Set(['pre', 'code', 'script', 'style']);

interface ScannedTag {
  tag: AlignTag;
  start: number;
  end: number;
}

interface BlockScan {
  tags: AlignTag[];
  /** 块内容是否只由这些目标标签与空白组成（不夹正文、注释或跳过元素） */
  pure: boolean;
}

function isAsciiLetter(ch: string | undefined): boolean {
  return ch !== undefined && ((ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z'));
}

/**
 * 从 `<` 开始按 HTML 词法找到开/闭标签的结尾 `>`。
 * 只在属性值位置识别单双引号（引号内的 `>`、`=`、空白不截断标签），
 * 无引号属性值按 HTML 规则读到空白或 `>`，引号未闭合或找不到结尾时返回 -1。
 */
function findTagEnd(src: string, start: number): number {
  const len = src.length;
  let i = start + 1;
  if (src[i] === '/') i++;
  while (i < len) {
    const ch = src[i];
    if (isHtmlSpace(ch) || ch === '/' || ch === '>' || ch === '<') break;
    i++;
  }
  while (i < len) {
    const ch = src[i];
    if (isHtmlSpace(ch) || ch === '/') { i++; continue; }
    if (ch === '>') return i;
    // 属性名：读到空白、=、>、/ 为止
    const nameStart = i;
    while (i < len) {
      const c = src[i];
      if (isHtmlSpace(c) || c === '=' || c === '>' || c === '/') break;
      i++;
    }
    if (i === nameStart) { i++; continue; }
    while (i < len && isHtmlSpace(src[i])) i++;
    if (src[i] !== '=') continue;
    i++;
    while (i < len && isHtmlSpace(src[i])) i++;
    if (i >= len) return -1;
    const quote = src[i];
    if (quote === '"' || quote === "'") {
      const close = src.indexOf(quote, i + 1);
      if (close < 0) return -1;
      i = close + 1;
    } else {
      // 无引号属性值：引号在 HTML 里只是普通字符，读到空白或 > 为止
      while (i < len) {
        const c = src[i];
        if (isHtmlSpace(c) || c === '>') break;
        i++;
      }
    }
  }
  return -1;
}

/** 判断 raw 从 at 起是否为名称匹配的结束标签（`</name`，名称后须是空白、/、>，或已到文末）。 */
function isClosingTagAt(raw: string, at: number, name: string): boolean {
  if (raw[at] !== '<' || raw[at + 1] !== '/') return false;
  for (let j = 0; j < name.length; j++) {
    const code = raw.charCodeAt(at + 2 + j);
    const lower = code >= 65 && code <= 90 ? code + 32 : code;
    if (lower !== name.charCodeAt(j)) return false;
  }
  const next = raw[at + 2 + name.length];
  return next === undefined || isHtmlSpace(next) || next === '>' || next === '/';
}

function skipHtmlComment(raw: string, lt: number): number {
  const end = raw.indexOf('-->', lt + 4);
  return end < 0 ? raw.length : end + 3;
}

function skipMarkupDeclaration(raw: string, lt: number): number {
  if (raw.startsWith('<![CDATA[', lt)) {
    const end = raw.indexOf(']]>', lt + 9);
    return end < 0 ? raw.length : end + 3;
  }
  const end = raw.indexOf('>', lt + 2);
  return end < 0 ? raw.length : end + 1;
}

/** 跳过行首空白与引用前缀（`>`），用于识别带缩进或位于引用中的围栏代码。 */
function skipLinePrefix(raw: string, start: number, end: number): number {
  let i = start;
  while (i < end) {
    const ch = raw[i];
    if (ch === ' ' || ch === '\t' || ch === '>') i++;
    else break;
  }
  return i;
}

/** 统计行首引用前缀（`>`）的层数，只统计 skipLinePrefix 会跳过的前缀区间。 */
function blockquoteDepthOf(raw: string, start: number, end: number): number {
  let depth = 0;
  for (let i = start; i < end; i++) {
    const ch = raw[i];
    if (ch === ' ' || ch === '\t') continue;
    if (ch === '>') depth++;
    else break;
  }
  return depth;
}

interface FenceOpen {
  char: '`' | '~';
  length: number;
  /** 开围栏所在行的行尾下标（不含换行） */
  lineEnd: number;
  /** 开围栏行的引用前缀深度；结束围栏必须与开围栏处于同一引用层级 */
  blockquoteDepth: number;
}

/** 行首是否开启围栏代码块（``` 或 ~~~，允许缩进与引用前缀；反引号围栏的信息串不能再含反引号）。 */
function matchFenceOpen(raw: string, lineStart: number): FenceOpen | null {
  const len = raw.length;
  let lineEnd = lineStart;
  while (lineEnd < len && raw[lineEnd] !== '\n') lineEnd++;
  const i = skipLinePrefix(raw, lineStart, lineEnd);
  const ch = raw[i];
  if (ch !== '`' && ch !== '~') return null;
  let j = i;
  while (j < lineEnd && raw[j] === ch) j++;
  const length = j - i;
  if (length < 3) return null;
  if (ch === '`') {
    for (let k = j; k < lineEnd; k++) {
      if (raw[k] === '`') return null;
    }
  }
  return { char: ch, length, lineEnd, blockquoteDepth: blockquoteDepthOf(raw, lineStart, i) };
}

function fenceClosesLine(raw: string, lineStart: number, lineEnd: number, open: FenceOpen): boolean {
  const i = skipLinePrefix(raw, lineStart, lineEnd);
  // 引用前缀深度必须与开围栏一致：普通（顶层）围栏里的一行 `> ``` ` 只是代码内容，不能当成结束围栏。
  if (blockquoteDepthOf(raw, lineStart, i) !== open.blockquoteDepth) return false;
  let j = i;
  while (j < lineEnd && raw[j] === open.char) j++;
  if (j - i < open.length) return false;
  while (j < lineEnd && (raw[j] === ' ' || raw[j] === '\t' || raw[j] === '\r')) j++;
  return j === lineEnd;
}

/** 跳过一个围栏代码块，返回闭围栏下一行行首（无闭围栏则到文末，与 CommonMark 一致）。 */
function skipFence(raw: string, open: FenceOpen): number {
  const len = raw.length;
  let pos = open.lineEnd < len ? open.lineEnd + 1 : len;
  while (pos < len) {
    let lineEnd = raw.indexOf('\n', pos);
    if (lineEnd < 0) lineEnd = len;
    if (fenceClosesLine(raw, pos, lineEnd, open)) return lineEnd < len ? lineEnd + 1 : len;
    pos = lineEnd + 1;
  }
  return len;
}

/** 从反引号起点查找等长闭合反引号串（不跨空行），找到返回闭合串后的下标，否则返回 -1。 */
function findCodeSpanEnd(raw: string, start: number): number {
  const len = raw.length;
  let runEnd = start;
  while (runEnd < len && raw[runEnd] === '`') runEnd++;
  const ticks = runEnd - start;
  let i = runEnd;
  while (i < len) {
    const ch = raw[i];
    if (ch === '`') {
      let j = i;
      while (j < len && raw[j] === '`') j++;
      if (j - i === ticks) return j;
      i = j;
      continue;
    }
    if (ch === '\n') {
      // 空行表示段落结束，后续段落里的反引号不算同一代码跨度
      let j = i + 1;
      while (j < len && (raw[j] === ' ' || raw[j] === '\t' || raw[j] === '\r')) j++;
      if (j >= len || raw[j] === '\n') return -1;
    }
    i++;
  }
  return -1;
}

/**
 * 线性扫描一个块并完成 <div>/<p>/<center> 标签收集，同时为 <details> 隔离与
 * pre/code/script/style 跳过提供单次调用共享的缓存：
 * - 可见结束标签与 rawtext 结束标签各自一次线性预处理为有序位置表，查询用二分查找；
 * - details 扫描规则按位置缓存“下一个 details 开/闭标签事件”，每个位置只解析一次；
 * - 每层未闭合的 <details> 匹配结果记入缓存，重复出现时 O(1) 返回，不再向后重扫。
 * 这样即使输入由数百层未闭合 <details>/<pre>/<code>/<script>/<style> 交替嵌套组成，
 * 总工作量也与输入长度成正比。
 */
function scanBlock(raw: string): BlockScan {
  const lower = raw.toLowerCase();
  // 不含 < 或不含任何目标标签名的普通块直接跳过，避免逐字符扫描常规正文。
  if (!raw.includes('<') || !(lower.includes('div') || lower.includes('p') || lower.includes('center'))) {
    return { tags: [], pure: false };
  }
  const len = raw.length;
  const tags: AlignTag[] = [];
  const spans: Array<{ start: number; end: number }> = [];

  const closesSelf = (slice: string) => /\/\s*>$/.test(slice);

  const tagEndCache = new Map<number, number>();
  const getTagEnd = (pos: number): number => {
    let end = tagEndCache.get(pos);
    if (end === undefined) {
      end = findTagEnd(raw, pos);
      tagEndCache.set(pos, end);
    }
    return end;
  };

  const lowerBound = (list: number[], value: number): number => {
    let lo = 0;
    let hi = list.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (list[mid] < value) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  };

  // pre/code 可见结束标签索引：跳过 HTML 注释、声明与标签引号属性；未闭合的注释/引号吞到文末不再向后看。
  // 一次线性收集全部可见结束标签位置后，任意 from 的查询只需二分查找最近位置。
  let visibleCloseIndex: Map<string, number[]> | null = null;
  const getVisibleCloseIndex = (): Map<string, number[]> => {
    if (visibleCloseIndex) return visibleCloseIndex;
    const map = new Map<string, number[]>();
    for (const name of SKIP_CONTENT_TAGS) map.set(name, []);
    let p = 0;
    while (p < len) {
      const lt = raw.indexOf('<', p);
      if (lt < 0) break;
      if (raw.startsWith('<!--', lt)) {
        const end = raw.indexOf('-->', lt + 4);
        if (end < 0) break;
        p = end + 3;
        continue;
      }
      if (raw[lt + 1] === '!' || raw[lt + 1] === '?') {
        if (raw.startsWith('<![CDATA[', lt)) {
          const end = raw.indexOf(']]>', lt + 9);
          if (end < 0) break;
          p = end + 3;
        } else {
          const end = raw.indexOf('>', lt + 2);
          if (end < 0) break;
          p = end + 1;
        }
        continue;
      }
      let isClosingTarget = false;
      if (raw[lt + 1] === '/') {
        for (const name of SKIP_CONTENT_TAGS) {
          if (isClosingTagAt(raw, lt, name)) {
            map.get(name)!.push(lt);
            isClosingTarget = true;
            break;
          }
        }
      }
      if (isClosingTarget || isAsciiLetter(raw[lt + 1]) || raw[lt + 1] === '/') {
        const tagEnd = getTagEnd(lt);
        if (tagEnd < 0) break;
        p = tagEnd + 1;
        continue;
      }
      p = lt + 1;
    }
    visibleCloseIndex = map;
    return map;
  };
  const findClosingTagStartFast = (from: number, name: string): number => {
    const list = getVisibleCloseIndex().get(name)!;
    const idx = lowerBound(list, from);
    return idx < list.length ? list[idx] : -1;
  };

  // script/style 是 rawtext 元素，直接按原串查同名结束标签；位置表按需一次线性构建。
  const rawClosePositions = new Map<string, number[]>();
  const findRawClosingTagStartFast = (from: number, name: string): number => {
    let list = rawClosePositions.get(name);
    if (!list) {
      list = [];
      for (let lt = raw.indexOf('<'); lt >= 0; lt = raw.indexOf('<', lt + 1)) {
        if (isClosingTagAt(raw, lt, name)) list.push(lt);
      }
      rawClosePositions.set(name, list);
    }
    const idx = lowerBound(list, from);
    return idx < list.length ? list[idx] : -1;
  };

  interface DetailsEvent {
    kind: 'open' | 'close';
    /** 标签起始下标 */
    pos: number;
    /** 标签结尾 `>` 之后的下标 */
    after: number;
  }

  // 按 details 隔离扫描规则处理一个位置：跳过围栏代码块、行内代码、注释、声明，
  // 以及 pre/code/script/style 内部文本，避免代码示例里的伪 </details> 提前结束隔离。
  const computeDetailsStep = (p: number): { next: number; event?: DetailsEvent; dead?: boolean } => {
    // 只有紧跟换行的位置才是行首（跳过注释/标签后所在位置的前一字符不是换行）。
    const lineStart = p === 0 || raw[p - 1] === '\n';
    if (lineStart) {
      const fence = matchFenceOpen(raw, p);
      if (fence) return { next: skipFence(raw, fence) };
    }
    const ch = raw[p];
    if (ch === '\n') return { next: p + 1 };
    if (ch === '`') {
      const spanEnd = findCodeSpanEnd(raw, p);
      if (spanEnd > p) return { next: spanEnd };
      let j = p;
      while (j < len && raw[j] === '`') j++;
      return { next: j };
    }
    if (ch !== '<') return { next: p + 1 };
    if (raw.startsWith('<!--', p)) return { next: skipHtmlComment(raw, p) };
    if (raw[p + 1] === '!' || raw[p + 1] === '?') return { next: skipMarkupDeclaration(raw, p) };
    const isEnd = raw[p + 1] === '/';
    const nameStart = p + (isEnd ? 2 : 1);
    if (!isAsciiLetter(raw[nameStart])) return { next: p + 1 };
    const tagEnd = getTagEnd(p);
    // 标签引号未闭合按 HTML 词法吞到文末，直接放弃查找（未找到配对结束标签）。
    if (tagEnd < 0) return { next: len, dead: true };
    const slice = raw.slice(p, tagEnd + 1);
    let nameEnd = nameStart - p;
    while (nameEnd < slice.length && isNameChar(slice[nameEnd])) nameEnd++;
    const name = slice.slice(nameStart - p, nameEnd).toLowerCase();
    const after = tagEnd + 1;
    if (isEnd) {
      if (name === 'details') return { next: after, event: { kind: 'close', pos: p, after } };
      return { next: after };
    }
    if (name === 'details') {
      if (!closesSelf(slice)) return { next: after, event: { kind: 'open', pos: p, after } };
      return { next: after };
    }
    if (SKIP_CONTENT_TAGS.has(name) && !closesSelf(slice)) {
      const closeStart = name === 'script' || name === 'style'
        ? findRawClosingTagStartFast(after, name)
        : findClosingTagStartFast(after, name);
      if (closeStart >= 0) {
        const closeEnd = getTagEnd(closeStart);
        if (closeEnd < 0) return { next: len, dead: true };
        return { next: closeEnd + 1 };
      }
    }
    return { next: after };
  };

  // 每个位置“向后遇到的第一个 details 开/闭标签事件”只求一次并写回路径上的全部位置。
  const eventFromCache: Array<DetailsEvent | null | undefined> = new Array(len);
  const nextDetailsEvent = (start: number): DetailsEvent | null => {
    let p = start;
    const path: number[] = [];
    let result: DetailsEvent | null = null;
    while (p < len) {
      const cached = eventFromCache[p];
      if (cached !== undefined) {
        result = cached;
        break;
      }
      const step = computeDetailsStep(p);
      if (step.event) {
        eventFromCache[p] = step.event;
        result = step.event;
        break;
      }
      path.push(p);
      if (step.dead) {
        p = len;
        break;
      }
      p = step.next;
    }
    for (const q of path) eventFromCache[q] = result;
    return result;
  };

  // details 开标签起始位置 -> 配对结束标签之后的下标；null 表示未闭合。每层结果只算一次。
  const detailsEndCache = new Map<number, number | null>();
  const findDetailsEndFast = (openPos: number, openAfter: number): number | null => {
    const cached = detailsEndCache.get(openPos);
    if (cached !== undefined) return cached;
    const stack: number[] = [openPos];
    let p = openAfter;
    while (true) {
      const ev = nextDetailsEvent(p);
      if (!ev) {
        for (const q of stack) detailsEndCache.set(q, null);
        return null;
      }
      if (ev.kind === 'open') {
        const known = detailsEndCache.get(ev.pos);
        if (known !== undefined) {
          if (known === null) {
            for (const q of stack) detailsEndCache.set(q, null);
            return null;
          }
          p = known;
          continue;
        }
        stack.push(ev.pos);
        p = ev.after;
        continue;
      }
      const opened = stack.pop()!;
      detailsEndCache.set(opened, ev.after);
      if (stack.length === 0) return ev.after;
      p = ev.after;
    }
  };

  let i = 0;
  while (i < len) {
    const lt = raw.indexOf('<', i);
    if (lt < 0) break;
    i = lt;
    if (raw.startsWith('<!--', i)) {
      const end = raw.indexOf('-->', i + 4);
      i = end < 0 ? len : end + 3;
      continue;
    }
    if (raw[i + 1] === '!' || raw[i + 1] === '?') {
      if (raw.startsWith('<![CDATA[', i)) {
        const end = raw.indexOf(']]>', i + 9);
        i = end < 0 ? len : end + 3;
      } else {
        const end = raw.indexOf('>', i + 2);
        i = end < 0 ? len : end + 1;
      }
      continue;
    }
    const isEnd = raw[i + 1] === '/';
    const nameStart = i + (isEnd ? 2 : 1);
    if (!isAsciiLetter(raw[nameStart])) {
      // 普通文本里的 `<` 或残缺写法，不当成标签
      i++;
      continue;
    }
    const tagEnd = getTagEnd(i);
    if (tagEnd < 0) break;
    const slice = raw.slice(i, tagEnd + 1);
    let nameEnd = nameStart - i;
    while (nameEnd < slice.length && isNameChar(slice[nameEnd])) nameEnd++;
    const name = slice.slice(nameStart - i, nameEnd).toLowerCase();
    const after = tagEnd + 1;
    if (!isEnd && name === 'details' && !closesSelf(slice)) {
      // 已闭合的 <details> 元素是隔离容器：内部（含代码示例、注释里的伪标签）不参与外层栈式配对
      const detailsEnd = findDetailsEndFast(i, after);
      if (detailsEnd !== null && detailsEnd > after) {
        i = detailsEnd;
        continue;
      }
    }
    if (!isEnd && SKIP_CONTENT_TAGS.has(name)) {
      // <pre>/<code>/<script>/<style> 内部文本里的伪标签不参与配对
      if (closesSelf(slice)) {
        i = after;
      } else {
        const closeStart = name === 'script' || name === 'style'
          ? findRawClosingTagStartFast(after, name)
          : findClosingTagStartFast(after, name);
        if (closeStart < 0) {
          i = len;
        } else {
          const closeEnd = getTagEnd(closeStart);
          i = closeEnd < 0 ? len : closeEnd + 1;
        }
      }
      continue;
    }
    if (ALIGN_TAGS.has(name)) {
      const parsed = parseAlignTag(slice);
      if (parsed) {
        tags.push(parsed);
        spans.push({ start: i, end: after });
      }
    }
    i = after;
  }
  let pure = spans.length > 0;
  if (pure) {
    let cursor = 0;
    for (const span of spans) {
      for (let k = cursor; k < span.start; k++) {
        if (!isHtmlSpace(raw[k])) { pure = false; break; }
      }
      if (!pure) break;
      cursor = span.end;
    }
    if (pure) {
      for (let k = cursor; k < len; k++) {
        if (!isHtmlSpace(raw[k])) { pure = false; break; }
      }
    }
  }
  return { tags, pure };
}

/**
 * 按真实 HTML 词法扫描一个原始 HTML 块内的所有 <div>/<p>/<center> 开标签、闭标签与自闭合标签。
 * 跳过注释、<pre>/<code>/<script>/<style> 内部文本以及已闭合的 <details> 元素范围（隔离容器，
 * 内部代码示例/注释里的伪标签不参与配对）；引号内的 `>`、`=`、空白不会截断标签；
 * 自闭合标签带 selfClosing 标记，由配对函数忽略，不入栈也不产生开闭配对。
 */
export function scanAlignTags(raw: string): AlignTag[] {
  return scanBlock(raw).tags;
}

/**
 * 对所有候选标签做一次栈式配对，返回确认闭合的居中区间。
 * 同类标签（div/p/center）都入栈就近配对，内层普通 </div> 不会提前关掉外层居中 div；
 * 自闭合标签不入栈；未闭合的居中标签不产生区间，绝不会把后续内容包进居中容器。
 */
export function pairAlignRegions(tags: ReadonlyArray<AlignTag | undefined>): AlignRegion[] {
  const regions: AlignRegion[] = [];
  const stack: Array<{ tag: string; center: boolean; index: number }> = [];
  // 每个标签名对应的栈内位置列表，栈顶即最近的同名标签，避免在长栈里线性查找。
  const stackPositions = new Map<string, number[]>();
  const dropPositions = (tag: string, position: number) => {
    const list = stackPositions.get(tag);
    if (list?.length && list[list.length - 1] === position) list.pop();
  };
  for (let index = 0; index < tags.length; index++) {
    const parsed = tags[index];
    if (!parsed) continue;
    if (parsed.kind === 'open') {
      if (parsed.selfClosing) continue;
      const position = stack.length;
      stack.push({ tag: parsed.tag, center: parsed.center, index });
      let list = stackPositions.get(parsed.tag);
      if (!list) stackPositions.set(parsed.tag, list = []);
      list.push(position);
      continue;
    }
    const list = stackPositions.get(parsed.tag);
    if (!list?.length) continue;
    // 从栈顶向前找最近的同名标签配对；匹配到的帧及其上方未闭合的内层帧一起出栈。
    const position = list.pop()!;
    const frame = stack[position];
    while (stack.length > position) {
      const dropped = stack.pop()!;
      dropPositions(dropped.tag, stack.length);
    }
    if (frame.center) regions.push({ open: frame.index, close: index });
  }
  return regions;
}

/**
 * 按顶层块序列做栈式配对：每个原始 HTML 块先按真实 HTML 词法扫描出全部目标标签，
 * 再按出现顺序入栈/出栈。内层混有正文或多标签的块（如 `<div>\n内层\n`）不会漏掉其中的
 * 普通开标签，因此后续 `</div>` 会先消耗内层标签，不会错关外层居中 div。
 *
 * 只有“整块恰好是一个居中开标签”的块才能作为居中区域起点；
 * 只有“整块只由闭标签组成”（单个 `</div>` 或连续 `</div>\n</div>`）的块才能作为终点；
 * 混有正文/注释/跳过元素/已闭合 <details> 隔离块的块只维护栈深度（或整体跳过），不产生区域边界，
 * 避免丢字或错误包裹。未闭合的居中开标签不产生区间；自闭合标签不入栈；复杂度为线性。
 */
export function pairAlignBlocks(raws: ReadonlyArray<string | undefined>): AlignRegion[] {
  const regions: AlignRegion[] = [];
  const stack: Array<{ tag: string; center: boolean; boundaryOpen: boolean; index: number }> = [];
  const stackPositions = new Map<string, number[]>();
  const dropPositions = (tag: string, position: number) => {
    const list = stackPositions.get(tag);
    if (list?.length && list[list.length - 1] === position) list.pop();
  };
  for (let index = 0; index < raws.length; index++) {
    const raw = raws[index];
    if (raw === undefined) continue;
    const { tags, pure } = scanBlock(raw);
    if (!tags.length) continue;
    const singlePureOpen = pure && tags.length === 1 && tags[0].kind === 'open' && !tags[0].selfClosing;
    const pureCloseBlock = pure && tags.every(tag => tag.kind === 'close');
    for (const parsed of tags) {
      if (parsed.kind === 'open') {
        if (parsed.selfClosing) continue;
        const position = stack.length;
        stack.push({ tag: parsed.tag, center: parsed.center, boundaryOpen: singlePureOpen, index });
        let list = stackPositions.get(parsed.tag);
        if (!list) stackPositions.set(parsed.tag, list = []);
        list.push(position);
        continue;
      }
      const list = stackPositions.get(parsed.tag);
      if (!list?.length) continue;
      // 从栈顶向前找最近的同名标签配对；匹配到的帧及其上方未闭合的内层帧一起出栈。
      const position = list.pop()!;
      const frame = stack[position];
      while (stack.length > position) {
        const dropped = stack.pop()!;
        dropPositions(dropped.tag, stack.length);
      }
      if (frame.center && frame.boundaryOpen && pureCloseBlock) {
        regions.push({ open: frame.index, close: index });
      }
    }
  }
  return regions;
}
