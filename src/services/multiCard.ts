import MarkdownIt from 'markdown-it';
import { drawQuoteMotif } from '../../website/editor.js';
import { migrateSkinId, type SkinId } from '../styles/skins';
import { CARD_PALETTES, ellipsize, wrapCanvasLines } from './publish';

export type MultiCardMode = 'auto' | 'heading' | 'hr';
export interface MultiCardSource {
  title: string;
  markdown: string;
  skin: string;
  /** 可选文档标识（通常是文件路径，其次标签编号），用于区分不同目录下同名同内容的稿件 */
  docKey?: string;
}
export interface MultiCardOptions extends MultiCardSource {
  mode?: MultiCardMode;
  includeCover?: boolean;
  author?: string;
}

type Kind = 'heading' | 'paragraph' | 'quote' | 'list' | 'hr' | 'hint';
interface CardText {
  text: string;
  strikes?: [number, number][];
}
interface Block extends CardText {
  kind: Kind;
  level?: number;
  marker?: string;
}
interface Line extends Block {
  x: number;
  y: number;
  font: string;
  height: number;
}
interface Page {
  kind: 'cover' | 'body';
  lines: Line[];
}
export interface MultiCardPlan {
  title: string;
  author: string;
  date: string;
  skin: SkinId;
  hintCount: number;
  /** 开启封面且封面主标题超过 5 行被省略时为 true */
  coverTitleTruncated: boolean;
  pages: Page[];
}

const inlineParser = new MarkdownIt({ html: true });

const CALLOUT_LABELS: Record<string, string> = {
  NOTE: '说明',
  TIP: '提示',
  WARNING: '注意',
  IMPORTANT: '重点',
  CAUTION: '警示',
};
const CALLOUT_MARKER = /^\[!(NOTE|TIP|WARNING|IMPORTANT|CAUTION)\](?:$|\s+(.*))$/i;

// 只取可见文字，行内代码中的星号、图片语法和换行标签都按字面保留。
function inlineParts(text: string, kind: Kind) {
  const parts: (CardText & { afterImage?: boolean })[] = [{ text: '' }];
  let strikeDepth = 0;
  function append(value: string) {
    const part = parts.at(-1)!;
    const start = part.text.length;
    part.text += value;
    if (!strikeDepth || !value) return;
    const ranges = part.strikes ??= [];
    const last = ranges.at(-1);
    if (last?.[1] === start) last[1] = part.text.length;
    else ranges.push([start, part.text.length]);
  }
  const tokens = inlineParser.parseInline(text, {})[0].children ?? [];
  for (const token of tokens) {
    const html = token.type === 'html_inline' ? token.content : '';
    if (token.type === 's_open' || /^<(?:del|s)(?:\s[^>]*)?>$/i.test(html)) {
      strikeDepth++;
    } else if (token.type === 's_close' || /^<\/(?:del|s)\s*>$/i.test(html)) {
      strikeDepth = Math.max(0, strikeDepth - 1);
    } else if (token.type === 'image' || /^<img\b/i.test(html)) {
      parts.push({ text: '', afterImage: true });
    } else if (token.type === 'softbreak' || token.type === 'hardbreak') {
      // 引用逐行排版，列表续行不重复画编号。拆行时保留同一段里的删除线状态。
      if (kind === 'quote' || (kind === 'list' && parts.length === 1)) parts.push({ text: '' });
      else if (token.type === 'hardbreak' || strikeDepth) append('\n');
      else if (!parts.at(-1)!.text.endsWith('\n')) append(' ');
    } else if (/^<br\s*\/?>$/i.test(html)) {
      append('\n');
    } else if (token.type === 'text' && token.content.includes('![')) {
      // 段内解析时没有全篇的链接定义，仍为引用式插图保留占位提示。
      token.content.split(/!\[[^\]]*\]\[[^\]]*\]/g).forEach((value, i) => {
        if (i) parts.push({ text: '', afterImage: true });
        append(value);
      });
    } else {
      append(token.content);
    }
  }
  return parts;
}

function tableStart(first: string, second = ''): boolean {
  return first.includes('|') && second.includes('|') && second.replace(/^\||\|$/g, '')
    .split('|').every(cell => /^:?-+:?$/.test(cell.trim()));
}

