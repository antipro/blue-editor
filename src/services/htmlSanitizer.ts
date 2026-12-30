// 安全 HTML 白名单消毒器：用原生 <template> 做惰性解析，解析阶段不执行脚本、不发请求

const ALLOWED_TAGS = new Set([
  'div', 'p', 'span', 'br', 'hr', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
  'strong', 'b', 'em', 'i', 'u', 's', 'del', 'code', 'pre', 'kbd', 'sub', 'sup',
  'mark', 'blockquote', 'ul', 'ol', 'li', 'a', 'img', 'picture', 'source',
  'table', 'thead', 'tbody', 'tfoot', 'tr', 'th', 'td',
  'details', 'summary', 'figure', 'figcaption', 'center', 'small',
]);

const DROP_WITH_SUBTREE = new Set([
  'script', 'style', 'iframe', 'object', 'embed', 'applet', 'form', 'input',
  'textarea', 'select', 'button', 'link', 'meta', 'base', 'svg', 'math',
]);

const GLOBAL_ATTRS = new Set(['align', 'title', 'id', 'name', 'dir', 'lang']);

const TAG_ATTRS: Record<string, Set<string>> = {
  a: new Set(['href', 'target', 'rel']),
  img: new Set(['src', 'alt', 'width', 'height', 'loading']),
  source: new Set(['src', 'alt', 'width', 'height', 'loading']),
  td: new Set(['colspan', 'rowspan', 'width', 'valign']),
  th: new Set(['colspan', 'rowspan', 'width', 'valign']),
  table: new Set(['width', 'border', 'cellpadding', 'cellspacing']),
  details: new Set(['open']),
};

/** 去掉控制字符与空白，专门对付 `java\nscript:` 这类混淆写法 */
function compactUrl(value: string): string {
  return value.replace(/[\u0000-\u0020\u007f-\u009f]/g, '').toLowerCase();
}

function isSafeHref(value: string): boolean {
  const compact = compactUrl(value);
  if (!compact) return false;
  if (/^(javascript|vbscript|data):/.test(compact)) return false;
  if (/^(https?:\/\/|mailto:)/.test(compact)) return true;
  if (compact.startsWith('#')) return true;
  // 其余带协议的值一律拒绝，仅放行安全相对路径
  return !/^[a-z][a-z0-9+.-]*:/.test(compact);
}

const IMAGE_DATA_PREFIXES = [
  'data:image/png;base64,',
  'data:image/jpeg;base64,',
  'data:image/gif;base64,',
  'data:image/webp;base64,',
];

function asciiLower(code: number): number {
  return code >= 65 && code <= 90 ? code + 32 : code;
}

function startsWithAsciiIgnoreCase(src: string, prefix: string): boolean {
  if (src.length < prefix.length) return false;
  for (let i = 0; i < prefix.length; i++) {
    if (asciiLower(src.charCodeAt(i)) !== prefix.charCodeAt(i)) return false;
  }
  return true;
}

/**
 * 校验标准 `data:image/(png|jpeg|gif|webp);base64,<payload>` 地址。
 * 逐字符线性扫描，与原正则 `^data:image\/(?:png|jpeg|gif|webp);base64,([a-z0-9+/]+={0,2})$` + 长度模 4 规则完全等价：
 * 字符集严格限定 A-Z a-z 0-9 + /，`=` 只能出现在末尾且最多 2 个，载荷非空，模 4 约束不变。
 */
export function isValidBase64ImageDataUrl(src: string): boolean {
  let headerLength = 0;
  for (const prefix of IMAGE_DATA_PREFIXES) {
    if (startsWithAsciiIgnoreCase(src, prefix)) {
      headerLength = prefix.length;
      break;
    }
  }
  if (!headerLength) return false;
  const length = src.length;
  if (length <= headerLength) return false;
  let baseChars = 0;
  let padding = 0;
  for (let i = headerLength; i < length; i++) {
    const code = src.charCodeAt(i);
    if (code === 61) { // '='
      padding++;
      if (padding > 2) return false;
      continue;
    }
    // '=' 一旦出现，后面只能是 '='；这里遇到普通 base64 字符说明填充出现在中间。
    if (padding > 0) return false;
    const isBase64Char = (code >= 65 && code <= 90) || (code >= 97 && code <= 122)
      || (code >= 48 && code <= 57) || code === 43 || code === 47;
    if (!isBase64Char) return false;
    baseChars++;
  }
  if (baseChars === 0) return false;
  const payloadLength = length - headerLength;
  return padding > 0 ? payloadLength % 4 === 0 : payloadLength % 4 !== 1;
}

// 单次文档加载作用域内的图片校验结果缓存：同步解析结束后立刻释放，不长期强引用大图字符串。
let imageValidationScope: Map<string, boolean> | null = null;

/** 在单次 markdownToEditorHtml / setMarkdown 解析期间复用同一 src 的校验结果；支持嵌套调用与异常退出释放。 */
export function withImageValidationScope<T>(fn: () => T): T {
  if (imageValidationScope) return fn();
  const scope = new Map<string, boolean>();
  imageValidationScope = scope;
  try {
    return fn();
  } finally {
    imageValidationScope = null;
  }
}

