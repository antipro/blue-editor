// EPUB 正文处理：净化惰性片段、拆章、公式与图表、图片资源策略、全书锚点表、链接与脚注重写

import katex from 'katex';
import { markdownToEpubFragment } from './markdown';
import { isMermaidLanguage } from './mermaid';
import { createDiagramPngBatch } from './mermaidExport';
import {
  abortError,
  classifyImageSource,
  decodeValidatedBase64,
  isAbortError,
  loadRemoteImagePngBytes,
  rasterizeSvgToPngBytes,
  readLocalImageBase64,
  sniffImageFormat,
  sniffPixelCount,
  transcodeBitmapBytesToPng,
  validateBookBitmap,
  withImageTimeout,
  withinPixelLimit,
  withSignal,
  EXPORT_IMAGE_LIMITS,
  IMAGE_FORMAT_EXTENSION,
  IMAGE_FORMAT_MIME,
  type ExportImageSourceRef,
} from './exportImageAssets';
import { validateUploadedImageUrl, type LocalAssetResolver, type LocalAssetSnapshot } from '../ui/imageUpload';
import { isSamePath, resolveLocalPath } from '../ui/paths';
import {
  EPUB_ERRORS,
  EPUB_LIMITS,
  EPUB_NAMESPACES,
  parseXmlStrict,
  serializeXmlElement,
  xmlElement,
  xmlText,
  type EpubBookContent,
  type EpubChapter,
  type EpubFormulaItem,
  type EpubFormulaSection,
  type EpubImageAsset,
  type EpubNavItem,
  type XmlElement,
  type XmlNode,
} from './epubPackage';

export interface EpubContentInput {
  readonly markdown: string;
  readonly title: string;
  readonly filePath: string | null;
  readonly softLineBreaks: boolean;
}

export interface EpubContentStats {
  reusedLocalCount: number;
  missingImageCount: number;
  diagramFallbackCount: number;
  mathFallbackCount: number;
}

export interface FormulaRecord {
  anchor: string;
  latex: string;
  display: boolean;
  valid: boolean;
}

export interface PreparedEpubDocument {
  input: EpubContentInput;
  title: string;
  language: string;
  imageSources: WeakMap<Element, string>;
  imagePaths: WeakMap<Element, string>;
  chapters: HTMLElement[];
  chapterTitles: string[];
  formulaEntries: FormulaRecord[][];
  formulaXml: Map<Element, XmlElement>;
  mathFallbackCount: number;
  nav: EpubNavItem[];
}

// ---------- 净化白名单 ----------

const DROP_TAGS = new Set([
  'script', 'style', 'iframe', 'object', 'embed', 'applet', 'form', 'input', 'textarea', 'select', 'button',
  'template', 'base', 'link', 'meta', 'svg', 'math', 'noscript', 'canvas', 'video', 'audio', 'source', 'track',
  'frame', 'frameset', 'option', 'optgroup', 'datalist', 'output', 'progress', 'meter', 'map', 'area',
]);

const ALLOWED_TAGS = new Set([
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'p', 'div', 'span', 'strong', 'em', 'b', 'i', 'u', 's', 'del', 'small',
  'mark', 'kbd', 'sub', 'sup', 'blockquote', 'ul', 'ol', 'li', 'pre', 'code', 'table', 'caption', 'thead',
  'tbody', 'tfoot', 'tr', 'th', 'td', 'figure', 'figcaption', 'a', 'img', 'hr', 'br', 'section', 'aside',
]);

const ALLOWED_CLASSES = new Set([
  'center', 'blue-img-row', 'callout', 'callout-head', 'raw-details-body', 'tasks', 'task-mark', 'note',
  'display-math', 'math-inline', 'diagram', 'formula-source-link', 'formula-back', 'formula-section',
  'footnote-backlinks', 'blue-img-placeholder', 'notes', 'notes-title',
]);

function sanitizeClasses(el: Element): string[] {
  const out: string[] = [];
  for (const raw of [...el.classList]) {
    const name = raw === 'callout-box' ? 'callout' : raw;
    if (ALLOWED_CLASSES.has(name) && !out.includes(name)) out.push(name);
  }
  return out;
}

function copyTempAnchors(source: Element, target: Element): void {
  const id = source.getAttribute('id');
  if (id !== null && id !== '') target.setAttribute('id', id);
  const name = source.getAttribute('name');
  if (name !== null && name !== '') target.setAttribute('name', name);
}

function copyCommonAttrs(source: Element, target: Element, tag: string, classes?: string[]): void {
  copyTempAnchors(source, target);
  const dir = source.getAttribute('dir');
  if (dir === 'ltr' || dir === 'rtl' || dir === 'auto') target.setAttribute('dir', dir);
  const classList = classes ? [...classes] : sanitizeClasses(source);
  if ((source.getAttribute('align') || '').toLowerCase() === 'center' && !classList.includes('center')) classList.push('center');
  if (classList.length) target.setAttribute('class', classList.join(' '));
  if (tag === 'ol') {
    const start = source.getAttribute('start');
    if (start !== null && /^-?\d{1,9}$/.test(start.trim())) target.setAttribute('start', String(Number(start)));
  }
  if (tag === 'td' || tag === 'th') {
    for (const name of ['colspan', 'rowspan']) {
      const value = source.getAttribute(name);
      if (value !== null && /^\d{1,4}$/.test(value.trim())) {
        const n = Number(value);
        if (n >= 1 && n <= 1000) target.setAttribute(name, String(n));
      }
    }
  }
  if (tag === 'a') {
    const href = source.getAttribute('href');
    if (href !== null) target.setAttribute('href', href);
  }
}

function createMissingImage(doc: Document, source?: Element): HTMLImageElement {
  const img = doc.createElement('img');
  if (source) copyTempAnchors(source, img);
  return img;
}

function cleanImageElement(source: Element, target: Node, sources: WeakMap<Element, string>): void {
  const img = source.ownerDocument.createElement('img');
  copyTempAnchors(source, img);
  const src = source.getAttribute('src');
  if (src) sources.set(img, src);
  target.appendChild(img);
}

function cleanInto(source: ParentNode, target: Node, sources: WeakMap<Element, string>): void {
  const doc = target.ownerDocument!;
  for (const node of [...source.childNodes]) {
    if (node.nodeType === Node.TEXT_NODE) {
      target.appendChild(doc.createTextNode(node.nodeValue ?? ''));
      continue;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) continue;
    const el = node as Element;
    const tag = el.tagName.toLowerCase();

    // 脚注引用标记：地址与编号由后续锚点阶段补齐
    if (tag === 'sup' && el.hasAttribute('data-epub-noteref')) {
      const sup = doc.createElement('sup');
      sup.setAttribute('data-epub-noteref', el.getAttribute('data-epub-noteref') || '');
      target.appendChild(sup);
      continue;
    }
    // 未引用脚注定义的包裹壳直接解开，保留其中的可读段落
    if (el.hasAttribute('data-epub-footnote-def')) {
      cleanInto(el, target, sources);
      continue;
    }
    if (el.hasAttribute('data-epub-footnotes')) {
      // 脚注区已提前单独提取，正文里不再保留
      continue;
    }
    // 公式占位保留一次原文，后续统一由严格的 MathML 分支处理
    if (el.hasAttribute('data-latex')) {
      const display = el.getAttribute('data-type') === 'math-block' || tag === 'div';
      const placeholder = doc.createElement(display ? 'div' : 'span');
      placeholder.setAttribute('data-epub-latex', el.getAttribute('data-latex') || '');
      placeholder.setAttribute('data-epub-display', display ? 'block' : 'inline');
      copyTempAnchors(el, placeholder);
      target.appendChild(placeholder);
      continue;
    }
    if (tag === 'picture') {
      const fallback = el.querySelector('img');
      if (fallback) {
        const before = target.childNodes.length;
        cleanImageElement(fallback, target, sources);
        const created = target.childNodes[before];
        if (created && created.nodeType === Node.ELEMENT_NODE) copyTempAnchors(el, created as Element);
      } else target.appendChild(createMissingImage(doc, el));
      continue;
    }
    if (tag === 'img') {
      cleanImageElement(el, target, sources);
      continue;
    }
    if (tag === 'br' || tag === 'hr') {
      const out = doc.createElement(tag);
      copyTempAnchors(el, out);
      target.appendChild(out);
      continue;
    }
    if (DROP_TAGS.has(tag)) continue;

    if (tag === 'details') {
      // 作为后备展开非标准路径残留的 details：转为 callout，summary 转首段加粗
      const wrap = doc.createElement('div');
      copyCommonAttrs(el, wrap, 'div', ['callout']);
      const summary = [...el.children].find((child) => child.tagName === 'SUMMARY');
      if (summary) {
        const p = doc.createElement('p');
        const strong = doc.createElement('strong');
        cleanInto(summary, strong, sources);
        if (!strong.textContent?.trim() && !strong.querySelector('img')) strong.textContent = '详情';
        p.appendChild(strong);
        wrap.appendChild(p);
      }
      for (const child of [...el.childNodes]) {
        if (summary && child === summary) continue;
        if (child.nodeType === Node.ELEMENT_NODE && (child as Element).tagName === 'SUMMARY') continue;
        if (child.nodeType === Node.TEXT_NODE) wrap.appendChild(doc.createTextNode(child.nodeValue ?? ''));
        else if (child.nodeType === Node.ELEMENT_NODE) cleanInto(child as Element, wrap, sources);
      }
      target.appendChild(wrap);
      continue;
    }
    if (tag === 'summary') {
      cleanInto(el, target, sources);
      continue;
    }
    if (tag === 'center') {
      const wrap = doc.createElement('div');
      copyCommonAttrs(el, wrap, 'div', ['center']);
      cleanInto(el, wrap, sources);
      target.appendChild(wrap);
      continue;
    }
    if (!ALLOWED_TAGS.has(tag) || tag === 'section' || tag === 'aside') {
      // 未知安全包裹只保留处理后的子节点（section/aside 只允许程序生成）
      cleanInto(el, target, sources);
      continue;
    }
    const out = doc.createElement(tag);
    copyCommonAttrs(el, out, tag);
    if (tag === 'code') {
      const isMermaid = [...el.classList].some((name) => name.startsWith('language-') && isMermaidLanguage(name.slice(9)));
      if (isMermaid) out.setAttribute('data-epub-mermaid', '1');
    }
    cleanInto(el, out, sources);
    target.appendChild(out);
  }
}

