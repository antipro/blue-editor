// 整篇文档导出长图（PNG）的前端排版服务：六套内置皮肤、静态化正文、代码高亮、Mermaid、KaTeX 与图片资源

import { markdownToCleanHtml } from './markdown';
import { collectStrictKatexCss } from './publish';
import { embedArticleDiagramSvgs } from './mermaidExport';
import { builtinDiagramTheme } from './mermaidTheme';
import { prepareArticleImages } from './articleImageAssets';
import { detachImageSources } from './exportImageAssets';
import type { LocalAssetSnapshot } from '../ui/imageUpload';
import { migrateSkinId, type SkinId } from '../styles/skins';
// @ts-ignore Vite ?raw 导入把样式表作为字符串内联
import baseCss from './articleImage.css?raw';

export type ArticleImageMode = 'desktop' | 'mobile';
export const ARTICLE_IMAGE_WIDTHS: Record<ArticleImageMode, 800 | 375> = {
  desktop: 800,
  mobile: 375,
};

export interface ArticleImageSnapshot {
  tabId: string;
  title: string;
  filePath: string | null;
  markdown: string;
  softLineBreaks: boolean;
  skin: string;
  /** 当次导出冻结的本地副本候选表；只在用户选择“使用上传前的本地图片”时带上 */
  localAssets?: LocalAssetSnapshot;
}

export interface ArticleImageHighlighter {
  highlight(language: string, value: string): { children?: unknown[] };
  registered(language: string): boolean;
}

export interface ArticleImageBuildResult {
  width: 800 | 375;
  body: string;
  css: string;
  warnings: string[];
  /** 实际复用了几张上传前的本地副本 */
  reusedLocalCount: number;
  /** 最终有几张图片以占位文字代替 */
  failedImageCount: number;
}

const MAX_MARKDOWN_BYTES = 2_000_000;
const MAX_RENDER_BYTES = 24 * 1024 * 1024;
const MAX_HIGHLIGHT_CHARS = 40_000;
const CONTENT_WIDTHS: Record<ArticleImageMode, number> = { desktop: 720, mobile: 335 };

// ---------- 六套内置皮肤配色（只取程序内置安全色值，不读取用户自定义 CSS） ----------

const SANS = '"Inter", -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "HarmonyOS Sans SC", "Microsoft YaHei", "Noto Sans CJK SC", sans-serif';
const EDITORIAL = '"Helvetica Neue", "Inter", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif';
const KAI = '"LXGW WenKai", "Kaiti SC", "STKaiti", "KaiTi", "Source Han Serif SC", "Noto Serif CJK SC", "Songti SC", Georgia, serif';
const BOOK = 'Georgia, "Source Han Serif SC", "Noto Serif CJK SC", "Songti SC", "STZhongsong", "PingFang SC", "Microsoft YaHei", serif';
const MONO = '"JetBrains Mono", "Cascadia Mono", "SF Mono", Consolas, Menlo, "Courier New", monospace';

interface SkinSeed {
  dark: boolean;
  bg: string;
  panel: string;
  card: string;
  codeBg: string;
  border: string;
  border2: string;
  text: string;
  heading: string;
  muted: string;
  accent: string;
  callout: { note: string; tip: string; warning: string; important: string; caution: string };
  hl: { comment: string; keyword: string; string: string; title: string; number: string; type: string; attr: string; punct: string };
  fontBody: string;
  fontHeading: string;
}

