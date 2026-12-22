export const LARGE_FILE_BYTES = 2_000_000;
export const MAX_FILE_BYTES = 10_000_000;
// 预计挂载较重的文档先亮出轻加载提示并让出一帧；读盘超过 300 ms 也自动亮出
export const HEAVY_DOC_BYTES = 400_000;
export const DOC_LOADING_DELAY_MS = 300;
// 结构复杂度门槛：公式数、表格单元格估算数、折叠块内累计字符数
export const COMPLEX_MATH_LIMIT = 1_000;
export const COMPLEX_TABLE_CELL_LIMIT = 20_000;
export const COMPLEX_DETAILS_CHAR_LIMIT = 500_000;
const encoder = new TextEncoder();
export function utf8Bytes(text: string): number { return encoder.encode(text).length; }
export function isLargeDocument(text: string, diskBytes = 0): boolean {
  return diskBytes >= LARGE_FILE_BYTES || (text.length * 3 >= LARGE_FILE_BYTES && utf8Bytes(text) >= LARGE_FILE_BYTES);
}
export function errorCode(error: unknown): string | undefined {
  return /^(?:Error: )?\[([A-Z_]+)\]/.exec(String(error))?.[1];
}
export function errorText(error: unknown) {
  return String(error).replace(/^(?:Error: )?(?:\[[A-Z_]+\]\s*)?/, '');
}
export function checkedFile<T extends { content: string; diskBytes?: number }>(file: T, smallOnly = false): T {
  const size = file.diskBytes ?? utf8Bytes(file.content);
  if (size > MAX_FILE_BYTES) throw new Error('[TOO_LARGE] 文件超过 10 MB，请先拆分再打开');
  if (smallOnly && isLargeDocument(file.content, size)) throw new Error('[LARGE_FILE] 请手动打开这篇大文件');
  return file;
}
export function outputBytes(text: string, eol?: string) {
  const lf = text.replace(/\r\n?/g, '\n');
  let size = utf8Bytes(lf);
  if (eol === 'CRLF') for (let i = lf.indexOf('\n'); i >= 0; i = lf.indexOf('\n', i + 1)) size++;
  if (size > MAX_FILE_BYTES) throw new Error('[OUTPUT_TOO_LARGE] 保存后超过 10 MB，原文件未改动。请拆分后保存，当前内容仍在编辑器中。');
  return size;
}
export const singleSourceTip = '这篇文档较大，暂时只支持单栏源码';

export interface DocumentComplexity {
  isComplex: boolean;
  reasons: string[];
  mathCount: number;
  tableCells: number;
  detailsChars: number;
}

interface FenceState { char: number; length: number; quoteDepth?: number; }
type CodeSpans = Map<number, number> | null;

