// 高保真 Markdown ↔ TipTap/ProseMirror 双向转换层（毫秒级解析与序列化）

import MarkdownIt from 'markdown-it';
import htmlBlocks from 'markdown-it/lib/common/html_blocks.mjs';
import { normalizeReference } from 'markdown-it/lib/common/utils.mjs';
import katex from 'katex';
import type { JSONContent } from '@tiptap/core';
import { isAllowedImage as isSafeImage, isValidBase64ImageDataUrl, sanitizeSafeHtml, withImageValidationScope } from './htmlSanitizer';
import { fileUrlToLocalPath } from '../ui/paths';
import { pairAlignBlocks } from '../utils/htmlAlign';
import { highlightCodeBlocks } from './codeHighlighter';

// Markdown 图片保留文件 URL，只有显示时才按本地路径读取。原始 HTML 仍用原来的白名单。
export function isAllowedImage(src: string): boolean {
  if (!/^file:\/\//i.test(src)) return isSafeImage(src);
  if (src.trim() !== src || /[\x00-\x1f\x7f-\x9f]/.test(src)) return false;
  const path = fileUrlToLocalPath(src);
  // 文件名须有扩展名，避免把无后缀的系统文件当图片。按解码后的名字判断，允许未知图片格式。
  const name = path.slice(Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\')) + 1);
  return name.lastIndexOf('.') > 0 && !name.endsWith('.') && !/[\x00-\x1f\x7f-\x9f]/.test(path);
}

const mdHtmlParser = new MarkdownIt({
  html: true,
  linkify: false,
  breaks: false,
});

// 普通引用块首段若是源码里显式转义的 `\[!KIND]`，给该引用块加临时属性，
// 后续 DOM 后处理据此保留为普通引用块，不误升级为提示框。
mdHtmlParser.core.ruler.before('text_join', 'literal_callout_marker', (state) => {
  const tokens = state.tokens;
  for (let i = 0; i < tokens.length - 2; i++) {
    if (tokens[i].type !== 'blockquote_open') continue;
    if (tokens[i + 1].type !== 'paragraph_open' || tokens[i + 2].type !== 'inline') continue;
    const first = tokens[i + 2].children?.[0];
    // markdown-it v14 在 text_join 之前把源码里的 `\[` 转义与 `&#91;` 等实体都解析成 text_special（content 为 `[`）。
    if (first?.type === 'text_special' && first.content === '[') {
      tokens[i].attrSet('data-literal-callout', '1');
    }
  }
});

const imageExt = /\.(?:png|jpe?g|gif|webp|svg|bmp|ico|avif)$/i;
const documentExt = /\.(?:md|markdown|mdown|txt)$/i;

// 只还原空格和中文等字符的编码，保留原有百分号转义和域名规范化结果。
const normalizeLink = mdHtmlParser.normalizeLink;
mdHtmlParser.normalizeLink = url => {
  // 已确认合法的标准 data:image base64 地址原样返回，跳过对十几万字符执行 mdurl.encode。
  // 危险协议与非法 data: 地址不会命中这里，仍按原规则严格校验拦截。
  if (isValidBase64ImageDataUrl(url)) return url;
  // 无空格的 Windows 路径也能被原生规则读到，先统一目录分隔符，避免编码成 %5C。
  if (url.includes('\\') && !/^[\\/]{2}/.test(url) && (!url.includes(':') || /^[a-z]:[\\/]/i.test(url))) {
    const path = url.split(/[?#]/, 1)[0];
    if (imageExt.test(path) || documentExt.test(path)) url = url.replace(/\\/g, '/');
  }
  const normalized = normalizeLink(url);
  if (url === normalized || (!url.startsWith('//') && !url.includes(' '))) return normalized;
  const encoded = url.replace(/ |[^\x00-\x9f\ud800-\udfff]/gu, ch => encodeURIComponent(ch));
  return encoded === normalized ? url : normalized;
};

// markdown-it 默认拒绝整个 file: 协议；文档内 file:// 本地链接和路径解析统一交给
// handleOpenLink 与 resolveLocalPath，图片还会继续经过 isAllowedImage 校验。
const defaultValidateLink = mdHtmlParser.validateLink;
mdHtmlParser.validateLink = url => {
  const raw = String(url).trim();
  if (/^file:\/\//i.test(raw)) {
    return !/[\x00-\x1f\x7f-\x9f]/.test(raw) && raw.replace(/\s+/g, '').length > 7;
  }
  return defaultValidateLink(url);
};

interface EpubFootnoteDef {
  label: string;
  body: string;
  references: RenderEnv['references'];
}

/** 仅在单次 EPUB 片段解析中存在的状态，不设为全局标志，避免影响编辑器、发布与打印渲染 */
interface EpubRenderState {
  footnoteDefs: Map<string, EpubFootnoteDef>;
  rejectedRefs: Set<string>;
  inFootnoteBody: boolean;
  references?: Record<string, { href: string; title: string }>;
}

function createEpubRenderState(): EpubRenderState {
  return { footnoteDefs: new Map(), rejectedRefs: new Set(), inFootnoteBody: false };
}

interface RenderEnv {
  rawHtmlBlocks: string[];
  mathToNodes: boolean;
  softBreakMode: 'preserve' | 'break' | 'join' | 'legacy';
  epub?: boolean;
  epubState?: EpubRenderState;
  references?: Record<string, { href: string; title: string }>;
}

const inlineBr = /^<br\s*\/?>$/i;
const inlineLf = '&#10;';
// 空行和标题中的物理 LF 有块级含义。只在行内实体位置认换行，跳过代码、转义和链接地址。
mdHtmlParser.inline.ruler.before('entity', 'inline_lf', (state, silent) => {
  if (!state.src.startsWith(inlineLf, state.pos) || state.pos + inlineLf.length > state.posMax) return false;
  if (!silent) state.push('softbreak', 'br', 0).markup = inlineLf;
  state.pos += inlineLf.length;
  return true;
});
// 只保护实际读到的空格实体。代码、字面实体和其他段落里的普通空格沿用原来的解析方式。
const inlineSpace = '&#32;';
mdHtmlParser.inline.ruler.before('entity', 'inline_spaces', (state, silent) => {
  if (state.env.softBreakMode !== 'preserve' || !state.src.startsWith(inlineSpace, state.pos)) return false;
  let count = 0;
  while (state.pos + inlineSpace.length <= state.posMax && state.src.startsWith(inlineSpace, state.pos)) {
    count++;
    state.pos += inlineSpace.length;
  }
  if (!silent && count) state.push('inline_spaces', 'span', 0).content = ' '.repeat(count);
  return count > 0;
});
mdHtmlParser.renderer.rules.inline_spaces = (tokens, i) => {
  const spaces = tokens[i].content;
  // 标记后的分隔空格要和标记留在同一个文本节点里。
  const prev = tokens[i - 1];
  if (prev?.type === 'text' && (/^\s*\[(?:[ xX]|!\w+)\]$/.test(prev.content) ||
      (spaces.length === 1 && tokens[i + 1]?.type === 'text'))) return spaces;
  return `<span style="white-space: pre">${spaces}</span>`;
};
mdHtmlParser.renderer.rules.softbreak = (tokens, idx, _options, env: RenderEnv) => {
  if (env.softBreakMode === 'legacy') return '\n';
  const prev = tokens[idx - 1];
  if (tokens[idx].markup !== inlineLf && prev?.type === 'html_inline' && inlineBr.test(prev.content.trim())) return '';
  if (env.softBreakMode === 'preserve') return '<br data-blue-soft="1">';
  // break 模式用临时标记区分软换行与硬换行，供徽章横排判定；最终输出前会统一清除。
  return env.softBreakMode === 'break' ? '<br data-blue-soft-break="1">' : ' ';
};

function escapeAttr(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

/** UTF-8 安全的 base64 编码，保证换行、引号、尖括号在 HTML 属性里 100% 无损 */
export function encodeRawHtml(raw: string): string {
  const bytes = new TextEncoder().encode(raw);
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

export function decodeRawHtmlB64(value: string): string {
  try {
    const bin = atob(value);
    const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
    return new TextDecoder().decode(bytes);
  } catch {
    return '';
  }
}

function rawBlockMarker(raw: string): string {
  return `<div data-type="raw-html-block" data-raw-b64="${encodeRawHtml(raw)}"></div>`;
}

// 文件头只从文档第一行开始。带引号的键可以包含中文和冒号，裸键只接受常用的 ASCII 标识符。
const metadataKey = /^(?:[A-Za-z_][A-Za-z0-9_.-]*|"(?:[^"\\]|\\.)+"|'(?:[^']|'')+')[ \t]*:(?:[ \t]+|$)/;
const blockScalar = /^[|>](?:[1-9][+-]?|[+-][1-9]?)?(?:[ \t]+#.*)?$/;
function hasInlineFormatting(value: string): boolean {
  if (!/[~*_\[]/.test(value)) return false;
  return mdHtmlParser.parseInline(value, {})[0].children?.some(token =>
    ['s_open', 'strong_open', 'em_open', 'link_open', 'image'].includes(token.type)) ?? false;
}

mdHtmlParser.block.ruler.before('hr', 'frontmatter', (state, start, end, silent) => {
  if (start !== 0 || state.level !== 0 || state.bMarks[0] !== 0 || state.src.slice(0, state.eMarks[0]).trimEnd() !== '---') return false;
  let field: 'none' | 'empty' | 'single' | 'block' = 'none';
  let afterBlank = false;
  for (let line = 1; line < end; line++) {
    const value = state.src.slice(state.bMarks[line], state.eMarks[line]).trimEnd();
    if (!value) {
      if (field === 'none') return false;
      afterBlank = true;
      continue;
    }
    const listItem = /^-(?:\s|$)/.test(value.trimStart());
    const continuation = state.tShift[line] > 0 || listItem;
    const isEnd = value === '---' || value === '...';
    const isComment = value.trimStart().startsWith('#');
    const isNextKey = !continuation && metadataKey.test(value);
    // 普通字段隔空行后，允许接新的合法 YAML 键、注释、闭合符或缩进续行；列表仍只能跟在空键后。
    if (afterBlank && field !== 'block' && !isEnd && !isComment && !isNextKey &&
        (!continuation || (listItem && field !== 'empty'))) return false;
    afterBlank = false;
    if (isEnd) {
      if (field === 'none') return false;
      if (silent) return true;
      const token = state.push('frontmatter', '', 0);
      token.content = state.src.slice(0, state.eMarks[line]);
      state.line = line + 1;
      token.map = [start, state.line];
      return true;
    }
    if (field !== 'none' && continuation) {
      field = 'block';
      continue;
    }
    if (value.trimStart().startsWith('#')) continue;
    const key = metadataKey.exec(value);
    if (!key) return false;
    const scalar = value.slice(key[0].length);
    if (!/^(?:"(?:[^"\\]|\\.)*"|'(?:[^']|'')*')(?:\s+#.*)?$/.test(scalar) && hasInlineFormatting(scalar)) return false;
    field = !scalar || scalar.startsWith('#') ? 'empty' : blockScalar.test(scalar) ? 'block' : 'single';
  }
  return false;
});
mdHtmlParser.renderer.rules.frontmatter = (tokens, i) => rawBlockMarker(tokens[i].content);

// 两条分隔线紧夹着一行提示时，单独解析正文，避免末尾的 --- 把它变成 Setext 标题。
mdHtmlParser.block.ruler.before('lheading', 'separated_note', (state, start, end, silent) => {
  if (start !== 1 || start + 1 >= end || state.level || state.tokens[0]?.type !== 'hr' ||
      state.src.slice(0, state.eMarks[0]).trimEnd() !== '---' ||
      state.src.slice(state.bMarks[start + 1], state.eMarks[start + 1]).trimEnd() !== '---') return false;
  const line = state.src.slice(state.bMarks[start], state.eMarks[start]);
  if (!/[:：]/.test(line) && !hasInlineFormatting(line)) return false;
  if (!silent) state.md.block.tokenize(state, start, start + 1);
  return true;
});

// 块级 HTML 走 raw 块；行内 HTML 除 <br> 外一律安全转义，避免吞字与 XSS
mdHtmlParser.renderer.rules.html_block = (tokens, idx, _options, env) => {
  const raw = tokens[idx].content || '';
  if (!raw.trim()) return '';
  const list = (env as RenderEnv | undefined)?.rawHtmlBlocks;
  if (list) list.push(raw);
  return rawBlockMarker(raw);
};

mdHtmlParser.renderer.rules.html_inline = (tokens, idx, _options, env) => {
  const raw = tokens[idx].content || '';
  if (inlineBr.test(raw.trim())) return '<br>';
  if ((env as RenderEnv | undefined)?.epub) {
    const sanitized = epubSanitizedInlineTag(raw.trim(), tokens, idx);
    if (sanitized !== null) return sanitized;
  }
  return mdHtmlParser.utils.escapeHtml(raw);
};

const epubInlineTagRe = /^<(\/?)([a-z][a-z0-9]*)((?:"[^"]*"|'[^']*'|[^>"'])*)\/?>$/i;

// EPUB 只接管与图片相关的行内原始标签，属性经同一白名单消毒；其余行内 HTML 仍按字面文本转义。
// 原始 <a> 仅在包裹图片时才接管，用于解包外层链接并去掉其中的签名地址。
function epubSanitizedInlineTag(trimmed: string, tokens: Array<{ type: string; content?: string }>, idx: number): string | null {
  const match = epubInlineTagRe.exec(trimmed);
  if (!match) return null;
  const closing = match[1] === '/';
  const tag = match[2].toLowerCase();
  if (tag !== 'img' && tag !== 'source' && tag !== 'picture' && tag !== 'a') return null;
  if (tag === 'a' && !epubAnchorWrapsImage(tokens, idx)) return null;
  if (closing) return `</${tag}>`;
  if (tag === 'img' || tag === 'source') return sanitizeSafeHtml(trimmed);
  const tpl = document.createElement('template');
  tpl.innerHTML = sanitizeSafeHtml(`${trimmed}</${tag}>`);
  const el = tpl.content.querySelector(tag);
  if (!el) return '';
  let out = `<${tag}`;
  for (const attr of [...el.attributes]) out += ` ${attr.name}="${escapeAttr(attr.value)}"`;
  return `${out}>`;
}

function epubAnchorWrapsImage(tokens: Array<{ type: string; content?: string }>, idx: number): boolean {
  const current = epubInlineTagRe.exec((tokens[idx].content || '').trim());
  if (!current) return false;
  const forward = current[1] !== '/';
  const step = forward ? 1 : -1;
  let depth = 0;
  for (let j = idx + step; j >= 0 && j < tokens.length; j += step) {
    const token = tokens[j];
    if (token.type === 'image') return true;
    if (token.type !== 'html_inline') continue;
    const match = epubInlineTagRe.exec((token.content || '').trim());
    if (!match) continue;
    const tag = match[2].toLowerCase();
    const closing = match[1] === '/';
    if (tag === 'a') {
      if (closing === forward) {
        if (depth === 0) return false;
        depth--;
      } else {
        depth++;
      }
    } else if (forward && !closing && (tag === 'img' || tag === 'picture' || tag === 'source')) {
      return true;
    } else if (!forward && (tag === 'img' || tag === 'picture' || tag === 'source')) {
      return true;
    }
  }
  return false;
}

// 金额后的标点或叙述文字不属于公式。保留纯数字、带小数、阶乘和运算符的表达式。
function startsWithPrice(latex: string, next: string): boolean {
  const amount = /^\d+(?:,\d{3})*(?:\.\d+)?/.exec(latex);
  if (!amount) return false;
  const rest = latex.slice(amount[0].length);
  // 币种缩写或英文括号说明（如 (incl. tax)）后接中文或标点常出现在价格叙述中；单凭英文字母不能判为价格，如 $2 xy$。
  if (/^\s*(?:[A-Za-z]{3}\s*)?(?:[\p{Script=Han}，。！？、；：（）【】《》「」“”‘’…～]|\(\s*\p{Script=Han})/u.test(rest)) return true;
  if (/^\s*\([^()\r\n]*[A-Za-z]{2,}[^()\r\n]*\)\s*(?:[,;:.!?，。；：、]|\p{Script=Han})/u.test(rest)) return true;
  // 区分价格后面的叙述和公式里的阶乘（如 共有$5!$种排列）、比例、数列等写法。
  const punctuation = /^\s*[,;:.!?]\s*/.exec(rest);
  if (!punctuation) return false;
  const innerFollowing = rest.slice(punctuation[0].length);
  if (innerFollowing) return /^[\p{L}\\({]/u.test(innerFollowing);
  if (punctuation[0].trim() === '!') return false;
  return /^[\p{L}\\({]/u.test(next);
}

// 由分词器识别公式。代码、HTML 块和链接目标由各自的规则直接读取。
mdHtmlParser.inline.ruler.before('escape', 'math_inline', (state, silent) => {
  const { src, pos, posMax } = state;
  if (!state.env.mathToNodes || (src[pos] !== '$' && !src.startsWith('\\(', pos))) return false;
  const close = src[pos] === '$' ? '$' : '\\)';
  const start = pos + close.length;
  if (close === '$' && /\s/.test(src[start])) return false;
  let end = start;
  for (; end < posMax && !src.startsWith(close, end); end++) {
    if (src[end] === '\n' || (close === '\\)' && src.startsWith('\\(', end))) return false;
    if (src[end] === '\\' && end + 1 < posMax && /[\\$`[\]]/.test(src[end + 1])) {
      end++;
      continue;
    }
    // 试读链接文字时，解析范围还包括后面的地址和标题。
    if (end + 1 < posMax && src.startsWith('](', end)) return false;
    if (src[end] === '`' || src[end] === '[' || src[end] === '<') {
      // 试读完整的代码或链接，保留公式中的普通方括号和不等式。
      state.pos = end;
      state.md.inline.skipToken(state);
      const next = state.pos;
      state.pos = pos;
      let markerEnd = end + 1;
      if (src[end] === '`') {
        while (markerEnd < posMax && src[markerEnd] === '`') markerEnd++;
      }
      if (next > markerEnd && (src[end] !== '<' || /[:@]/.test(src.slice(end, next)))) return false;
      end = markerEnd - 1;
    }
  }
  if (end + close.length > posMax || end === start) return false;
  const latex = src.slice(start, end);
  if (close === '$') {
    // $10-$20 的第二个 $ 不能闭合公式，也不能抢走后面真正的公式起点。
    const next = end + 1 < posMax ? src[end + 1] : '';
    if (/\s/.test(src[end - 1]) || /[0-9]/.test(next) || startsWithPrice(latex, next)) return false;
  } else if (!latex.trim()) return false;
  state.pos = end + close.length;
  if (!silent) {
    const token = state.push('math_inline', 'span', 0);
    token.content = src.slice(pos, state.pos);
    token.markup = close;
  }
  return true;
});
mdHtmlParser.renderer.rules.math_inline = (tokens, i) => {
  const { markup, content } = tokens[i];
  const delim = markup === '$' ? '' : ' data-delim="paren"';
  return `<span data-type="math-inline"${delim} data-latex="${escapeAttr(content.slice(markup.length, -markup.length))}"></span>`;
};

const blockTag = new RegExp(`^</?(?:${htmlBlocks.join('|')}|pre|script|style|textarea)(?:\\s|/?>|$)`, 'i');

function bracketBoundary(line: string): boolean {
  return line.startsWith('\\[') || blockTag.test(line) ||
    /^(?:`{3,}|~{3,}|@@BLUE_HTML_BLOCK_|<!--|<\?|<!DOCTYPE\b|<!\[CDATA\[)/i.test(line);
}

mdHtmlParser.block.ruler.before('fence', 'math_block', (state, start, end, silent) => {
  const from = state.bMarks[start] + state.tShift[start];
  if (!state.env.mathToNodes || state.sCount[start] - state.blkIndent >= 4) return false;
  const bracket = state.src.startsWith('\\[', from);
  if (!bracket && !state.src.startsWith('$$', from)) return false;
  const close = bracket ? '\\]' : '$$';
  const first = state.src.slice(from, state.eMarks[start]).trimEnd();
  let last = start;
  if (bracket && first !== '\\[' && state.parentType === 'paragraph') return false;
  let latex = bracket ? first.match(/^\\\[((?:(?!\\[\[\]]).)+)\\\]$/)?.[1] : first.match(/^\$\$([^$]+)\$\$$/)?.[1];
  if (first === (bracket ? '\\[' : '$$')) {
    for (last++; last < end; last++) {
      const pos = state.bMarks[last] + state.tShift[last];
      if (pos < state.eMarks[last] && state.sCount[last] < state.blkIndent) return false;
      if (state.sCount[last] - state.blkIndent >= 4) continue;
      const line = state.src.slice(pos, state.eMarks[last]).trimEnd();
      if (line === close) break;
      if (bracket && bracketBoundary(line)) return false;
    }
    if (last === end) return false;
    // 引用和列表只调整各行的起点，原始字符串里仍有前缀。
    latex = state.getLines(start + 1, last, state.sCount[start], false);
  }
  if (latex === undefined || (bracket && !latex.trim())) return false;
  if (silent) return true;
  const token = state.push('math_block', 'div', 0);
  token.content = latex.trim();
  token.markup = close;
  state.line = last + 1;
  token.map = [start, state.line];
  return true;
}, { alt: ['paragraph'] });
mdHtmlParser.renderer.rules.math_block = (tokens, i) =>
  `<div data-type="math-block"${tokens[i].markup === '$$' ? '' : ' data-delim="bracket"'} data-latex="${escapeAttr(tokens[i].content)}"></div>`;

// 原生链接、图片规则都没匹配时，才兼容 Typora 未包裹的含空格本地路径。
// 只读当前行内目标，标签和标题的转义、嵌套及代码边界均由 markdown-it 处理。
mdHtmlParser.inline.ruler.after('image', 'local_path', (state, silent) => {
  const { src, pos, posMax, md } = state;
  const image = src[pos] === '!';
  const open = image ? pos + 1 : pos;
  if (src[open] !== '[' || (!image && src[pos - 1] === '!')) return false;
  const labelEnd = md.helpers.parseLinkLabel(state, open, !image);
  if (labelEnd < 0 || labelEnd + 1 >= posMax || src[labelEnd + 1] !== '(') return false;

  const skipSpaces = (i: number) => {
    while (i < posMax && (src[i] === ' ' || src[i] === '\t')) i++;
    return i;
  };
  const start = skipSpaces(labelEnd + 2);
  let end = start, depth = 0, close = -1, title = '';
  for (; end < posMax; end++) {
    const ch = src[end];
    if (ch === '\n' || ch === '<' || ch === '>') return false;
    if (!depth && ch === ')') {
      close = end;
      break;
    }
    if (!depth && (ch === '"' || ch === "'" || ch === '(') && /[ \t]/.test(src[end - 1])) {
      const parsed = md.helpers.parseLinkTitle(src, end, posMax);
      const afterTitle = parsed.ok ? skipSpaces(parsed.pos) : posMax;
      if (afterTitle < posMax && src[afterTitle] === ')') {
        close = afterTitle;
        title = parsed.str;
        break;
      }
      if (ch === '"') return false;
    }
    if (ch === '(' && ++depth > 32) return false;
    if (ch === ')') depth--;
  }
  if (close < 0) return false;
  const dest = src.slice(start, end).trimEnd();
  const path = dest.split(/[?#]/, 1)[0];
  const fileImage = image && /^file:\/\//i.test(dest);
  if (!dest.includes(' ') || (!fileImage && !(image ? imageExt : documentExt).test(path))) return false;
  if (/[\x00-\x1f\x7f-\x9f]/.test(dest) || /^[\\/]{2}/.test(dest)) return false;
  if (path.includes(':') && !/^(?:[a-z]:[\\/]|file:\/\/)/i.test(path)) return false;
  // 兼容 Typora 未包裹的纯本地空格路径。带编码、参数或片段的地址必须完整保存。
  const plainPath = fileImage && /^file:\/\/\/[^/]/i.test(dest) && !/[%?#:\\]/.test(dest.slice(7)) && imageExt.test(path);
  const href = md.normalizeLink(plainPath ? dest.slice(7) : dest);
  if (!md.validateLink(href)) return false;
  if (!silent) {
    if (image) {
      const token = state.push('image', 'img', 0);
      token.attrs = [['src', href], ['alt', '']];
      if (title) token.attrSet('title', title);
      token.content = src.slice(open + 1, labelEnd);
      token.children = [];
      md.inline.parse(token.content, md, state.env, token.children);
    } else {
      const token = state.push('link_open', 'a', 1);
      token.attrSet('href', href);
      if (title) token.attrSet('title', title);
      state.pos = open + 1;
      state.posMax = labelEnd;
      md.inline.tokenize(state);
      state.posMax = posMax;
      state.push('link_close', 'a', -1);
    }
  }
  state.pos = close + 1;
  return true;
});

// 图片描述保留转义后的符号和公式原文。
const renderImage = mdHtmlParser.renderer.rules.image!;
mdHtmlParser.renderer.rules.image = (tokens, i, options, env, renderer) => {
  if ((env as RenderEnv | undefined)?.epub) {
    // EPUB 不保留作者原 alt 与 title，地址只交给资源阶段内部处理，最终统一换成中性说明
    const rawSrc = tokens[i].attrGet('src') ?? '';
    const target = /^[a-z]:%5c/i.test(rawSrc) ? rawSrc.replace(/%5c/gi, '/') : rawSrc;
    if (!target || !isAllowedImage(target)) return '<img data-epub-missing="1">';
    return `<img src="${escapeAttr(target)}">`;
  }
  for (const child of tokens[i].children ?? []) {
    if (child.type === 'text_special' || child.type === 'math_inline' || child.type === 'inline_spaces') child.type = 'text';
  }
  // markdown-it 会把 Windows 盘符后的反斜线编码为 %5C。
  const src = tokens[i].attrGet('src') ?? '';
  const path = /^[a-z]:%5c/i.test(src) ? src.replace(/%5c/gi, '/') : src;
  if (!isAllowedImage(path)) {
    const alt = tokens[i].content;
    const text = /^file:\/\//i.test(src) ? imageMarkdown({ attrs: { src, alt, title: tokens[i].attrGet('title') } }) : alt;
    return mdHtmlParser.utils.escapeHtml(text);
  }
  if (path !== src) tokens[i].attrSet('src', path);
  return renderImage(tokens, i, options, env, renderer);
};

// ---------- EPUB 专用解析规则（仅在 env.epub 为 true 的单次调用中生效） ----------

const epubFootnoteLabel = /^[\p{L}\p{N}_-]{1,64}$/u;

// 顶层脚注定义 `[^标签]: 正文` 与四空格续行；第一次定义生效，重复定义交回原生段落渲染
mdHtmlParser.block.ruler.before('reference', 'epub_footnote_def', (state, startLine, endLine, silent) => {
  const env = state.env as RenderEnv;
  if (!env?.epub || !env.epubState) return false;
  if (state.level !== 0) return false;
  if (state.sCount[startLine] - state.blkIndent >= 4) return false;
  const start = state.bMarks[startLine] + state.tShift[startLine];
  const firstLine = state.src.slice(start, state.eMarks[startLine]);
  const match = /^\[\^([\p{L}\p{N}_-]{1,64})\]:/u.exec(firstLine);
  if (!match) return false;
  const label = match[1];
  const lines: string[] = [firstLine.slice(match[0].length).replace(/^[ \t]+/, '')];
  let nextLine = startLine + 1;
  let lastLine = startLine + 1;
  let pendingBlanks = 0;
  while (nextLine < endLine) {
    const rawStart = state.bMarks[nextLine];
    const rawLine = state.src.slice(rawStart, state.eMarks[nextLine]);
    if (state.isEmpty(nextLine)) { pendingBlanks++; nextLine++; continue; }
    if (state.sCount[nextLine] - state.blkIndent >= 4) {
      while (pendingBlanks > 0) { lines.push(''); pendingBlanks--; }
      lines.push(rawLine.replace(/^(?: {4}|\t)/, ''));
      nextLine++;
      lastLine = nextLine;
      continue;
    }
    break;
  }
  const body = lines.join('\n').replace(/\s+$/, '');
  if (!body.trim()) return false;
  if (silent) return true;
  if (env.epubState.footnoteDefs.has(label)) {
    // 重复定义保留为普通可见段落，只按行内 Markdown 解析正文并禁用递归脚注
    const token = state.push('epub_footnote_dup', '', 0);
    token.block = true;
    token.meta = { label, body };
    token.map = [startLine, lastLine];
    state.line = lastLine;
    return true;
  }
  // 每个折叠块独享一张表，markdown-it 会继续在原表中补齐后置定义。
  env.epubState.footnoteDefs.set(label, { label, body, references: env.references });
  const token = state.push('epub_footnote_def', '', 0);
  token.block = true;
  token.meta = { label };
  token.map = [startLine, lastLine];
  state.line = lastLine;
  return true;
});

// 被公共 URL 校验拒绝的引用定义按块规则消费掉，避免原定义文本退回输出
mdHtmlParser.block.ruler.before('reference', 'epub_rejected_ref', (state, startLine, _endLine, silent) => {
  const env = state.env as RenderEnv;
  if (!env?.epub || !env.epubState) return false;
  if (state.sCount[startLine] - state.blkIndent >= 4) return false;
  const start = state.bMarks[startLine] + state.tShift[startLine];
  const line = state.src.slice(start, state.eMarks[startLine]);
  const match = /^\[([^\[\]\n]{1,999})\]:[ \t]*(.*)$/.exec(line);
  if (!match) return false;
  const key = normalizeReference(match[1]);
  if (!key) return false;
  const rest = match[2];
  const dest = state.md.helpers.parseLinkDestination(rest, 0, rest.length);
  if (!dest.ok) return false;
  const href = state.md.normalizeLink(dest.str);
  if (state.md.validateLink(href)) return false;
  if (silent) return true;
  env.epubState.rejectedRefs.add(key);
  const token = state.push('epub_rejected_ref', '', 0);
  token.block = true;
  token.meta = { key };
  token.map = [startLine, startLine + 1];
  state.line = startLine + 1;
  return true;
});

// 脚注引用必须在原生 link 规则之前识别，否则 `[^1]` 会被当成普通引用链接
mdHtmlParser.inline.ruler.before('link', 'epub_footnote_ref', (state, silent) => {
  const env = state.env as RenderEnv;
  const epub = env?.epubState;
  if (!env?.epub || !epub || epub.inFootnoteBody) return false;
  const { src, pos, posMax } = state;
  if (src.charCodeAt(pos) !== 0x5B || src.charCodeAt(pos + 1) !== 0x5E) return false;
  const close = src.indexOf(']', pos + 2);
  if (close < 0 || close >= posMax) return false;
  const label = src.slice(pos + 2, close);
  if (!epubFootnoteLabel.test(label)) return false;
  if (!epub.footnoteDefs.has(label)) return false;
  if (!silent) {
    const token = state.push('epub_noteref', 'sup', 0);
    token.meta = { label };
  }
  state.pos = close + 1;
  return true;
});

// 在原生 link 规则之前接管语法完整却被 validateLink 拒绝的行内链接：保留标签内格式，去掉非法地址
mdHtmlParser.inline.ruler.before('link', 'epub_rejected_link', (state, silent) => {
  const env = state.env as RenderEnv;
  if (!env?.epub) return false;
  const src = state.src;
  const startPos = state.pos;
  const max = state.posMax;
  if (src.charCodeAt(startPos) !== 0x5b) return false;
  // 转义后的 `\![...]` 与图片语法保持原样，不在这里改写
  if (startPos > 0 && src.charCodeAt(startPos - 1) === 0x21) return false;
  const labelStart = startPos + 1;
  const labelEnd = state.md.helpers.parseLinkLabel(state, startPos, true);
  if (labelEnd < 0) return false;
  let cursor = labelEnd + 1;
  if (cursor >= max || src.charCodeAt(cursor) !== 0x28) return false;
  cursor++;
  const skipSpace = () => {
    while (cursor < max) {
      const c = src.charCodeAt(cursor);
      if (c === 0x20 || c === 0x09 || c === 0x0a) cursor++;
      else break;
    }
  };
  skipSpace();
  if (cursor >= max) return false;
  const dest = state.md.helpers.parseLinkDestination(src, cursor, max);
  if (!dest.ok) return false;
  const href = state.md.normalizeLink(dest.str);
  if (state.md.validateLink(href)) return false;
  cursor = dest.pos;
  const beforeTitle = cursor;
  skipSpace();
  const titleRes = state.md.helpers.parseLinkTitle(src, cursor, max);
  if (cursor < max && beforeTitle !== cursor && titleRes.ok) {
    cursor = titleRes.pos;
    skipSpace();
  }
  if (cursor >= max || src.charCodeAt(cursor) !== 0x29) return false;
  const end = cursor + 1;
  if (silent) {
    state.pos = end;
    return true;
  }
  // 生成不带 href 的链接容器，保留标签内行内格式；后续清洗会把它转为普通 span
  state.push('link_open', 'a', 1);
  state.pos = labelStart;
  state.posMax = labelEnd;
  const linkState = state as unknown as { linkLevel: number };
  linkState.linkLevel++;
  state.md.inline.tokenize(state);
  linkState.linkLevel--;
  state.push('link_close', 'a', -1);
  state.pos = end;
  state.posMax = max;
  return true;
});

// 在原生 image 规则之前拦截语法完整但被拒绝的图片：非法协议、空目标、被拒引用定义等
mdHtmlParser.inline.ruler.before('image', 'epub_image_guard', (state, silent) => {
  const env = state.env as RenderEnv;
  if (!env?.epub) return false;
  const src = state.src;
  const startPos = state.pos;
  const max = state.posMax;
  if (src.charCodeAt(startPos) !== 0x21 || src.charCodeAt(startPos + 1) !== 0x5B) return false;
  const labelStart = startPos + 2;
  const labelEnd = state.md.helpers.parseLinkLabel(state, startPos + 1, false);
  if (labelEnd < 0) return false;
  let cursor = labelEnd + 1;
  let end = -1;
  let rejected = false;
  const skipSpace = () => {
    while (cursor < max) {
      const c = src.charCodeAt(cursor);
      if (c === 0x20 || c === 0x09 || c === 0x0a) cursor++;
      else break;
    }
  };
  if (cursor < max && src.charCodeAt(cursor) === 0x28) {
    cursor++;
    skipSpace();
    if (cursor >= max) return false;
    const dest = state.md.helpers.parseLinkDestination(src, cursor, max);
    if (dest.ok) {
      const href = state.md.normalizeLink(dest.str);
      const valid = state.md.validateLink(href);
      cursor = dest.pos;
      const beforeTitle = cursor;
      skipSpace();
      const titleRes = state.md.helpers.parseLinkTitle(src, cursor, max);
      if (cursor < max && beforeTitle !== cursor && titleRes.ok) {
        cursor = titleRes.pos;
        skipSpace();
      }
      if (cursor < max && src.charCodeAt(cursor) === 0x29) {
        end = cursor + 1;
        if (!valid || !isAllowedImage(href)) rejected = true;
      }
    } else if (cursor < max && src.charCodeAt(cursor) === 0x29) {
      // 空目标 ![alt]()：原生规则会生成空 src 图片，这里统一改为无地址标记
      end = cursor + 1;
      rejected = true;
    }
  } else {
    let label: string | null = null;
    let after = cursor;
    if (cursor < max && src.charCodeAt(cursor) === 0x5B) {
      const secondEnd = state.md.helpers.parseLinkLabel(state, cursor, false);
      if (secondEnd >= 0) {
        const secondLabel = src.slice(cursor + 1, secondEnd);
        label = secondLabel || src.slice(labelStart, labelEnd);
        after = secondEnd + 1;
      } else {
        label = src.slice(labelStart, labelEnd);
      }
    } else {
      label = src.slice(labelStart, labelEnd);
    }
    if (!label) return false;
    const key = normalizeReference(label);
    if (!key) return false;
    const refs = (env as unknown as { references?: Record<string, { href: string }> }).references;
    if (refs && typeof refs[key] !== 'undefined') return false;
    // 未找到可用定义（包括被拒绝的引用定义）时统一生成无地址标记，不把 alt 退化成明文
    end = after;
    rejected = true;
  }
  if (!rejected || end < 0) return false;
  if (!silent) {
    const token = state.push('epub_image_missing', 'img', 0);
    token.meta = { rejected: true };
  }
  state.pos = end;
  return true;
});

mdHtmlParser.renderer.rules.epub_image_missing = () => '<img data-epub-missing="1">';
mdHtmlParser.renderer.rules.epub_rejected_ref = () => '';
mdHtmlParser.renderer.rules.epub_noteref = (tokens, idx) =>
  `<sup data-epub-noteref="${escapeAttr(tokens[idx].meta.label)}"></sup>`;

function renderEpubFootnoteBody(body: string, env: RenderEnv): string {
  const state = env.epubState;
  if (!state) return '';
  const previousFootnote = state.inFootnoteBody;
  const previousMode = env.softBreakMode;
  state.inFootnoteBody = true;
  // 定义内的续行换行要保留为可见换行
  env.softBreakMode = 'break';
  try {
    return mdHtmlParser.renderInline(body, env as unknown as object);
  } finally {
    state.inFootnoteBody = previousFootnote;
    env.softBreakMode = previousMode;
  }
}

mdHtmlParser.renderer.rules.epub_footnote_def = (tokens, idx, _options, env) => {
  const label = String(tokens[idx].meta?.label ?? '');
  const state = (env as RenderEnv | undefined)?.epubState;
  const def = state?.footnoteDefs.get(label);
  if (!def) return '';
  const bodyHtml = renderEpubFootnoteBody(def.body, env as unknown as RenderEnv);
  return `<div data-epub-footnote-def="${escapeAttr(label)}"><p>[^${mdHtmlParser.utils.escapeHtml(label)}]: ${bodyHtml}</p></div>`;
};

mdHtmlParser.renderer.rules.epub_footnote_dup = (tokens, idx, _options, env) => {
  const label = String(tokens[idx].meta?.label ?? '');
  const body = String(tokens[idx].meta?.body ?? '');
  const bodyHtml = renderEpubFootnoteBody(body, env as unknown as RenderEnv);
  return `<p>[^${mdHtmlParser.utils.escapeHtml(label)}]: ${bodyHtml}</p>`;
};

mdHtmlParser.renderer.rules.split_marker = (tokens, i) => `<!--${tokens[i].content}-->`;

function restoreCodeSlots(text: string, codeSlots: string[]): string {
  return text.replace(/@@BLUE_CODE_(\d+)@@/g, (_m, idx) => codeSlots[Number(idx)] ?? '');
}

function backtickFence(text: string, minLen: number): string {
  let maxRun = 0;
  for (const m of text.matchAll(/`+/g)) {
    if (m[0].length > maxRun) maxRun = m[0].length;
  }
  return '`'.repeat(Math.max(minLen, maxRun + 1));
}

// EPUB 模式按标签深度配对嵌套的 details 或 picture，整块交给后续展开处理
function stashBalancedBlocks(input: string, tagName: string, stash: (raw: string) => string): string {
  const tag = new RegExp(`<${tagName}\\b[^>]*>|<\\/${tagName}\\s*>`, 'gi');
  let out = '';
  let last = 0;
  let depth = 0;
  let blockStart = -1;
  let match: RegExpExecArray | null;
  while ((match = tag.exec(input))) {
    if (!/^<\//.test(match[0])) {
      if (depth === 0) blockStart = match.index;
      depth++;
    } else if (depth > 0) {
      depth--;
      if (depth === 0 && blockStart >= 0) {
        out += input.slice(last, blockStart) + stash(input.slice(blockStart, tag.lastIndex));
        last = tag.lastIndex;
        blockStart = -1;
      }
    }
  }
  out += input.slice(last);
  return out;
}

/**
 * Markdown 公共渲染管线：提取 raw HTML 块，再用带 html:true 的 markdown-it 解析
 * 数学公式是否转成自定义节点由 mathToNodes 控制，纯净预览保持一致的历史行为
 */
function renderMarkdownCore(
  markdown: string,
  mathToNodes: boolean,
  track = false,
  softBreakMode: RenderEnv['softBreakMode'] = 'legacy',
  epubState?: EpubRenderState,
): string {
  let pre = markdown.replace(/\r\n?/g, '\n');
  // 每次替换只扫描一次原串。临时空行归到块首，块后的换行接回原文末行。
  let lines = track ? pre.split('\n').map((_, i) => i) : [];
  function replace(pattern: RegExp, render: (text: string, group?: string) => string, restore = false) {
    if (!track) {
      pre = pre.replace(pattern, render);
      return;
    }
    let cursor = 0, row = 0;
    const next = [0];
    function advance(end: number, copy: boolean) {
      while (cursor < end) {
        if (pre[cursor++] !== '\n') continue;
        row++;
        if (copy) next.push(lines[row]);
      }
    }
    const result = pre.replace(pattern, (text, ...args) => {
      const start = args[args.length - 2];
      advance(start, true);
      const line = lines[row];
      const out = render(text, args[0]);
      advance(start + text.length, false);
      let delta = 0;
      for (const ch of out) if (ch === '\n') next.push(restore ? line + ++delta : line);
      if (!restore && out.endsWith('\n')) next[next.length - 1] = lines[row];
      return out;
    });
    advance(pre.length, true);
    lines = next;
    pre = result;
  }

  // 1. 提取代码，避免把代码里的 details 和空锚点识别为 HTML 块。
  const codeSlots: string[] = [];
  const stashCode = (m: string) => {
    codeSlots.push(m);
    return `@@BLUE_CODE_${codeSlots.length - 1}@@`;
  };

  // 直接使用块解析器在列表、引用和缩进中识别的范围。逐行替换不改变源码行号。
  if (/<(?:details|a)\b/i.test(pre)) {
    const blocks: ReturnType<typeof mdHtmlParser.parse> = [];
    mdHtmlParser.block.parse(pre, mdHtmlParser, { mathToNodes }, blocks);
    const rows = pre.split('\n');
    for (const { type, map } of blocks) {
      if (!map || (type !== 'fence' && type !== 'code_block' && type !== 'frontmatter')) continue;
      for (let row = map[0]; row < map[1]; row++) rows[row] = stashCode(rows[row]);
    }
    pre = rows.join('\n');
  }
  replace(/`+[^`\n]+`+/g, stashCode);

  // 2. 步骤 A：代码保护之后，提取成对块级 <details> 与独立空锚点
  const rawHtmlBlocks: string[] = [];
  const stashRaw = (m: string) => {
    rawHtmlBlocks.push(restoreCodeSlots(m, codeSlots));
    return `\n\n@@BLUE_HTML_BLOCK_${rawHtmlBlocks.length - 1}@@\n\n`;
  };
  if (epubState) pre = stashBalancedBlocks(pre, 'details', stashRaw);
  else replace(/<details\b[^>]*>[\s\S]*?<\/details>/gi, stashRaw);
  // 单独的 <a id="..."></a> 会被 markdown-it 当行内 HTML，这里升级成轻量 raw 块
  replace(/^[ \t]*<a\b[^>]*>\s*<\/a>[ \t]*$/gim, stashRaw);

  // 3. 还原受保护的代码，交给 markdown-it 解析。
  replace(/@@BLUE_CODE_(\d+)@@/g, (_m, idx) => codeSlots[Number(idx)] ?? '', true);
  const env: RenderEnv = {
    rawHtmlBlocks,
    mathToNodes,
    softBreakMode,
    ...(epubState ? { epub: true, epubState, references: { ...epubState.references } } : {}),
  };
  let html: string;
  if (track) {
    const tokens = mdHtmlParser.parse(pre, env);
    // 注释跟在块外面，公式换节点、代码围栏和原始 HTML 都不会吞掉它。
    const marked = tokens.flatMap(token => {
      if (!token.map || token.level || token.hidden || !token.block || token.nesting < 0 || token.type === 'inline') return [token];
      const marker = Object.create(token);
      marker.content = `blue-line:${lines[token.map[0]]}`;
      marker.type = 'split_marker';
      return [marker, token];
    });
    html = mdHtmlParser.renderer.render(marked, mdHtmlParser.options, env);
  } else html = mdHtmlParser.render(pre, env);
  if (epubState && env.references) {
    epubState.references = env.references;
  }

  // 4. 还原 details 和空锚点占位符。
  html = html.replace(/<p>\s*@@BLUE_HTML_BLOCK_(\d+)@@\s*<\/p>/g, (_m, idx) => {
    return rawBlockMarker(rawHtmlBlocks[Number(idx)] || '');
  });
  html = html.replace(/@@BLUE_HTML_BLOCK_(\d+)@@/g, (_m, idx) => {
    return rawBlockMarker(rawHtmlBlocks[Number(idx)] || '');
  });

  return html;
}

// 松散列表的正文包在段落里，前面可能有换行。只认本项开头的标记。
// 编辑器、纯净 HTML 与长图导出共用同一套任务列表识别规则。
export function upgradeTaskLists(root: ParentNode): void {
  const firstContent = (el: Element) => [...el.childNodes].find(node =>
    node.nodeType !== Node.TEXT_NODE || node.nodeValue?.trim()
  );
  root.querySelectorAll('ul').forEach((ul) => {
    const items = [...ul.children].filter(c => c.tagName === 'LI').map(li => {
      const first = firstContent(li);
      const text = first?.nodeName === 'P' ? firstContent(first as Element) : first;
      const separator = text?.nextSibling?.nodeName === 'BR' ? text.nextSibling : null;
      const marker = text?.nodeValue?.match(separator ? /^\s*\[([ xX])\](?:\s+|$)/ : /^\s*\[([ xX])\]\s+/);
      return { li, text, marker, separator };
    });
    if (!items.length || items.some(item => !item.marker)) return;
    ul.setAttribute('data-type', 'taskList');
    items.forEach(({ li, text, marker, separator }) => {
      li.setAttribute('data-type', 'taskItem');
      li.setAttribute('data-checked', String(marker[1].toLowerCase() === 'x'));
      text.nodeValue = text.nodeValue.slice(marker[0].length);
      if (!text.nodeValue && separator) {
        const next = separator.nextSibling;
        if (next?.nodeValue?.startsWith('\n')) next.nodeValue = next.nodeValue.slice(1);
        separator.remove();
      }
    });
  });
}

/**
 * 将 Markdown 转为 TipTap 可直接挂载的语义 HTML
 * 支持：GFM 表格、任务列表、行内/块级数学公式、Callout 提示框、语言代码块、安全 raw HTML 块
 */
export function markdownToEditorHtml(markdown: string): string {
  // 单次文档加载内复用同一图片 src 的校验结果，解析函数返回后（含异常）立即释放大图字符串引用。
  return withImageValidationScope(() => buildEditorHtml(markdown));
}

function buildEditorHtml(markdown: string): string {
  const html = renderMarkdownCore(markdown, true, false, 'preserve');

  // DOM 后处理：识别任务列表与 GitHub/Obsidian 风格 Callout
  const tpl = document.createElement('template');
  tpl.innerHTML = html;

  // 松散列表的正文包在段落里，前面可能有换行。只认本项开头的标记。
  upgradeTaskLists(tpl.content);

  upgradeCallouts(tpl.content, true);
  // 显式 P 在解析结束时仍会被裁掉尾空格。让解析器在保留空白的块中自动生成段落。
  if (markdown.includes(inlineSpace)) {
    tpl.content.querySelectorAll('p').forEach(p => {
      let last = p.lastChild;
      while (last?.lastChild) last = last.lastChild;
      if (last?.parentElement?.style.whiteSpace !== 'pre' || !last.nodeValue?.endsWith(' ')) return;
      const block = document.createElement('div');
      block.style.whiteSpace = 'pre';
      p.querySelectorAll('br').forEach(br => {
        const next = br.nextSibling;
        if (next?.nodeValue?.startsWith('\n')) next.nodeValue = next.nodeValue.slice(1);
      });
      block.append(...p.childNodes);
      p.replaceWith(block);
    });
  }
  return tpl.innerHTML;
}

function upgradeCallouts(root: DocumentFragment, editor: boolean) {
  const labels: Record<string, string> = { note: '说明', tip: '提示', warning: '注意', important: '重点', caution: '警示' };
  // 从内往外移动原节点，标题只吃掉紧挨着它的一个分隔符。
  for (const bq of [...root.querySelectorAll('blockquote')].reverse()) {
    // 源码里显式转义的字面 `\[!KIND]` 是普通引用块，去掉临时属性并跳过，保留原始内容。
    if (bq.hasAttribute('data-literal-callout')) {
      bq.removeAttribute('data-literal-callout');
      continue;
    }
    const p = bq.firstElementChild;
    const first = p?.firstChild;
    const match = first?.nodeValue?.match(/^\[!(NOTE|TIP|WARNING|IMPORTANT|CAUTION)\]/i);
    if (!p || p.tagName !== 'P' || first?.nodeType !== Node.TEXT_NODE || !match) continue;
    const kind = match[1].toLowerCase();
    const rest = first.nodeValue!.slice(match[0].length);
    if (rest) first.nodeValue = rest.replace(/^\s/, '');
    else {
      first.remove();
      if (p.firstChild?.nodeName === 'BR') {
        p.firstChild.remove();
        // 硬换行的渲染结果在 BR 后另含一个排版换行。
        const next = p.firstChild;
        if (next?.nodeValue?.startsWith('\n')) next.nodeValue = next.nodeValue.slice(1);
      }
    }
    if (!p.textContent?.trim() && !p.children.length && bq.children.length > 1) p.remove();
    const box = root.ownerDocument.createElement('div');
    box.dataset.kind = kind;
    if (editor) box.dataset.type = 'callout';
    else {
      box.className = 'callout-box';
      const head = root.ownerDocument.createElement('div');
      head.className = 'callout-head';
      head.textContent = labels[kind];
      box.append(head);
    }
    box.append(...bq.childNodes);
    bq.replaceWith(box);
  }
}

// ---------- ProseMirror JSON → 标准 Markdown ----------

function markdownDestination(value: unknown): string {
  const url = String(value ?? '');
  const escaped = url.replace(/[\\<>]|&(?=(?:#\d+|#x[\da-f]+|[a-z]+);)/gi, '\\$&');
  if (/\s/.test(url)) return `<${escaped}>`;
  // 配对的括号原样保留，解析器无法读完整个地址时才补转义。
  if (/[()]/.test(escaped) && mdHtmlParser.helpers.parseLinkDestination(escaped, 0, escaped.length).pos !== escaped.length) {
    return escaped.replace(/[()]/g, '\\$&');
  }
  return escaped;
}

function markdownTitle(value: unknown): string {
  const title = String(value ?? '');
  if (!title) return '';
  const escaped = title.replace(/[\\"]|&(?=(?:#\d+|#x[\da-f]+|[a-z]+);)/gi, '\\$&');
  return ` "${escaped}"`;
}

function imageMarkdown(n: JSONContent): string {
  const alt = String(n.attrs?.alt ?? '').replace(/[\\[\]]/g, '\\$&');
  return `![${alt}](${markdownDestination(n.attrs?.src)}${markdownTitle(n.attrs?.title)})`;
}

// 同段的两个字面定界符可能隔着加粗或换行。整段判断一次，跳过代码和公式内容。
function inlineSyntax(nodes: JSONContent[]) {
  const pieces = nodes.map(n => {
    // 前文的字面美元符号可能与公式开头配对。
    if (n.type === 'mathInline') return '$ ';
    if (n.type !== 'text' || n.marks?.some(m => m.type === 'code')) return ' ';
    return String(n.text ?? '');
  });
  const context = pieces.join('');
  // 加粗等标记会改变美元符号两侧的空白，判断公式时也要算上它们。
  const mathContext = pieces.map((text, i) => nodes[i].marks?.length ? `*${text}*` : text).join('');
  // 代码和地址中的美元符号只影响字面价格的转义。
  const protectedDollar = nodes.some(n => n.marks?.some(mark =>
    (mark.type === 'code' && String(n.text ?? '').includes('$')) ||
    (mark.type === 'link' && (String(mark.attrs?.href ?? '').includes('$') || String(mark.attrs?.title ?? '').includes('$')))
  ));
  const marks = new Set(nodes.flatMap(n => n.marks?.map(m => m.type) ?? []));
  const underscore = context.search(/(?<![\p{L}\p{N}_])_+(?![_\s])/u);
  return {
    stars: marks.has('bold') || marks.has('italic') || /\*(?=\S)[^*]+(?<!\s)\*/.test(context),
    underscores: underscore >= 0 && /(?<!\s)_(?![\p{L}\p{N}])/u.test(context.slice(underscore + 1)),
    strike: marks.has('strike') || /~~(?=\S).+?(?<!\s)~~/.test(context),
    ticks: marks.has('code') || /`[^`]+`/.test(context),
    math: protectedDollar || /\$(?!\s)[^$\n]+(?<!\s)\$/.test(mathContext),
    brackets: /\](?:\(|\[|:)/.test(context),
  };
}

// 只转义正文，格式标记由调用方在转义后添加。
function escapeBodyText(text: string, lineStart: boolean, syntax: ReturnType<typeof inlineSyntax>): string {
  if (!text) return '';
  text = text.replace(/\\(?=[!-/:-@[-`{-~]|$)/g, '\\\\');
  if (syntax.stars) text = text.replace(/(?<!\s)\*|\*(?!\s)/g, '\\*');
  if (syntax.underscores) text = text.replace(/(?<![\p{L}\p{N}])_|_(?![\p{L}\p{N}])/gu, '\\_');
  if (syntax.strike) text = text.replace(/~(?=~)|(?<=~)~/g, '\\~');
  if (syntax.ticks) text = text.replace(/`/g, '\\`');
  if (syntax.math) text = text.replace(/\$/g, '\\$&');
  if (syntax.brackets) text = text.replace(/[\[\]]/g, '\\$&');
  text = text.replace(/<(?=\/?[a-z][^>]*>|!--)|&(?=(?:#\d+|#x[\da-f]+|[a-z]+);)/gi, '\\$&');
  if (lineStart) {
    text = text.replace(/^( {0,3})(?=#{1,6}(?:\s|$)|>|[-*+](?:\s|$)|(?:-\s*){3,}$|(?:\*\s*){3,}$|(?:_\s*){3,}$|`{3}|~{3}|(?:=+|-+)\s*$)/, '$1\\');
    text = text.replace(/^( {0,3}\d{1,9})([.)])(?=\s|$)/, '$1\\$2');
  }
  return text;
}

function serializeInline(nodes?: JSONContent[], mode: 'paragraph' | 'cell' | 'atx' = 'paragraph', blockStart = true): string {
  if (!nodes || !nodes.length) return '';
  const syntax = inlineSyntax(nodes);
  // 把带格式的边缘空白单独拿出来，确定两侧正文后再决定它是否留在定界符里。
  if (syntax.stars || syntax.strike) {
    nodes = nodes.flatMap(n => {
      if (!n.text || !n.marks?.some(m => ['bold', 'italic', 'strike'].includes(m.type)) ||
          n.marks.some(m => m.type === 'code') || !/^\s|\s$/.test(n.text)) return [n];
      return n.text.split(/(^\s+|\s+$)/).filter(Boolean).map(text => ({ ...n, text }));
    });
  }
  // 相邻文字和公式共用外层标记。链接始终放在最外面，内部格式可独立变化。
  type Wrapper = { open: string; close: string };
  const active: Wrapper[] = [];
  let result = '';
  function common(a: Wrapper[], b: Wrapper[]) {
    let same = 0;
    while (same < a.length && same < b.length && a[same].open === b[same].open && a[same].close === b[same].close) same++;
    return same;
  }
  function updateMarks(next: Wrapper[], closeOnly = false) {
    const same = common(active, next);
    while (active.length > same) result += active.pop()!.close;
    if (closeOnly) return;
    for (const mark of next.slice(same)) {
      if (mark.open === '[' && result.endsWith('!')) result = `${result.slice(0, -1)}\\!`;
      result += mark.open;
      active.push(mark);
    }
  }
  const wrappersFor = (n: JSONContent) => {
    const marks = n.marks ?? [];
    const wrappers: Wrapper[] = [];
    for (const mark of marks) {
      const delimiter = mark.type === 'bold' ? '**' : mark.type === 'italic' ? '*' : mark.type === 'strike' ? '~~' : '';
      if (delimiter) wrappers.unshift({ open: delimiter, close: delimiter });
    }
    const link = marks.find(m => m.type === 'link');
    if (link) {
      const href = markdownDestination(link.attrs?.href);
      wrappers.unshift({ open: '[', close: `](${href}${markdownTitle(link.attrs?.title)})` });
    }
    return wrappers;
  };
  const wrappers = nodes.map(wrappersFor);
  // 从左右各看一次，跳过换行。空白只继承两边都有的格式，链接本身可以包含空白。
  for (const step of [1, -1]) {
    let adjacent: Wrapper[] = [];
    for (let i = step === 1 ? 0 : nodes.length - 1; i >= 0 && i < nodes.length; i += step) {
      if (nodes[i].type === 'hardBreak') continue;
      const current = wrappers[i];
      if (current.length && nodes[i].type === 'text' && !nodes[i].text?.trim()) {
        current.length = Math.max(current[0].open === '[' ? 1 : 0, common(current, adjacent));
      }
      adjacent = current;
    }
  }
  for (let index = 0; index < nodes.length; index++) {
    const n = nodes[index];
    if (n.type === 'hardBreak') {
      // 换行自身可能残留已取消的标记。整串换行只保留左右正文共有的外层格式。
      let end = index + 1;
      while (nodes[end]?.type === 'hardBreak') end++;
      updateMarks(wrappers[end] ?? [], true);
      const inline = mode !== 'paragraph' || !index || end === nodes.length || end > index + 1;
      for (let i = index; i < end; i++) {
        if (nodes[i].attrs?.soft === true) result += inline ? inlineLf : '\n';
        else result += inline ? '<br>' : '  \n';
      }
      index = end - 1;
      continue;
    }
    const marks = n.marks ?? [];
    const next = wrappers[index];
    const same = common(active, next);
    // 标点紧挨着定界符时，用字符实体给另一侧的普通字留出 Markdown 能识别的边界。
    const entity = (ch: string) => `&#${ch.codePointAt(0)};`;
    const afterPunctuation = active[same] && active[same].open !== '[' && /[\p{P}\p{S}]$/u.test(result);
    if (next[same] && next[same].open !== '[' && /^[\p{P}\p{S}]/u.test(n.text ?? '')) {
      result = result.replace(/[\p{L}\p{N}]$/u, entity);
    }
    updateMarks(next);
    if (n.type === 'mathInline') {
      const source = String(n.attrs?.latex ?? '');
      // 合并多行前跳过转义字符与 \verb 片段，去掉每行第一个未转义百分号起的注释。
      const latex = /[\r\n]/.test(source) ? source.split(/\r\n?|\n/).map(line => {
        for (let i = 0; i < line.length; i++) {
          if (line[i] === '\\') {
            const verb = line.slice(i).match(/^\\verb(?:\*([^\s\r\n])|([^A-Za-z*\s\r\n]))/);
            const delim = verb?.[1] ?? verb?.[2];
            if (verb && delim) {
              const close = line.indexOf(delim, i + verb[0].length);
              if (close >= 0) { i = close; continue; }
              break;
            }
            i++;
          } else if (line[i] === '%') return line.slice(0, i);
        }
        return line;
      }).join(' ') : source;
      const paren = `\\(${latex}\\)`;
      const dollar = `$${latex}$`;
      // 用同一套分词规则检查转义和结束符，避免保存后只读回半个公式。
      const intact = (source: string) => {
        // 编辑器里公式后直接键入数字时，改用括号界定，避免保存再开变成普通文字。
        if (source === dollar && /^[0-9]/.test(nodes[index + 1]?.text ?? '')) return false;
        const tokens = mdHtmlParser.parseInline(source, { mathToNodes: true })[0].children;
        return tokens?.length === 1 && tokens[0].type === 'math_inline' && tokens[0].content === source;
      };
      const preferred = n.attrs?.delim === 'paren' ? paren : dollar;
      const alternate = preferred === paren ? dollar : paren;
      // 两种界定符都冲突时保留字面源码，避免其中的链接或 HTML 被当成正文标记。
      result += intact(preferred) ? preferred : intact(alternate) ? alternate : latex.replace(/[\p{P}\p{S}]/gu, entity);
    } else if (n.type === 'image') result += imageMarkdown(n);
    else if (n.type !== 'text') result += serializeInline(n.content, mode);
    else {
      let text = String(n.text ?? '');
      if (marks.some(m => m.type === 'code')) {
        const fence = backtickFence(text, 1);
        const pad = /^`|`$/.test(text) ? ' ' : '';
        text = `${fence}${pad}${text}${pad}${fence}`;
      } else {
        const continuation = nodes[index - 1]?.type === 'hardBreak';
        const lineStart = index === 0 ? mode === 'paragraph' && blockStart && !result : continuation && result.endsWith('\n');
        // 先剥离尾空格，让紧靠实体的反斜杠按行尾规则转义。行首符号也要先转义再补实体。
        const tail = index === nodes.length - 1 || nodes[index + 1]?.type === 'hardBreak' ? text.match(/ +$/)?.[0] : '';
        if (tail) text = text.slice(0, -tail.length);
        text = escapeBodyText(text, lineStart, syntax);
        if (afterPunctuation) text = text.replace(/^[\p{L}\p{N}]/u, entity);
        if (!index || continuation) text = text.replace(/^ +/, spaces => inlineSpace.repeat(spaces.length));
        // 连续空格写成实体后，前一个反斜杠也得转义，否则会把第一个 & 当成字面字符。
        text = text.replace(/(\\?)( {2,})/g, (_, slash, spaces) => slash + slash + inlineSpace.repeat(spaces.length));
        if (tail) text += inlineSpace.repeat(tail.length);
        if (!syntax.brackets && marks.some(m => m.type === 'link')) text = text.replace(/[\[\]]/g, '\\$&');
      }
      result += text;
    }
  }
  updateMarks([]);
  return result;
}

function serializeParagraph(nodes?: JSONContent[], blockStart = true): string {
  // 分隔行和 $$ 可能由相邻的多个节点拼成，等一段写完后再处理。
  // 转义普通方括号时可能拼出块公式的起始符，改用实体保留字面含义。
  const candidate = serializeInline(nodes, 'paragraph', blockStart).replace(/^( {0,3})\\\[(?=(?:.*\\\])?[ \t]*$)/gm, '$1&#91;');
  const body = candidate.replace(/^( {0,3})(?=\$\$|(?=[-:| \t]*\|)(?=[-:| \t]*-)[-:| \t]+$)/gm, '$1\\');
  if (!candidate.includes('\n') || !/^(?:[ \t|:#>+*=_`~$<\[\]-]|\d{1,9}[.)]|$)/m.test(candidate)) return body;
  // 只试读可能改变块结构的段落。单列表格甚至可以用没有竖线的分隔行。
  const tokens = mdHtmlParser.parse(body, { mathToNodes: true });
  if (tokens.length === 3 && tokens[0].type === 'paragraph_open' && tokens[1].content === body) return body;
  return body.replace(/  \n|\n/g, br => br === '\n' ? inlineLf : '<br>');
}

function serializeTableCell(cell: JSONContent): string {
  return (cell.content ?? []).map((child, index, children) => {
    if (child.type === 'image') return imageMarkdown(child);
    const previous = children[index - 1]?.type;
    const separator = previous === 'paragraph' || previous === 'mathBlock' ? '<br>' : '';
    // 表格里只能写一行。块公式也走行内公式的换行、注释和定界符处理。
    const nodes = child.type === 'mathBlock' ? [{ ...child, type: 'mathInline' }]
      : child.type === 'mathInline' ? [child] : child.content;
    return separator + serializeInline(nodes, 'cell');
  }).join('').replace(/\r\n?|\n/g, '<br>').replace(/\|/g, '\\|').trim();
}

function serializeTable(node: JSONContent): string {
  const rows = node.content || [];
  if (!rows.length) return '';
  const matrix: string[][] = rows.map(() => []);
  const dividers: string[] = [];
  let colCount = 1;
  rows.forEach((row, r) => {
    let col = 0;
    for (const cell of row.content ?? []) {
      // 按 HTML 的列跨度上限处理异常输入，行跨度最多到表尾。
      const width = Math.min(1000, Math.max(1, Math.trunc(Number(cell.attrs?.colspan)) || 1));
      const height = Math.min(rows.length - r, Math.max(1, Math.trunc(Number(cell.attrs?.rowspan)) || 1));
      // undefined 表示还没用过，空字符串表示已被合并单元格占用。找够连续的空位再放内容。
      let free = 0;
      while (free < width) free = matrix[r][col++] === undefined ? free + 1 : 0;
      const start = col - width;
      for (let y = r; y < r + height; y++) {
        for (let x = start; x < col; x++) matrix[y][x] = '';
      }
      matrix[r][start] = serializeTableCell(cell);
      const align = cell.attrs?.textAlign;
      if (align === 'center' || align === 'right' || align === 'left') {
        dividers[start] ??= align === 'center' ? ':---:' : align === 'right' ? '---:' : ':---';
      }
      colCount = Math.max(colCount, col);
    }
  });
  const padRow = (row: string[], fallback = '') =>
    `| ${Array.from({ length: colCount }, (_, i) => row[i] ?? fallback).join(' | ')} |`;
  return [padRow(matrix[0]), padRow(dividers, '---'), ...matrix.slice(1).map(row => padRow(row))].join('\n');
}

function serializeBlocks(nodes?: JSONContent[], indent = '', blockLines?: BlockLine[]): string {
  if (!nodes || !nodes.length) return '';
  const parts: string[] = [];

  let line = 0;
  for (const [index, n] of nodes.entries()) {
    const before = parts.length;
    switch (n.type) {
      case 'heading': {
        const lv = Math.min(6, Math.max(1, Number(n.attrs?.level || 1)));
        const breaks = n.content?.filter(child => child.type === 'hardBreak') ?? [];
        if (lv <= 2 && breaks.length && breaks.every(child => child.attrs?.soft === true)) {
          // 表格等语法也会抢先匹配下划线标题，只采用能完整读回同一个标题的写法。
          const body = serializeInline(n.content);
          const setext = `${body}\n${lv === 1 ? '===' : '---'}`;
          const tokens = mdHtmlParser.parse(setext, { mathToNodes: true });
          if (tokens.length === 3 && tokens[0].type === 'heading_open' && tokens[0].tag === `h${lv}` &&
              tokens[1].content === body && body.includes('\n')) {
            parts.push(setext);
            break;
          }
        }
        let body = serializeInline(n.content, 'atx');
        if (breaks.length) body = body.replace(/(\s)(#+)$/, '$1\\$2');
        parts.push(`${'#'.repeat(lv)} ${body}`);
        break;
      }
      case 'paragraph': {
        parts.push(serializeParagraph(n.content));
        break;
      }
      case 'codeBlock': {
        const lang = String(n.attrs?.language ?? '');
        const raw = (n.content || []).map((c) => String(c.text ?? '')).join('');
        const fence = backtickFence(raw, 3);
        const body = raw.endsWith('\n') ? raw.slice(0, -1) : raw;
        parts.push(`${fence}${lang}\n${body}\n${fence}`);
        break;
      }
      case 'mathBlock': {
        const lines = String(n.attrs?.latex ?? '').split(/\r\n?|\n/);
        // 与解析器一致，缩进四列的行不会结束公式。
        const visible = lines.filter(line => !/^ {0,3}(?:\t| {4})/.test(line)).map(line => line.trim());
        const dollarConflict = visible.includes('$$');
        const bracket = (n.attrs?.delim === 'bracket' || dollarConflict) &&
          !visible.some(line => line === '\\]' || bracketBoundary(line));
        const latex = !bracket && dollarConflict
          ? lines.map(line => /^ {0,3}\$\$\s*$/.test(line) ? `    ${line}` : line).join('\n')
          : lines.join('\n');
        parts.push(bracket ? `\\[\n${latex}\n\\]` : `$$\n${latex}\n$$`);
        break;
      }
      case 'horizontalRule': {
        parts.push('---');
        break;
      }
      case 'image': {
        parts.push(imageMarkdown(n));
        break;
      }
      case 'blockquote': {
        const inner = serializeBlocks(n.content, '').split('\n');
        // Markdown 会忽略开头的空段。首个非空行的字面标记要转义，链接 [!KIND](地址) 则要保留。
        const first = inner.findIndex(Boolean);
        if (first >= 0 && /^\[!(?:NOTE|TIP|WARNING|IMPORTANT|CAUTION)\](?!\()/i.test(inner[first])) {
          inner[first] = `\\${inner[first]}`;
        }
        parts.push(inner.map((line) => (line ? `> ${line}` : '>')).join('\n'));
        break;
      }
      case 'callout': {
        const kind = String(n.attrs?.kind || 'note').toUpperCase();
        const inner = serializeBlocks(n.content, '').split('\n');
        // 下划线标题会把紧邻的提示框标签也读成标题正文；分隔线（或形态相同的首行）也要空一行隔开，
        // 否则 `> ---` 紧贴标签会被当成 Setext 下划线标题，提示框和分隔线一起消失。
        // 有序列表作为提示框首块（含首项为空或非 1 起始）同样补空引用行隔开，避免重开时退化成普通段落。
        const first = n.content?.[0];
        const firstType = first?.type;
        if ((firstType === 'heading' && !/^#{1,6} /.test(inner[0])) ||
            firstType === 'horizontalRule' || /^\s*(?:-+|=+)\s*$/.test(inner[0] ?? '') ||
            firstType === 'orderedList') inner.unshift('');
        parts.push([`> [!${kind}]`, ...inner.map((line) => (line ? `> ${line}` : '>'))].join('\n'));
        break;
      }
      case 'bulletList': {
        const items = (n.content || []).map((li) => serializeListItem(li, '- ', indent));
        parts.push(items.join('\n'));
        break;
      }
      case 'orderedList': {
        const start = Number(n.attrs?.start ?? 1);
        const items = (n.content || []).map((li, idx) => serializeListItem(li, `${start + idx}. `, indent));
        parts.push(items.join('\n'));
        break;
      }
      case 'taskList': {
        const items = (n.content || []).map((li) => {
          const mark = li.attrs?.checked ? '- [x] ' : '- [ ] ';
          return serializeListItem(li, mark, indent);
        });
        parts.push(items.join('\n'));
        break;
      }
      case 'table': {
        parts.push(serializeTable(n));
        break;
      }
      case 'rawHtmlBlock': {
        // 原始 HTML 块原样回写，保证打开再保存不丢任何一个字符
        const raw = String(n.attrs?.raw ?? '');
        parts.push(raw.startsWith('---') ? raw : raw.trimEnd());
        break;
      }
      default: {
        if (n.content) parts.push(serializeBlocks(n.content, indent));
      }
    }
    if (blockLines && parts.length > before) {
      const part = parts[before];
      if (part.trim()) blockLines.push({ index, line });
      line += 2 + (part.match(/\n/g)?.length ?? 0);
    }
  }

  return parts.join('\n\n');
}

function serializeListItem(li: JSONContent, prefix: string, indent: string): string {
  const children = li.content || [];
  if (!children.length) return `${indent}${prefix}`;
  // 复选框属于正文，任务项和普通无序项的列表标记都是「- 」。
  const continuation = indent + ' '.repeat(prefix.startsWith('- ') ? 2 : prefix.length);
  const lines: string[] = [];
  children.forEach((child, idx) => {
    // 非 1 起始的列表不能直接打断段落，紧跟段落的 --- 会把它变成标题。
    if (children[idx - 1]?.type === 'paragraph' && (child.type === 'horizontalRule' ||
      (child.type === 'orderedList' && Number(child.attrs?.start ?? 1) !== 1))) lines.push('');
    if (child.type === 'paragraph') {
      if (idx > 0) lines.push('');
      const text = serializeParagraph(child.content, idx !== 0 || li.type !== 'taskItem');
      lines.push((idx === 0 ? indent + prefix : continuation) + text.replace(/\n/g, `\n${continuation}`));
    } else if (child.type === 'bulletList' || child.type === 'orderedList' || child.type === 'taskList') {
      lines.push(serializeBlocks([child], continuation));
    } else {
      const sub = serializeBlocks([child], '')
        .split('\n')
        .map((l) => l ? continuation + l : '')
        .join('\n');
      if (child.type === 'heading' && children[idx - 1]?.type === 'paragraph' && sub.includes('\n')) lines.push('');
      lines.push(idx === 0 ? `${indent}${prefix}\n${sub}` : sub);
    }
  });
  return lines.join('\n');
}

export function editorJsonToMarkdown(doc: JSONContent): string {
  const text = serializeBlocks(doc.content || []);
  return text ? `${text}\n` : '';
}

export interface BlockLine { index: number; line: number }
export interface PreviewAnchor { element: Element; line: number }

export function serializeWithLines(doc: JSONContent) {
  const blockLines: BlockLine[] = [];
  const text = serializeBlocks(doc.content, '', blockLines);
  return { markdown: text ? `${text}\n` : '', blockLines };
}

function takeAnchors(fragment: DocumentFragment): PreviewAnchor[] {
  const anchors: PreviewAnchor[] = [];
  // 居中容器会把行号注释与对应块一起搬进新容器，因此按文档顺序扫描所有层级。
  // 用显式栈做先序遍历（逆序压入子节点），顺序与递归一致，避免极深嵌套 DOM 爆栈。
  const stack: ChildNode[] = [];
  for (let i = fragment.childNodes.length - 1; i >= 0; i--) stack.push(fragment.childNodes[i]);
  while (stack.length) {
    const node = stack.pop()!;
    if (node.nodeType === Node.COMMENT_NODE && node.nodeValue?.startsWith('blue-line:')) {
      const element = (node as Comment).nextElementSibling;
      if (element) anchors.push({ element, line: Number(node.nodeValue.slice(10)) });
      node.remove();
    } else if (node.nodeType === Node.ELEMENT_NODE) {
      const children = node.childNodes;
      for (let i = children.length - 1; i >= 0; i--) stack.push(children[i]);
    }
  }
  return anchors;
}

export function matchSourceBlocks(markdown: string, doc: JSONContent): BlockLine[] {
  const tpl = document.createElement('template');
  tpl.innerHTML = renderMarkdownCore(markdown, true, true);
  const types: Record<string, string> = { P: 'paragraph', PRE: 'codeBlock', UL: 'bulletList', OL: 'orderedList', BLOCKQUOTE: 'blockquote', TABLE: 'table', HR: 'horizontalRule' };
  const key = (type: string, text: string) => {
    const normalized = text.replace(/\s+/g, '');
    return type && (normalized || type === 'horizontalRule') ? `${type}:${normalized}` : '';
  };
  const blocks = takeAnchors(tpl.content).map(({ element, line }) => {
    const tag = element.tagName;
    let type = /^H[1-6]$/.test(tag) ? 'heading' : types[tag];
    let text = element.textContent || '';
    if (element.matches('[data-type="raw-html-block"]')) {
      type = 'rawHtmlBlock';
      text = decodeRawHtmlB64(element.getAttribute('data-raw-b64') || '');
    } else if (element.matches('[data-type="math-block"]')) {
      type = 'mathBlock';
      text = element.getAttribute('data-latex') || '';
    }
    return { line, id: element.querySelector('img') ? '' : key(type, text) };
  });
  const content = (node: JSONContent): string => node.text ?? node.content?.map(content).join('') ?? '';
  const keys = (doc.content || []).map(n => key(n.type, n.attrs?.raw ?? n.attrs?.latex ?? content(n)));
  // 两边都只出现一次才允许匹配；遇到图片拆段时，在附近重新找下一块。
  function unique(ids: string[]) {
    const seen = new Map<string, number>();
    ids.forEach((id, i) => seen.set(id, seen.has(id) ? -1 : i));
    return seen;
  }
  const source = unique(blocks.map(b => b.id));
  const target = unique(keys);
  const result: BlockLine[] = [];
  let previous = -1, shift = 0;
  blocks.forEach(({ id, line }, i) => {
    const index = target.get(id) ?? -1;
    if (!id || source.get(id) !== i || index <= previous || Math.abs(index - i - shift) > 12) return;
    result.push({ index, line });
    previous = index;
    shift = index - i;
  });
  return result;
}

/** 把 raw HTML 渲染成安全预览：details 内部正文先按 Markdown 渲染，再整体过白名单 */
export function renderRawHtmlPreview(
  rawHtml: string,
  resolveImgSrc?: (src: string) => string,
  softLineBreaks?: boolean,
): string {
  const raw = String(rawHtml || '');
  // YAML 字段中的标签只是文字，预览时不加载其中的图片或链接。
  if (raw.startsWith('---')) return `<pre>${mdHtmlParser.utils.escapeHtml(raw)}</pre>`;
  const trimmed = raw.trim();
  const details = trimmed.match(/^<details\b([^>]*)>([\s\S]*)<\/details>$/i);
  if (details) {
    const attrs = details[1];
    const inner = details[2];
    const summaryMatch = inner.match(/<summary\b[^>]*>([\s\S]*?)<\/summary>/i);
    const summary = summaryMatch ? summaryMatch[1] : '详情';
    const bodyMarkdown = summaryMatch ? inner.replace(summaryMatch[0], '') : inner;
    const bodyHtml = bodyMarkdown.trim()
      ? markdownToCleanHtml(bodyMarkdown, { resolveImgSrc, softLineBreaks })
      : '';
    const cleaned = sanitizeSafeHtml(
      `<details${attrs}><summary>${summary}</summary><div class="raw-details-body">${bodyHtml}</div></details>`,
      { resolveImgSrc }
    );
    // 消毒器会剔除 class，这里给自家生成的正文容器补回排版钩子
    const tpl = document.createElement('template');
    tpl.innerHTML = cleaned;
    const body = tpl.content.querySelector('details > div');
    if (body) body.className = 'raw-details-body';
    return tpl.innerHTML;
  }
  return sanitizeSafeHtml(raw, { resolveImgSrc });
}

interface CleanOptions {
  resolveImgSrc?: (src: string) => string;
  renderMath?: boolean;
  softLineBreaks?: boolean;
  /** 仅长图导出开启：把任务列表改成 data-checked 标记，由导出端补静态勾选框；默认保留可见的 [x]/[ ] */
  upgradeTasks?: boolean;
  /** 分屏预览、单文件 HTML 与源码打印开启：封装与编辑区一致的只读复选框结构 */
  decorateTasks?: boolean;
  /** 分屏预览、单文件 HTML 与源码打印开启：为代码块注入 .hljs-* 语法高亮 */
  highlightCode?: boolean;
  /** 仅 EPUB 片段入口开启：保留公式占位、展开 details、静态化任务清单 */
  epub?: boolean;
  epubState?: EpubRenderState;
}

/** 渲染纯净语义 HTML（供多平台发布/分屏预览/导出 HTML 共用） */
export function markdownToCleanHtml(markdown: string, opts: CleanOptions = {}): string {
  return cleanTemplate(markdown, opts).innerHTML;
}

/** 渲染 EPUB 专用的惰性文档片段：每本书单独创建解析状态，不写入任何全局标志 */
export function markdownToEpubFragment(markdown: string, softLineBreaks?: boolean): DocumentFragment {
  const state = createEpubRenderState();
  const tpl = cleanTemplate(markdown, {
    renderMath: true,
    upgradeTasks: true,
    decorateTasks: false,
    highlightCode: false,
    softLineBreaks,
    epub: true,
    epubState: state,
  });
  finalizeEpubFragment(tpl.content, state);
  return tpl.content;
}

export function renderSplitPreview(markdown: string, resolveImgSrc?: (src: string) => string, softLineBreaks?: boolean) {
  const anchors: PreviewAnchor[] = [];
  const fragment = cleanTemplate(markdown, { renderMath: true, softLineBreaks, decorateTasks: true, highlightCode: true }, anchors).content;
  fragment.querySelectorAll('[data-type="math-block"]').forEach(el => {
    el.classList.add('math-block');
  });
  fragment.querySelectorAll('[data-type="math-inline"]').forEach(el => {
    el.classList.add('math-inline');
  });
  fragment.querySelectorAll('img[src]').forEach(img => {
    const src = img.getAttribute('src')!;
    if (!isAllowedImage(src)) img.remove();
    else if (resolveImgSrc) img.setAttribute('src', resolveImgSrc(src));
  });
  return { fragment, anchors: anchors.filter(a => fragment.contains(a.element)) };
}

// 被空行拆开的 <div align="center"> 与 </div>：与编辑器共用 pairAlignBlocks（按真实 HTML 词法
// 扫描块内全部结构性标签并栈式配对），只收拢确认闭合的居中区间，并按完整兄弟节点范围
// （含段落间文本、行号锚点注释）搬移，保留段落间换行与分屏锚点；原开始标签上的合法属性
// 经现有白名单消毒器过滤后保留。连续结束标签共用同一块时，结束节点留到最外层区域最后移除。
function applyAlignRegions(root: ParentNode): void {
  const doc = root.ownerDocument!;
  const nodes = [...root.childNodes];
  const raws: (string | undefined)[] = nodes.map((node) => {
    if (node.nodeType !== Node.ELEMENT_NODE) return undefined;
    const el = node as Element;
    if (!el.matches('div[data-type="raw-html-block"]')) return undefined;
    const b64 = el.getAttribute('data-raw-b64');
    return b64 ? decodeRawHtmlB64(b64) : el.getAttribute('data-raw') || '';
  });
  const regions = pairAlignBlocks(raws);
  // 同一结束块可能关闭多个嵌套居中区域（如 </div>\n</div>），内层先处理时保留结束节点。
  const pendingClose = new Map<number, number>();
  for (const region of regions) pendingClose.set(region.close, (pendingClose.get(region.close) ?? 0) + 1);
  // 从后往前处理（内层/靠后的区域优先），先处理的搬移不会让前面节点的下标与兄弟关系失效。
  regions.sort((a, b) => b.open - a.open);
  for (const { open, close } of regions) {
    const openEl = nodes[open] as Element;
    const closeEl = nodes[close] as Element;
    const remainingClose = (pendingClose.get(close) ?? 1) - 1;
    pendingClose.set(close, remainingClose);
    const parent = openEl.parentNode;
    if (!parent || closeEl.parentNode !== parent) continue;
    const wrap = doc.createElement('div');
    wrap.setAttribute('align', 'center');
    // 复用现有白名单消毒器解析原开始标签属性：id/dir/lang/title 等合法属性保留，
    // onclick、style、javascript: 等危险属性被过滤；align 统一写为 center。
    const sanitized = doc.createElement('template');
    sanitized.innerHTML = sanitizeSafeHtml(raws[open] || '');
    const origin = sanitized.content.firstElementChild;
    let inheritedStyle = '';
    if (origin) {
      for (const attr of [...origin.attributes]) {
        const name = attr.name.toLowerCase();
        if (name === 'align') continue;
        if (name === 'style') {
          inheritedStyle = attr.value.trim();
          continue;
        }
        wrap.setAttribute(attr.name, attr.value);
      }
    }
    wrap.setAttribute('style', inheritedStyle
      ? `${inheritedStyle.replace(/;\s*$/, '')}; text-align:center`
      : 'text-align:center');
    // 完整搬移两个标签之间的全部兄弟节点（元素、文本、注释），保留段落间换行与行号锚点。
    const children: Node[] = [];
    for (let node = openEl.nextSibling; node && node !== closeEl; node = node.nextSibling) children.push(node);
    parent.insertBefore(wrap, openEl);
    for (const child of children) wrap.appendChild(child);
    if (remainingClose === 0) closeEl.remove();
    openEl.remove();
  }
}

// 连续徽章/小图：段落只含两张以上图片、空白文本与带临时标记的软换行时，去掉软换行并补齐图片间空格，
// 让徽章像 GitHub 一样横向排列；混入任意硬换行（双空格/反斜杠换行、显式 <br>、原始 HTML <br>）则整段保留。
function inlineBadgeRows(root: ParentNode): void {
  root.querySelectorAll('p').forEach((p) => {
    const nodes = [...p.childNodes];
    const images = nodes.filter((n) => n.nodeType === 1 && (n as Element).tagName === 'IMG');
    if (images.length < 2) return;
    const onlyBadges = nodes.every((n) => {
      if (n.nodeType !== 1) return !n.nodeValue?.trim();
      const el = n as Element;
      if (el.tagName === 'IMG') return true;
      return el.tagName === 'BR' && el.hasAttribute('data-blue-soft-break');
    });
    if (!onlyBadges) return;
    p.querySelectorAll('br[data-blue-soft-break]').forEach((br) => br.remove());
    p.classList.add('blue-img-row');
    const imgs = [...p.children].filter((c) => c.tagName === 'IMG');
    imgs.forEach((img, i) => { if (i) img.before(root.ownerDocument!.createTextNode(' ')); });
  });
}

// 任务项里这些块级容器保持独立，不并入 .task-body：已完成任务的划线只落在本任务正文上，
// 引用块（含其中未完成的子任务）、代码块、表格等不会被祖先删除线波及，节点顺序保持不变。
const TASK_BODY_EXCLUDED_BLOCKS = new Set(['UL', 'OL', 'BLOCKQUOTE', 'PRE', 'TABLE', 'HR', 'DETAILS', 'FIGURE']);

// 为只读预览与静态导出封装与 TipTap TaskItem 一致的复选框结构，确保勾选状态随 innerHTML 保留。
// 当前任务自己的正文（文本、段落等）按原顺序装进 .task-body，嵌套子列表与引用块、代码块等
// 块级容器留在 .task-body 外面，这样已完成划线只作用在本任务正文上，不会把未完成的子任务一起划掉。
function decorateTaskLists(root: ParentNode): void {
  upgradeTaskLists(root);
  const doc = root.ownerDocument!;
  root.querySelectorAll<HTMLLIElement>('li[data-type="taskItem"]').forEach((li) => {
    if (li.querySelector(':scope > label > input[type="checkbox"]')) return;
    const checked = li.getAttribute('data-checked') === 'true';
    const label = doc.createElement('label');
    const input = doc.createElement('input');
    input.type = 'checkbox';
    input.disabled = true;
    input.checked = checked;
    if (checked) input.setAttribute('checked', 'checked');
    label.append(input);
    const content = doc.createElement('div');
    content.className = 'task-content';
    let run: Node[] = [];
    const flushRun = () => {
      if (!run.length) return;
      const meaningful = run.some((n) => n.nodeType !== Node.TEXT_NODE || Boolean(n.nodeValue?.trim()));
      if (meaningful) {
        const body = doc.createElement('div');
        body.className = 'task-body';
        for (const n of run) body.append(n);
        content.append(body);
      } else {
        for (const n of run) content.append(n);
      }
      run = [];
    };
    for (const child of [...li.childNodes]) {
      if (child.nodeType === Node.ELEMENT_NODE && TASK_BODY_EXCLUDED_BLOCKS.has((child as Element).tagName)) {
        flushRun();
        content.append(child);
      } else {
        run.push(child);
      }
    }
    flushRun();
    li.append(label, content);
  });
}

// EPUB 任务列表改为静态复选符号加文字，保留嵌套层级，不输出交互复选框
function collapseEpubTasks(root: ParentNode): void {
  root.querySelectorAll('ul[data-type="taskList"]').forEach((ul) => {
    const doc = ul.ownerDocument ?? document;
    ul.classList.add('tasks');
    ul.removeAttribute('data-type');
    for (const li of [...ul.children]) {
      if (li.tagName !== 'LI' || li.getAttribute('data-type') !== 'taskItem') continue;
      const checked = li.getAttribute('data-checked') === 'true';
      li.removeAttribute('data-type');
      li.removeAttribute('data-checked');
      const icon = doc.createElement('span');
      icon.className = 'task-mark';
      icon.textContent = checked ? '☑' : '☐';
      const firstParagraph = li.firstElementChild?.tagName === 'P' ? li.firstElementChild : null;
      if (firstParagraph) {
        firstParagraph.insertBefore(doc.createTextNode(' '), firstParagraph.firstChild);
        firstParagraph.insertBefore(icon, firstParagraph.firstChild);
      } else {
        li.insertBefore(doc.createTextNode(' '), li.firstChild);
        li.insertBefore(icon, li.firstChild);
      }
    }
  });
}

// EPUB 原始 HTML 块：details 展开为 div，summary 转首段加粗，正文递归解析为同一套惰性片段
function buildEpubRawBlock(raw: string, opts: CleanOptions): DocumentFragment {
  const template = document.createElement('template');
  const trimmed = raw.trim();
  const details = trimmed.match(/^<details\b([^>]*)>([\s\S]*)<\/details>$/i);
  if (!details) {
    template.innerHTML = sanitizeSafeHtml(raw, { epub: true });
    return template.content;
  }
  const attrs = details[1];
  const inner = details[2];
  const summaryMatch = inner.match(/<summary\b[^>]*>([\s\S]*?)<\/summary>/i);
  const summaryRaw = summaryMatch ? summaryMatch[1] : '详情';
  const bodyMarkdown = summaryMatch ? inner.replace(summaryMatch[0], '') : inner;
  const shell = document.createElement('template');
  shell.innerHTML = sanitizeSafeHtml(`<details${attrs}><summary>${summaryRaw}</summary></details>`);
  const shellDetails = shell.content.querySelector('details');
  const shellSummary = shell.content.querySelector('summary');
  const doc = template.content.ownerDocument;
  const wrap = doc.createElement('div');
  wrap.className = 'callout';
  if (shellDetails) {
    for (const name of ['id', 'name', 'dir', 'lang', 'title', 'align']) {
      const value = shellDetails.getAttribute(name);
      if (value !== null) wrap.setAttribute(name, value);
    }
  }
  const summaryParagraph = doc.createElement('p');
  const strong = doc.createElement('strong');
  if (shellSummary) {
    while (shellSummary.firstChild) strong.appendChild(shellSummary.firstChild);
  }
  if (!strong.textContent?.trim() && !strong.querySelector('img')) strong.textContent = '详情';
  summaryParagraph.appendChild(strong);
  wrap.appendChild(summaryParagraph);
  const bodyWrap = doc.createElement('div');
  bodyWrap.className = 'raw-details-body';
  if (bodyMarkdown.trim()) {
    const state = opts.epubState!;
    const innerTpl = cleanTemplate(bodyMarkdown, {
      ...opts, epub: true, epubState: { ...state, rejectedRefs: new Set(state.rejectedRefs) },
    });
    bodyWrap.appendChild(innerTpl.content);
  }
  wrap.appendChild(bodyWrap);
  template.content.appendChild(wrap);
  return template.content;
}

// 按最终 DOM 顺序给脚注引用编号；只保留被引用定义的注释区，未引用定义维持可读段落
function finalizeEpubFragment(root: DocumentFragment, state: EpubRenderState): void {
  const doc = root.ownerDocument;
  const refs = [...root.querySelectorAll('sup[data-epub-noteref]')];
  const order: string[] = [];
  const numbers = new Map<string, number>();
  for (const ref of refs) {
    const label = ref.getAttribute('data-epub-noteref') || '';
    if (!state.footnoteDefs.has(label)) {
      ref.replaceWith(doc.createTextNode(`[^${label}]`));
      continue;
    }
    if (!numbers.has(label)) {
      order.push(label);
      numbers.set(label, order.length);
    }
    ref.textContent = String(numbers.get(label));
  }
  const referenced = new Set(order);
  root.querySelectorAll('div[data-epub-footnote-def]').forEach((el) => {
    const label = el.getAttribute('data-epub-footnote-def') || '';
    if (referenced.has(label)) el.remove();
  });
  if (!order.length) return;
  const section = doc.createElement('section');
  section.setAttribute('data-epub-footnotes', '1');
  const env: RenderEnv = {
    rawHtmlBlocks: [],
    mathToNodes: true,
    softBreakMode: 'break',
    epub: true,
    epubState: state,
  };
  for (const label of order) {
    const def = state.footnoteDefs.get(label);
    if (!def) continue;
    const aside = doc.createElement('aside');
    aside.setAttribute('data-epub-footnote', label);
    const body = doc.createElement('p');
    const bodyTpl = doc.createElement('template');
    bodyTpl.innerHTML = renderEpubFootnoteBody(def.body, { ...env, references: def.references });
    // 模板解析不执行脚本也不发图片请求，统一移除临时软换行标记
    bodyTpl.content.querySelectorAll('br[data-blue-soft-break]').forEach((br) => br.removeAttribute('data-blue-soft-break'));
    body.appendChild(bodyTpl.content);
    aside.appendChild(body);
    section.appendChild(aside);
  }
  root.appendChild(section);
}

function cleanTemplate(markdown: string, opts: CleanOptions, anchors?: PreviewAnchor[]) {
  if (opts.epub && !opts.epubState) opts = { ...opts, epubState: createEpubRenderState() };
  const epubState = opts.epub ? opts.epubState : undefined;
  const mode = opts.softLineBreaks === undefined ? 'legacy' : opts.softLineBreaks ? 'break' : 'join';
  const html = renderMarkdownCore(markdown, !!opts.renderMath, !!anchors, mode, epubState);
  const tpl = document.createElement('template');
  tpl.innerHTML = html;
  if (opts.decorateTasks) decorateTaskLists(tpl.content);
  else if (opts.upgradeTasks) {
    upgradeTaskLists(tpl.content);
    if (opts.epub) collapseEpubTasks(tpl.content);
  }
  if (mode !== 'legacy') upgradeCallouts(tpl.content, false);
  else tpl.content.querySelectorAll('blockquote[data-literal-callout]').forEach((bq) => bq.removeAttribute('data-literal-callout'));
  applyAlignRegions(tpl.content);
  const byElement = new Map<Element, PreviewAnchor>();
  if (anchors) for (const anchor of takeAnchors(tpl.content)) {
    anchors.push(anchor);
    byElement.set(anchor.element, anchor);
  }
  tpl.content.querySelectorAll('div[data-type="raw-html-block"]').forEach((el) => {
    const b64 = el.getAttribute('data-raw-b64');
    const raw = b64 ? decodeRawHtmlB64(b64) : el.getAttribute('data-raw') || '';
    if (opts.epub && !raw.startsWith('---')) {
      // 先取出占位节点位置再替换，保留原有顺序；details 正文已在 buildEpubRawBlock 内递归处理
      el.replaceWith(buildEpubRawBlock(raw, opts));
      return;
    }
    const frag = document.createElement('template');
    frag.innerHTML = renderRawHtmlPreview(raw, opts.resolveImgSrc, opts.softLineBreaks);
    const anchor = byElement.get(el);
    if (anchor) {
      const visible = [...frag.content.children].find(child => child.textContent?.trim() || child.matches('hr, img, details, table') || child.querySelector('img, hr'));
      if (visible) {
        anchor.element = visible;
        byElement.set(visible, anchor);
      }
    }
    el.replaceWith(frag.content);
  });
  if (opts.renderMath && !opts.epub) {
    tpl.content.querySelectorAll<HTMLElement>('[data-latex]').forEach((el) => {
      const displayMode = el.dataset.type === 'math-block';
      el.innerHTML = katex.renderToString(el.dataset.latex || '', {
        displayMode, throwOnError: false, trust: false, maxSize: 100,
      });
    });
    tpl.content.querySelectorAll('table').forEach((table) => {
      const wrap = document.createElement('div');
      wrap.className = 'table-scroll';
      wrap.tabIndex = 0;
      wrap.setAttribute('role', 'region');
      wrap.setAttribute('aria-label', '表格');
      table.replaceWith(wrap);
      wrap.append(table);
      const anchor = byElement.get(table);
      if (anchor) anchor.element = wrap;
    });
  }
  if (opts.highlightCode) highlightCodeBlocks(tpl.content);
  inlineBadgeRows(tpl.content);
  // 临时软换行标记只服务于横排判定，输出前彻底清除，确保导出、复制和分屏 HTML 不含残留属性。
  tpl.content.querySelectorAll('br[data-blue-soft-break]').forEach((br) => br.removeAttribute('data-blue-soft-break'));
  return tpl;
}
