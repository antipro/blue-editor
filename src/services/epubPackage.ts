// EPUB 3 容器打包层：严格 XML 写入、OPF 清单与书脊、双目录（nav + NCX）、OCF ZIP32 打包与结构自检

import { strToU8, zipSync } from 'fflate';
// @ts-ignore Vite ?raw 导入把样式表作为字符串内联
import epubCss from './epub.css?raw';

// 个别测试环境会把 CSS 导入置空（包括 ?raw）；此时使用与 epub.css 相同的相对排版规则作为后备，
// 不包含颜色、背景、固定字号或嵌入字体，正式构建仍以 ?raw 导入的文件原文为准。
const FALLBACK_CSS = [
  'body { line-height: 1.6; overflow-wrap: break-word; }',
  'h1,h2,h3,h4,h5,h6 { line-height: 1.3; break-after: avoid; }',
  'p { margin: .65em 0; }',
  'img { max-width: 100%; height: auto; }',
  '.center,.blue-img-row,.diagram,.display-math { text-align: center; }',
  '.blue-img-row img { max-height: 1.75em; width: auto; vertical-align: middle; }',
  'blockquote,.callout { margin: 1em 0; padding-left: .8em; border-left: .15em solid currentColor; }',
  '.callout-head { font-weight: bold; }',
  'pre,code,kbd { font-family: monospace; overflow-wrap: anywhere; }',
  'pre { white-space: pre-wrap; word-wrap: break-word; padding: .6em; border: thin solid currentColor; }',
  'table { border-collapse: collapse; width: 100%; table-layout: fixed; }',
  'th,td { padding: .25em; border: thin solid currentColor; word-wrap: break-word; overflow-wrap: anywhere; }',
  '.tasks { list-style: none; padding-left: 1em; }',
  '.note { font-size: .9em; }',
  'sup { font-size: .8em; }',
  '',
].join('\n');
const STYLESHEET: string = typeof epubCss === 'string' && epubCss.trim() ? epubCss : FALLBACK_CSS;

export const EPUB_NAMESPACES = {
  xhtml: 'http://www.w3.org/1999/xhtml',
  epub: 'http://www.idpf.org/2007/ops',
  opf: 'http://www.idpf.org/2007/opf',
  container: 'urn:oasis:names:tc:opendocument:xmlns:container',
  ncx: 'http://www.daisy.org/z3986/2005/ncx/',
  mathml: 'http://www.w3.org/1998/Math/MathML',
  dc: 'http://purl.org/dc/elements/1.1/',
} as const;

export const EPUB_LIMITS = {
  /** 图片与 Mermaid 合计的二进制字节上限 */
  maxMediaBytes: 12 * 1024 * 1024,
  /** XML 与 CSS 合计字节上限 */
  maxXmlCssBytes: 8 * 1024 * 1024,
  /** 最终 ZIP 字节上限 */
  maxZipBytes: 16 * 1024 * 1024,
  /** OCF 条目总数上限（达到即拒绝） */
  maxZipEntries: 65_535,
} as const;

export const EPUB_ERRORS = {
  empty: '当前文档为空，暂无可导出的内容',
  tooLarge: '电子书过大，请压缩图片或分篇导出',
  contentTooLarge: '电子书过大，请压缩图片或分篇导出',
  invalidStructure: '电子书结构校验失败，已停止导出',
} as const;

// ---------- 严格 XML 写入 ----------

export interface XmlText {
  type: 'text';
  text: string;
}

export interface XmlElement {
  type: 'element';
  name: string;
  attrs: Array<[string, string]>;
  children: XmlNode[];
}

export type XmlNode = XmlText | XmlElement;

export function xmlText(text: string): XmlText {
  return { type: 'text', text };
}

export function xmlElement(
  name: string,
  attrs: Array<[string, string]> = [],
  children: XmlNode[] = [],
): XmlElement {
  return { type: 'element', name, attrs, children };
}