const SKIN_SEEDS: Record<SkinId, SkinSeed> = {
  porcelain: {
    dark: false,
    bg: '#FCFEFF', panel: '#E1EEF2', card: '#FFFFFF', codeBg: '#EDF4F8',
    border: '#C9DBE3', border2: '#9EB9CA',
    text: '#20354A', heading: '#102D4C', muted: '#526880', accent: '#1954BC',
    callout: { note: '#215BB4', tip: '#07695E', warning: '#895011', important: '#6842A2', caution: '#AC3046' },
    hl: {
      comment: '#586E80', keyword: '#703DA9', string: '#006857', title: '#154FB1',
      number: '#9F3B57', type: '#8B5017', attr: '#005F80', punct: '#455D74',
    },
    fontBody: SANS, fontHeading: SANS,
  },
  paper: {
    dark: false,
    bg: '#FFF4DB', panel: '#EDDBBA', card: '#FFFAEC', codeBg: '#F5E7CA',
    border: '#D8C3A1', border2: '#B59975',
    text: '#443126', heading: '#722D21', muted: '#715741', accent: '#9F3021',
    callout: { note: '#445B78', tip: '#48602A', warning: '#824607', important: '#913029', caution: '#C1272D' },
    hl: {
      comment: '#766044', keyword: '#992F22', string: '#435D27', title: '#365172',
      number: '#874608', type: '#763764', attr: '#2B5E54', punct: '#634C35',
    },
    fontBody: KAI, fontHeading: KAI,
  },
  editorial: {
    dark: false,
    bg: '#F5F6EC', panel: '#D8E2D6', card: '#FAFCF5', codeBg: '#E6ECDF',
    border: '#C0CEBD', border2: '#8EA38F',
    text: '#242F29', heading: '#103F30', muted: '#4F6256', accent: '#005B40',
    callout: { note: '#275870', tip: '#076044', warning: '#854311', important: '#87334D', caution: '#B42318' },
    hl: {
      comment: '#566855', keyword: '#00563D', string: '#814029', title: '#284E7B',
      number: '#8A2842', type: '#505F12', attr: '#633E73', punct: '#45584B',
    },
    fontBody: EDITORIAL, fontHeading: EDITORIAL,
  },
  midnight: {
    dark: true,
    bg: '#182740', panel: '#0D172C', card: '#203150', codeBg: '#101C32',
    border: '#304562', border2: '#4D6687',
    text: '#D6E3F8', heading: '#E7F5FF', muted: '#93ABCF', accent: '#7DCFFF',
    callout: { note: '#82BCFF', tip: '#73DDCB', warning: '#F3C581', important: '#C6A8FF', caution: '#FF7B72' },
    hl: {
      comment: '#849BC0', keyword: '#C3A6FF', string: '#78DFC3', title: '#82B4FF',
      number: '#FFB47D', type: '#80DDF3', attr: '#F5A6C7', punct: '#A4B9DC',
    },
    fontBody: SANS, fontHeading: SANS,
  },
  obsidian: {
    dark: true,
    bg: '#1C1E1B', panel: '#10110F', card: '#262823', codeBg: '#131512',
    border: '#373B33', border2: '#53594C',
    text: '#E0E3D9', heading: '#F4F6ED', muted: '#9EA593', accent: '#B7D77D',
    callout: { note: '#95C5CF', tip: '#B2D384', warning: '#E9C170', important: '#E8A599', caution: '#FF5C5C' },
    hl: {
      comment: '#8B9482', keyword: '#EFA17D', string: '#B7D77D', title: '#E9CE87',
      number: '#DDA4BD', type: '#85C4AC', attr: '#AAC6D2', punct: '#AFB5A7',
    },
    fontBody: SANS, fontHeading: SANS,
  },
  dusk: {
    dark: true,
    bg: '#201C18', panel: '#161311', card: '#2A241F', codeBg: '#181512',
    border: '#3B332B', border2: '#564A3E',
    text: '#E5DCD0', heading: '#F5EEE4', muted: '#9D8F7F', accent: '#D4A36A',
    callout: { note: '#A2BFB9', tip: '#A8C296', warning: '#E8C37C', important: '#DFAB80', caution: '#F26B5B' },
    hl: {
      comment: '#A29583', keyword: '#E3AD72', string: '#B6C99B', title: '#E8CE95',
      number: '#D99870', type: '#A3C4B7', attr: '#C9B997', punct: '#B5A998',
    },
    fontBody: BOOK, fontHeading: BOOK,
  },
};