export function parseMultiCardMarkdown(markdown: string, fileTitle = '') {
  const lines = markdown.split(/\r\n?|\n/);
  const rows = lines.map(row => row.trim());
  const blocks: Block[] = [];
  let titleBlock: Block | undefined;
  let hintCount = 0;
  const hint = (subject: string) => {
    blocks.push({ kind: 'hint', text: `[此处含${subject}，可在原稿查看]` });
    hintCount++;
  };
  const pending: string[] = [];
  let current: Pick<Block, 'kind' | 'level' | 'marker'> = { kind: 'paragraph' };
  let quoteDepth = 0;
  const ordered: { indent: number; next: number; delimiter: string }[] = [];
  const flush = () => {
    if (!pending.length) { quoteDepth = 0; return; }
    // 先配对整段的行内标记，再按图片、引用和列表续行拆成卡片文字。
    const parts = inlineParts(pending.join('\n').trimEnd(), current.kind);
    parts.forEach((part, i) => {
      if (part.afterImage) hint('配图');
      const text = part.text.trim();
      if (!text) return;
      const style = !i || current.kind === 'quote' ? current : { kind: 'paragraph' as const };
      const block = { ...style, ...sliceCardText(part, part.text.indexOf(text), text) };
      if (block.level === 1) titleBlock ??= block;
      blocks.push(block);
    });
    pending.length = 0;
    quoteDepth = 0;
    current = { kind: 'paragraph' };
  };
  const append = (raw: string, ending: string, indent: number) => {
    const heading = raw.match(/^(#{1,4})\s+(.+)/);
    const item = raw.match(/^([-*+]|\d+[.)])\s+(?:\[([ xX])\]\s+)?(.+)/);
    const prefix = raw.match(/^(?:>[ \t]*)+/)?.[0] ?? '';
    const depth = prefix.match(/>/g)?.length ?? 0;
    let body = heading ? heading[2].replace(/\s+#+$/, '') : item ? item[3] : raw.slice(prefix.length);
    // 只有新进入的引用层能以提示框开头，同层续行和退回外层的文字照原样显示。
    if (depth > quoteDepth) {
      const callout = body.match(CALLOUT_MARKER);
      // [!NOTE](地址) 是链接，交给行内解析器提取可见文字。
      if (callout && inlineParser.parseInline(body, {})[0].children?.[0]?.type !== 'link_open') {
        const label = CALLOUT_LABELS[callout[1].toUpperCase()];
        const rest = (callout[2] ?? '').trim();
        body = rest ? `${label}：${rest}` : label;
      }
    }
    let marker = '•';
    if (item && item[1].length > 1) {
      const delimiter = item[1].slice(-1);
      let counter = ordered.at(-1);
      if (counter?.indent !== indent || counter.delimiter !== delimiter) {
        if (counter?.indent === indent) ordered.pop();
        counter = { indent, next: parseInt(item[1], 10), delimiter };
        ordered.push(counter);
      }
      marker = `${counter.next++}${delimiter}`;
    }
    if (item?.[2] != null) marker = item[2] === ' ' ? '☐' : '☑';
    if (heading || item || depth !== quoteDepth || !body) flush();
    if (!body) { quoteDepth = depth; return; }
    quoteDepth = depth;
    if (heading) current = { kind: 'heading', level: heading[1].length };
    else if (item) current = { kind: 'list', marker };
    else if (depth) current = { kind: 'quote' };
    // 段首单独一行的反斜杠按字面保留；其余交给行内解析器判断转义和强制换行。
    pending.push((!pending.length && body === '\\' ? '\\\\' : body) + ending);
    if (heading) flush();
  };

  const tableBody = (row?: string) => row && row.includes('|') && !/^(?:#{1,4}\s|>|!\[|```|~~~|\$\$|(?:[-*+]|\d+[.)])\s)/.test(row);
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (!row) { flush(); continue; }
    // 等到下一个非空行才判断是否续段。回到外层时只结束更深的列表。
    let indent = 0;
    for (const char of lines[i]) {
      if (char === ' ') indent++;
      else if (char === '\t') indent += 4 - indent % 4;
      else break;
    }
    const continues = rows[i - 1] !== '' && /^\d+[.)]\s/.test(row);
    while (ordered.length) {
      const level = ordered.at(-1)!.indent;
      if (level < indent || (level === indent && continues)) break;
      ordered.pop();
    }
    const fence = row.match(/^(`{3,}|~{3,})/)?.[1];
    if (fence || row.startsWith('$$')) {
      flush();
      hint(fence ? '代码块' : '公式');
      if (!fence && row.length > 2 && row.endsWith('$$')) continue;
      // 只有找到对应结束标记才跳过中间内容，未闭合时保留后文。
      const end = fence ? new RegExp(`^${fence[0]}{${fence.length},}$`) : /\$\$$/;
      for (let j = i + 1; j < rows.length; j++) {
        if (end.test(rows[j])) { i = j; break; }
      }
    } else if (tableStart(row, rows[i + 1])) {
      flush();
      hint('表格');
      i++;
      while (tableBody(rows[i + 1])) i++;
    } else if (/^(?:-{3,}|\*{3,})$/.test(row)) {
      flush();
      blocks.push({ kind: 'hr', text: row });
    } else {
      append(row, / {2,}$/.test(lines[i]) ? '  ' : '', indent);
    }
  }
  flush();
  const title = titleBlock?.text || fileTitle.trim().replace(/\.(md|markdown)$/i, '') || '未命名';
  return { title, titleBlock, blocks, hintCount };
}

const WIDTH = 900, HEIGHT = 1200;
const LEFT = 104, TEXT_WIDTH = WIDTH - 2 * LEFT;
const TOP = 138, BOTTOM = 1012, FOOTER = 1084;

function context(canvas: HTMLCanvasElement) {
  // 预览和编码都使用同一条读回路径，避免渐变在显卡和软件绘制间切换时出现色差。
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) throw new Error('暂时无法绘制卡片');
  return ctx;
}

// 换行会去掉行首、行尾空格。按保留下来的文字裁剪区间，跨行的删除线分开画。
function sliceCardText(source: CardText, start: number, text: string, first = 0): CardText {
  const part: CardText = { text };
  const ranges = source.strikes;
  if (!ranges) return part;
  for (let i = first; i < ranges.length; i++) {
    const [from, to] = ranges[i];
    if (from >= start + text.length) break;
    if (to > start && text) (part.strikes ??= []).push([Math.max(0, from - start), Math.min(text.length, to - start)]);
  }
  return part;
}

function wrapCardTextResult(ctx: CanvasRenderingContext2D, source: CardText, width: number, limit = Infinity) {
  const rows = wrapCanvasLines(ctx, source.text, width, limit);
  let cursor = 0, first = 0;
  const lines = rows.slice(0, limit).map((row, index) => {
    const start = source.text.indexOf(row, cursor);
    cursor = start + row.length;
    while (source.strikes?.[first]?.[1] <= start) first++;
    const cut = index === limit - 1 && rows.length > limit;
    const visible = cut ? ellipsize(ctx, row, width).slice(0, -1) : row;
    const part = sliceCardText(source, start, visible, first);
    if (cut) part.text += '…';
    return part;
  });
  return { lines, truncated: rows.length > limit };
}

function wrapCardText(ctx: CanvasRenderingContext2D, source: CardText, width: number, limit = Infinity) {
  return wrapCardTextResult(ctx, source, width, limit).lines;
}

function layoutBlock(ctx: CanvasRenderingContext2D, family: string, block: Block) {
  const { kind, level, marker } = block;
  const size = level ? [0, 48, 42, 37, 34][level] : kind === 'hint' ? 26 : 32;
  const height = kind === 'hr' ? 24 : Math.round(size * (level ? 1.42 : 1.6));
  const gap = level ? 26 : kind === 'list' ? 8 : 18;
  ctx.font = `${level ? 700 : 500} ${size}px ${family}`;
  const indent = marker ? Math.min(250, Math.max(44, ctx.measureText(marker).width + 14))
    : kind === 'quote' ? 28 : kind === 'hint' ? 16 : 0;
  const texts = kind === 'hr' || kind === 'hint' ? [{ text: block.text }]
    : wrapCardText(ctx, block, TEXT_WIDTH - indent);
  return { ...block, texts, font: ctx.font, height, gap, indent };
}

function coverPage(ctx: CanvasRenderingContext2D, family: string, title: CardText, intro?: CardText): { page: Page; titleTruncated: boolean } {
  const lines: Line[] = [];
  const add = (source: CardText, kind: Kind, top: number, size: number, limit: number) => {
    ctx.font = `${kind === 'heading' ? 700 : 500} ${size}px ${family}`;
    const height = Math.round(size * 1.42);
    const { lines: rows, truncated } = wrapCardTextResult(ctx, source, TEXT_WIDTH, limit);
    rows.forEach((row, i) => {
      lines.push({ kind, ...row, x: LEFT, y: top + i * height + size, font: ctx.font, height });
    });
    return { end: top + rows.length * height, truncated };
  };
  const titleResult = add(title, 'heading', 246, 68, 5);
  if (intro) add(intro, 'paragraph', titleResult.end + 36, 32, 3);
  return { page: { kind: 'cover', lines }, titleTruncated: titleResult.truncated };
}

/** 所有换行、基线和日期只算一次，导出期间翻页也不会改变这批图。 */
export function buildMultiCardPlan(options: MultiCardOptions): MultiCardPlan {
  const { title, titleBlock, blocks, hintCount } = parseMultiCardMarkdown(options.markdown, options.title);
  const skin = migrateSkinId(options.skin);
  const family = CARD_PALETTES[skin].font;
  const ctx = context(document.createElement('canvas'));
  const pages: Page[] = [];
  let coverTitleTruncated = false;
  if (options.includeCover) {
    const cover = coverPage(ctx, family, titleBlock ?? { text: title }, blocks.find(b => b.kind === 'paragraph'));
    pages.push(cover.page);
    coverTitleTruncated = cover.titleTruncated;
  }
  const body = blocks.filter(b => !options.includeCover || b !== titleBlock).map(b => layoutBlock(ctx, family, b));
  let lines: Line[] = [];
  let top = TOP;
  const finish = () => {
    if (lines.length) pages.push({ kind: 'body', lines });
    lines = [];
    top = TOP;
  };
  for (let i = 0; i < body.length; i++) {
    const b = body[i];
    if (options.mode === 'hr' && b.kind === 'hr' && b.text.startsWith('-')) { finish(); continue; }
    if (options.mode === 'heading' && b.level === 2) finish();
    if (b.kind === 'hr' && (!lines.length || top + b.gap + b.height > BOTTOM || !body[i + 1])) continue;
    if (b.level && lines.length) {
      // 连续小标题一起检查，给紧随其后的正文预留至多两行。
      let required = b.gap + b.height * b.texts.length;
      for (let j = i + 1; j < body.length && required <= BOTTOM - TOP; j++) {
        const next = body[j];
        if (options.mode === 'heading' && next.level === 2) break;
        required += next.gap + next.height * (next.level ? next.texts.length : Math.min(2, next.texts.length));
        if (!next.level) break;
      }
      if (top + required > BOTTOM) finish();
    }
    if (lines.length) top += b.gap;
    for (const [n, text] of b.texts.entries()) {
      if (top + b.height > BOTTOM) finish();
      lines.push({ kind: b.kind, level: b.level, marker: n === 0 ? b.marker : undefined, ...text,
        x: LEFT + b.indent, y: top + Math.round(b.height * .74), font: b.font, height: b.height });
      top += b.height;
    }
  }
  finish();
  if (!pages.length) {
    const fallback = coverPage(ctx, family, { text: title });
    pages.push({ kind: 'body', lines: fallback.page.lines });
  }
  return { title, pages, hintCount, skin, author: options.author?.trim() || 'Blue Editor', date: new Date().toLocaleDateString('zh-CN'), coverTitleTruncated };
}

function pageNumber(number: number, total: number) {
  return String(number).padStart(Math.max(2, String(total).length), '0');
}

function safeTitle(title: string): string {
  const clean = title.replace(/[\\/:*?"<>|\u0000-\u001f\u007f]/g, '').trim();
  const base = Array.from(clean).slice(0, 60).join('').replace(/[. ]+$/, '') || '未命名';
  const safe = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])\./i.test(base) ? `_${base}` : base;
  return safe;
}

export function multiCardFolderName(title: string, number: number): string {
  return `${safeTitle(title)}-图文卡片${number > 1 ? `-${number}` : ''}`;
}

/** 页索引从零开始，文件名和页脚从 01 开始。 */
export function buildMultiCardFileName(title: string, index: number, total: number): string {
  return `${safeTitle(title)}-${pageNumber(index + 1, total)}.png`;
}

export function renderMultiCardPage(canvas: HTMLCanvasElement, plan: MultiCardPlan, pageIndex: number, skin: string = plan.skin): void {
  const page = plan.pages[pageIndex];
  if (!page) throw new RangeError('找不到这一页');
  canvas.width = WIDTH;
  canvas.height = HEIGHT;
  const ctx = context(canvas);
  const id = migrateSkinId(skin);
  const pal = CARD_PALETTES[id];
  ctx.fillStyle = pal.bg;
  ctx.fillRect(0, 0, WIDTH, HEIGHT);
  if (pal.paperDots) {
    ctx.fillStyle = 'rgba(130,114,86,0.14)';
    for (let x = 8; x < WIDTH; x += 28) for (let y = 8; y < HEIGHT; y += 28) ctx.fillRect(x, y, 2, 2);
  }
  const pad = 44, w = WIDTH - 2 * pad, h = HEIGHT - 2 * pad;
  ctx.beginPath();
  ctx.roundRect(pad, pad, w, h, pal.radius);
  ctx.save();
  ctx.shadowColor = pal.shadow;
  ctx.shadowBlur = 32;
  ctx.shadowOffsetY = 12;
  ctx.fillStyle = pal.cardBg;
  if (pal.cardGradient) {
    const gradient = ctx.createLinearGradient(pad, pad, pad + w, pad + h);
    gradient.addColorStop(0, pal.cardGradient[0]);
    gradient.addColorStop(1, pal.cardGradient[1]);
    ctx.fillStyle = gradient;
  }
  ctx.fill();
  ctx.restore();
  ctx.strokeStyle = pal.border;
  ctx.lineWidth = pal.borderWidth;
  ctx.stroke();
  ctx.save();
  ctx.clip();
  const scale = w / 360;
  ctx.translate(pad, pad + h - 300 * scale);
  ctx.scale(scale, scale);
  drawQuoteMotif(ctx, id, 300 - (pad + h - FOOTER) / scale);
  ctx.restore();

  const cover = page.kind === 'cover';
  ctx.fillStyle = pal.accent;
  ctx.fillRect(LEFT, cover ? 194 : 100, cover ? 90 : 58, 6);
  for (const line of page.lines) {
    const { x, y, text, kind, marker, height } = line;
    ctx.font = line.font;
    ctx.fillStyle = pal.accent;
    if (kind === 'hr') {
      ctx.fillRect(LEFT, y - 6, 96, 3);
      continue;
    }
    if (marker) ctx.fillText(marker, LEFT, y, x - LEFT - 12);
    if (kind === 'quote') ctx.fillRect(LEFT, y - height * .74, 5, height);
    if (kind === 'hint') {
      ctx.fillStyle = pal.border;
      ctx.fillRect(LEFT, y - height * .76, TEXT_WIDTH, height);
    }
    ctx.fillStyle = kind === 'quote' || (cover && kind === 'paragraph') ? pal.muted : pal.text;
    ctx.fillText(text, x, y, WIDTH - LEFT - x);
    for (const [from, to] of line.strikes ?? []) {
      const left = ctx.measureText(text.slice(0, from)).width;
      const right = ctx.measureText(text.slice(0, to)).width;
      ctx.fillRect(x + left, y - Math.round(height * .22), right - left, Math.max(2, Math.round(height / 20)));
    }
  }
  const total = plan.pages.length;
  ctx.font = `500 24px ${pal.font}`;
  ctx.fillStyle = pal.muted;
  ctx.textAlign = 'right';
  ctx.fillText(cover ? plan.date : `${pageNumber(pageIndex + 1, total)} / ${pageNumber(total, total)}`, WIDTH - LEFT, FOOTER, 240);
  ctx.textAlign = 'left';
  ctx.font = `600 26px ${pal.font}`;
  const available = TEXT_WIDTH - 260;
  ctx.fillText(ctx.measureText(plan.author).width > available ? ellipsize(ctx, plan.author, available) : plan.author, LEFT, FOOTER);
}

export async function renderMultiCardPngBytes(plan: MultiCardPlan, pageIndex: number, skin: string = plan.skin): Promise<Uint8Array<ArrayBuffer>> {
  const canvas = document.createElement('canvas');
  try {
    renderMultiCardPage(canvas, plan, pageIndex, skin);
    const blob = await new Promise<Blob>((resolve, reject) => canvas.toBlob(
      value => value ? resolve(value) : reject(new Error('图片生成失败')), 'image/png'));
    return new Uint8Array(await blob.arrayBuffer());
  } finally {
    canvas.width = canvas.height = 0;
  }
}