// 解包外层包裹图片的 a，保留其他可见子节点；原 a 上的锚点转移到前置 span
function unwrapAnchorsAroundImages(root: ParentNode, doc: Document): void {
  const anchors = [...root.querySelectorAll('a')].reverse();
  for (const anchor of anchors) {
    if (!anchor.querySelector('img')) continue;
    const parent = anchor.parentNode;
    if (!parent) continue;
    const id = anchor.getAttribute('id');
    const name = anchor.getAttribute('name');
    const children = [...anchor.childNodes];
    if (id || name) {
      const marker = doc.createElement('span');
      if (id) marker.setAttribute('id', id);
      if (name) marker.setAttribute('name', name);
      parent.insertBefore(marker, anchor);
    }
    for (const child of children) parent.insertBefore(child, anchor);
    anchor.remove();
  }
}

// 清理后若块级元素误嵌在段落内，按顺序拆开，避免 XHTML 结构非法
const BLOCK_TAGS = new Set(['h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'p', 'div', 'ul', 'ol', 'li', 'table', 'blockquote', 'pre', 'figure', 'hr', 'section', 'aside']);
function splitMisnestedParagraphs(root: ParentNode, doc: Document): void {
  for (const p of [...root.querySelectorAll('p')]) {
    if (![...p.children].some((child) => BLOCK_TAGS.has(child.tagName.toLowerCase()))) continue;
    const parent = p.parentNode;
    if (!parent) continue;
    let current: HTMLElement | null = null;
    const flush = () => { if (current && (current.childNodes.length || current.attributes.length)) parent.insertBefore(current, p); current = null; };
    for (const child of [...p.childNodes]) {
      if (child.nodeType === Node.ELEMENT_NODE && BLOCK_TAGS.has((child as Element).tagName.toLowerCase())) {
        flush();
        parent.insertBefore(child, p);
      } else {
        if (!current) {
          current = doc.createElement('p');
          for (const attr of [...p.attributes]) current.setAttribute(attr.name, attr.value);
        }
        current.appendChild(child);
      }
    }
    flush();
    p.remove();
  }
}

// ---------- 文本工具 ----------

function extractText(node: Node, options: { skipImages?: boolean; skipFootnotes?: boolean; useLatex?: boolean } = {}): string {
  const { skipImages = true, skipFootnotes = true, useLatex = true } = options;
  let out = '';
  const walk = (current: Node) => {
    if (current.nodeType === Node.TEXT_NODE) { out += current.nodeValue ?? ''; return; }
    if (current.nodeType !== Node.ELEMENT_NODE) return;
    const el = current as Element;
    const tag = el.tagName.toLowerCase();
    if (skipImages && (tag === 'img' || tag === 'picture' || tag === 'source')) return;
    if (skipFootnotes && el.hasAttribute('data-epub-noteref')) return;
    if (useLatex && el.hasAttribute('data-epub-latex')) { out += el.getAttribute('data-epub-latex') || ''; return; }
    if (tag === 'br') { out += ' '; return; }
    for (const child of el.childNodes) walk(child);
  };
  walk(node);
  return out.replace(/\s+/g, ' ').trim();
}

function cleanTabTitle(raw: string): string {
  const value = String(raw ?? '').trim();
  if (!value) return '';
  const base = value.split(/[\\/]/).pop() ?? '';
  return base.replace(/\.(?:md|markdown|mdown|txt)$/i, '').trim();
}

function normalizeLabel(text: string): string {
  return text.normalize('NFC').replace(/\s+/g, ' ').trim();
}

function slugify(text: string): string {
  return text.normalize('NFC').trim().toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/^-+|-+$/g, '');
}

function compactify(text: string): string {
  return text.normalize('NFC').trim().toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
}

function countScript(text: string, script: 'Han' | 'Latin'): number {
  const re = script === 'Han' ? /\p{Script=Han}/gu : /\p{Script=Latin}/gu;
  let count = 0;
  for (const _match of text.matchAll(re)) count += 1;
  return count;
}

function chooseLanguage(bodyText: string, title: string): string {
  const h = countScript(bodyText, 'Han');
  const l = countScript(bodyText, 'Latin');
  if (h > 0 || l > 0) return h > 0 && 4 * h >= l ? 'zh-CN' : 'en';
  const th = countScript(title, 'Han');
  const tl = countScript(title, 'Latin');
  if (th > 0 || tl > 0) return th > 0 && 4 * th >= tl ? 'zh-CN' : 'en';
  return 'zh-CN';
}

function collectVisibleText(root: ParentNode, skipSelectors: string[], skipTags: Set<string>): string {
  let out = '';
  const walk = (parent: Node) => {
    for (const node of parent.childNodes) {
      if (node.nodeType === Node.TEXT_NODE) { out += node.nodeValue ?? ''; continue; }
      if (node.nodeType !== Node.ELEMENT_NODE) continue;
      const el = node as Element;
      const tag = el.tagName.toLowerCase();
      if (skipTags.has(tag)) continue;
      if (el.hasAttribute('data-epub-noteref') || el.hasAttribute('data-epub-latex')) continue;
      let skip = false;
      for (const selector of skipSelectors) {
        if (el.matches(selector)) { skip = true; break; }
      }
      if (skip) continue;
      walk(el);
    }
  };
  walk(root);
  return out;
}

function countUnicodeCodePoints(root: ParentNode): number {
  let count = 0;
  const walk = (parent: Node) => {
    for (const node of parent.childNodes) {
      if (node.nodeType === Node.TEXT_NODE) {
        const value = node.nodeValue ?? '';
        if (!value.trim()) continue;
        for (const _ch of value) count += 1;
        continue;
      }
      if (node.nodeType !== Node.ELEMENT_NODE) continue;
      const el = node as Element;
      if (el.hasAttribute('data-epub-noteref')) continue;
      walk(el);
    }
  };
  walk(root);
  return count;
}

function countMedia(root: ParentNode): number {
  return root.querySelectorAll('img').length + root.querySelectorAll('pre > code[data-epub-mermaid]').length;
}

function haveSubstantiveContent(root: ParentNode, asides: Element[]): boolean {
  if (root.querySelector('img, [data-epub-latex], table, pre > code[data-epub-mermaid]')) return true;
  if (asides.some((aside) => aside.querySelector('img, [data-epub-latex], table, pre > code[data-epub-mermaid]'))) return true;
  const hasText = (container: ParentNode) => {
    let found = false;
    const walk = (parent: Node) => {
      if (found) return;
      for (const node of parent.childNodes) {
        if (node.nodeType === Node.TEXT_NODE) { if ((node.nodeValue ?? '').trim()) { found = true; return; } continue; }
        if (node.nodeType !== Node.ELEMENT_NODE) continue;
        const el = node as Element;
        if (el.hasAttribute('data-epub-noteref')) continue;
        walk(el);
      }
    };
    walk(container);
    return found;
  };
  return hasText(root) || asides.some((aside) => hasText(aside));
}

function isEmptyAnchorElement(el: Element): boolean {
  const tag = el.tagName;
  if (tag !== 'A' && tag !== 'SPAN' && tag !== 'DIV') return false;
  if (!el.hasAttribute('id') && !el.hasAttribute('name')) return false;
  if (el.children.length > 0) return false;
  if ((el.textContent ?? '').trim()) return false;
  if (el.hasAttribute('data-epub-latex') || el.hasAttribute('data-epub-mermaid')) return false;
  return true;
}

// ---------- 拆章 ----------

function moveNodesIntoContainer(doc: Document, nodes: Node[]): HTMLElement {
  const container = doc.createElement('div');
  for (const node of nodes) container.appendChild(node);
  return container;
}

function headingOnlySegment(nodes: Node[]): boolean {
  return nodes.every((node) => {
    if (node.nodeType === Node.TEXT_NODE) return !(node.nodeValue ?? '').trim();
    if (node.nodeType !== Node.ELEMENT_NODE) return true;
    const el = node as Element;
    return /^H[1-6]$/.test(el.tagName) || isEmptyAnchorElement(el);
  });
}

function splitChapters(root: HTMLElement, visibleCodePoints: number, mediaCount: number, labels: WeakMap<Element, string>): HTMLElement[] {
  const doc = root.ownerDocument;
  const nodes = [...root.childNodes];
  let splitLevel = 0;
  if (!(visibleCodePoints < 1200 && mediaCount < 4)) {
    let h1 = 0;
    let h2 = 0;
    for (const node of nodes) {
      if (!labels.has(node as Element)) continue;
      const tag = (node as Element).tagName;
      if (tag === 'H1') h1 += 1;
      else if (tag === 'H2') h2 += 1;
    }
    if (h1 >= 2) splitLevel = 1;
    else if (h2 >= 2) splitLevel = 2;
  }
  if (!splitLevel) return [moveNodesIntoContainer(doc, nodes)];
  const cutTag = `H${splitLevel}`;
  const cutIndices: number[] = [];
  nodes.forEach((node, index) => {
    if (labels.has(node as Element) && (node as Element).tagName === cutTag) cutIndices.push(index);
  });
  if (cutIndices.length < 2) return [moveNodesIntoContainer(doc, nodes)];

  const boundaries: number[] = [0];
  for (let k = 1; k < cutIndices.length; k++) {
    let boundary = cutIndices[k];
    let scan = boundary - 1;
    let anchorBoundary = boundary;
    while (scan >= 0) {
      const node = nodes[scan];
      if (node.nodeType === Node.TEXT_NODE && !(node.nodeValue ?? '').trim()) { scan -= 1; continue; }
      if (node.nodeType === Node.ELEMENT_NODE && isEmptyAnchorElement(node as Element)) {
        anchorBoundary = scan;
        scan -= 1;
        continue;
      }
      break;
    }
    boundary = anchorBoundary;
    if (boundary <= boundaries[boundaries.length - 1]) boundary = cutIndices[k];
    boundaries.push(boundary);
  }
  boundaries.push(nodes.length);
  const segments: Node[][] = [];
  for (let i = 0; i + 1 < boundaries.length; i++) segments.push(nodes.slice(boundaries[i], boundaries[i + 1]));

  const merged: Node[][] = [];
  let pending: Node[] = [];
  for (const segment of segments) {
    if (headingOnlySegment(segment)) {
      pending.push(...segment);
      continue;
    }
    merged.push([...pending, ...segment]);
    pending = [];
  }
  if (pending.length) {
    if (merged.length) merged[merged.length - 1].push(...pending);
    else merged.push(pending);
  }
  if (!merged.length) merged.push(nodes);
  return merged.map((list) => moveNodesIntoContainer(doc, list));
}

// ---------- KaTeX 严格 MathML 重建 ----------

const MATH_TOKEN_TAGS = new Set(['mi', 'mn', 'mo', 'mtext']);
const MATH_ALLOWED_TAGS = new Set([
  'mrow', 'mi', 'mn', 'mo', 'mtext', 'mspace', 'mfrac', 'msqrt', 'mroot', 'msub', 'msup', 'msubsup',
  'mover', 'munder', 'munderover', 'mtable', 'mtr', 'mtd', 'mstyle', 'mpadded', 'mphantom',
]);
const MATH_BOOL_ATTRS = new Set(['stretchy', 'fence', 'separator', 'displaystyle', 'accent', 'accentunder']);
const MATH_VARIANTS = new Set([
  'normal', 'bold', 'italic', 'bold-italic', 'double-struck', 'bold-fraktur', 'script', 'bold-script',
  'fraktur', 'sans-serif', 'bold-sans-serif', 'sans-serif-italic', 'sans-serif-bold-italic', 'monospace',
  'initial', 'tailed', 'looped', 'stretched',
]);
const MATH_LENGTH_RE = /^(?:[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:em|ex|px|pt|pc|in|cm|mm|mu|%)?)$/;

function mathAttrAllowed(tag: string, attr: string): boolean {
  if (attr === 'mathvariant') return MATH_TOKEN_TAGS.has(tag);
  if (attr === 'stretchy' || attr === 'fence' || attr === 'separator') return tag === 'mo';
  if (attr === 'displaystyle' || attr === 'scriptlevel') return tag === 'mstyle';
  if (attr === 'accent') return tag === 'mover';
  if (attr === 'accentunder') return tag === 'munder' || tag === 'munderover';
  if (attr === 'width' || attr === 'height' || attr === 'depth' || attr === 'lspace' || attr === 'rspace') {
    return tag === 'mspace' || tag === 'mpadded';
  }
  if (attr === 'linethickness') return tag === 'mfrac';
  return false;
}

function mathAttrValueValid(attr: string, value: string): boolean {
  if (!value && attr !== 'mtext') return false;
  if (value.length > 32) return false;
  if (attr === 'mathvariant') return MATH_VARIANTS.has(value);
  if (MATH_BOOL_ATTRS.has(attr)) return value === 'true' || value === 'false';
  if (attr === 'scriptlevel') return /^[+-]?\d{1,3}$/.test(value);
  if (attr === 'linethickness' && (value === 'thin' || value === 'medium' || value === 'thick')) return true;
  return MATH_LENGTH_RE.test(value);
}

function convertMathElement(el: Element, parentName: string | null): XmlElement | null {
  if (el.namespaceURI !== EPUB_NAMESPACES.mathml) return null;
  const name = el.localName.toLowerCase();
  if (!MATH_ALLOWED_TAGS.has(name)) return null;
  if (name === 'mtr' && parentName !== 'mtable') return null;
  if (name === 'mtd' && parentName !== 'mtr') return null;
  if (parentName === 'mtable' && name !== 'mtr') return null;
  if (parentName === 'mtr' && name !== 'mtd') return null;
  const attrs: Array<[string, string]> = [];
  for (const attr of [...el.attributes]) {
    const attrName = attr.name;
    if (!mathAttrAllowed(name, attrName)) return null;
    if (!mathAttrValueValid(attrName, attr.value)) return null;
    attrs.push([attrName, attr.value]);
  }
  if (MATH_TOKEN_TAGS.has(name)) {
    if (el.children.length > 0) return null;
    const text = el.textContent ?? '';
    return xmlElement(name, attrs, text ? [xmlText(text)] : []);
  }
  if (name === 'mspace') {
    if (el.children.length > 0 || (el.textContent ?? '').trim()) return null;
    return xmlElement(name, attrs, []);
  }
  const children: XmlElement[] = [];
  for (const child of [...el.childNodes]) {
    if (child.nodeType === Node.TEXT_NODE) {
      if ((child.nodeValue ?? '').trim()) return null;
      continue;
    }
    if (child.nodeType !== Node.ELEMENT_NODE) continue;
    const converted = convertMathElement(child as Element, name);
    if (!converted) return null;
    children.push(converted);
  }
  if (name === 'mfrac' || name === 'msub' || name === 'msup' || name === 'mroot' || name === 'mover' || name === 'munder') {
    if (children.length !== 2) return null;
  }
  if (name === 'msubsup' || name === 'munderover') {
    if (children.length !== 3) return null;
  }
  if (name === 'mtable') {
    if (children.length === 0 || children.some((child) => child.name !== 'mtr')) return null;
  }
  if (name === 'mtr') {
    if (children.length === 0 || children.some((child) => child.name !== 'mtd')) return null;
  }
  if (name === 'msqrt' && children.length === 0) return null;
  return xmlElement(name, attrs, children);
}

function buildMathmlFromKatex(html: string, display: boolean, alttext: string): XmlElement | null {
  const tpl = document.createElement('template');
  tpl.innerHTML = html;
  const mathEl = [...tpl.content.querySelectorAll('math')].find((el) => el.localName === 'math' && el.namespaceURI === EPUB_NAMESPACES.mathml);
  if (!mathEl) return null;
  const semantics = [...mathEl.children].find((el) => el.localName === 'semantics');
  if (!semantics) return null;
  let presentation: Element | null = null;
  for (const child of [...semantics.children]) {
    const local = child.localName.toLowerCase();
    if (local === 'annotation' || local === 'annotation-xml') continue;
    if (presentation) return null;
    presentation = child;
  }
  if (!presentation) return null;
  const converted = convertMathElement(presentation, null);
  if (!converted) return null;
  return xmlElement('math', [
    ['xmlns', EPUB_NAMESPACES.mathml],
    ['display', display ? 'block' : 'inline'],
    ['alttext', alttext],
  ], [converted]);
}

// ---------- 公式替换 ----------

interface RenderedFormulas {
  entries: FormulaRecord[][];
  formulaXml: Map<Element, XmlElement>;
  mathFallbackCount: number;
}

function renderEpubFormulas(chapters: HTMLElement[], wrappers: WeakSet<Element>): RenderedFormulas {
  const doc = chapters[0].ownerDocument;
  const entries: FormulaRecord[][] = chapters.map(() => []);
  const formulaXml = new Map<Element, XmlElement>();
  let fallbackCount = 0;
  let counter = 0;
  chapters.forEach((chapter, chapterIndex) => {
    const placeholders = [...chapter.querySelectorAll('[data-epub-latex]')];
    for (const placeholder of placeholders) {
      const latex = placeholder.getAttribute('data-epub-latex') || '';
      const display = placeholder.getAttribute('data-epub-display') === 'block';
      const anchor = `m${String(++counter).padStart(4, '0')}`;
      const wrapper = doc.createElement(display ? 'div' : 'span');
      wrapper.className = display ? 'display-math' : 'math-inline';
      wrappers.add(wrapper);
      wrapper.setAttribute('id', anchor);
      const filteredLatex = filterXmlLegal(latex);
      let mathNode: XmlElement | null = null;
      if (filteredLatex === latex) {
        try {
          const html = katex.renderToString(latex, {
            output: 'mathml',
            displayMode: display,
            throwOnError: true,
            trust: false,
            maxSize: 100,
          });
          mathNode = buildMathmlFromKatex(html, display, filteredLatex);
          if (mathNode) {
            parseXmlStrict(serializeXmlElement(mathNode), { root: 'math', namespace: EPUB_NAMESPACES.mathml });
          }
        } catch {
          mathNode = null;
        }
      }
      const valid = mathNode !== null;
      if (valid && mathNode) {
        formulaXml.set(wrapper, mathNode);
      } else {
        fallbackCount += 1;
        if (display) {
          const pre = doc.createElement('pre');
          const code = doc.createElement('code');
          code.textContent = latex;
          pre.appendChild(code);
          wrapper.appendChild(pre);
        } else {
          const code = doc.createElement('code');
          code.textContent = latex;
          wrapper.appendChild(code);
        }
      }
      placeholder.replaceWith(wrapper);
      entries[chapterIndex].push({ anchor, latex, display, valid });
    }
  });
  return { entries, formulaXml, mathFallbackCount: fallbackCount };
}

function filterXmlLegal(value: string): string {
  let out = '';
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        out += String.fromCodePoint(0x10000 + ((code - 0xd800) << 10) + (next - 0xdc00));
        i += 1;
      }
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) continue;
    if (code === 0x9 || code === 0xa || code === 0xd || (code >= 0x20 && code <= 0xd7ff) || (code >= 0xe000 && code <= 0xfffd)) {
      out += value[i];
    }
  }
  return out;
}