const XML_NAME_RE = /^[A-Za-z_][A-Za-z0-9_.:-]*$/;

/** 只保 XML 1.0 合法码点：剔除孤立代理项、非法 C0 控制符、U+FFFE 与 U+FFFF，保留合法代理对与 emoji */
export function filterXmlChars(value: string): string {
  const input = String(value ?? '');
  let out = '';
  for (let i = 0; i < input.length; i++) {
    const code = input.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < input.length ? input.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        out += String.fromCodePoint(0x10000 + ((code - 0xd800) << 10) + (next - 0xdc00));
        i++;
      }
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) continue;
    if (
      code === 0x9 || code === 0xa || code === 0xd
      || (code >= 0x20 && code <= 0xd7ff)
      || (code >= 0xe000 && code <= 0xfffd)
    ) {
      out += input[i];
    }
  }
  return out;
}

export function escapeXmlText(value: string): string {
  return filterXmlChars(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

export function escapeXmlAttr(value: string): string {
  return filterXmlChars(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/\t/g, '&#9;')
    .replace(/\n/g, '&#10;')
    .replace(/\r/g, '&#13;');
}

function serializeXmlNodeInner(node: XmlNode): string {
  if (node.type === 'text') return escapeXmlText(node.text);
  const name = node.name;
  if (!XML_NAME_RE.test(name)) throw new Error(EPUB_ERRORS.invalidStructure);
  let attrs = '';
  const seen = new Set<string>();
  for (const [attrName, attrValue] of node.attrs) {
    if (!XML_NAME_RE.test(attrName) || seen.has(attrName)) throw new Error(EPUB_ERRORS.invalidStructure);
    seen.add(attrName);
    attrs += ` ${attrName}="${escapeXmlAttr(attrValue)}"`;
  }
  let children = '';
  for (const child of node.children) {
    if (child.type === 'text' && child.text === '') continue;
    const rendered = serializeXmlNodeInner(child);
    if (rendered !== '') children += rendered;
  }
  if (!children) return `<${name}${attrs}/>`;
  return `<${name}${attrs}>${children}</${name}>`;
}

export function serializeXmlNode(node: XmlNode): string {
  return serializeXmlNodeInner(node);
}

export function serializeXmlElement(element: XmlElement): string {
  return serializeXmlNodeInner(element);
}

export function serializeXmlDocument(root: XmlElement): string {
  return `<?xml version="1.0" encoding="UTF-8"?>\n${serializeXmlElement(root)}\n`;
}

/** 用严格 XML 解析复核文档，出现 parsererror、根元素或命名空间不符直接抛错停止导出 */
export function parseXmlStrict(xml: string, expected: { root: string; namespace?: string }): Document {
  const doc = new DOMParser().parseFromString(xml, 'application/xml');
  const errors = doc.getElementsByTagName('parsererror').length
    + (typeof doc.getElementsByTagNameNS === 'function' ? doc.getElementsByTagNameNS('*', 'parsererror').length : 0);
  if (errors > 0) throw new Error(EPUB_ERRORS.invalidStructure);
  const root = doc.documentElement;
  if (!root || root.localName !== expected.root) throw new Error(EPUB_ERRORS.invalidStructure);
  if (expected.namespace !== undefined && root.namespaceURI !== expected.namespace) {
    throw new Error(EPUB_ERRORS.invalidStructure);
  }
  return doc;
}

// ---------- 书籍内容模型 ----------

export interface EpubNavItem {
  label: string;
  href: string;
  children: EpubNavItem[];
}

export interface EpubImageAsset {
  id: string;
  href: string;
  mediaType: 'image/png' | 'image/jpeg' | 'image/gif';
  extension: 'png' | 'jpg' | 'gif';
  bytes: Uint8Array;
}

export interface EpubChapter {
  id: string;
  href: string;
  title: string;
  startId: string;
  body: XmlNode[];
  hasMath: boolean;
}

export interface EpubFormulaItem {
  chapterNumber: number;
  chapterHref: string;
  anchor: string;
  latex: string;
  display: boolean;
}

export interface EpubFormulaSection {
  chapterNumber: number;
  anchor: string;
  chapterHref: string;
  chapterTitle: string;
  items: EpubFormulaItem[];
}

export interface EpubBookContent {
  title: string;
  language: string;
  chapters: EpubChapter[];
  nav: EpubNavItem[];
  images: EpubImageAsset[];
  formulas?: EpubFormulaSection[];
}

export interface EpubPackageOptions {
  now?: Date;
  uuid?: string;
}

// ---------- UUID 与时间 ----------

export function generateEpubUuid(): string {
  const cryptoObj = typeof globalThis !== 'undefined' ? (globalThis as { crypto?: Crypto }).crypto : undefined;
  if (cryptoObj && typeof cryptoObj.randomUUID === 'function') {
    try { return cryptoObj.randomUUID(); } catch { /* 继续使用 getRandomValues */ }
  }
  const bytes = new Uint8Array(16);
  if (cryptoObj && typeof cryptoObj.getRandomValues === 'function') {
    cryptoObj.getRandomValues(bytes);
  } else {
    for (let i = 0; i < 16; i++) bytes[i] = Math.floor(Math.random() * 256);
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function resolveUuid(raw?: string): string {
  if (typeof raw === 'string') {
    const trimmed = raw.trim().replace(/^urn:uuid:/i, '');
    if (trimmed) return trimmed;
  }
  return generateEpubUuid();
}

function resolveModified(now?: Date): string {
  const value = now instanceof Date ? now : new Date();
  if (Number.isNaN(value.getTime())) throw new Error(EPUB_ERRORS.invalidStructure);
  return `${value.toISOString().slice(0, 19)}Z`;
}

// ---------- OCF ZIP32 容器 ----------

export interface OcfFile {
  path: string;
  bytes: Uint8Array;
  /** 已压缩图片默认 STORE；文本资源默认 DEFLATE 6 */
  store?: boolean;
}

const OCF_MIMETYPE = 'application/epub+zip';
const OCF_EPOCH = new Date(2000, 0, 1);

export function validateOcfPath(path: string): void {
  if (typeof path !== 'string' || !path) throw new Error(EPUB_ERRORS.invalidStructure);
  if (!/^[\x20-\x7e]+$/.test(path)) throw new Error(EPUB_ERRORS.invalidStructure);
  if (path.includes('\\')) throw new Error(EPUB_ERRORS.invalidStructure);
  if (path.startsWith('/') || path.endsWith('/')) throw new Error(EPUB_ERRORS.invalidStructure);
  if (/^[A-Za-z]:/.test(path)) throw new Error(EPUB_ERRORS.invalidStructure);
  const segments = path.split('/');
  if (segments.some((part) => part === '' || part === '.' || part === '..')) {
    throw new Error(EPUB_ERRORS.invalidStructure);
  }
  // 整数键会被 JavaScript 提前排序，不能作为扁平映射的键
  if (/^\d+$/.test(path)) throw new Error(EPUB_ERRORS.invalidStructure);
}

/** 生成严格 OCF ZIP32：首项为 STORE 的 mimetype，无 extra/comment，固定时间戳，拒绝重复路径与异常条目 */
export function buildOcfZip(entries: OcfFile[]): Uint8Array {
  if (!Array.isArray(entries)) throw new Error(EPUB_ERRORS.invalidStructure);
  if (entries.length + 1 >= EPUB_LIMITS.maxZipEntries) throw new Error(EPUB_ERRORS.contentTooLarge);
  const files: Record<string, [Uint8Array, { level: 0 | 6 }]> = Object.create(null);
  files.mimetype = [strToU8(OCF_MIMETYPE), { level: 0 }];
  const seen = new Set<string>(['mimetype']);
  for (const entry of entries) {
    validateOcfPath(entry.path);
    if (seen.has(entry.path)) throw new Error(EPUB_ERRORS.invalidStructure);
    seen.add(entry.path);
    if (!entry.bytes || typeof entry.bytes.byteLength !== 'number') throw new Error(EPUB_ERRORS.invalidStructure);
    // 已压缩图片固定 STORE，其余文本（XML/CSS/NCX/OPF）固定 DEFLATE 6
    const store = /\.(?:png|jpe?g|gif)$/i.test(entry.path);
    files[entry.path] = [entry.bytes, { level: store ? 0 : 6 }];
  }
  return zipSync(files, { level: 6, mtime: OCF_EPOCH });
}

// ---------- 各 XML 文档构建 ----------

function computeNavDepth(items: EpubNavItem[]): number {
  let max = 0;
  for (const item of items) {
    max = Math.max(max, 1 + computeNavDepth(item.children || []));
  }
  return max;
}

function buildContainerXml(): string {
  const root = xmlElement('container', [['xmlns', EPUB_NAMESPACES.container], ['version', '1.0']], [
    xmlElement('rootfiles', [], [
      xmlElement('rootfile', [
        ['full-path', 'OEBPS/content.opf'],
        ['media-type', 'application/oebps-package+xml'],
      ]),
    ]),
  ]);
  return serializeXmlDocument(root);
}

interface ManifestItem {
  id: string;
  href: string;
  mediaType: string;
  properties?: string;
  linear?: string;
}

function buildOpf(
  content: EpubBookContent,
  meta: { identifier: string; modified: string; title: string; language: string; manifest: ManifestItem[]; spine: ManifestItem[] },
): string {
  const manifestNodes = meta.manifest.map((item) => {
    const attrs: Array<[string, string]> = [
      ['id', item.id],
      ['href', item.href],
      ['media-type', item.mediaType],
    ];
    if (item.properties) attrs.push(['properties', item.properties]);
    return xmlElement('item', attrs);
  });
  const spineNodes = meta.spine.map((item) => {
    const attrs: Array<[string, string]> = [['idref', item.id]];
    if (item.linear) attrs.push(['linear', item.linear]);
    return xmlElement('itemref', attrs);
  });
  const root = xmlElement('package', [
    ['xmlns', EPUB_NAMESPACES.opf],
    ['version', '3.0'],
    ['unique-identifier', 'uid'],
  ], [
    xmlElement('metadata', [['xmlns:dc', EPUB_NAMESPACES.dc]], [
      xmlElement('dc:identifier', [['id', 'uid']], [xmlText(meta.identifier)]),
      xmlElement('dc:title', [], [xmlText(meta.title)]),
      xmlElement('dc:language', [], [xmlText(meta.language)]),
      xmlElement('meta', [['property', 'dcterms:modified']], [xmlText(meta.modified)]),
    ]),
    xmlElement('manifest', [], manifestNodes),
    xmlElement('spine', [['toc', 'ncx']], spineNodes),
  ]);
  return serializeXmlDocument(root);
}

function xhtmlRoot(language: string, title: string, body: XmlElement): XmlElement {
  return xmlElement('html', [
    ['xmlns', EPUB_NAMESPACES.xhtml],
    ['xmlns:epub', EPUB_NAMESPACES.epub],
    ['xml:lang', language],
    ['lang', language],
  ], [
    xmlElement('head', [], [
      xmlElement('title', [], [xmlText(title || '未命名')]),
      xmlElement('link', [['rel', 'stylesheet'], ['type', 'text/css'], ['href', 'style.css']]),
    ]),
    body,
  ]);
}

function buildNavItem(item: EpubNavItem): XmlElement {
  const label = filterXmlChars(item.label || '').trim() || '未命名';
  const children: XmlNode[] = [
    xmlElement('a', [['href', item.href]], [xmlText(label)]),
  ];
  if (item.children && item.children.length) {
    children.push(xmlElement('ol', [], item.children.map(buildNavItem)));
  }
  return xmlElement('li', [], children);
}

function buildNavXhtml(title: string, language: string, nav: EpubNavItem[]): string {
  const navElement = xmlElement('nav', [['epub:type', 'toc'], ['id', 'toc']], [
    xmlElement('ol', [], nav.map(buildNavItem)),
  ]);
  const root = xhtmlRoot(language, title, xmlElement('body', [], [navElement]));
  return serializeXmlDocument(root);
}

function buildNcx(title: string, language: string, identifier: string, nav: EpubNavItem[]): string {
  const depth = Math.max(1, computeNavDepth(nav));
  let order = 0;
  const buildPoints = (items: EpubNavItem[]): XmlElement[] => items.map((item) => {
    order += 1;
    const id = `n${order}`;
    const playOrder = String(order);
    const label = filterXmlChars(item.label || '').trim() || '未命名';
    const children: XmlNode[] = [
      xmlElement('navLabel', [], [xmlElement('text', [], [xmlText(label)])]),
      xmlElement('content', [['src', item.href]]),
      ...buildPoints(item.children || []),
    ];
    return xmlElement('navPoint', [['id', id], ['playOrder', playOrder]], children);
  });
  const root = xmlElement('ncx', [
    ['xmlns', EPUB_NAMESPACES.ncx],
    ['version', '2005-1'],
    ['xml:lang', language],
  ], [
    xmlElement('head', [], [
      xmlElement('meta', [['name', 'dtb:uid'], ['content', identifier]]),
      xmlElement('meta', [['name', 'dtb:depth'], ['content', String(depth)]]),
      xmlElement('meta', [['name', 'dtb:totalPageCount'], ['content', '0']]),
      xmlElement('meta', [['name', 'dtb:maxPageNumber'], ['content', '0']]),
    ]),
    xmlElement('docTitle', [], [xmlElement('text', [], [xmlText(title)])]),
    xmlElement('navMap', [], buildPoints(nav)),
  ]);
  return serializeXmlDocument(root);
}

function buildChapterXhtml(language: string, chapter: EpubChapter, fallbackTitle: string): string {
  const title = filterXmlChars(chapter.title || '').trim() || fallbackTitle;
  const body = xmlElement('body', [['id', chapter.startId]], chapter.body);
  const root = xhtmlRoot(language, title, body);
  return serializeXmlDocument(root);
}

function buildFormulasXhtml(language: string, title: string, sections: EpubFormulaSection[]): string {
  const sectionNodes = sections.map((section) => {
    const items: XmlNode[] = [];
    for (const item of section.items) {
      items.push(xmlElement('p', [['class', 'formula-back']], [
        xmlElement('a', [['href', `${item.chapterHref}#${item.anchor}`]], [xmlText('返回原公式')]),
      ]));
      items.push(xmlElement('pre', [], [xmlElement('code', [], [xmlText(item.latex)])]));
    }
    return xmlElement('section', [['id', section.anchor], ['class', 'formula-section']], [
      xmlElement('h2', [], [xmlText(section.chapterTitle || '公式源码')]),
      ...items,
    ]);
  });
  const root = xhtmlRoot(language, title, xmlElement('body', [], [
    xmlElement('h1', [], [xmlText('公式源码')]),
    ...sectionNodes,
  ]));
  return serializeXmlDocument(root);
}

// ---------- 完整打包 ----------

export function buildEpubPackage(content: EpubBookContent, options: EpubPackageOptions = {}): Uint8Array {
  const title = filterXmlChars(content.title || '').trim() || '未命名';
  const language = content.language === 'en' ? 'en' : 'zh-CN';
  const identifier = `urn:uuid:${resolveUuid(options.uuid)}`;
  const modified = resolveModified(options.now);
  if (!Array.isArray(content.chapters) || content.chapters.length === 0) {
    throw new Error(EPUB_ERRORS.invalidStructure);
  }
  const nav: EpubNavItem[] = content.nav && content.nav.length
    ? content.nav
    : [{
      label: title,
      href: `${content.chapters[0].href}#${content.chapters[0].startId}`,
      children: [],
    }];

  const manifest: ManifestItem[] = [
    { id: 'nav', href: 'nav.xhtml', mediaType: 'application/xhtml+xml', properties: 'nav' },
    { id: 'ncx', href: 'toc.ncx', mediaType: 'application/x-dtbncx+xml' },
    { id: 'css', href: 'style.css', mediaType: 'text/css' },
  ];
  const spine: ManifestItem[] = [];
  const chapterRefs: ManifestItem[] = [];
  for (const chapter of content.chapters) {
    const item: ManifestItem = {
      id: chapter.id,
      href: chapter.href,
      mediaType: 'application/xhtml+xml',
      ...(chapter.hasMath ? { properties: 'mathml' } : {}),
    };
    manifest.push(item);
    chapterRefs.push(item);
    spine.push(item);
  }
  const formulas = content.formulas && content.formulas.length ? content.formulas : undefined;
  if (formulas) {
    const item: ManifestItem = {
      id: 'formulas',
      href: 'formulas.xhtml',
      mediaType: 'application/xhtml+xml',
      linear: 'no',
    };
    manifest.push(item);
    spine.push(item);
  }
  for (const image of content.images || []) {
    manifest.push({ id: image.id, href: image.href, mediaType: image.mediaType });
  }

  // 清单 id/href 唯一性、书脊引用与资源对应关系自检
  const manifestIds = new Set<string>();
  const manifestHrefs = new Set<string>();
  for (const item of manifest) {
    if (manifestIds.has(item.id) || manifestHrefs.has(item.href)) throw new Error(EPUB_ERRORS.invalidStructure);
    manifestIds.add(item.id);
    manifestHrefs.add(item.href);
  }
  for (const item of spine) {
    if (!manifestIds.has(item.id)) throw new Error(EPUB_ERRORS.invalidStructure);
  }

  const xmls: Array<{ path: string; xml: string; root: string; namespace: string }> = [];
  const containerXml = buildContainerXml();
  xmls.push({ path: 'META-INF/container.xml', xml: containerXml, root: 'container', namespace: EPUB_NAMESPACES.container });
  const opfXml = buildOpf(content, {
    identifier,
    modified,
    title,
    language,
    manifest,
    spine: chapterRefs.concat(spine.slice(chapterRefs.length)),
  });
  xmls.push({ path: 'OEBPS/content.opf', xml: opfXml, root: 'package', namespace: EPUB_NAMESPACES.opf });
  const navXml = buildNavXhtml(title, language, nav);
  xmls.push({ path: 'OEBPS/nav.xhtml', xml: navXml, root: 'html', namespace: EPUB_NAMESPACES.xhtml });
  const ncxXml = buildNcx(title, language, identifier, nav);
  xmls.push({ path: 'OEBPS/toc.ncx', xml: ncxXml, root: 'ncx', namespace: EPUB_NAMESPACES.ncx });
  for (const chapter of content.chapters) {
    xmls.push({
      path: `OEBPS/${chapter.href}`,
      xml: buildChapterXhtml(language, chapter, title),
      root: 'html',
      namespace: EPUB_NAMESPACES.xhtml,
    });
  }
  if (formulas) {
    xmls.push({
      path: 'OEBPS/formulas.xhtml',
      xml: buildFormulasXhtml(language, title, formulas),
      root: 'html',
      namespace: EPUB_NAMESPACES.xhtml,
    });
  }

  const encoder = new TextEncoder();
  const cssBytes = encoder.encode(STYLESHEET);
  let xmlCssBytes = cssBytes.byteLength;
  for (const doc of xmls) xmlCssBytes += encoder.encode(doc.xml).byteLength;
  if (xmlCssBytes > EPUB_LIMITS.maxXmlCssBytes) throw new Error(EPUB_ERRORS.contentTooLarge);

  const images = content.images || [];
  let mediaBytes = 0;
  const imageMediaTypes: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', gif: 'image/gif' };
  for (const image of images) {
    if (!/^images\/img-\d{4,}\.(?:png|jpg|gif)$/.test(image.href)) throw new Error(EPUB_ERRORS.invalidStructure);
    if (!image.id || !manifestIds.has(image.id)) throw new Error(EPUB_ERRORS.invalidStructure);
    if (!manifestHrefs.has(image.href)) throw new Error(EPUB_ERRORS.invalidStructure);
    if (imageMediaTypes[image.extension] !== image.mediaType) throw new Error(EPUB_ERRORS.invalidStructure);
    mediaBytes += image.bytes.byteLength;
  }
  if (mediaBytes > EPUB_LIMITS.maxMediaBytes) throw new Error(EPUB_ERRORS.tooLarge);

  // 每个 XML 文档都严格解析复核，任何结构异常直接停止导出
  const chapterPaths = new Set(content.chapters.map(chapter => `OEBPS/${chapter.href}`));
  const referenced = new Set<string>();
  for (const doc of xmls) {
    const parsed = parseXmlStrict(doc.xml, { root: doc.root, namespace: doc.namespace });
    if (!chapterPaths.has(doc.path)) continue;
    for (const img of parsed.getElementsByTagNameNS(EPUB_NAMESPACES.xhtml, 'img')) {
      const src = img.getAttribute('src');
      if (!src) throw new Error(EPUB_ERRORS.invalidStructure);
      referenced.add(src);
    }
  }
  if (referenced.size !== images.length || images.some(image => !referenced.has(image.href))) {
    throw new Error(EPUB_ERRORS.invalidStructure);
  }

  const encodedByPath = new Map<string, Uint8Array>();
  for (const doc of xmls) encodedByPath.set(doc.path, encoder.encode(doc.xml));
  const files: OcfFile[] = [];
  for (const path of ['META-INF/container.xml', 'OEBPS/content.opf', 'OEBPS/nav.xhtml', 'OEBPS/toc.ncx']) {
    files.push({ path, bytes: encodedByPath.get(path) as Uint8Array, store: false });
  }
  files.push({ path: 'OEBPS/style.css', bytes: cssBytes, store: false });
  for (const chapter of content.chapters) {
    files.push({ path: `OEBPS/${chapter.href}`, bytes: encodedByPath.get(`OEBPS/${chapter.href}`) as Uint8Array, store: false });
  }
  if (formulas) {
    files.push({ path: 'OEBPS/formulas.xhtml', bytes: encodedByPath.get('OEBPS/formulas.xhtml') as Uint8Array, store: false });
  }
  for (const image of images) {
    files.push({ path: `OEBPS/${image.href}`, bytes: image.bytes, store: true });
  }

  // ZIP 里的 OEBPS 资源集合必须与 manifest 双向完全一致
  const oebpsFiles = new Set(
    files
      .filter((file) => file.path.startsWith('OEBPS/') && file.path !== 'OEBPS/content.opf')
      .map((file) => file.path.slice('OEBPS/'.length)),
  );
  if (oebpsFiles.size !== manifestHrefs.size) throw new Error(EPUB_ERRORS.invalidStructure);
  for (const href of manifestHrefs) {
    if (!oebpsFiles.has(href)) throw new Error(EPUB_ERRORS.invalidStructure);
  }
  if (!files.some((file) => file.path === 'META-INF/container.xml') || !files.some((file) => file.path === 'OEBPS/content.opf')) {
    throw new Error(EPUB_ERRORS.invalidStructure);
  }

  const bytes = buildOcfZip(files);
  if (bytes.byteLength > EPUB_LIMITS.maxZipBytes) throw new Error(EPUB_ERRORS.tooLarge);
  return bytes;
}

export const EPUB_STYLESHEET: string = STYLESHEET;