function formatCount(n: number): string {
  return String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

function formatWan(n: number): string {
  const wan = n / 10_000;
  return String(Math.round(wan * 10) / 10);
}

/**
 * 剥离一层或多层 Markdown 引用前缀（每层最多 3 个前导空格 + `>` + 可选空格/Tab）。
 * 返回剥离后的内容与引用层数，围栏代码块用层数区分块内普通 `>` 字符与真正的引用容器边界。
 */
function stripQuotePrefix(line: string): { content: string; depth: number } {
  const len = line.length;
  let i = 0;
  let depth = 0;
  while (i < len) {
    let j = i;
    let spaces = 0;
    while (j < len && spaces < 3 && line.charCodeAt(j) === 32) {
      j++;
      spaces++;
    }
    if (line.charCodeAt(j) !== 62) break; // '>'
    j++;
    const next = line.charCodeAt(j);
    if (next === 32 || next === 9) j++;
    i = j;
    depth++;
  }
  return { content: i === 0 ? line : line.slice(i), depth };
}

/** 只剥离指定层数的引用前缀，用于围栏块内判断闭合行。 */
function stripQuoteLevels(line: string, levels: number): string {
  const len = line.length;
  let i = 0;
  for (let level = 0; level < levels; level++) {
    let j = i;
    let spaces = 0;
    while (j < len && spaces < 3 && line.charCodeAt(j) === 32) {
      j++;
      spaces++;
    }
    if (line.charCodeAt(j) !== 62) break;
    j++;
    const next = line.charCodeAt(j);
    if (next === 32 || next === 9) j++;
    i = j;
  }
  return i === 0 ? line : line.slice(i);
}

function fenceStart(line: string): FenceState | null {
  let i = 0;
  while (i < line.length && i < 3 && line.charCodeAt(i) === 32) i++;
  const ch = line.charCodeAt(i);
  if (ch !== 96 && ch !== 126) return null;
  let n = 0;
  while (line.charCodeAt(i + n) === ch) n++;
  if (n < 3) return null;
  // 反引号围栏的 info 字符串里不能再出现反引号（与 markdown-it / CommonMark 一致）
  if (ch === 96 && line.indexOf('`', i + n) >= 0) return null;
  return { char: ch, length: n };
}

function isFenceClose(line: string, fence: FenceState): boolean {
  let i = 0;
  while (i < line.length && i < 3 && line.charCodeAt(i) === 32) i++;
  let n = 0;
  while (line.charCodeAt(i + n) === fence.char) n++;
  if (n < fence.length) return false;
  for (let j = i + n; j < line.length; j++) {
    const ch = line.charCodeAt(j);
    if (ch !== 32 && ch !== 9) return false;
  }
  return true;
}

function leadingSpaces(line: string): number {
  let i = 0;
  while (i < line.length && line.charCodeAt(i) === 32) i++;
  return i;
}

/** 前导空白折算列宽（Tab 按 4 列对齐），用于识别 4 空格 / Tab 缩进代码块。 */
function indentWidth(line: string): number {
  let col = 0;
  for (let i = 0; i < line.length; i++) {
    const ch = line.charCodeAt(i);
    if (ch === 32) col++;
    else if (ch === 9) col += 4 - (col % 4);
    else break;
  }
  return col;
}

/** 列表项内容起始列（非列表项返回 0），用于避免把列表项缩进续行误判成缩进代码块。 */
function listContentIndent(line: string): number {
  let i = 0;
  while (i < line.length && i < 4 && line.charCodeAt(i) === 32) i++;
  if (i > 3) return 0;
  const ch = line.charCodeAt(i);
  let markerLen = 0;
  if (ch === 45 || ch === 43 || ch === 42) {
    markerLen = 1;
    const after = line.charCodeAt(i + 1);
    if (after !== 32 && after !== 9) return 0;
  } else if (ch >= 48 && ch <= 57) {
    let j = i;
    while (j < line.length && j - i < 9 && line.charCodeAt(j) >= 48 && line.charCodeAt(j) <= 57) j++;
    const delim = line.charCodeAt(j);
    if (delim !== 46 && delim !== 41) return 0;
    const after = line.charCodeAt(j + 1);
    if (after !== 32 && after !== 9) return 0;
    markerLen = j - i + 1;
  } else {
    return 0;
  }
  let p = i + markerLen;
  let spaces = 0;
  while (p < line.length) {
    const c = line.charCodeAt(p);
    if (c === 32) {
      spaces++;
      p++;
    } else if (c === 9) {
      spaces += 4;
      p++;
    } else break;
  }
  return i + markerLen + Math.min(Math.max(spaces, 1), 4);
}

function isSpaceCode(ch: number): boolean {
  return ch === 32 || (ch >= 9 && ch <= 13) || ch === 160 || ch === 0x3000 || ch === 0xfeff;
}

function isDigitCode(ch: number): boolean {
  return ch >= 48 && ch <= 57;
}

/**
 * 单行反引号配对表：开头位置 → 闭合后的下一位置。
 * 同长度的连续反引号游程两两配对，整行只扫一遍，供公式与 <details> 扫描共用。
 */
function buildCodeSpans(line: string): CodeSpans {
  if (line.indexOf('`') < 0) return null;
  const spans = new Map<number, number>();
  const openers = new Map<number, number>();
  const len = line.length;
  let i = 0;
  while (i < len) {
    if (line.charCodeAt(i) !== 96) {
      i++;
      continue;
    }
    let j = i + 1;
    while (j < len && line.charCodeAt(j) === 96) j++;
    const ticks = j - i;
    const opener = openers.get(ticks);
    if (opener === undefined) openers.set(ticks, i);
    else {
      spans.set(opener, j);
      openers.delete(ticks);
    }
    i = j;
  }
  return spans;
}

/** 单行内联公式扫描：$...$、$$...$$、\(...\)，跳过转义与行内代码反引号包裹 */
function countInlineMath(line: string, spans: CodeSpans = buildCodeSpans(line)): number {
  let count = 0;
  const len = line.length;
  for (let i = 0; i < len; i++) {
    const ch = line.charCodeAt(i);
    if (ch === 96) {
      // 跳过成对的反引号行内代码，里面的 $ 与 \( 不算公式
      const spanEnd = spans?.get(i);
      if (spanEnd !== undefined) {
        i = spanEnd - 1;
        continue;
      }
      while (line.charCodeAt(i + 1) === 96) i++;
      continue;
    }
    if (ch === 92) {
      const next = line.charCodeAt(i + 1);
      if (next === 92) { i++; continue; }
      if (next === 40) {
        let j = i + 2;
        let closed = false;
        for (; j < len - 1; j++) {
          const d = line.charCodeAt(j);
          if (d === 92) {
            const e = line.charCodeAt(j + 1);
            if (e === 41) { closed = true; break; }
            if (e === 40) break;
            if (e === 92 || e === 36 || e === 96 || e === 91 || e === 93) { j++; continue; }
          }
        }
        if (closed && line.slice(i + 2, j).trim().length > 0) {
          count++;
          i = j + 1;
          continue;
        }
        i++;
        continue;
      }
      if (next === 36 || next === 96 || next === 91 || next === 93) { i++; continue; }
      continue;
    }
    if (ch !== 36) continue;
    const next = line.charCodeAt(i + 1);
    if (next === 36) {
      const close = line.indexOf('$$', i + 2);
      if (close > i + 2) {
        count++;
        i = close + 1;
        continue;
      }
      i++;
      continue;
    }
    if (i + 1 >= len || isSpaceCode(line.charCodeAt(i + 1))) continue;
    let j = i + 1;
    for (; j < len; j++) {
      const d = line.charCodeAt(j);
      if (d === 92) {
        const e = line.charCodeAt(j + 1);
        if (e === 92 || e === 36 || e === 96 || e === 91 || e === 93) { j++; continue; }
        continue;
      }
      if (d === 36) break;
    }
    if (j < len && j > i + 1) {
      if (!isSpaceCode(line.charCodeAt(i + 1)) && !isSpaceCode(line.charCodeAt(j - 1))) {
        // 与 Pandoc 一致：闭合 $ 后紧跟数字按货币金额处理（如「价格 $100，原价 $200」），不算公式
        if (j + 1 >= len || !isDigitCode(line.charCodeAt(j + 1))) {
          count++;
          i = j;
          continue;
        }
      }
    }
  }
  return count;
}

function isWordCode(ch: number): boolean {
  return isDigitCode(ch) || (ch >= 65 && ch <= 90) || (ch >= 97 && ch <= 122) || ch === 95;
}

/** 从位置 i 尝试匹配一个真正的 <details> / </details> 开始标签，线性扫描属性区直到 `>`。 */
function detailsTagAt(line: string, i: number): { end: number; closing: boolean; unterminated: boolean } | null {
  const len = line.length;
  if (line.charCodeAt(i) !== 60) return null; // '<'
  let p = i + 1;
  let closing = false;
  if (p < len && line.charCodeAt(p) === 47) {
    closing = true;
    p++;
  }
  if (p + 7 > len) return null;
  const word = 'details';
  for (let k = 0; k < 7; k++) {
    let c = line.charCodeAt(p + k);
    if (c >= 65 && c <= 90) c += 32;
    if (c !== word.charCodeAt(k)) return null;
  }
  p += 7;
  if (p < len && isWordCode(line.charCodeAt(p))) return null;
  const gt = line.indexOf('>', p);
  if (gt < 0) return { end: len, closing, unterminated: true };
  return { end: gt + 1, closing, unterminated: false };
}

function tableSeparatorColumns(line: string): number {
  const trimmed = line.trim();
  if (!trimmed) return 0;
  const first = trimmed.charCodeAt(0);
  if (first !== 124 && first !== 45 && first !== 58) return 0;
  if (first === 45) {
    const second = trimmed.charCodeAt(1);
    if (trimmed.length < 2 || second === 32 || second === 9) return 0;
  }
  let dashes = 0;
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed.charCodeAt(i);
    if (ch === 124) continue;
    if (45 === ch) { dashes++; continue; }
    if (ch === 58 || ch === 32 || ch === 9) continue;
    return 0;
  }
  if (!dashes) return 0;
  const parts = trimmed.split('|');
  let cols = 0;
  for (let i = 0; i < parts.length; i++) {
    const cell = parts[i].trim();
    if (!cell) {
      if (i === 0 || i === parts.length - 1) continue;
      return 0;
    }
    if (!/^:?-+:?$/.test(cell)) return 0;
    cols++;
  }
  return cols;
}