// ---------- 锚点、链接与脚注 ----------

interface AnchorTarget {
  chapterIndex: number;
  id: string;
}

interface HeadingRecord {
  level: number;
  label: string;
  id: string;
  chapterIndex: number;
}

interface FootnoteRecord {
  label: string;
  id: string;
  chapterIndex: number;
  element: Element;
  refs: RefRecord[];
}

interface RefRecord {
  label: string;
  id: string;
  chapterIndex: number;
  element: Element;
  number: number;
}

function pad3(value: number): string {
  return String(value).padStart(3, '0');
}

function pad4(value: number): string {
  return String(value).padStart(4, '0');
}

function chapterFileName(chapterIndex: number): string {
  return `chapter-${pad3(chapterIndex + 1)}.xhtml`;
}

function sameTarget(a: AnchorTarget | undefined, b: AnchorTarget): boolean {
  return !!a && a.chapterIndex === b.chapterIndex && a.id === b.id;
}

interface AnchorIndex {
  resolveFragment(rawFragment: string): AnchorTarget | null;
  headings: HeadingRecord[];
}

function assignEpubAnchors(
  wrappers: WeakSet<Element>,
  chapters: HTMLElement[],
  headingLabels: WeakMap<Element, string>,
): {
  index: AnchorIndex;
  refs: RefRecord[];
  footnotesByLabel: Map<string, FootnoteRecord>;
} {
  const explicitMap = new Map<string, AnchorTarget>();
  const headings: HeadingRecord[] = [];
  const refs: RefRecord[] = [];
  const footnotesByLabel = new Map<string, FootnoteRecord>();
  let headingCounter = 0;
  let anchorCounter = 0;
  let footnoteCounter = 0;
  let refCounter = 0;

  const registerExplicit = (value: string | null, target: AnchorTarget) => {
    if (value === null || value === '') return;
    const key = value.normalize('NFC');
    if (!explicitMap.has(key)) explicitMap.set(key, target);
  };

  const visit = (parent: Node, chapterIndex: number, topLevel: boolean) => {
    for (const node of [...parent.childNodes]) {
      if (node.nodeType !== Node.ELEMENT_NODE) continue;
      const el = node as Element;
      const tag = el.tagName.toLowerCase();
      if (tag === 'sup' && el.hasAttribute('data-epub-noteref')) {
        const label = el.getAttribute('data-epub-noteref') || '';
        const record: RefRecord = {
          label,
          id: `ref${pad4(++refCounter)}`,
          chapterIndex,
          element: el,
          number: 0,
        };
        refs.push(record);
        continue;
      }
      const explicitId = el.getAttribute('id');
      const explicitName = el.getAttribute('name');
      if (wrappers.has(el)) continue;
      let assigned: string | null = null;
      if (tag === 'aside' && el.hasAttribute('data-epub-footnote')) {
        const label = el.getAttribute('data-epub-footnote') || '';
        const id = `fn${pad4(++footnoteCounter)}`;
        const record: FootnoteRecord = { label, id, chapterIndex, element: el, refs: [] };
        if (!footnotesByLabel.has(label)) footnotesByLabel.set(label, record);
        registerExplicit(explicitId, { chapterIndex, id });
        registerExplicit(explicitName, { chapterIndex, id });
        el.setAttribute('id', id);
        el.removeAttribute('name');
        visit(el, chapterIndex, false);
        continue;
      }
      if (topLevel && headingLabels.has(el)) {
        assigned = `h${pad4(++headingCounter)}`;
        const label = headingLabels.get(el)!;
        headings.push({ level: Number(tag[1]), label, id: assigned, chapterIndex });
      } else if ((explicitId !== null && explicitId !== '') || (explicitName !== null && explicitName !== '')) {
        assigned = `a${pad4(++anchorCounter)}`;
      }
      if (assigned) {
        registerExplicit(explicitId, { chapterIndex, id: assigned });
        registerExplicit(explicitName, { chapterIndex, id: assigned });
        el.setAttribute('id', assigned);
        el.removeAttribute('name');
      } else {
        if (explicitId !== null) el.removeAttribute('id');
        if (explicitName !== null) el.removeAttribute('name');
      }
      visit(el, chapterIndex, false);
    }
  };
  chapters.forEach((chapter, chapterIndex) => visit(chapter, chapterIndex, true));

  // 标题匹配表：显式 ID/name 优先，其次标题原文、忽略大小写、短名与紧凑形式
  const realTextMap = new Map<string, AnchorTarget>();
  const realLowerMap = new Map<string, AnchorTarget>();
  const realSlugMap = new Map<string, AnchorTarget>();
  const realCompactMap = new Map<string, AnchorTarget>();
  const targetOf = (h: HeadingRecord): AnchorTarget => ({ chapterIndex: h.chapterIndex, id: h.id });
  const nonEmptyHeadings = headings.map((h) => ({ h, label: normalizeLabel(h.label) })).filter((item) => item.label);
  for (const { h, label } of nonEmptyHeadings) {
    const target = targetOf(h);
    if (!realTextMap.has(label)) realTextMap.set(label, target);
    const lower = label.toLowerCase();
    if (!realLowerMap.has(lower)) realLowerMap.set(lower, target);
    const slug = slugify(label);
    if (slug && !realSlugMap.has(slug)) realSlugMap.set(slug, target);
    const compact = compactify(label);
    if (compact && !realCompactMap.has(compact)) realCompactMap.set(compact, target);
  }
  const occupied = new Set<string>();
  for (const key of explicitMap.keys()) occupied.add(key.toLowerCase());
  for (const { label } of nonEmptyHeadings) {
    occupied.add(label.toLowerCase());
    const slug = slugify(label);
    if (slug) occupied.add(slug);
    const compact = compactify(label);
    if (compact) occupied.add(compact);
  }
  for (const { h, label } of nonEmptyHeadings) {
    const target = targetOf(h);
    const base = slugify(label);
    if (!base) continue;
    if (sameTarget(realSlugMap.get(base), target)) continue;
    let n = 1;
    let candidate = `${base}-${n}`;
    while (occupied.has(candidate)) {
      n += 1;
      candidate = `${base}-${n}`;
    }
    occupied.add(candidate);
    if (!realSlugMap.has(candidate)) realSlugMap.set(candidate, target);
  }

  const decodeOnce = (value: string): string => {
    try { return decodeURIComponent(value); } catch { return value; }
  };
  const resolveFragment = (rawFragment: string): AnchorTarget | null => {
    const variants: string[] = [];
    for (const candidate of [rawFragment, decodeOnce(rawFragment)]) {
      const normalized = candidate.normalize('NFC');
      if (!variants.includes(normalized)) variants.push(normalized);
    }
    for (const v of variants) {
      const target = explicitMap.get(v);
      if (target) return target;
    }
    for (const v of variants) {
      const target = realTextMap.get(v);
      if (target) return target;
    }
    for (const v of variants) {
      const target = realLowerMap.get(v.toLowerCase());
      if (target) return target;
    }
    for (const v of variants) {
      const slug = slugify(v);
      if (slug) {
        const target = realSlugMap.get(slug) ?? realSlugMap.get(v.trim().toLowerCase());
        if (target) return target;
      }
    }
    for (const v of variants) {
      const compact = compactify(v);
      if (compact) {
        const target = realCompactMap.get(compact);
        if (target) return target;
      }
    }
    return null;
  };

  return { index: { resolveFragment, headings }, refs, footnotesByLabel };
}

