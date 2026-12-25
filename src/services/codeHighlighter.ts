// 共享代码语法高亮模块：编辑区（lowlight 实例复用）、分屏预览、单文件 HTML、打印 PDF 与一稿多发内联高亮共用
import { common, createLowlight } from 'lowlight';

export const lowlight = createLowlight(common);
lowlight.registerAlias('plaintext', 'mermaid');

const MAX_HIGHLIGHT_CHARS = 50_000;
// 单次渲染累计预算：超大文档里代码块很多时，超出预算的块保留转义纯文本，避免刷新卡顿。
const MAX_HIGHLIGHT_BLOCKS = 80;
const MAX_HIGHLIGHT_TOTAL_CHARS = 80_000;
const PLAIN_TEXT_LANGUAGES = new Set(['', 'text', 'txt', 'plain', 'plaintext', 'log', 'mermaid']);
const LANGUAGE_ALIASES: Record<string, string> = { py3: 'python', htm: 'xml' };

export function resolveHighlightLanguage(raw: string): string | null {
  const key = raw.trim().toLowerCase();
  if (PLAIN_TEXT_LANGUAGES.has(key)) return null;
  const resolved = Object.hasOwn(LANGUAGE_ALIASES, key) ? LANGUAGE_ALIASES[key] : key;
  return lowlight.registered(resolved) ? resolved : null;
}

/** 浅色背景高亮色表（用于一稿多发内联样式，与打印 CSS 保持一致） */
export const LIGHT_HLJS_STYLES: Record<string, string> = {
  'hljs-comment': 'color:#6a737d;font-style:italic',
  'hljs-quote': 'color:#6a737d;font-style:italic',
  'hljs-keyword': 'color:#cf222e;font-weight:500',
  'hljs-selector-tag': 'color:#cf222e;font-weight:500',
  'hljs-subst': 'color:#cf222e',
  'hljs-string': 'color:#0a3069',
  'hljs-doctag': 'color:#0a3069',
  'hljs-regexp': 'color:#0a3069',
  'hljs-title': 'color:#8250df',
  'hljs-section': 'color:#8250df',
  'hljs-number': 'color:#0550ae',
  'hljs-literal': 'color:#0550ae',
  'hljs-variable': 'color:#0550ae',
  'hljs-attr': 'color:#0550ae',
  'hljs-built_in': 'color:#953800',
  'hljs-type': 'color:#953800',
  'hljs-meta': 'color:#6f42c1',
  'hljs-symbol': 'color:#0550ae',
  'hljs-punctuation': 'color:#334155',
};

/** 暗色背景高亮色表（用于极客青墨深色代码块等） */
export const DARK_HLJS_STYLES: Record<string, string> = {
  'hljs-comment': 'color:#94a3b8;font-style:italic',
  'hljs-quote': 'color:#94a3b8;font-style:italic',
  'hljs-keyword': 'color:#7dd3fc;font-weight:500',
  'hljs-selector-tag': 'color:#7dd3fc;font-weight:500',
  'hljs-subst': 'color:#e2e8f0',
  'hljs-string': 'color:#86efac',
  'hljs-doctag': 'color:#86efac',
  'hljs-regexp': 'color:#86efac',
  'hljs-title': 'color:#c4b5fd',
  'hljs-section': 'color:#c4b5fd',
  'hljs-number': 'color:#fcd34d',
  'hljs-literal': 'color:#fcd34d',
  'hljs-variable': 'color:#fda4af',
  'hljs-attr': 'color:#93c5fd',
  'hljs-built_in': 'color:#fdba74',
  'hljs-type': 'color:#fdba74',
  'hljs-meta': 'color:#a5b4fc',
  'hljs-symbol': 'color:#fcd34d',
  'hljs-punctuation': 'color:#cbd5e1',
};

type HastNode = ReturnType<typeof lowlight.highlight>['children'][number];

function buildFragment(
  doc: Document,
  children: HastNode[],
  inlinePalette?: Record<string, string>,
): DocumentFragment {
  const frag = doc.createDocumentFragment();
  for (const child of children) {
    if (child.type === 'text') {
      frag.append(doc.createTextNode(child.value));
      continue;
    }
    if (child.type !== 'element') continue;
    const rawClasses = Array.isArray(child.properties?.className)
      ? child.properties.className.map(String)
      : [];
    const inner = buildFragment(doc, child.children as HastNode[], inlinePalette);
    if (!rawClasses.length) {
      frag.append(inner);
      continue;
    }
    if (inlinePalette) {
      const style = rawClasses.map((cls) => inlinePalette[cls]).find(Boolean);
      if (style) {
        const span = doc.createElement('span');
        span.setAttribute('style', style);
        span.append(inner);
        frag.append(span);
      } else {
        frag.append(inner);
      }
    } else {
      const span = doc.createElement('span');
      span.className = rawClasses.join(' ');
      span.append(inner);
      frag.append(span);
    }
  }
  return frag;
}

export interface HighlightCodeOptions {
  /** 传入后改为输出纯内联 style 属性（无 class），供微信公众号/知乎/掘金复制使用 */
  inlinePalette?: Record<string, string>;
  /** 跳过指定代码块（例如已替换为图片或待渲染的 Mermaid 图表） */
  skip?: (pre: HTMLPreElement) => boolean;
}

/** 为容器内的 `pre > code` 应用语法高亮 */
export function highlightCodeBlocks(root: ParentNode, opts: HighlightCodeOptions = {}): void {
  const doc = root.ownerDocument;
  if (!doc) return;
  let highlightedBlocks = 0;
  let highlightedChars = 0;
  root.querySelectorAll('pre > code').forEach((code) => {
    const pre = code.parentElement as HTMLPreElement | null;
    if (!pre || opts.skip?.(pre)) return;
    const match = code.className.match(/(?:^|\s)language-([^\s]+)/i);
    const lang = match ? resolveHighlightLanguage(match[1]) : null;
    if (!lang) return;
    const text = code.textContent ?? '';
    if (!text || text.length > MAX_HIGHLIGHT_CHARS) return;
    if (highlightedBlocks >= MAX_HIGHLIGHT_BLOCKS || highlightedChars + text.length > MAX_HIGHLIGHT_TOTAL_CHARS) return;
    highlightedBlocks++;
    highlightedChars += text.length;
    try {
      const tree = lowlight.highlight(lang, text);
      code.replaceChildren(buildFragment(doc, tree.children, opts.inlinePalette));
    } catch {
      // 单块解析失败时保留纯文本
    }
  });
}