function hexToRgb(hex: string): [number, number, number] {
  const value = hex.replace('#', '');
  const full = value.length === 3 ? value.split('').map((ch) => ch + ch).join('') : value;
  return [0, 2, 4].map((start) => parseInt(full.slice(start, start + 2), 16)) as [number, number, number];
}

function rgbToHex(rgb: number[]): string {
  return '#' + rgb.map((channel) => Math.max(0, Math.min(255, Math.round(channel))).toString(16).padStart(2, '0')).join('').toUpperCase();
}

function mix(a: string, b: string, weight: number): string {
  const from = hexToRgb(a);
  const to = hexToRgb(b);
  return rgbToHex(from.map((channel, index) => channel * (1 - weight) + to[index] * weight));
}

function luminance(hex: string): number {
  const [r, g, b] = hexToRgb(hex).map((channel) => channel / 255).map((channel) =>
    channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrastRatio(a: string, b: string): number {
  const x = luminance(a);
  const y = luminance(b);
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}

function readableInk(bg: string): string {
  return contrastRatio(bg, '#FFFFFF') >= contrastRatio(bg, '#101820') ? '#FFFFFF' : '#101820';
}

function ensureContrast(color: string, against: string, ratio: number): string {
  if (contrastRatio(color, against) >= ratio) return color;
  const target = readableInk(against);
  for (let i = 1; i <= 20; i++) {
    const candidate = mix(color, target, i / 20);
    if (contrastRatio(candidate, against) >= ratio) return candidate;
  }
  return target;
}

interface ArticlePalette {
  [name: string]: string;
}

function buildPalette(seed: SkinSeed): ArticlePalette {
  const { dark, bg, panel, card, codeBg, border, border2, accent } = seed;
  const text = ensureContrast(seed.text, bg, 7);
  const heading = ensureContrast(seed.heading, bg, 7);
  const muted = ensureContrast(seed.muted, bg, 4.5);
  const safeAccent = ensureContrast(accent, bg, 4.5);
  const codeText = ensureContrast(seed.text, codeBg, 7);
  const quoteBg = mix(bg, safeAccent, dark ? 0.14 : 0.06);
  const quoteBorder = ensureContrast(mix(accent, dark ? bg : seed.text, 0.12), quoteBg, 3);
  const quoteText = ensureContrast(mix(text, accent, 0.12), quoteBg, 7);
  const tableHeadBg = dark ? mix(card, accent, 0.08) : mix(codeBg, accent, 0.03);
  const tableZebra = mix(bg, text, dark ? 0.04 : 0.025);
  const tableBorder = mix(border, border2, 0.5);
  const cardBg = dark ? mix(card, bg, 0.28) : card;
  const cardDivider = mix(border, border2, 0.55);
  const placeholderBg = mix(bg, panel, dark ? 0.32 : 0.3);
  const detailsBg = mix(bg, panel, dark ? 0.28 : 0.22);
  const calloutTone = (tone: string) => {
    const bgTone = mix(bg, tone, dark ? 0.14 : 0.07);
    return ensureContrast(tone, bgTone, 4.5);
  };
  const safeHl = (value: string) => ensureContrast(value, codeBg, 4.5);
  const vars: ArticlePalette = {
    '--ai-bg': bg,
    '--ai-panel': panel,
    '--ai-text': text,
    '--ai-heading': heading,
    '--ai-muted': muted,
    '--ai-accent': safeAccent,
    '--ai-on-accent': readableInk(safeAccent),
    '--ai-border': border,
    '--ai-border-strong': border2,
    '--ai-mark-bg': mix(bg, dark ? accent : '#F2C94C', dark ? 0.32 : 0.48),
    '--ai-quote-bg': quoteBg,
    '--ai-quote-border': quoteBorder,
    '--ai-quote-text': quoteText,
    '--ai-code-bg': codeBg,
    '--ai-code-border': mix(codeBg, border, 0.65),
    '--ai-code-text': codeText,
    '--ai-inline-code-bg': codeBg,
    '--ai-inline-code-text': ensureContrast(accent, codeBg, 4.5),
    '--ai-table-border': tableBorder,
    '--ai-table-head-bg': tableHeadBg,
    '--ai-table-zebra': tableZebra,
    '--ai-card-bg': cardBg,
    '--ai-card-border': border,
    '--ai-card-divider': cardDivider,
    '--ai-card-label': ensureContrast(muted, cardBg, 4.5),
    '--ai-placeholder-bg': placeholderBg,
    '--ai-placeholder-border': border2,
    '--ai-placeholder-text': ensureContrast(muted, placeholderBg, 4.5),
    '--ai-details-bg': detailsBg,
    '--ai-check-bg': dark ? mix(card, bg, 0.2) : card,
    '--ai-check-border': ensureContrast(border2, bg, 3),
    '--ai-hl-comment': safeHl(seed.hl.comment),
    '--ai-hl-keyword': safeHl(seed.hl.keyword),
    '--ai-hl-string': safeHl(seed.hl.string),
    '--ai-hl-title': safeHl(seed.hl.title),
    '--ai-hl-number': safeHl(seed.hl.number),
    '--ai-hl-type': safeHl(seed.hl.type),
    '--ai-hl-attr': safeHl(seed.hl.attr),
    '--ai-hl-punct': safeHl(seed.hl.punct),
    '--ai-font-body': seed.fontBody,
    '--ai-font-heading': seed.fontHeading,
    '--ai-font-mono': MONO,
  };
  for (const kind of ['note', 'tip', 'warning', 'important', 'caution'] as const) {
    const tone = calloutTone(seed.callout[kind]);
    vars[`--ai-callout-${kind}`] = tone;
    vars[`--ai-callout-${kind}-bg`] = mix(bg, tone, dark ? 0.14 : 0.07);
    vars[`--ai-callout-${kind}-border`] = mix(bg, tone, dark ? 0.34 : 0.22);
  }
  return vars;
}

function skinVariables(skin: SkinId, mode: ArticleImageMode): string {
  const palette = buildPalette(SKIN_SEEDS[skin]);
  const layout = mode === 'mobile'
    ? { x: '20px', y: '24px', size: '15.5px', lh: '1.8', h1: '25px', h2: '20px', h3: '17.5px', h4: '16px' }
    : { x: '40px', y: '44px', size: '16px', lh: '1.82', h1: '30px', h2: '23px', h3: '19px', h4: '17px' };
  const entries: Array<[string, string]> = [
    ['--ai-pad-x', layout.x],
    ['--ai-pad-y', layout.y],
    ['--ai-content-width', `${CONTENT_WIDTHS[mode]}px`],
    ['--ai-font-size', layout.size],
    ['--ai-line-height', layout.lh],
    ['--ai-h1', layout.h1],
    ['--ai-h2', layout.h2],
    ['--ai-h3', layout.h3],
    ['--ai-h4', layout.h4],
    ...Object.entries(palette),
  ];
  return `:root {\n${entries.map(([name, value]) => `  ${name}: ${value};`).join('\n')}\n}`;
}

/** 与 Rust 端 validate_css 一致的严格校验，外加禁止一切非 data: 的 url() 引用 */
function isSafeArticleCss(css: string): boolean {
  if (/<\/style/i.test(css)) return false;
  const compact = css.replace(/\/\*[\s\S]*?\*\//g, '').toLowerCase().replace(/\s+/g, '');
  for (const pattern of ['@import', 'url(http', 'url(//', "url('http", 'url("http', "url('//", 'url("//']) {
    if (compact.includes(pattern)) return false;
  }
  for (const match of css.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/url\(\s*(?:"([^"]*)"|'([^']*)'|([^)]*))\s*\)/gi)) {
    const value = (match[1] ?? match[2] ?? match[3] ?? '').trim();
    if (!/^data:/i.test(value)) return false;
  }
  return true;
}

// ---------- 正文静态化处理 ----------

function abortError(): Error {
  const error = new Error('导出已取消');
  error.name = 'AbortError';
  return error;
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw abortError();
}

function neutralizeLinks(content: DocumentFragment): void {
  const doc = content.ownerDocument ?? document;
  for (const anchor of Array.from(content.querySelectorAll('a'))) {
    const span = doc.createElement('span');
    span.className = 'blue-article-link';
    while (anchor.firstChild) span.appendChild(anchor.firstChild);
    anchor.replaceWith(span);
  }
}

function expandDetails(content: DocumentFragment): void {
  const doc = content.ownerDocument ?? document;
  for (const details of Array.from(content.querySelectorAll('details'))) {
    details.setAttribute('open', '');
    const summary = Array.from(details.children).find((child) => child.tagName === 'SUMMARY');
    if (!summary) {
      const fallback = doc.createElement('summary');
      fallback.textContent = '详情';
      details.prepend(fallback);
    }
  }
}

function renderStaticTaskBoxes(content: DocumentFragment): void {
  const doc = content.ownerDocument ?? document;
  for (const li of Array.from(content.querySelectorAll('ul[data-type="taskList"] li[data-type="taskItem"]'))) {
    if (Array.from(li.children).some((child) => child.classList.contains('blue-task-box'))) continue;
    const checked = li.getAttribute('data-checked') === 'true';
    const box = doc.createElement('span');
    box.className = checked ? 'blue-task-box is-checked' : 'blue-task-box';
    box.setAttribute('aria-hidden', 'true');
    li.classList.add('blue-task-item');
    if (checked) li.classList.add('is-checked');
    li.insertBefore(box, li.firstChild);
  }
}

function textWidthEm(text: string): number {
  let units = 0;
  for (const ch of text) {
    if (/[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe4f\uff00-\uff60\uffe0-\uffe6]/.test(ch)) units += 1;
    else units += 0.56;
  }
  return units;
}

function unbreakableTokens(text: string): string[] {
  return text.match(/[\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe4f\uff00-\uffe6]|[^\s\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe4f\uff00-\uffe6]+/g) ?? [];
}

function hasMergedCells(table: HTMLTableElement): boolean {
  for (const cell of Array.from(table.querySelectorAll('th, td'))) {
    for (const attr of ['colspan', 'rowspan']) {
      if (!cell.hasAttribute(attr)) continue;
      const value = (cell.getAttribute(attr) || '').trim();
      if (value && value !== '1') return true;
    }
  }
  return false;
}

// 卡片标签只能放纯文本；表头里有图片、公式、图表等富内容时保留原表格，交给表格缩放处理。
const COMPLEX_HEADER_SELECTOR = 'img, svg, canvas, video, audio, iframe, object, embed, math, .katex, [data-latex], pre, code, table, blockquote, ul, ol, hr, figure';

function hasComplexHeader(headerCells: HTMLTableCellElement[]): boolean {
  return headerCells.some((cell) => Boolean(cell.querySelector(COMPLEX_HEADER_SELECTOR)));
}

interface CardTablePlan {
  header: HTMLTableCellElement[];
  rows: HTMLTableRowElement[];
}

function planCardTable(table: HTMLTableElement, contentWidth: number): CardTablePlan | null {
  const rows = Array.from(table.rows || []);
  if (rows.length < 2) return null;
  if (hasMergedCells(table)) return null;
  const headerCells = Array.from(rows[0].cells || []);
  if (!headerCells.length) return null;
  if (!headerCells.every((cell) => cell.tagName === 'TH')) return null;
  if (hasComplexHeader(headerCells)) return null;
  for (const row of rows.slice(1)) {
    if (!row.cells || row.cells.length !== headerCells.length) return null;
  }
  const cols = headerCells.length;
  if (cols < 2) return null;
  const bodyRows = rows.slice(1);
  if (cols >= 4) return { header: headerCells, rows: bodyRows };

  // 列数不足 4 时，判断内容是否明显拥挤
  const fontPx = 13.5;
  const availableEm = contentWidth / fontPx;
  let totalTextEm = 0;
  let minWidthPx = 0;
  for (let col = 0; col < cols; col++) {
    let maxTextEm = 0;
    let maxTokenEm = 0;
    for (const row of rows) {
      const text = (row.cells[col]?.textContent || '').replace(/\s+/g, ' ').trim();
      maxTextEm = Math.max(maxTextEm, textWidthEm(text));
      for (const token of unbreakableTokens(text)) maxTokenEm = Math.max(maxTokenEm, textWidthEm(token));
    }
    totalTextEm += Math.min(maxTextEm, 9);
    minWidthPx += (Math.min(maxTokenEm, availableEm) + 1.8) * fontPx;
  }
  if (minWidthPx > contentWidth) return { header: headerCells, rows: bodyRows };
  if (cols >= 3 && totalTextEm > availableEm * 0.92) return { header: headerCells, rows: bodyRows };
  return null;
}

function buildTableCards(table: HTMLTableElement, plan: CardTablePlan): HTMLElement {
  const doc = table.ownerDocument;
  const wrap = doc.createElement('div');
  wrap.className = 'blue-table-cards';
  const labels = plan.header.map((cell) => (cell.textContent || '').replace(/\s+/g, ' ').trim());
  for (const row of plan.rows) {
    const card = doc.createElement('div');
    card.className = 'blue-table-card';
    Array.from(row.cells).forEach((cell, index) => {
      const line = doc.createElement('div');
      line.className = 'blue-table-card-row';
      const label = doc.createElement('span');
      label.className = 'blue-table-card-label';
      label.textContent = labels[index] || '';
      const value = doc.createElement('div');
      value.className = 'blue-table-card-value';
      while (cell.firstChild) value.appendChild(cell.firstChild);
      line.appendChild(label);
      line.appendChild(value);
      card.appendChild(line);
    });
    wrap.appendChild(card);
  }
  return wrap;
}

function transformTables(content: DocumentFragment, mode: ArticleImageMode, contentWidth: number): void {
  const doc = content.ownerDocument ?? document;
  for (const table of Array.from(content.querySelectorAll('table'))) {
    if (!content.contains(table)) continue;
    const oldWrap = table.closest('.table-scroll');
    const container: Element = oldWrap && oldWrap.contains(table) ? oldWrap : table;
    if (mode === 'mobile') {
      const plan = planCardTable(table as HTMLTableElement, contentWidth);
      if (plan) {
        container.replaceWith(buildTableCards(table as HTMLTableElement, plan));
        continue;
      }
    }
    const wrap = doc.createElement('div');
    wrap.className = 'blue-article-table-wrap';
    table.removeAttribute('width');
    table.removeAttribute('border');
    table.removeAttribute('cellpadding');
    table.removeAttribute('cellspacing');
    container.replaceWith(wrap);
    wrap.appendChild(table);
  }
}

// ---------- 代码高亮（只生成纯文本与白名单 hljs-* span） ----------

function languageOf(code: Element): string {
  for (const name of Array.from(code.classList)) {
    if (name.startsWith('language-')) return name.slice(9).toLowerCase();
  }
  return '';
}

function buildHighlightFragment(doc: Document, nodes: unknown, expected: string): DocumentFragment | null {
  if (!Array.isArray(nodes)) return null;
  const fragment = doc.createDocumentFragment();
  let text = '';
  let elements = 0;
  const maxElements = Math.max(64, expected.length * 2 + 32);
  const append = (parent: Node, list: unknown, depth: number): boolean => {
    if (!Array.isArray(list) || depth > 24) return false;
    for (const item of list) {
      if (!item || typeof item !== 'object') return false;
      const node = item as { type?: unknown; value?: unknown; tagName?: unknown; properties?: unknown; children?: unknown };
      if (node.type === 'text') {
        if (typeof node.value !== 'string') return false;
        text += node.value;
        parent.appendChild(doc.createTextNode(node.value));
      } else if (node.type === 'element') {
        if (node.tagName !== 'span') return false;
        if (++elements > maxElements) return false;
        const span = doc.createElement('span');
        const props = node.properties && typeof node.properties === 'object'
          ? node.properties as Record<string, unknown> : {};
        const raw = props.className ?? props.class;
        const names = Array.isArray(raw) ? raw : typeof raw === 'string' ? raw.split(/\s+/) : [];
        const safe = names.filter((value): value is string => typeof value === 'string' && /^hljs-[a-z0-9_-]+$/i.test(value));
        if (safe.length) span.className = safe.join(' ');
        parent.appendChild(span);
        if (!append(span, node.children ?? [], depth + 1)) return false;
        if (!span.className && !span.childNodes.length) span.remove();
      } else {
        return false;
      }
    }
    return true;
  };
  try {
    if (!append(fragment, nodes, 0)) return null;
  } catch {
    return null;
  }
  return text === expected ? fragment : null;
}

function highlightCodeBlocks(root: DocumentFragment, highlighter: ArticleImageHighlighter | null): void {
  if (!highlighter) return;
  const doc = root.ownerDocument ?? document;
  for (const code of Array.from(root.querySelectorAll('pre > code'))) {
    const language = languageOf(code);
    if (!language || language === 'mermaid') continue;
    const source = code.textContent ?? '';
    if (!source || source.length > MAX_HIGHLIGHT_CHARS) continue;
    let registered = false;
    try { registered = highlighter.registered(language); } catch { registered = false; }
    if (!registered) continue;
    let tree: { children?: unknown[] } | null = null;
    try { tree = highlighter.highlight(language, source); } catch { tree = null; }
    if (!tree) continue;
    const fragment = buildHighlightFragment(doc, tree.children, source);
    if (!fragment) continue;
    code.textContent = '';
    code.appendChild(fragment);
    code.classList.add('hljs');
  }
}

// ---------- 数学公式降级 ----------

function degradeMath(content: DocumentFragment): void {
  const doc = content.ownerDocument ?? document;
  for (const el of Array.from(content.querySelectorAll('[data-latex]'))) {
    const latex = el.getAttribute('data-latex') || '';
    const block = el.getAttribute('data-type') === 'math-block';
    const fallback = doc.createElement(block ? 'div' : 'span');
    fallback.className = block ? 'blue-math-block-fallback' : 'blue-math-fallback';
    fallback.textContent = latex;
    el.replaceWith(fallback);
  }
}

function hasRenderableContent(content: DocumentFragment): boolean {
  for (const node of Array.from(content.childNodes)) {
    if (node.nodeType === 3) {
      if (node.nodeValue?.trim()) return true;
    } else if (node.nodeType === 1) {
      const el = node as Element;
      if (el.matches('img, svg, pre, table, hr, figure, .blue-table-cards, .blue-table-card, .blue-img-placeholder, .katex')) return true;
      if (el.textContent?.trim()) return true;
      if (el.querySelector('img, svg, pre, table, hr, figure, .blue-table-cards, .blue-table-card, .blue-img-placeholder, .katex')) return true;
    }
  }
  return false;
}

// ---------- 对外接口 ----------

export async function buildArticleImage(
  snapshot: ArticleImageSnapshot,
  mode: ArticleImageMode,
  highlighter: ArticleImageHighlighter | null,
  signal?: AbortSignal,
): Promise<ArticleImageBuildResult> {
  throwIfAborted(signal);
  const modeKey: ArticleImageMode = mode === 'mobile' ? 'mobile' : 'desktop';
  const width = ARTICLE_IMAGE_WIDTHS[modeKey];
  const contentWidth = CONTENT_WIDTHS[modeKey];
  const markdown = typeof snapshot?.markdown === 'string' ? snapshot.markdown : '';
  if (!markdown.trim()) throw new Error('正文还是空的');
  if (new TextEncoder().encode(markdown).length >= MAX_MARKDOWN_BYTES) {
    throw new Error('正文内容太长，请精简后再导出');
  }

  const skin = migrateSkinId(snapshot.skin);
  const softLineBreaks = snapshot.softLineBreaks ?? true;
  const html = markdownToCleanHtml(markdown, { renderMath: true, softLineBreaks: !!softLineBreaks, upgradeTasks: true });
  throwIfAborted(signal);

  const tpl = document.createElement('template');
  tpl.innerHTML = html;
  const content = tpl.content;

  detachImageSources(content);
  neutralizeLinks(content);
  expandDetails(content);
  renderStaticTaskBoxes(content);
  transformTables(content, modeKey, contentWidth);

  if (!hasRenderableContent(content)) throw new Error('正文还是空的');

  const warnings: string[] = [];

  // Mermaid 图表、图片资源与数学公式样式共用可取消信号
  const controller = new AbortController();
  const onExternalAbort = () => controller.abort();
  if (signal) signal.addEventListener('abort', onExternalAbort, { once: true });
  try {
    let diagramFailed = 0;
    let assetWarnings: string[] = [];
    let reusedLocalCount = 0;
    let failedImageCount = 0;
    try {
      if (signal?.aborted) throw abortError();
      const [diagramResult, assetResult] = await Promise.all([
        embedArticleDiagramSvgs(content, {
          theme: builtinDiagramTheme(skin),
          maxWidth: contentWidth,
          now: Date.now(),
          signal: controller.signal,
        }),
        prepareArticleImages(content, {
          docPath: snapshot.filePath ?? null,
          contentWidth,
          signal: controller.signal,
          localAssets: snapshot.localAssets,
        }),
      ]);
      diagramFailed = diagramResult.failed;
      assetWarnings = assetResult.warnings;
      reusedLocalCount = assetResult.reusedLocalCount;
      failedImageCount = assetResult.failedCount;
    } catch (error) {
      controller.abort();
      if (signal?.aborted) throw abortError();
      throw error;
    }
    throwIfAborted(signal);

    if (diagramFailed > 0) warnings.push(`有 ${diagramFailed} 张图表未生成，已保留源码`);
    warnings.push(...assetWarnings);
    if (reusedLocalCount > 0) warnings.push(`已复用 ${reusedLocalCount} 张上传前的本地副本`);
    if (failedImageCount > 0) warnings.push(`共有 ${failedImageCount} 张图片未能嵌入，已保留占位`);

    highlightCodeBlocks(content, highlighter);

    let katexCss = '';
    if (content.querySelector('.katex, [data-latex]')) {
      try {
        const css = await collectStrictKatexCss(controller.signal);
        if (!css || !isSafeArticleCss(css)) throw new Error('数学公式样式未通过安全校验');
        katexCss = css;
      } catch {
        if (signal?.aborted) throw abortError();
        warnings.push('数学公式字体加载失败，已显示公式原文');
        degradeMath(content);
      }
    }

    const css = [skinVariables(skin, modeKey), baseCss, katexCss].filter(Boolean).join('\n');
    if (!isSafeArticleCss(css)) throw new Error('导出样式未通过安全校验');
    const body = tpl.innerHTML;
    const encoder = new TextEncoder();
    if (encoder.encode(body).length + encoder.encode(css).length > MAX_RENDER_BYTES) {
      throw new Error('正文与样式合计超过 24 MB 上限，请精简后再导出');
    }
    return { width, body, css, warnings, reusedLocalCount, failedImageCount };
  } finally {
    signal?.removeEventListener('abort', onExternalAbort);
  }
}