/** 按 GFM 表格规则估算表头行的列数（支持转义的 \|） */
function rowCellCount(line: string): number {
  const trimmed = line.trim();
  if (!trimmed.includes('|')) return 0;
  const cells: string[] = [];
  let current = '';
  let escaped = false;
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (ch === '|') {
      if (!escaped) {
        cells.push(current);
        current = '';
      } else current += '|';
    } else current += ch;
    escaped = ch === '\\';
  }
  cells.push(current);
  if (cells.length && cells[0].trim() === '') cells.shift();
  if (cells.length && cells[cells.length - 1].trim() === '') cells.pop();
  return cells.length;
}

/**
 * 纯文本单遍扫描文档结构复杂度，不解析 DOM、不调用 Markdown 解析器。
 * 统计数学公式数、表格单元格估算数和 <details> 折叠块内累计字符数。
 * 会先剥离引用前缀再识别围栏/表格，并跳过围栏代码块、缩进代码块、行内代码与转义；
 * 所有闭合行查找均预计算，任意输入保持 O(N) 线性时间。
 */
export function inspectDocumentComplexity(text: string): DocumentComplexity {
  let mathCount = 0;
  let tableCells = 0;
  let detailsChars = 0;
  if (text) {
    const rawLines = text.split('\n');
    const n = rawLines.length;
    const lines = new Array<string>(n);
    const trimmedLines = new Array<string>(n);
    const quoteDepths = new Uint8Array(n);
    for (let i = 0; i < n; i++) {
      let raw = rawLines[i];
      if (raw.charCodeAt(raw.length - 1) === 13) raw = raw.slice(0, -1);
      rawLines[i] = raw;
      const quote = stripQuotePrefix(raw);
      lines[i] = quote.content;
      trimmedLines[i] = quote.content.trim();
      quoteDepths[i] = quote.depth;
    }

    // 每个位置之后最近的 $$ / \] 闭合行下标：未闭合块查找 O(1)，避免反复向后扫描的平方级退化。
    const dollarClose = new Int32Array(n + 1);
    const bracketClose = new Int32Array(n + 1);
    dollarClose[n] = -1;
    bracketClose[n] = -1;
    for (let i = n - 1; i >= 0; i--) {
      const trimmed = trimmedLines[i];
      dollarClose[i] = trimmed === '$$' ? i : dollarClose[i + 1];
      bracketClose[i] = trimmed === '\\]' ? i : bracketClose[i + 1];
    }

    let fence: FenceState | null = null;
    let indentedCode = false;
    let detailsDepth = 0;
    let prevNormal = false;
    let prevLine = '';
    let listContent = 0;

    const updateDetails = (line: string, spans: CodeSpans) => {
      if (line.indexOf('<') >= 0) {
        let cursor = 0;
        let i = 0;
        const len = line.length;
        while (i < len) {
          const ch = line.charCodeAt(i);
          if (ch === 92) {
            // 反斜杠转义：\<details> 只是普通文字
            i += 2;
            continue;
          }
          if (ch === 96) {
            const spanEnd = spans?.get(i);
            if (spanEnd !== undefined) {
              i = spanEnd;
              continue;
            }
            let j = i + 1;
            while (j < len && line.charCodeAt(j) === 96) j++;
            i = j;
            continue;
          }
          if (ch === 60) {
            const tag = detailsTagAt(line, i);
            if (tag) {
              if (tag.unterminated) break; // 后面不可能再有完整标签
              if (detailsDepth > 0) detailsChars += i - cursor;
              if (tag.closing) detailsDepth = Math.max(0, detailsDepth - 1);
              else detailsDepth++;
              cursor = tag.end;
              i = tag.end;
              continue;
            }
          }
          i++;
        }
        if (detailsDepth > 0) detailsChars += len - cursor;
      } else if (detailsDepth > 0) {
        detailsChars += line.length;
      }
      if (detailsDepth > 0) detailsChars++;
    };

    for (let i = 0; i < n; i++) {
      const line = lines[i];
      if (fence) {
        const depth = fence.quoteDepth ?? 0;
        let inFence = true;
        let fenceLine = rawLines[i];
        if (depth > 0) {
          if (quoteDepths[i] < depth) inFence = false;
          else fenceLine = stripQuoteLevels(rawLines[i], depth);
        }
        if (inFence) {
          if (isFenceClose(fenceLine, fence)) fence = null;
          prevNormal = false;
          prevLine = '';
          continue;
        }
        // 引用容器已结束，围栏随之结束，当前行按普通内容继续处理
        fence = null;
      }
      if (indentedCode) {
        if (trimmedLines[i].length === 0) continue;
        if (indentWidth(line) >= 4) continue;
        indentedCode = false;
      }
      if (trimmedLines[i].length === 0) {
        prevNormal = false;
        prevLine = '';
        continue;
      }
      const markerIndent = listContentIndent(line);
      if (markerIndent > 0) listContent = markerIndent;
      else if (listContent > 0 && indentWidth(line) < listContent) listContent = 0;

      const open = fenceStart(line);
      if (open) {
        fence = { ...open, quoteDepth: quoteDepths[i] };
        prevNormal = false;
        prevLine = '';
        continue;
      }
      const leading = leadingSpaces(line);
      const indent = indentWidth(line);
      // 缩进代码块：空行或文件首行之后、缩进 ≥ 4 空格或 Tab，且不是列表项续行
      if (indent >= 4 && !prevNormal && !(listContent > 0 && indent >= listContent)) {
        indentedCode = true;
        prevNormal = false;
        prevLine = '';
        continue;
      }

      let blockMath = false;
      if (indent <= 3) {
        const rest = leading === 0 ? line : line.slice(leading);
        if (rest.startsWith('$$')) {
          const closeAt = rest.indexOf('$$', 2);
          if (closeAt >= 0) {
            if (rest.slice(2, closeAt).trim()) mathCount++;
            mathCount += countInlineMath(rest.slice(closeAt + 2));
            blockMath = true;
          } else {
            const closed = dollarClose[i + 1];
            if (closed >= 0) {
              mathCount++;
              i = closed;
              blockMath = true;
            }
          }
        } else if (rest.startsWith('\\[')) {
          const closeAt = rest.indexOf('\\]', 2);
          if (closeAt >= 0) {
            if (rest.slice(2, closeAt).trim()) mathCount++;
            mathCount += countInlineMath(rest.slice(closeAt + 2));
            blockMath = true;
          } else if (rest.trimEnd() === '\\[') {
            const closed = bracketClose[i + 1];
            if (closed >= 0) {
              mathCount++;
              i = closed;
              blockMath = true;
            }
          }
        }
      }
      if (blockMath) {
        prevNormal = false;
        prevLine = '';
        continue;
      }

      const spans = line.indexOf('`') >= 0 ? buildCodeSpans(line) : null;
      updateDetails(line, spans);
      mathCount += countInlineMath(line, spans);

      if (prevNormal && line.indexOf('-') >= 0) {
        const cols = tableSeparatorColumns(line);
        if (cols > 0 && rowCellCount(prevLine) === cols) {
          let cells = cols; // 表头行
          let j = i + 1;
          for (; j < n; j++) {
            const row = lines[j];
            if (fenceStart(row)) break;
            const trimmed = trimmedLines[j];
            if (!trimmed || !row.includes('|')) break;
            if (indentWidth(row) >= 4) break;
            if (/^#{1,6}(?:\s|$)/.test(trimmed)) break;
            cells += cols;
            const rowSpans = row.indexOf('`') >= 0 ? buildCodeSpans(row) : null;
            updateDetails(row, rowSpans);
            mathCount += countInlineMath(row, rowSpans);
          }
          tableCells += cells;
          prevNormal = false;
          prevLine = '';
          i = j - 1;
          continue;
        }
      }
      prevNormal = trimmedLines[i].length > 0;
      prevLine = line;
    }
  }

  const reasons: string[] = [];
  if (mathCount > COMPLEX_MATH_LIMIT) reasons.push(`包含约 ${formatCount(mathCount)} 处数学公式`);
  if (tableCells > COMPLEX_TABLE_CELL_LIMIT) reasons.push(`表格约 ${formatCount(tableCells)} 个单元格`);
  if (detailsChars > COMPLEX_DETAILS_CHAR_LIMIT) reasons.push(`折叠内容约 ${formatWan(detailsChars)} 万字`);
  return { isComplex: reasons.length > 0, reasons, mathCount, tableCells, detailsChars };
}