/** 当前是否处于图片校验作用域（作用域结束必须为 false）。 */
export function hasActiveImageValidationScope(): boolean {
  return imageValidationScope !== null;
}

function computeIsAllowedImage(src: string): boolean {
  // 与旧实现先做“无首尾空白/无控制字符”预检再匹配数据地址正则等价：
  // 精确前缀与逐字符 base64 扫描本身就会拒绝任何空白、控制字符与非法字符。
  if (/^data:/i.test(src)) return isValidBase64ImageDataUrl(src);
  if (!src || src.trim() !== src || /[\x00-\x1f\x7f-\x9f]/.test(src)) return false;
  if (/^(?:https?|asset):\/\//i.test(src)) {
    try {
      const url = new URL(src);
      return !!url.hostname || (url.protocol === 'asset:' && url.pathname.length > 1);
    } catch { return false; }
  }
  // 本地地址只允许盘符带冒号，双斜线开头可能变成网络请求。
  if (/^[a-z]:[\\/]/i.test(src)) return !src.slice(2).includes(':');
  return !/^[\\/]{2}|^[?#]|:/.test(src);
}

// Markdown、粘贴 HTML、原始 HTML 预览和导出使用同一套图片地址规则。
export function isAllowedImage(src: string): boolean {
  if (imageValidationScope) {
    const cached = imageValidationScope.get(src);
    if (cached !== undefined) return cached;
    const result = computeIsAllowedImage(src);
    imageValidationScope.set(src, result);
    return result;
  }
  return computeIsAllowedImage(src);
}

function sanitizeAttributes(el: HTMLElement, tag: string, opts: SanitizeSafeHtmlOptions): void {
  const tagAttrs = TAG_ATTRS[tag];
  for (const attr of [...el.attributes]) {
    const name = attr.name.toLowerCase();
    const value = attr.value;
    // 事件属性、样式与所有未白名单属性一律剔除
    if (name.startsWith('on') || name === 'style' || name === 'srcdoc' || name === 'formaction') {
      el.removeAttribute(attr.name);
      continue;
    }
    if (opts.epub && tag === 'ol' && name === 'start' && /^-?\d{1,9}$/.test(value.trim())) continue;
    if (!GLOBAL_ATTRS.has(name) && !tagAttrs?.has(name)) {
      el.removeAttribute(attr.name);
      continue;
    }
    if (tag === 'a' && name === 'href' && !isSafeHref(value)) {
      el.removeAttribute(attr.name);
      continue;
    }
    if (tag === 'a' && name === 'target' && !/^_(blank|self|parent|top)$/.test(value)) {
      el.removeAttribute(attr.name);
      continue;
    }
    if ((tag === 'img' || tag === 'source') && name === 'src') {
      if (!isAllowedImage(value)) {
        el.removeAttribute(attr.name);
        continue;
      }
      if (tag === 'img' && opts.resolveImgSrc) {
        const resolved = opts.resolveImgSrc(value);
        if (resolved) el.setAttribute('src', resolved);
      }
    }
  }

  if (tag === 'a') {
    const href = el.getAttribute('href') || '';
    const target = el.getAttribute('target') || '';
    if (/^(https?:\/\/|\/\/)/i.test(href) || target === '_blank') {
      el.setAttribute('rel', 'noopener noreferrer');
    }
  }
}

function sanitizeChildren(parent: ParentNode, opts: SanitizeSafeHtmlOptions): void {
  for (const child of [...parent.childNodes]) {
    if (child.nodeType === Node.TEXT_NODE) continue;
    if (child.nodeType !== Node.ELEMENT_NODE) {
      child.remove();
      continue;
    }
    const el = child as HTMLElement;
    const tag = el.tagName.toLowerCase();
    if (DROP_WITH_SUBTREE.has(tag)) {
      el.remove();
      continue;
    }
    sanitizeChildren(el, opts);
    if (!ALLOWED_TAGS.has(tag) && !(opts.epub && tag === 'caption' && el.parentElement?.tagName === 'TABLE')) {
      // 未知但非危险的包裹标签：解包，保留清洗后的子节点与文字
      const frag = el.ownerDocument.createDocumentFragment();
      while (el.firstChild) frag.appendChild(el.firstChild);
      el.replaceWith(frag);
      continue;
    }
    sanitizeAttributes(el, tag, opts);
  }
}

export interface SanitizeSafeHtmlOptions {
  /** 仅 EPUB 原始块保留表题和有序列表起始编号 */
  epub?: boolean;
  /** 把图片相对路径解析为编辑器可显示的地址 */
  resolveImgSrc?: (src: string) => string;
}

/** 严格白名单清洗；未在白名单也非危险子树的元素会被安全解包 */
export function sanitizeSafeHtml(rawHtml: string, opts: SanitizeSafeHtmlOptions = {}): string {
  const tpl = document.createElement('template');
  tpl.innerHTML = rawHtml;
  sanitizeChildren(tpl.content, opts);
  return tpl.innerHTML;
}