function validateExternalEpubHref(raw: string): string | null {
  if (!raw || raw !== raw.trim()) return null;
  if (/[\x00-\x1f\x7f-\x9f\s]/.test(raw)) return null;
  if (raw.includes('\\')) return null;
  if (!/^https?:\/\//i.test(raw)) return null;
  let url: URL;
  try { url = new URL(raw); } catch { return null; }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  if (!url.hostname) return null;
  if (url.username || url.password) return null;
  const withoutHash = raw.split('#', 1)[0];
  if (url.search || withoutHash.includes('?')) return null;
  const host = url.hostname.toLowerCase().replace(/\.$/, '');
  if (!host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')
    || host === '127.0.0.1' || host === '0.0.0.0' || host === '[::1]' || host === '::1') return null;
  return raw;
}

function unwrapAnchor(anchor: Element): void {
  if (anchor.hasAttribute('id')) {
    // 已分配锚点 ID 的链接失效时只去掉跳转地址，保留锚点容器供其他片段引用
    anchor.removeAttribute('href');
    return;
  }
  const parent = anchor.parentNode;
  if (!parent) return;
  while (anchor.firstChild) parent.insertBefore(anchor.firstChild, anchor);
  anchor.remove();
}

function rewriteEpubLinks(
  chapters: HTMLElement[],
  filePath: string | null,
  index: AnchorIndex,
): void {
  chapters.forEach((chapter, chapterIndex) => {
    const anchors = [...chapter.querySelectorAll('a[href]')];
    for (const anchor of anchors) {
      const raw = anchor.getAttribute('href') ?? '';
      let internalForm = false;
      let target: AnchorTarget | null = null;
      if (raw.startsWith('#')) {
        internalForm = true;
        const fragment = raw.slice(1);
        target = fragment === '' ? { chapterIndex, id: `start-${pad3(chapterIndex + 1)}` } : index.resolveFragment(fragment);
      } else {
        const hashIndex = raw.indexOf('#');
        if (hashIndex >= 0 && filePath) {
          const before = raw.slice(0, hashIndex);
          const fragment = raw.slice(hashIndex + 1);
          const relativeFile = !!before && !before.startsWith('/') && !before.startsWith('\\')
            && !before.startsWith('//') && !/^[a-z][a-z0-9+.-]*:/i.test(before) && !before.includes('?');
          if (relativeFile) {
            const resolved = resolveLocalPath(filePath, before);
            if (resolved && isSamePath(resolved, filePath)) {
              internalForm = true;
              target = fragment === ''
                ? { chapterIndex, id: `start-${pad3(chapterIndex + 1)}` }
                : index.resolveFragment(fragment);
            }
          }
        }
      }
      if (internalForm) {
        if (target) {
          const href = target.chapterIndex === chapterIndex
            ? `#${target.id}`
            : `${chapterFileName(target.chapterIndex)}#${target.id}`;
          anchor.setAttribute('href', href);
        } else {
          unwrapAnchor(anchor);
        }
        continue;
      }
      const external = validateExternalEpubHref(raw);
      if (external !== null) anchor.setAttribute('href', external);
      else unwrapAnchor(anchor);
    }
  });
}

function rewriteFootnotes(
  doc: Document,
  refs: RefRecord[],
  footnotesByLabel: Map<string, FootnoteRecord>,
): void {
  // 按首次引用顺序给脚注编号，每次引用都有独立返回链接
  const numbers = new Map<string, number>();
  for (const ref of refs) {
    if (!numbers.has(ref.label)) numbers.set(ref.label, numbers.size + 1);
    ref.number = numbers.get(ref.label) as number;
    const footnote = footnotesByLabel.get(ref.label);
    if (!footnote) {
      const text = doc.createTextNode(String(ref.number));
      const sup = ref.element;
      while (sup.firstChild) sup.removeChild(sup.firstChild);
      sup.appendChild(text);
      sup.removeAttribute('data-epub-noteref');
      continue;
    }
    const sup = ref.element;
    while (sup.firstChild) sup.removeChild(sup.firstChild);
    sup.removeAttribute('data-epub-noteref');
    const link = doc.createElement('a');
    link.setAttribute('epub:type', 'noteref');
    link.setAttribute('id', ref.id);
    link.setAttribute('href', footnote.chapterIndex === ref.chapterIndex
      ? `#${footnote.id}`
      : `${chapterFileName(footnote.chapterIndex)}#${footnote.id}`);
    link.textContent = String(ref.number);
    sup.appendChild(link);
    footnote.refs.push(ref);
  }
  for (const footnote of footnotesByLabel.values()) {
    const el = footnote.element;
    el.setAttribute('epub:type', 'footnote');
    el.removeAttribute('data-epub-footnote');
    if (!footnote.refs.length) continue;
    const back = doc.createElement('p');
    back.setAttribute('class', 'footnote-backlinks');
    footnote.refs.forEach((ref, i) => {
      if (i > 0) back.appendChild(doc.createTextNode(' '));
      const link = doc.createElement('a');
      link.setAttribute('epub:type', 'backlink');
      link.setAttribute('href', ref.chapterIndex === footnote.chapterIndex
        ? `#${ref.id}`
        : `${chapterFileName(ref.chapterIndex)}#${ref.id}`);
      link.textContent = '↩';
      back.appendChild(link);
    });
    el.appendChild(back);
  }
}

function hasSubstantivePreface(chapter: HTMLElement, labels: WeakMap<Element, string>): boolean {
  for (const node of [...chapter.childNodes]) {
    if (node.nodeType === Node.TEXT_NODE) {
      if ((node.nodeValue ?? '').trim()) return true;
      continue;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) continue;
    const el = node as Element;
    if (labels.has(el)) return false;
    if (isEmptyAnchorElement(el)) continue;
    const tag = el.tagName.toLowerCase();
    if (tag === 'hr' || tag === 'br') continue;
    if (tag === 'img' || tag === 'table' || tag === 'pre' || el.hasAttribute('data-epub-latex')) return true;
    if (el.matches('.display-math, .math-inline')) return true;
    if ((el.textContent ?? '').trim()) return true;
    if (el.querySelector('img, table, pre, [data-epub-latex], .display-math, .math-inline')) return true;
  }
  return false;
}

function buildNavTree(headings: HeadingRecord[], title: string, hasPreface: boolean): EpubNavItem[] {
  const roots: EpubNavItem[] = [];
  const stack: Array<{ level: number; item: EpubNavItem }> = [];
  for (const heading of headings) {
    const label = normalizeLabel(heading.label);
    if (!label) continue;
    const item: EpubNavItem = {
      label,
      href: `${chapterFileName(heading.chapterIndex)}#${heading.id}`,
      children: [],
    };
    while (stack.length && stack[stack.length - 1].level >= heading.level) stack.pop();
    if (stack.length) stack[stack.length - 1].item.children.push(item);
    else roots.push(item);
    stack.push({ level: heading.level, item });
  }
  if (!roots.length) {
    return [{ label: title, href: `chapter-001.xhtml#start-001`, children: [] }];
  }
  if (hasPreface) {
    roots.unshift({ label: '前言', href: `chapter-001.xhtml#start-001`, children: [] });
  }
  return roots;
}

// ---------- 文档准备入口 ----------

export function prepareEpubDocument(input: EpubContentInput): PreparedEpubDocument {
  const fragment = markdownToEpubFragment(input.markdown, input.softLineBreaks);
  const doc = fragment.ownerDocument;
  const imageSources = new WeakMap<Element, string>();

  // 先取出脚注区，避免脚注正文参与拆章与正文码点统计
  const footnoteContainer = fragment.querySelector('[data-epub-footnotes]');
  const rawAsides: Element[] = [];
  if (footnoteContainer) {
    for (const child of [...footnoteContainer.children]) {
      if (child.tagName === 'ASIDE' && child.hasAttribute('data-epub-footnote')) rawAsides.push(child);
    }
    footnoteContainer.remove();
  }

  const root = doc.createElement('div');
  cleanInto(fragment, root, imageSources);
  unwrapAnchorsAroundImages(root, doc);
  splitMisnestedParagraphs(root, doc);

  const cleanedAsides: Array<{ label: string; element: HTMLElement }> = [];
  for (const rawAside of rawAsides) {
    const label = rawAside.getAttribute('data-epub-footnote') || '';
    const aside = doc.createElement('aside');
    aside.setAttribute('data-epub-footnote', label);
    cleanInto(rawAside, aside, imageSources);
    unwrapAnchorsAroundImages(aside, doc);
    splitMisnestedParagraphs(aside, doc);
    cleanedAsides.push({ label, element: aside });
  }

  if (!haveSubstantiveContent(root, cleanedAsides.map((item) => item.element))) {
    throw new Error(EPUB_ERRORS.empty);
  }

  // 书名：首个非空顶层 H1 → 去路径和文稿后缀的标签标题 → 未命名
  const headingLabels = new WeakMap<Element, string>();
  let title = '';
  for (const child of root.children) {
    if (!/^H[1-6]$/.test(child.tagName)) continue;
    const label = normalizeLabel(extractText(child));
    if (!label) continue;
    headingLabels.set(child, label);
    if (!title && child.tagName === 'H1') title = label;
  }
  if (!title) title = cleanTabTitle(input.title);
  if (!title) title = '未命名';

  // 语言启发式：正文普通文字（排除代码、公式、地址与附注标记）中的汉字数与拉丁字母数
  const bodyForLanguage = collectVisibleText(root, ['sup[data-epub-noteref]'], new Set(['code', 'pre', 'kbd']))
    + ' ' + cleanedAsides.map((item) => collectVisibleText(item.element, ['sup[data-epub-noteref]'], new Set(['code', 'pre', 'kbd']))).join(' ');
  const language = chooseLanguage(bodyForLanguage, title);

  const visibleCodePoints = countUnicodeCodePoints(root);
  const mediaCount = countMedia(root) + cleanedAsides.reduce((sum, item) => sum + countMedia(item.element), 0);
  const chapters = splitChapters(root, visibleCodePoints, mediaCount, headingLabels);

  // 脚注区放入最后一章并带上可见标题
  if (cleanedAsides.length) {
    const last = chapters[chapters.length - 1];
    const section = doc.createElement('section');
    section.setAttribute('class', 'notes');
    section.setAttribute('epub:type', 'footnotes');
    const noteTitle = doc.createElement('h2');
    noteTitle.setAttribute('class', 'notes-title');
    noteTitle.textContent = '注释';
    section.appendChild(noteTitle);
    for (const item of cleanedAsides) section.appendChild(item.element);
    last.appendChild(section);
  }

  // 章节标题在公式替换前由顶层标题原文得到
  const chapterTitles = chapters.map((chapter) => {
    for (const child of [...chapter.children]) {
      if (!/^H[1-6]$/.test(child.tagName)) continue;
      const label = headingLabels.get(child) ?? normalizeLabel(extractText(child));
      if (label) return label;
    }
    return title;
  });

  const wrappers = new WeakSet<Element>();
  const rendered = renderEpubFormulas(chapters, wrappers);
  const anchors = assignEpubAnchors(wrappers, chapters, headingLabels);
  rewriteEpubLinks(chapters, input.filePath, anchors.index);
  rewriteFootnotes(doc, anchors.refs, anchors.footnotesByLabel);
  // 防止脚注引用嵌套在普通链接中形成非法嵌套 a
  for (const chapter of chapters) {
    for (const outer of [...chapter.querySelectorAll('a')].reverse()) {
      if (!outer.querySelector('a')) continue;
      const href = outer.getAttribute('href');
      if (href !== null) outer.removeAttribute('href');
    }
  }
  const nav = buildNavTree(anchors.index.headings, title, hasSubstantivePreface(chapters[0], headingLabels));

  return {
    imageSources,
    imagePaths: new WeakMap(),
    input,
    title,
    language,
    chapters,
    chapterTitles,
    formulaEntries: rendered.entries,
    formulaXml: rendered.formulaXml,
    mathFallbackCount: rendered.mathFallbackCount,
    nav,
  };
}

// ---------- 图片、图表与资源预算 ----------

type BookImageFormat = 'png' | 'jpeg' | 'gif';

interface ImageOutcome {
  ok: boolean;
  format?: BookImageFormat;
  bytes?: Uint8Array;
  reusedLocal?: boolean;
}

interface ImageEventInfo {
  key: string;
  raw: string;
  ref: ExportImageSourceRef;
}

type MediaEvent =
  | { kind: 'image'; img: HTMLImageElement }
  | { kind: 'diagram'; pre: HTMLPreElement; code: HTMLElement; source: string };

function collectMediaEvents(chapters: HTMLElement[]): MediaEvent[] {
  const events: MediaEvent[] = [];
  const visit = (parent: Node) => {
    for (const node of [...parent.childNodes]) {
      if (node.nodeType !== Node.ELEMENT_NODE) continue;
      const el = node as HTMLElement;
      if (el.tagName === 'IMG') {
        events.push({ kind: 'image', img: el as HTMLImageElement });
        continue;
      }
      if (el.tagName === 'PRE') {
        const children = [...el.children];
        if (children.length === 1 && children[0].tagName === 'CODE' && children[0].hasAttribute('data-epub-mermaid')) {
          const code = children[0] as HTMLElement;
          events.push({ kind: 'diagram', pre: el as HTMLPreElement, code, source: code.textContent ?? '' });
          continue;
        }
      }
      visit(el);
    }
  };
  for (const chapter of chapters) visit(chapter);
  return events;
}

function normalizeDeclaredMime(raw: string): string {
  const mime = String(raw || '').split(';')[0].trim().toLowerCase();
  if (mime === 'image/jpg') return 'image/jpeg';
  if (mime === 'image/x-ms-bmp') return 'image/bmp';
  return mime;
}

async function convertBytesToBookImage(
  bytes: Uint8Array,
  options: { declaredMime: string; localPath?: string | null; signal?: AbortSignal },
): Promise<ImageOutcome> {
  const { declaredMime, localPath, signal } = options;
  if (!bytes.byteLength) return { ok: false };
  const mime = normalizeDeclaredMime(declaredMime);
  const looksSvg = mime === 'image/svg+xml' || (!!localPath && /\.svg$/i.test(localPath));
  if (looksSvg) {
    const result = await rasterizeSvgToPngBytes(bytes, {
      contentWidth: EXPORT_IMAGE_LIMITS.rasterContentWidth,
      timeoutMs: EXPORT_IMAGE_LIMITS.perImageTimeoutMs,
      signal,
    });
    if (!result.ok || !result.bytes || !result.bytes.byteLength) return { ok: false };
    return { ok: true, format: 'png', bytes: result.bytes };
  }
  const format = sniffImageFormat(bytes);
  if (!format) return { ok: false };
  if (mime && mime !== 'application/octet-stream' && mime !== IMAGE_FORMAT_MIME[format]) {
    return { ok: false };
  }
  const pixels = sniffPixelCount(bytes);
  if (pixels !== null && !withinPixelLimit(pixels)) return { ok: false };
  if (format === 'png' || format === 'gif' || format === 'jpeg') {
    if (pixels === null || !await validateBookBitmap(bytes, format, signal)) return { ok: false };
    return { ok: true, format, bytes };
  }
  if (format === 'webp' || format === 'bmp') {
    const transcoded = await transcodeBitmapBytesToPng(bytes, format === 'webp' ? 'image/webp' : 'image/bmp', {
      contentWidth: EXPORT_IMAGE_LIMITS.rasterContentWidth,
      timeoutMs: EXPORT_IMAGE_LIMITS.perImageTimeoutMs,
      signal,
    });
    if (!transcoded.ok || !transcoded.bytes || !transcoded.bytes.byteLength) return { ok: false };
    return { ok: true, format: 'png', bytes: transcoded.bytes };
  }
  return { ok: false };
}

export interface ResolveEpubMediaOptions {
  resolver: LocalAssetResolver | null;
  localAssets?: LocalAssetSnapshot | null;
  signal?: AbortSignal;
  stats: EpubContentStats;
}

export async function resolveEpubMedia(
  prepared: PreparedEpubDocument,
  options: ResolveEpubMediaOptions,
): Promise<EpubImageAsset[]> {
  const { resolver, localAssets, signal, stats } = options;
  const doc = prepared.chapters[0].ownerDocument;
  const filePath = prepared.input.filePath;
  const events = collectMediaEvents(prepared.chapters);
  const rawCounts = new Map<string, number>();
  for (const ev of events) {
    if (ev.kind !== 'image') continue;
    const raw = prepared.imageSources.get(ev.img);
    if (raw) rawCounts.set(raw, (rawCounts.get(raw) ?? 0) + 1);
  }

  const phase = new AbortController();
  let externalAborted = false;
  const onExternalAbort = () => { externalAborted = true; phase.abort(); };
  if (signal) signal.addEventListener('abort', onExternalAbort, { once: true });
  let phaseTimer: ReturnType<typeof setTimeout> | undefined;

  const checkExternal = () => {
    if (externalAborted || signal?.aborted) throw abortError();
  };

  const deadline = performance.now() + EXPORT_IMAGE_LIMITS.assetsTimeoutMs;
  const expired = () => {
    checkExternal();
    if (!phase.signal.aborted && performance.now() >= deadline) phase.abort();
    return phase.signal.aborted;
  };

  const infoCache = new Map<HTMLImageElement, ImageEventInfo | null>();
  const infoFor = (img: HTMLImageElement): ImageEventInfo | null => {
    if (infoCache.has(img)) return infoCache.get(img) ?? null;
    const raw = prepared.imageSources.get(img);
    if (!raw) { infoCache.set(img, null); return null; }
    const ref = classifyImageSource(filePath, raw);
    const key = ref.kind === 'local' ? `local:${ref.path}`
      : ref.kind === 'remote' ? `remote:${raw}`
        : ref.kind === 'data' ? `data:${raw}` : `invalid:${raw}`;
    const info: ImageEventInfo = { key, raw, ref };
    infoCache.set(img, info);
    return info;
  };

  const resolveDataUri = async (raw: string): Promise<ImageOutcome> => {
    const match = /^data:image\/(png|jpeg|gif|webp);base64,([a-z0-9+/]+={0,2})$/i.exec(raw);
    if (!match) return { ok: false };
    const declared = `image/${match[1].toLowerCase()}`;
    const payload = match[2];
    const padding = payload.endsWith('==') ? 2 : payload.endsWith('=') ? 1 : 0;
    const estimated = Math.floor(payload.length * 3 / 4) - padding;
    if (estimated <= 0 || estimated > EPUB_LIMITS.maxMediaBytes) return { ok: false };
    const bytes = decodeValidatedBase64(payload);
    if (!bytes || !bytes.byteLength || bytes.byteLength > EPUB_LIMITS.maxMediaBytes) return { ok: false };
    return convertBytesToBookImage(bytes, { declaredMime: declared, signal: phase.signal });
  };

  const resolveLocalFile = async (localPath: string): Promise<ImageOutcome> => {
    if (expired()) return { ok: false };
    let res: { mime?: string; base64?: string } | null = null;
    try {
      res = await withSignal(Promise.resolve(readLocalImageBase64(localPath)), phase.signal);
    } catch (error) {
      if (isAbortError(error) && externalAborted) throw abortError();
      return { ok: false };
    }
    if (externalAborted) throw abortError();
    if (expired() || !res || typeof res.base64 !== 'string' || !res.base64) return { ok: false };
    const clean = res.base64.replace(/\s+/g, '');
    const estimated = Math.floor(clean.length * 3 / 4);
    if (estimated <= 0 || estimated > EPUB_LIMITS.maxMediaBytes) return { ok: false };
    const bytes = decodeValidatedBase64(res.base64);
    if (!bytes || !bytes.byteLength) return { ok: false };
    return convertBytesToBookImage(bytes, { declaredMime: String(res.mime || ''), localPath, signal: phase.signal });
  };

  const resolveRemote = async (info: ImageEventInfo): Promise<ImageOutcome> => {
    const url = validateUploadedImageUrl(info.raw);
    if (!url) return { ok: false };
    const count = rawCounts.get(info.raw) ?? 0;
    if (resolver && localAssets?.has(info.raw) && count === 1) {
      let verified: { matched?: boolean; mime?: string; base64?: string } | null = null;
      try {
        if (expired()) return { ok: false };
        verified = await withImageTimeout(Promise.resolve(resolver.resolve(info.raw)), phase.signal);
      } catch (error) {
        if (isAbortError(error) && externalAborted) throw abortError();
        verified = null;
      }
      if (expired()) return { ok: false };
      if (verified && verified.matched === true && typeof verified.base64 === 'string' && verified.base64) {
        const bytes = decodeValidatedBase64(verified.base64);
        if (bytes && bytes.byteLength && bytes.byteLength <= EPUB_LIMITS.maxMediaBytes) {
          try {
            const converted = await convertBytesToBookImage(bytes, {
              declaredMime: String(verified.mime || ''),
              signal: phase.signal,
            });
            if (externalAborted) throw abortError();
            if (converted.ok && converted.bytes) return { ...converted, reusedLocal: true };
          } catch {
            checkExternal();
          }
        }
      }
    }
    if (expired()) return { ok: false };
    const remote = await loadRemoteImagePngBytes(url, {
      contentWidth: EXPORT_IMAGE_LIMITS.rasterContentWidth,
      timeoutMs: EXPORT_IMAGE_LIMITS.perImageTimeoutMs,
      signal: phase.signal,
    });
    if (externalAborted) throw abortError();
    if (!remote.ok || !remote.bytes || !remote.bytes.byteLength) return { ok: false };
    return { ok: true, format: 'png', bytes: remote.bytes };
  };

  const runImageTask = (info: ImageEventInfo): Promise<ImageOutcome> => {
    const task = (async (): Promise<ImageOutcome> => {
      try {
        checkExternal();
        let outcome: ImageOutcome;
        if (info.ref.kind === 'invalid') outcome = { ok: false };
        else if (info.ref.kind === 'data') outcome = await resolveDataUri(info.raw);
        else if (info.ref.kind === 'local') outcome = await resolveLocalFile(info.ref.path);
        else outcome = await resolveRemote(info);
        if (externalAborted || signal?.aborted) throw abortError();
        return outcome;
      } catch (error) {
        if (externalAborted || signal?.aborted) throw abortError();
        if (isAbortError(error) && externalAborted) throw abortError();
        return { ok: false };
      }
    })();
    task.catch(() => { /* 由消费方处理取消，避免未处理的 Promise 拒绝 */ });
    return task;
  };

  const decisions = new Map<string, { resource?: EpubImageAsset }>();
  const outcomes = new Map<string, Promise<ImageOutcome>>();
  const unconsumed = new Set<string>();
  const started = new Set<string>();
  let prefetch = 0;
  let remaining = EPUB_LIMITS.maxMediaBytes;
  let imageCounter = 0;
  let illustrationCounter = 0;
  const resources: EpubImageAsset[] = [];

  const allocate = (format: BookImageFormat, bytes: Uint8Array): EpubImageAsset => {
    imageCounter += 1;
    const number = String(imageCounter).padStart(4, '0');
    const extension = IMAGE_FORMAT_EXTENSION[format];
    const asset: EpubImageAsset = {
      id: `img${number}`,
      href: `images/img-${number}.${extension}`,
      mediaType: IMAGE_FORMAT_MIME[format] as EpubImageAsset['mediaType'],
      extension: extension as EpubImageAsset['extension'],
      bytes,
    };
    resources.push(asset);
    remaining -= bytes.byteLength;
    return asset;
  };

  const createImageOutput = (asset: EpubImageAsset, alt: string): HTMLImageElement => {
    const el = doc.createElement('img');
    prepared.imagePaths.set(el, asset.href);
    el.setAttribute('alt', alt);
    return el;
  };

  const createPlaceholder = (): HTMLElement => {
    const span = doc.createElement('span');
    span.setAttribute('class', 'blue-img-placeholder');
    span.textContent = '[图片未能嵌入]';
    return span;
  };

  const replacePreservingId = (original: Element, replacement: Element): void => {
    const id = original.getAttribute('id');
    if (id) replacement.setAttribute('id', id);
    original.replaceWith(replacement);
  };

  const ensureTask = (info: ImageEventInfo) => {
    if (outcomes.has(info.key) || expired()) return;
    started.add(info.key);
    outcomes.set(info.key, runImageTask(info));
  };

  const fillWindow = () => {
    while (unconsumed.size < EXPORT_IMAGE_LIMITS.networkConcurrency && prefetch < events.length && !expired()) {
      const ev = events[prefetch];
      prefetch += 1;
      if (ev.kind !== 'image') continue;
      const info = infoFor(ev.img);
      if (!info) continue;
      if (decisions.has(info.key) || started.has(info.key)) continue;
      unconsumed.add(info.key);
      ensureTask(info);
    }
  };

  let generateDiagram: ReturnType<typeof createDiagramPngBatch> | null = null;

  try {
    checkExternal();
    phaseTimer = setTimeout(() => phase.abort(), EXPORT_IMAGE_LIMITS.assetsTimeoutMs);
    fillWindow();
    for (const ev of events) {
      checkExternal();
      if (ev.kind === 'diagram') {
        let result: Awaited<ReturnType<ReturnType<typeof createDiagramPngBatch>>> | undefined;
        try {
          if (!expired()) {
            generateDiagram ??= createDiagramPngBatch('platform', phase.signal);
            if (!expired()) result = await withSignal(Promise.resolve(generateDiagram(ev.source)), phase.signal);
          }
        } catch {
          result = undefined;
        }
        if (externalAborted || signal?.aborted) throw abortError();
        if (result && result.bytes && result.bytes.byteLength > 0 && result.bytes.byteLength <= remaining) {
          const asset = allocate('png', result.bytes);
          const figure = doc.createElement('figure');
          figure.setAttribute('class', 'diagram');
          const img = createImageOutput(asset, result.name || '图表');
          figure.appendChild(img);
          replacePreservingId(ev.pre, figure);
        } else {
          stats.diagramFallbackCount += 1;
          ev.code.removeAttribute('data-epub-mermaid');
        }
        continue;
      }
      const img = ev.img;
      const info = infoFor(img);
      if (!info) {
        replacePreservingId(img, createPlaceholder());
        stats.missingImageCount += 1;
        continue;
      }
      const prior = decisions.get(info.key);
      if (prior) {
        if (prior.resource) {
          replacePreservingId(img, createImageOutput(prior.resource, `插图 ${++illustrationCounter}`));
        } else {
          replacePreservingId(img, createPlaceholder());
          stats.missingImageCount += 1;
        }
        continue;
      }
      if (!outcomes.has(info.key)) {
        unconsumed.add(info.key);
        ensureTask(info);
      }
      let outcome: ImageOutcome;
      try {
        outcome = await outcomes.get(info.key) ?? { ok: false };
      } catch {
        throw abortError();
      }
      unconsumed.delete(info.key);
      outcomes.delete(info.key);
      if (externalAborted || signal?.aborted) throw abortError();
      if (!outcome.ok || !outcome.format || !outcome.bytes || outcome.bytes.byteLength === 0
        || outcome.bytes.byteLength > remaining) {
        decisions.set(info.key, {});
        replacePreservingId(img, createPlaceholder());
        stats.missingImageCount += 1;
        fillWindow();
        continue;
      }
      const asset = allocate(outcome.format, outcome.bytes);
      decisions.set(info.key, { resource: asset });
      if (outcome.reusedLocal) stats.reusedLocalCount += 1;
      replacePreservingId(img, createImageOutput(asset, `插图 ${++illustrationCounter}`));
      fillWindow();
    }
    checkExternal();
    return resources;
  } finally {
    if (phaseTimer !== undefined) clearTimeout(phaseTimer);
    signal?.removeEventListener('abort', onExternalAbort);
  }
}

// ---------- 可序列化节点输出 ----------

function domNodeToXmlNodes(parent: Node, prepared: PreparedEpubDocument): XmlNode[] {
  const out: XmlNode[] = [];
  for (const node of parent.childNodes) {
    if (node.nodeType === Node.TEXT_NODE) {
      out.push(xmlText(node.nodeValue ?? ''));
      continue;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) continue;
    const el = node as Element;
    const tag = el.tagName.toLowerCase();
    const converted = convertDomElement(el, tag, prepared);
    if (converted) out.push(converted);
    else out.push(...domNodeToXmlNodes(el, prepared));
  }
  return out;
}

function convertDomElement(el: Element, tag: string, prepared: PreparedEpubDocument): XmlElement | null {
  if (!ALLOWED_TAGS.has(tag)) return null;
  const mathNode = prepared.formulaXml.get(el);
  let name = tag;
  if (tag === 'a' && !el.hasAttribute('href')) name = 'span';
  const attrs: Array<[string, string]> = [];
  const id = el.getAttribute('id');
  if (id && /^(?:h|a|fn|ref|m)\d{4,}$/.test(id)) attrs.push(['id', id]);
  const classAttr = el.getAttribute('class');
  if (classAttr) {
    const classes = classAttr.split(/\s+/).filter((className) => ALLOWED_CLASSES.has(className));
    if (classes.length) attrs.push(['class', classes.join(' ')]);
  }
  const dir = el.getAttribute('dir');
  if (dir === 'ltr' || dir === 'rtl' || dir === 'auto') attrs.push(['dir', dir]);
  if (name === 'td' || name === 'th') {
    for (const attrName of ['colspan', 'rowspan']) {
      const value = el.getAttribute(attrName);
      if (value && /^\d{1,4}$/.test(value)) {
        const n = Number(value);
        if (n >= 1 && n <= 1000) attrs.push([attrName, String(n)]);
      }
    }
  }
  if (name === 'ol') {
    const start = el.getAttribute('start');
    if (start && /^-?\d{1,9}$/.test(start)) attrs.push(['start', String(Number(start))]);
  }
  if (tag === 'a') {
    const href = el.getAttribute('href');
    if (href !== null && href !== '') {
      const internal = href.startsWith('#') || /^[a-z0-9-]+\.xhtml#/.test(href);
      const external = validateExternalEpubHref(href) !== null;
      if (internal || external) attrs.push(['href', href]);
    }
    const epubType = el.getAttribute('epub:type');
    if ((epubType === 'noteref' || epubType === 'backlink') && name === 'a') attrs.push(['epub:type', epubType]);
  }
  if (name === 'aside' && el.getAttribute('epub:type') === 'footnote') attrs.push(['epub:type', 'footnote']);
  if (name === 'section' && el.getAttribute('epub:type') === 'footnotes') attrs.push(['epub:type', 'footnotes']);
  if (tag === 'img') {
    const src = prepared.imagePaths.get(el);
    if (!src) throw new Error(EPUB_ERRORS.invalidStructure);
    attrs.push(['src', src]);
    const alt = el.getAttribute('alt');
    if (alt !== null) attrs.push(['alt', alt]);
  }
  let children: XmlNode[];
  if (mathNode) children = [mathNode];
  else if (tag === 'img' || tag === 'br' || tag === 'hr') children = [];
  else children = domNodeToXmlNodes(el, prepared);
  return xmlElement(name, attrs, children);
}

// 按最终父节点检查内容模型。结构不完整时只改包裹标签，保持原文、图片及锚点顺序。
const TABLE_CHILDREN: Record<string, string[]> = {
  table: ['caption', 'thead', 'tbody', 'tr', 'tfoot'],
  thead: ['tr'], tbody: ['tr'], tfoot: ['tr'], tr: ['th', 'td'],
};
const TABLE_PARTS = new Set(Object.values(TABLE_CHILDREN).flat());
const PHRASING = new Set(['span', 'strong', 'em', 'b', 'i', 'u', 's', 'del', 'small', 'mark', 'kbd', 'sub', 'sup', 'code', 'a', 'img', 'br', 'math']);

function normalizeChildren(nodes: XmlNode[], parent = 'body', inline = false, inCaption = false, inHeader = false): void {
  const visible = nodes.filter(node => node.type === 'element' || /[^\t\n\r ]/.test(node.text));
  const captions = visible.filter(node => node.type === 'element' && node.name === 'figcaption');
  const list = parent === 'ol' || parent === 'ul';
  for (const node of nodes) {
    if (node.type === 'text' || node.name === 'math') continue;
    const tag = node.name;
    const invalidCaption = tag === 'figcaption' && (parent !== 'figure' || captions.length !== 1
      || (node !== visible[0] && node !== visible[visible.length - 1]));
    if (invalidCaption || (tag === 'li' && !list)) {
      node.name = node.children.every(child => child.type === 'text' || PHRASING.has(child.name)) ? 'p' : 'div';
    }
    if (TABLE_PARTS.has(tag) && !TABLE_CHILDREN[parent]?.includes(tag)) node.name = 'div';
    if (tag === 'table' && (inCaption || !validTable(node))) node.name = 'div';
    if (inHeader && /^(h[1-6]|section|aside)$/.test(tag)) node.name = 'div';
    if (inline && !PHRASING.has(node.name)) node.name = 'span';
    if (node.name !== tag) node.attrs = node.attrs.filter(([key]) => ['class', 'id', 'dir'].includes(key));
    if (node.name === 'ol' || node.name === 'ul') {
      node.children = node.children.map(child => {
        if (child.type === 'text' ? !/[^\t\n\r ]/.test(child.text) : child.name === 'li') return child;
        return xmlElement('li', [], [child]);
      });
    }
    const phrasingOnly = inline || PHRASING.has(node.name) || /^(p|pre|h[1-6])$/.test(node.name);
    normalizeChildren(node.children, node.name, phrasingOnly, inCaption || node.name === 'caption', inHeader || node.name === 'th');
  }
}

function validTable(node: XmlElement): boolean {
  const allowed = TABLE_CHILDREN[node.name];
  if (!allowed) return true;
  const tags: string[] = [];
  for (const child of node.children) {
    if (child.type === 'text') {
      if (/[^\t\n\r ]/.test(child.text)) return false;
    } else {
      if (!allowed.includes(child.name) || !validTable(child)) return false;
      tags.push(child.name);
    }
  }
  if (node.name !== 'table') return tags.length > 0;
  return /^(?:caption,)?(?:thead,)?(?:(?:tbody,)+|(?:tr,)+)(?:tfoot,)?$/.test(tags.join(',') + ',');
}

export function finalizeEpubContent(
  prepared: PreparedEpubDocument,
  images: EpubImageAsset[],
  stats: EpubContentStats,
): EpubBookContent {
  const chapters: EpubChapter[] = prepared.chapters.map((container, index) => {
    const number = index + 1;
    const code = pad3(number);
    const body = domNodeToXmlNodes(container, prepared);
    normalizeChildren(body);
    const entries = prepared.formulaEntries[index] ?? [];
    const hasMath = entries.some((entry) => entry.valid);
    if (hasMath) {
      body.push(xmlElement('p', [['class', 'formula-source-link']], [
        xmlElement('a', [['href', `formulas.xhtml#f-ch${code}`]], [xmlText('查看本章公式原文')]),
      ]));
    }
    return {
      id: `c${code}`,
      href: `chapter-${code}.xhtml`,
      title: prepared.chapterTitles[index] || prepared.title,
      startId: `start-${code}`,
      body,
      hasMath,
    };
  });

  const formulaSections: EpubFormulaSection[] = [];
  prepared.formulaEntries.forEach((entries, index) => {
    if (!entries.some((entry) => entry.valid)) return;
    const number = index + 1;
    const code = pad3(number);
    const chapterHref = `chapter-${code}.xhtml`;
    const items: EpubFormulaItem[] = entries.map((entry) => ({
      chapterNumber: number,
      chapterHref,
      anchor: entry.anchor,
      latex: entry.latex,
      display: entry.display,
    }));
    formulaSections.push({
      chapterNumber: number,
      anchor: `f-ch${code}`,
      chapterHref,
      chapterTitle: prepared.chapterTitles[index] || prepared.title,
      items,
    });
  });

  return {
    title: prepared.title,
    language: prepared.language,
    chapters,
    nav: prepared.nav,
    images,
    ...(formulaSections.length ? { formulas: formulaSections } : {}),
  };
}

export interface BuildEpubContentOptions extends ResolveEpubMediaOptions {}

export async function buildEpubContent(
  input: EpubContentInput,
  options: BuildEpubContentOptions,
): Promise<EpubBookContent> {
  const prepared = prepareEpubDocument(input);
  options.stats.mathFallbackCount = prepared.mathFallbackCount;
  const images = await resolveEpubMedia(prepared, options);
  return finalizeEpubContent(prepared, images, options.stats);
}
