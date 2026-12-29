// 王牌「一稿多发」直出引擎：公众号/知乎/掘金全内联复制 + 2x 金句分享卡片 + 免 Pandoc Word(.docx) + 单文件 HTML

import {
  AlignmentType,
  BorderStyle,
  Document,
  HeadingLevel,
  Packer,
  Math as WordMath, MathRun, MathFraction, MathSubScript, MathSuperScript, MathSubSuperScript, MathRadical,
  type MathComponent,
  ImageRun,
  Paragraph,
  ShadingType,
  Table,
  TableCell,
  TableRow,
  TextRun,
  WidthType,
  sectionMarginDefaults,
  sectionPageSizeDefaults,
} from 'docx';
import katex from 'katex';
import { generateJSON, type JSONContent } from '@tiptap/core';
import StarterKit from '@tiptap/starter-kit';
import ImageExtension from '@tiptap/extension-image';
import TableExtension from '@tiptap/extension-table';
import RowExtension from '@tiptap/extension-table-row';
import CellExtension from '@tiptap/extension-table-cell';
import HeaderExtension from '@tiptap/extension-table-header';
import TaskList from '@tiptap/extension-task-list';
import TaskItem from '@tiptap/extension-task-item';
import { MathInline, MathBlock, Callout, RawHtmlBlock, LineBreakDisplay } from '../editor/extensions';
import { DARK_HLJS_STYLES, highlightCodeBlocks, LIGHT_HLJS_STYLES } from './codeHighlighter';
import { isAllowedImage, markdownToCleanHtml, markdownToEditorHtml, renderRawHtmlPreview, upgradeTaskLists } from './markdown';
import { isMermaidLanguage } from './mermaid';
import { findMermaidBlocks } from './mermaidDom';
import { createDiagramPngBatch, diagramPrintCss, embedDiagramSvgs, platformDiagramImages, type WordDiagram } from './mermaidExport';
import { bridge, resolveLocalFilePath } from './bridge';
import { migrateSkinId, type SkinId } from '../styles/skins';
import { drawQuoteMotif } from '../../website/editor.js';
import type { LocalAssetResolver, LocalAssetSnapshot } from '../ui/imageUpload';
import {
  decodeBase64Bytes,
  decodeWebpBytesToPng,
  isWebpBytes,
  sniffImageFormat,
  withExportResolver,
} from './exportImageAssets';

export type PublishPlatform = 'wechat' | 'zhihu' | 'juejin';
export type PublishThemeKey = 'blue' | 'simple' | 'tech';

interface StyleRule {
  s: string;
  c: string;
}

const TEXT_LAYOUT = 'box-sizing:border-box;max-width:100%;overflow-wrap:break-word';
const PUBLISH_LAYOUT: StyleRule[] = [
  { s: 'blockquote', c: 'padding:10px 14px;margin:14px 0;border-radius:0 6px 6px 0' },
  { s: 'blockquote > p', c: 'color:inherit;margin:.35em 0' },
  { s: 'blockquote blockquote', c: 'background:transparent;border-left-width:2px;padding:.25em 0 .25em .75em;margin:.55em 0;border-radius:0' },
  { s: '.callout-box', c: 'background:#f4f7fa;padding:10px 14px;margin:14px 0;border-radius:6px' },
  { s: '.callout-head', c: 'font-weight:600;color:#405a75;font-size:13px;margin-bottom:6px' },
  { s: '.callout-box[data-kind="tip"] > .callout-head', c: 'color:#3c7361' },
  { s: '.callout-box[data-kind="warning"] > .callout-head', c: 'color:#89581b' },
  { s: '.callout-box[data-kind="important"] > .callout-head', c: 'color:#74568c' },
  { s: '.callout-box[data-kind="caution"] > .callout-head', c: 'color:#a63446' },
  { s: 'p,li,blockquote,a', c: TEXT_LAYOUT },
  { s: 'table', c: 'border-collapse:collapse;width:100%;margin:0;font-size:14px' },
  { s: 'th,td', c: 'box-sizing:content-box;min-width:8em;overflow-wrap:anywhere' },
  { s: 'code', c: 'overflow-wrap:anywhere;word-break:break-word;white-space:normal' },
  { s: 'pre', c: 'box-sizing:border-box;max-width:100%;overflow-x:auto' },
  { s: 'pre code', c: 'word-break:normal;overflow-wrap:normal;white-space:pre' },
];

const PUBLISH_THEMES: Record<PublishThemeKey, { name: string; rules: StyleRule[] }> = {
  blue: {
    name: '极简蓝调',
    rules: [
      { s: 'h1', c: 'font-size:22px;font-weight:700;color:#1d4ed8;border-bottom:2px solid #dbeafe;padding-bottom:6px;margin:22px 0 12px;line-height:1.35' },
      { s: 'h2', c: 'font-size:18px;font-weight:700;color:#1e40af;border-left:4px solid #3b82f6;padding-left:10px;margin:20px 0 10px;line-height:1.4' },
      { s: 'h3', c: 'font-size:16px;font-weight:700;color:#1f2937;margin:16px 0 8px' },
      { s: 'p', c: 'font-size:15px;line-height:1.85;color:#27272a;margin:12px 0' },
      { s: 'blockquote', c: 'border-left:3px solid #3b82f6;background:#eff6ff;color:#475569' },
      { s: 'pre', c: 'background:#f8fafc;border:1px solid #e2e8f0;border-radius:8px;padding:12px 14px;font-family:Consolas,Menlo,monospace;font-size:13px;line-height:1.6;margin:14px 0' },
      { s: 'code', c: 'background:#eef2ff;color:#1d4ed8;padding:2px 5px;border-radius:4px;font-family:Consolas,Menlo,monospace;font-size:13.5px' },
      { s: 'pre code', c: 'background:transparent;color:#1e293b;padding:0' },
      { s: 'th', c: 'border:1px solid #cbd5e1;background:#eff6ff;padding:8px 10px;text-align:left;font-weight:600' },
      { s: 'td', c: 'border:1px solid #e2e8f0;padding:8px 10px' },
      { s: 'ul,ol', c: 'padding-left:22px;margin:10px 0;line-height:1.8;font-size:15px;color:#27272a' },
      { s: 'hr', c: 'border:0;border-top:1px solid #e2e8f0;margin:20px 0' },
    ],
  },
  simple: {
    name: '素雅黑灰',
    rules: [
      { s: 'h1', c: 'font-size:22px;font-weight:700;color:#111827;border-bottom:1px solid #d1d5db;padding-bottom:6px;margin:22px 0 12px' },
      { s: 'h2', c: 'font-size:18px;font-weight:700;color:#111827;margin:20px 0 10px' },
      { s: 'h3', c: 'font-size:16px;font-weight:600;color:#374151;margin:16px 0 8px' },
      { s: 'p', c: 'font-size:15px;line-height:1.88;color:#1f2937;margin:12px 0' },
      { s: 'blockquote', c: 'border-left:3px solid #6b7280;background:#f9fafb;color:#4b5563' },
      { s: 'pre', c: 'background:#f3f4f6;border-radius:6px;padding:12px 14px;font-family:Consolas,monospace;font-size:13px;line-height:1.6;margin:14px 0' },
      { s: 'code', c: 'background:#f3f4f6;color:#111827;padding:2px 5px;border-radius:3px;font-family:Consolas,monospace;font-size:13.5px' },
      { s: 'pre code', c: 'background:transparent;padding:0' },
      { s: 'th', c: 'border:1px solid #d1d5db;background:#f3f4f6;padding:8px 10px;text-align:left' },
      { s: 'td', c: 'border:1px solid #e5e7eb;padding:8px 10px' },
      { s: 'ul,ol', c: 'padding-left:22px;margin:10px 0;line-height:1.85;font-size:15px' },
    ],
  },
  tech: {
    name: '极客青墨',
    rules: [
      { s: 'h1', c: 'font-size:22px;font-weight:700;color:#0f766e;border-bottom:2px solid #ccfbf1;padding-bottom:6px;margin:22px 0 12px' },
      { s: 'h2', c: 'font-size:18px;font-weight:700;color:#115e59;border-left:4px solid #14b8a6;padding-left:10px;margin:20px 0 10px' },
      { s: 'h3', c: 'font-size:16px;font-weight:700;color:#134e4a;margin:16px 0 8px' },
      { s: 'p', c: 'font-size:15px;line-height:1.85;color:#1e293b;margin:12px 0' },
      { s: 'blockquote', c: 'border-left:3px solid #14b8a6;background:#f0fdfa;color:#334155' },
      { s: 'pre', c: 'background:#0f172a;color:#e2e8f0;border-radius:8px;padding:14px 16px;font-family:Consolas,monospace;font-size:13px;line-height:1.65;margin:14px 0' },
      { s: 'code', c: 'background:#ccfbf1;color:#0f766e;padding:2px 5px;border-radius:4px;font-family:Consolas,monospace;font-size:13.5px' },
      { s: 'pre code', c: 'background:transparent;color:#e2e8f0;padding:0' },
      { s: 'th', c: 'border:1px solid #99f6e4;background:#f0fdfa;padding:8px 10px;text-align:left' },
      { s: 'td', c: 'border:1px solid #cbd5e1;padding:8px 10px' },
      { s: 'ul,ol', c: 'padding-left:22px;margin:10px 0;line-height:1.85;font-size:15px' },
    ],
  },
};

export function buildPlatformHtml(
  markdown: string,
  platform: PublishPlatform,
  themeKey: PublishThemeKey,
  softLineBreaks?: boolean,
): { html: string; plain: string; localImgCount: number; remoteImgCount: number; refCount: number } {
  const host = document.createElement('div');
  host.innerHTML = markdownToCleanHtml(markdown, { renderMath: true, softLineBreaks });

  return formatPlatformHost(host, platform, themeKey);
}

export type PlatformArticle = Omit<ReturnType<typeof buildPlatformHtml>, 'remoteImgCount'> & {
  /** 复制后仍依赖网络加载的外链图片张数（旧测试桩可省略） */
  remoteImgCount?: number;
  diagramFallbackCount?: number;
};

export function buildPlatformArticle(
  markdown: string, platform: PublishPlatform, themeKey: PublishThemeKey, signal?: AbortSignal, softLineBreaks?: boolean,
): PlatformArticle | Promise<PlatformArticle> {
  const host = document.createElement('div');
  host.innerHTML = markdownToCleanHtml(markdown, { renderMath: true, softLineBreaks });
  const blocks = findMermaidBlocks(host);
  if (!blocks.length) return formatPlatformHost(host, platform, themeKey);
  return platformDiagramImages(blocks, signal).then(generated => {
    signal?.throwIfAborted();
    return { ...formatPlatformHost(host, platform, themeKey, generated), diagramFallbackCount: blocks.length - generated.size };
  });
}

function formatPlatformHost(
  host: HTMLElement, platform: PublishPlatform, themeKey: PublishThemeKey,
  generated?: Map<HTMLPreElement, HTMLImageElement>
) {
  // 发布内容不依赖 KaTeX 样式，只保留一份原生 MathML。
  host.querySelectorAll<HTMLElement>('[data-latex]').forEach((el) => {
    const math = el.querySelector('.katex-mathml math');
    if (!math) {
      el.replaceWith(el.dataset.latex || el.textContent || '');
      return;
    }
    const block = el.dataset.type === 'math-block';
    math.querySelectorAll('annotation').forEach((node) => node.remove());
    math.setAttribute('display', block ? 'block' : 'inline');
    if (block) math.setAttribute('style', 'font-size:1.12em');
    const wrap = document.createElement(block ? 'section' : 'span');
    wrap.setAttribute('style', block
      ? 'margin:14px 0;padding:10px 12px;text-align:center;overflow-x:auto;-webkit-overflow-scrolling:touch;max-width:100%;box-sizing:border-box'
      : 'display:inline-block;vertical-align:middle;margin:0 2px');
    wrap.append(math);
    el.replaceWith(wrap);
  });

  // 解开预览专用容器，下面统一添加发布用的滚动区域。
  host.querySelectorAll('div.table-scroll > table').forEach((table) => {
    table.parentElement!.replaceWith(table);
  });

  let localImgCount = 0;
  let remoteImgCount = 0;
  host.querySelectorAll('img').forEach((img) => {
    const src = img.getAttribute('src') || '';
    if (isExternalHttpUrl(src)) {
      remoteImgCount++;
    } else {
      localImgCount++;
      if (platform === 'wechat') {
        img.replaceWith(document.createTextNode('[本地图片，请在后台重新上传]'));
        return;
      }
    }
    img.style.maxWidth ||= '100%';
    img.style.height ||= 'auto';
  });

  host.querySelectorAll('table').forEach((table) => {
    const parent = table.parentElement;
    if (parent?.matches('section,div') && ['auto', 'scroll'].includes(parent.style.overflowX)) return;
    const wrap = document.createElement('section');
    // 直接写属性，避免 Chromium 序列化时丢掉 iOS 的滚动样式。
    wrap.setAttribute('style', 'max-width:100%;overflow-x:auto;-webkit-overflow-scrolling:touch;margin:14px 0');
    wrap.tabIndex = 0;
    wrap.setAttribute('aria-label', '表格');
    table.replaceWith(wrap);
    wrap.appendChild(table);
  });

  // 公众号外链自动转为文末参考资料脚注；知乎/掘金保留原链接
  const refs: string[] = [];
  if (platform === 'wechat') {
    host.querySelectorAll('a').forEach((a) => {
      const href = a.getAttribute('href') || '';
      const txt = document.createDocumentFragment();
      if (a.querySelector('img, math, .katex, [data-latex]')) {
        txt.append(...Array.from(a.childNodes));
      } else {
        const walker = document.createTreeWalker(a, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT);
        for (let node = walker.nextNode(); node; node = walker.nextNode()) {
          if (node.nodeType === Node.TEXT_NODE) txt.append(node.textContent || '');
          else if (node.nodeName === 'BR') txt.append(document.createElement('br'));
        }
      }
      if (!/^https?:/i.test(href)) {
        a.replaceWith(txt);
        return;
      }
      refs.push(href);
      const sup = document.createElement('sup');
      sup.textContent = `[${refs.length}]`;
      sup.style.cssText = 'color:#3b82f6;margin-left:2px;font-size:11px';
      a.replaceWith(txt, sup);
    });
  }

  // 先保留源码中的空格和换行，生成纯文本后再为公众号转换代码块。
  const wechatCode = platform === 'wechat' ? [...host.querySelectorAll('pre code')] : [];

  if (refs.length) {
    const sec = document.createElement('section');
    const title = document.createElement('h3');
    title.style.cssText = 'font-size:15px;margin:20px 0 8px;color:#475569';
    title.textContent = '参考资料';
    sec.append(title);
    refs.forEach((url, i) => {
      const item = document.createElement('p');
      item.style.cssText = 'font-size:13px;line-height:1.6;color:#64748b;margin:4px 0;word-break:break-all';
      item.textContent = `[${i + 1}] ${url}`;
      sec.append(item);
    });
    host.appendChild(sec);
  }

  // 用户图片已过滤，纯文本仍需保留图表源码。
  const plainCopy = host.cloneNode(true) as HTMLElement;
  plainCopy.querySelectorAll('br').forEach(br => {
    const next = br.nextSibling;
    if (next?.nodeType === Node.TEXT_NODE && next.nodeValue?.startsWith('\n')) next.nodeValue = next.nodeValue.slice(1);
    br.replaceWith('\n');
  });
  const plain = plainCopy.textContent || '';

  // 纯文本提取完成后再做内联代码高亮与任务清单美化，确保 plain 保留原始 [x]/[ ] 与代码文本
  const codePalette = themeKey === 'tech' ? DARK_HLJS_STYLES : LIGHT_HLJS_STYLES;
  highlightCodeBlocks(host, {
    inlinePalette: codePalette,
    skip: (pre) => Boolean(generated?.has(pre)),
  });
  wechatCode.forEach((code) => {
    if (generated?.has(code.parentElement as HTMLPreElement)) return;
    const doc = code.ownerDocument;
    const walker = doc.createTreeWalker(code, NodeFilter.SHOW_TEXT);
    const textNodes: Text[] = [];
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      textNodes.push(node as Text);
    }
    for (const textNode of textNodes) {
      const value = textNode.nodeValue ?? '';
      if (!value.includes('\n') && !value.includes('  ')) continue;
      const lines = value.split('\n');
      const frag = doc.createDocumentFragment();
      lines.forEach((line, idx) => {
        if (idx > 0) frag.append(doc.createElement('br'));
        if (line) frag.append(doc.createTextNode(line.replace(/ {2}/g, ' \u00a0')));
      });
      textNode.replaceWith(frag);
    }
  });
  generated?.forEach((img, pre) => pre.replaceWith(img));
  const theme = PUBLISH_THEMES[themeKey] || PUBLISH_THEMES.blue;
  for (const rule of [...theme.rules, ...PUBLISH_LAYOUT]) {
    host.querySelectorAll(rule.s).forEach((el) => {
      (el as HTMLElement).style.cssText += ' ' + rule.c;
    });
  }

  // 一稿多发任务清单内联美化：去圆点、用 ☑ / ☐ 替代原生 checkbox（兼容公众号/知乎/掘金）
  upgradeTaskLists(host);
  const taskAccent = themeKey === 'tech' ? '#0f766e' : themeKey === 'simple' ? '#111827' : '#2563eb';
  const doneStyle = 'color:#64748b;text-decoration:line-through';
  const TASK_BLOCKS = new Set([
    'UL', 'OL', 'P', 'DIV', 'PRE', 'BLOCKQUOTE', 'TABLE', 'HR', 'SECTION', 'FIGURE', 'DETAILS',
    'H1', 'H2', 'H3', 'H4', 'H5', 'H6',
  ]);
  host.querySelectorAll<HTMLElement>('ul[data-type="taskList"]').forEach((ul) => {
    ul.style.cssText += ';list-style:none;padding-left:4px';
    ul.removeAttribute('data-type');
  });
  host.querySelectorAll<HTMLElement>('li[data-type="taskItem"]').forEach((li) => {
    const checked = li.getAttribute('data-checked') === 'true';
    const doc = host.ownerDocument;
    li.style.cssText += ';list-style:none;margin:6px 0';
    const icon = doc.createElement('span');
    icon.textContent = checked ? '☑' : '☐';
    icon.setAttribute(
      'style',
      `display:inline-block;margin-right:7px;font-size:1.05em;line-height:1;color:${checked ? taskAccent : '#64748b'}`,
    );
    // 只给一段行内内容包一层行内 span，绝不把块级元素塞进 span，也不改变任何节点顺序。
    const wrapInline = (nodes: Node[], style: string) => {
      const wrap = doc.createElement('span');
      if (style) wrap.setAttribute('style', style);
      for (const n of nodes) wrap.append(n);
      return wrap;
    };
    const children = [...li.childNodes];
    const isBlank = (n: Node) => n.nodeType === 3 && !n.nodeValue?.trim();
    const firstMeaningful = children.find((n) => !isBlank(n));
    const firstBlockIndex = children.findIndex(
      (n) => n.nodeType === 1 && TASK_BLOCKS.has((n as Element).tagName),
    );
    if (firstMeaningful?.nodeType === 1 && (firstMeaningful as Element).tagName === 'P') {
      // 松散列表：复选符号放进首段最前面，完成态样式只加在正文行内包装上。
      const firstP = firstMeaningful as HTMLElement;
      firstP.prepend(icon);
      if (checked) {
        const pChildren = [...firstP.childNodes].filter((n) => n !== icon);
        firstP.append(wrapInline(pChildren, doneStyle));
      }
      // 同一任务项里后续独立的段落也各自只给正文加完成态样式，子列表保持原样。
      for (const child of children) {
        if (child === firstP || child.nodeType !== 1 || (child as Element).tagName !== 'P') continue;
        if (!checked) continue;
        const p = child as HTMLElement;
        const pChildren = [...p.childNodes];
        p.append(wrapInline(pChildren, doneStyle));
      }
    } else {
      // 紧凑列表：复选符号放最前，只包裹开头连续的行内节点，遇到块级元素就停。
      const end = firstBlockIndex === -1 ? children.length : firstBlockIndex;
      const leading = children.slice(0, end);
      const rest = children.slice(end);
      li.append(icon);
      if (leading.some((n) => !isBlank(n))) li.append(wrapInline(leading, checked ? doneStyle : ''));
      else for (const n of leading) li.append(n);
      for (const n of rest) li.append(n);
    }
    li.removeAttribute('data-type');
    li.removeAttribute('data-checked');
  });

  // 徽章横排行限高 28px：下面会统一清理类名，这里先把限高写成内联样式，只缩不放且只作用于徽章行内图片，独立大图不受影响。
  // 直接拼写 style 属性文本，避免部分内核把 max-width 与 max-height 合并成简写时丢掉限高。
  host.querySelectorAll<HTMLImageElement>('.blue-img-row img').forEach((img) => {
    const base = (img.getAttribute('style') || '').trim().replace(/;+$/, '');
    const limit = 'max-height: 28px; width: auto; height: auto;';
    img.setAttribute('style', base ? `${base}; ${limit}` : limit);
  });

  host.querySelectorAll('*').forEach((el) => {
    el.removeAttribute('class');
    el.removeAttribute('data-kind');
    el.removeAttribute('id');
  });

  const html =
    `<section style="font-family:-apple-system,BlinkMacSystemFont,PingFang SC,Microsoft YaHei,sans-serif;padding:4px 2px;${TEXT_LAYOUT}">` +
    host.innerHTML +
    '</section>';
  return { html, plain, localImgCount, remoteImgCount, refCount: refs.length };
}

export async function copyRichHtml(html: string, plain: string): Promise<boolean> {
  try {
    await navigator.clipboard.write([
      new ClipboardItem({
        'text/html': new Blob([html], { type: 'text/html' }),
        'text/plain': new Blob([plain], { type: 'text/plain' }),
      }),
    ]);
    return true;
  } catch {
    return false;
  }
}

// ---------- 小红书 / 朋友圈「金句卡片」2x 高清 Canvas 渲染器 ----------

interface CardPalette {
  bg: string;
  cardBg: string;
  cardGradient?: [string, string];
  border: string;
  accent: string;
  text: string;
  muted: string;
  shadow: string;
  radius: number;
  borderWidth: number;
  font: string;
  paperDots?: boolean;
}

export const CARD_PALETTES: Record<SkinId, CardPalette> = {
  porcelain: {
    bg: '#E1EEF2',
    cardBg: '#FCFEFF',
    border: '#C9DBE3',
    accent: '#1954BC',
    text: '#20354A',
    muted: '#526880',
    shadow: 'rgba(20, 60, 91, 0.15)',
    radius: 18,
    borderWidth: 2,
    font: '"Inter", -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif',
  },
  paper: {
    bg: '#EDDBBA',
    cardBg: '#FFF4DB',
    border: '#D8C3A1',
    accent: '#9F3021',
    text: '#443126',
    muted: '#715741',
    shadow: 'rgba(87, 55, 21, 0.16)',
    radius: 14,
    borderWidth: 2,
    font: '"LXGW WenKai", "Source Han Serif SC", "Noto Serif CJK SC", "Songti SC", Georgia, serif',
    paperDots: true,
  },
  editorial: {
    bg: '#D8E2D6',
    cardBg: '#F5F6EC',
    border: '#C0CEBD',
    accent: '#005B40',
    text: '#242F29',
    muted: '#4F6256',
    shadow: 'rgba(25, 49, 32, 0.09)',
    radius: 4,
    borderWidth: 2,
    font: '"Helvetica Neue", "Inter", "PingFang SC", "Microsoft YaHei", sans-serif',
  },
  midnight: {
    bg: '#0D172C',
    cardBg: '#182740',
    cardGradient: ['#203150', '#101C32'],
    border: '#304562',
    accent: '#7DCFFF',
    text: '#D6E3F8',
    muted: '#93ABCF',
    shadow: 'rgba(2, 5, 18, 0.62)',
    radius: 18,
    borderWidth: 2,
    font: '"Inter", -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif',
  },
  obsidian: {
    bg: '#10110F',
    cardBg: '#1C1E1B',
    border: '#373B33',
    accent: '#B7D77D',
    text: '#E0E3D9',
    muted: '#9EA593',
    shadow: 'transparent',
    radius: 16,
    borderWidth: 2,
    font: '"Inter", -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif',
  },
  dusk: {
    bg: '#161311',
    cardBg: '#201C18',
    border: '#3B332B',
    accent: '#D4A36A',
    text: '#E5DCD0',
    muted: '#9D8F7F',
    shadow: 'rgba(10, 8, 6, 0.58)',
    radius: 16,
    borderWidth: 2,
    font: '"LXGW WenKai", "Source Han Serif SC", "PingFang SC", "Microsoft YaHei", sans-serif',
  },
};

function traceRoundedRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number
): void {
  const radius = Math.max(0, Math.min(r, w / 2, h / 2));
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.lineTo(x + w - radius, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + radius);
  ctx.lineTo(x + w, y + h - radius);
  ctx.quadraticCurveTo(x + w, y + h, x + w - radius, y + h);
  ctx.lineTo(x + radius, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - radius);
  ctx.lineTo(x, y + radius);
  ctx.quadraticCurveTo(x, y, x + radius, y);
  ctx.closePath();
}

const NO_LINE_START = new Set([...'，。、！？；：）》】”’,.!?;:)']);

export function ellipsize(ctx: CanvasRenderingContext2D, text: string, width: number): string {
  let out = '';
  for (const char of text) {
    if (ctx.measureText(out + char + '…').width > width) break;
    out += char;
  }
  return out + '…';
}

export function wrapCanvasLines(ctx: CanvasRenderingContext2D, text: string, maxWidth: number, limit: number): string[] {
  const out: string[] = [];
  for (const para of text.replace(/\r\n/g, '\n').split('\n')) {
    if (out.length > limit) break;
    if (!para.trim()) {
      out.push('');
      continue;
    }
    // 英文单词/数字整体作为一个 token，中文和标点逐字切分，防止英文从中间截断
    const tokens = para.match(/[A-Za-z0-9._-]+|\s+|./gu) || [];
    let line = '';
    for (const tk of tokens) {
      if (out.length > limit) return out;
      if (line && ctx.measureText(line + tk).width > maxWidth) {
        const chars = Array.from(line.trimEnd());
        const carry = NO_LINE_START.has(tk) && chars.length > 1 ? chars.pop()! : '';
        if (chars.length) out.push(chars.join(''));
        line = carry;
      }
      const token = line ? tk : tk.trimStart();
      if (ctx.measureText(line + token).width <= maxWidth) {
        line += token;
        continue;
      }
      for (const char of token) {
        if (ctx.measureText(line + char).width > maxWidth) {
          out.push(line);
          if (out.length > limit) return out;
          line = '';
        }
        line += char;
      }
    }
    if (line.trim()) out.push(line.trimEnd());
  }
  return out;
}

export function renderQuoteCard(
  canvas: HTMLCanvasElement,
  quote: string,
  author: string,
  skinKey: string
): { truncated: boolean } {
  const resolvedSkin = migrateSkinId(skinKey);
  const pal = CARD_PALETTES[resolvedSkin];
  const ctx = canvas.getContext('2d');
  if (!ctx) return { truncated: false };

  const W = 900;
  const H = 1200;
  canvas.width = W;
  canvas.height = H;

  // 外背景
  ctx.fillStyle = pal.bg;
  ctx.fillRect(0, 0, W, H);

  if (pal.paperDots) {
    ctx.fillStyle = 'rgba(130, 114, 86, 0.14)';
    for (let x = 24; x < W; x += 28) {
      for (let y = 24; y < H; y += 28) {
        ctx.fillRect(x, y, 2, 2);
      }
    }
  }

  const pad = 74;
  const cx = pad;
  const cy = pad;
  const cw = W - pad * 2;
  const ch = H - pad * 2;

  // 柔和外投影
  ctx.save();
  ctx.shadowColor = pal.shadow;
  ctx.shadowBlur = 36;
  ctx.shadowOffsetY = 16;
  traceRoundedRect(ctx, cx, cy, cw, ch, pal.radius);
  ctx.fillStyle = pal.cardBg;
  ctx.fill();
  ctx.restore();

  // 卡片主体底色（深靛皮肤支持陶瓷渐变）
  traceRoundedRect(ctx, cx, cy, cw, ch, pal.radius);
  if (pal.cardGradient) {
    const grad = ctx.createLinearGradient(cx, cy, cx + cw, cy + ch);
    grad.addColorStop(0, pal.cardGradient[0]);
    grad.addColorStop(1, pal.cardGradient[1]);
    ctx.fillStyle = grad;
  } else {
    ctx.fillStyle = pal.cardBg;
  }
  ctx.fill();

  // 署名和日期并排靠左，只有两者伸进右下角时才让底纹淡出。
  const dateStr = new Date().toLocaleDateString('zh-CN');
  const dateFont = `500 22px ${pal.font}`;
  const nameFont = `600 26px ${pal.font}`;
  ctx.font = dateFont;
  const dw = ctx.measureText(dateStr).width;
  ctx.font = nameFont;
  const name = author.trim() || 'Blue Editor';
  const available = cw - 136 - dw - 28;
  const shorten = ctx.measureText(name).width > available;
  const signature = shorten ? ellipsize(ctx, name, available) : name;
  const dateX = cx + 68 + ctx.measureText(signature).width + 28;
  const motifScale = cw / 360;
  const footerBaseline = 82;
  const overlaps = dateX + dw > cx + 180 * motifScale;
  ctx.save();
  ctx.clip();
  ctx.translate(cx, cy + ch - 300 * motifScale);
  ctx.scale(motifScale, motifScale);
  drawQuoteMotif(ctx, resolvedSkin, overlaps ? 300 - footerBaseline / motifScale : undefined);
  ctx.restore();

  // 底纹重置了当前路径，重新描出边框。
  traceRoundedRect(ctx, cx, cy, cw, ch, pal.radius);
  ctx.strokeStyle = pal.border;
  ctx.lineWidth = pal.borderWidth;
  ctx.stroke();

  // 顶部引线标尺与引号
  ctx.fillStyle = pal.accent;
  ctx.fillRect(cx + 68, cy + 72, 64, 6);

  ctx.font = '700 84px Georgia, serif';
  ctx.fillStyle = pal.accent;
  ctx.fillText('“', cx + 62, cy + 188);

  // 自动适配字号排版正文
  const cleanQuote = quote.trim() || '写作本该轻快而专注。';
  const width = cw - 140;
  let y = cy + 250;
  const lastBaseline = cy + ch - 172;
  let lines: string[] = [];
  let lineHeight = 0;
  let capacity = 0;
  for (const size of [48, 44, 40, 36, 32, 28]) {
    ctx.font = `500 ${size}px ${pal.font}`;
    lineHeight = Math.round(size * 1.65);
    capacity = 1 + Math.floor((lastBaseline - y) / lineHeight);
    lines = wrapCanvasLines(ctx, cleanQuote, width, capacity);
    if (lines.length <= capacity) break;
  }
  const truncated = lines.length > capacity;
  if (truncated) {
    lines.length = capacity;
    lines[capacity - 1] = ellipsize(ctx, lines[capacity - 1], width);
  }
  ctx.fillStyle = pal.text;
  for (const l of lines) {
    if (l) ctx.fillText(l, cx + 68, y);
    y += lineHeight;
  }

  // 短引线与官网一致，不穿过远山和月亮。
  ctx.fillStyle = pal.accent;
  ctx.fillRect(cx + 68, cy + ch - 132, 68, 4);
  ctx.fillStyle = pal.muted;
  ctx.font = dateFont;
  ctx.fillText(dateStr, dateX, cy + ch - footerBaseline);
  ctx.font = nameFont;
  ctx.fillText(signature, cx + 68, cy + ch - footerBaseline);
  return { truncated: truncated || shorten };
}

// ---------- 免 Pandoc 纯前端 Word (.docx) 生成器 ----------

export interface WordExportStats {
  /** 本次导出复用了几张上传前的本地副本 */
  reusedLocalCount: number;
  /** 最终有几张图片未能嵌入（显示为「图片未能嵌入」提示） */
  missingImageCount: number;
}

export interface WordExportOptions {
  /** 当次导出冻结的本地副本候选表；只在用户选择“使用上传前的本地图片”时传入 */
  localAssets?: LocalAssetSnapshot;
  /** 导出结束后写入复用张数与未嵌入张数 */
  stats?: WordExportStats;
}

async function wordImage(
  n: JSONContent,
  path: string | null,
  ctx: { localAssets?: LocalAssetSnapshot; resolver?: LocalAssetResolver | null; stats: WordExportStats },
): Promise<ImageRun | TextRun> {
  const src = String(n.attrs?.src || '');
  try {
    if (!isAllowedImage(src)) throw new Error();
    const local = resolveLocalFilePath(src, path);
    let data: Uint8Array<ArrayBuffer> | null = null;
    let reusedLocal = false;
    if (/^data:/i.test(src)) {
      data = decodeBase64Bytes(src.slice(src.indexOf(',') + 1));
    } else if (local) {
      const { base64 } = await bridge.readImageBase64(local);
      data = decodeBase64Bytes(base64);
    } else if (/^https?:\/\//i.test(src)) {
      // 当次导出选择使用本地副本时，按指纹读一次上传前的本地字节；未命中或校验失败退回原外链逻辑
      if (ctx.localAssets?.has(src) && ctx.resolver) {
        const verified = await ctx.resolver.resolve(src);
        if (verified?.matched && typeof verified.base64 === 'string' && verified.base64) {
          try {
            const bytes = decodeBase64Bytes(verified.base64);
            if (bytes.byteLength) {
              data = bytes;
              reusedLocal = true;
            }
          } catch {
            data = null;
          }
        }
      }
      if (!data) {
        const res = await fetch(src, { signal: AbortSignal.timeout(12000) });
        if (!res.ok) throw new Error();
        data = new Uint8Array(await res.arrayBuffer());
      }
    } else throw new Error();
    if (!data || !data.byteLength) throw new Error();
    // Word 不能直接嵌入 WebP：无论本地、data 还是远程拉到的字节，都按文件头识别并转为 PNG
    if (isWebpBytes(data)) {
      data = await decodeWebpBytesToPng(data);
    }
    if (data.byteLength < 4) throw new Error();
    const format = sniffImageFormat(data);
    const type = format === 'png' ? 'png' : format === 'jpeg' ? 'jpg'
      : format === 'gif' ? 'gif' : format === 'bmp' ? 'bmp' : null;
    if (!type) throw new Error();
    let width: number, height: number;
    if (typeof createImageBitmap === 'function') {
      const bitmap = await createImageBitmap(new Blob([data]));
      width = bitmap.width;
      height = bitmap.height;
      bitmap.close();
    } else if (type === 'png') {
      const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
      width = view.getUint32(16);
      height = view.getUint32(20);
    } else {
      const img = new Image();
      img.src = URL.createObjectURL(new Blob([data]));
      try {
        await img.decode();
        width = img.naturalWidth;
        height = img.naturalHeight;
      } finally { URL.revokeObjectURL(img.src); }
    }
    if (!width || !height) throw new Error();
    const scale = Math.min(1, 560 / width, 800 / height);
    if (reusedLocal) ctx.stats.reusedLocalCount += 1;
    return new ImageRun({ type, data, transformation: { width: width * scale, height: height * scale } });
  } catch {
    ctx.stats.missingImageCount += 1;
    // 缺图占位只写安全说明，绝不回退写入图片地址或签名查询串
    return new TextRun('[图片未能嵌入]');
  }
}

// Word 不能直接排版网页中的 MathML。只转换能完整表示的结构，其他公式保留 LaTeX 原文。
// 数学字母按大写、小写连续排列，早期已收录的字符仍使用原码位。
const mathAlphabets: Record<string, [number, number | null, Record<string, string>?]> = {
  'double-struck': [0x1d538, 0x1d7d8, { C: 'ℂ', H: 'ℍ', N: 'ℕ', P: 'ℙ', Q: 'ℚ', R: 'ℝ', Z: 'ℤ' }],
  script: [0x1d49c, null, { B: 'ℬ', E: 'ℰ', F: 'ℱ', H: 'ℋ', I: 'ℐ', L: 'ℒ', M: 'ℳ', R: 'ℛ', e: 'ℯ', g: 'ℊ', o: 'ℴ' }],
  'bold-script': [0x1d4d0, null],
  fraktur: [0x1d504, null, { C: 'ℭ', H: 'ℌ', I: 'ℑ', R: 'ℜ', Z: 'ℨ' }],
  'bold-fraktur': [0x1d56c, null],
  'sans-serif': [0x1d5a0, 0x1d7e2],
  monospace: [0x1d670, 0x1d7f6],
};

function wordMathRun(element: Element): MathRun {
  const text = element.textContent ?? '';
  const variant = element.getAttribute('mathvariant');
  switch (variant) {
    case null: return new MathRun(text);
    case 'normal': return new MathRun({ text, style: 'plain' });
    case 'bold': case 'italic': return new MathRun({ text, style: variant });
    case 'bold-italic': return new MathRun({ text, style: 'boldItalic' });
  }
  const alphabet = mathAlphabets[variant];
  if (!alphabet) throw new Error(variant);
  const [letters, digits, exceptions] = alphabet;
  const symbols = Array.from(text, ch => {
    if (exceptions?.[ch]) return exceptions[ch];
    const code = ch.charCodeAt(0);
    if (/[A-Z]/.test(ch)) return String.fromCodePoint(letters + code - 65);
    if (/[a-z]/.test(ch)) return String.fromCodePoint(letters + 26 + code - 97);
    if (digits && /[0-9]/.test(ch)) return String.fromCodePoint(digits + code - 48);
    throw new Error(variant);
  });
  return new MathRun({ text: symbols.join(''), style: 'plain' });
}

function wordMathParts(element: Element): MathComponent[] {
  const parts = [...element.children];
  const child = (i: number) => wordMathParts(parts[i]);
  switch (element.localName) {
    case 'mrow': return parts.flatMap(wordMathParts);
    case 'mi': case 'mn': case 'mo': case 'mtext': return [wordMathRun(element)];
    case 'msub': return [new MathSubScript({ children: child(0), subScript: child(1) })];
    case 'msup': return [new MathSuperScript({ children: child(0), superScript: child(1) })];
    case 'msubsup': return [new MathSubSuperScript({ children: child(0), subScript: child(1), superScript: child(2) })];
    case 'mfrac':
      if (element.hasAttribute('linethickness')) break;
      return [new MathFraction({ numerator: child(0), denominator: child(1) })];
    case 'msqrt': return [new MathRadical({ children: parts.flatMap(wordMathParts) })];
    case 'mroot': return [new MathRadical({ children: child(0), degree: child(1) })];
  }
  throw new Error(`Word 暂不支持 ${element.localName}`);
}

function wordMath(node: JSONContent) {
  const latex = String(node.attrs?.latex ?? '');
  try {
    const html = katex.renderToString(latex, {
      output: 'mathml', displayMode: node.type === 'mathBlock', trust: false, maxSize: 100,
    });
    const root = new DOMParser().parseFromString(html, 'text/html').querySelector('semantics')?.firstElementChild;
    if (root) return new WordMath({ children: wordMathParts(root) });
  } catch { /* 语法错误或无法完整转换时保留原文。 */ }
  return new TextRun({ text: latex, italics: true, font: 'Cambria Math' });
}

function runsFromInline(images: Map<JSONContent, ImageRun | TextRun>, nodes?: JSONContent[], softLineBreaks?: boolean) {
  const runs: (TextRun | ImageRun | WordMath)[] = [];
  for (const n of nodes || []) {
    if (n.type === 'image') {
      runs.push(images.get(n)!);
      continue;
    }
    if (n.type === 'hardBreak') {
      runs.push(n.attrs?.soft === true && !softLineBreaks ? new TextRun(' ') : new TextRun({ break: 1 }));
      continue;
    }
    if (n.type === 'mathInline') {
      runs.push(wordMath(n));
      continue;
    }
    if (n.type !== 'text') continue;
    const marks = n.marks || [];
    const bold = marks.some((m) => m.type === 'bold');
    const italics = marks.some((m) => m.type === 'italic');
    const strike = marks.some((m) => m.type === 'strike');
    const isCode = marks.some((m) => m.type === 'code');
    runs.push(
      new TextRun({
        text: n.text || '',
        bold,
        italics,
        strike,
        font: isCode ? 'Consolas' : 'Microsoft YaHei',
        shading: isCode ? { type: ShadingType.CLEAR, fill: 'EEF2FF' } : undefined,
      })
    );
  }
  return runs;
}

const HEADING_LEVELS: Record<number, (typeof HeadingLevel)[keyof typeof HeadingLevel]> = {
  1: HeadingLevel.HEADING_1,
  2: HeadingLevel.HEADING_2,
  3: HeadingLevel.HEADING_3,
  4: HeadingLevel.HEADING_4,
  5: HeadingLevel.HEADING_5,
  6: HeadingLevel.HEADING_6,
};

export async function exportDocxBytes(
  input: JSONContent | string,
  path: string | null = null,
  softLineBreaks?: boolean,
  options: WordExportOptions = {},
): Promise<Uint8Array> {
  const docJson = typeof input === 'string' ? generateJSON(markdownToEditorHtml(input), [
    StarterKit, LineBreakDisplay, ImageExtension.configure({ inline: true, allowBase64: true }),
    TableExtension, RowExtension, CellExtension, HeaderExtension,
    TaskList, TaskItem.configure({ nested: true }), MathInline, MathBlock, Callout, RawHtmlBlock,
  ]) : input;
  const stats: WordExportStats = options.stats ?? { reusedLocalCount: 0, missingImageCount: 0 };
  stats.reusedLocalCount = 0;
  stats.missingImageCount = 0;
  // 本地副本字节只在这一次导出内临时缓存，结束（成功或失败）立即释放，下次导出重新向后端校验
  return withExportResolver(options.localAssets ?? null, async (resolver) => {
    const images = new Map<JSONContent, ImageRun | TextRun>();
    const diagrams = new Map<JSONContent, WordDiagram>();
    const generateDiagram = createDiagramPngBatch('word');
    const imageCtx = { localAssets: options.localAssets, resolver, stats };
    async function loadImages(node: JSONContent) {
      if (node.type === 'codeBlock' && isMermaidLanguage(node.attrs?.language)) {
        const diagram = await generateDiagram((node.content || []).map(c => c.text || '').join(''));
        if (diagram) diagrams.set(node, diagram);
      }
      if (node.type === 'image') images.set(node, await wordImage(node, path, imageCtx));
      for (const child of node.content || []) await loadImages(child);
    }
    await loadImages(docJson);
    const children = wordBlocks(docJson, images, diagrams, softLineBreaks);
    const doc = new Document({ sections: [{ children }] });
    const blob = await Packer.toBlob(doc);
    return new Uint8Array(await blob.arrayBuffer());
  });
}

/** 统计正文里需要联网才能显示的外链图片张数（本地、data 与 asset.localhost 资源不计入，也不当成缺图） */
export function countExternalImages(markdown: string, softLineBreaks?: boolean): number {
  const host = document.createElement('div');
  host.innerHTML = markdownToCleanHtml(markdown, { renderMath: false, softLineBreaks });
  let count = 0;
  host.querySelectorAll('img[src]').forEach((img) => {
    if (isExternalHttpUrl(img.getAttribute('src') || '')) count += 1;
  });
  return count;
}

// 只取离线文档中的文字，不把原始节点或属性插入页面。折叠状态不影响导出。
function wordHtmlParagraphs(raw: string) {
  const { body } = new DOMParser().parseFromString(raw, 'text/html');
  body.querySelectorAll('script, style, iframe, object, embed, template, noscript').forEach(el => el.remove());
  const paragraphs: { text: string; bold: boolean }[] = [];
  let buffer = '';
  function flush(bold: boolean) {
    // 折叠块也可以直接写多段文字，不一定有 <p> 标签。
    for (const part of buffer.split(/\n[ \t]*\n/)) {
      const text = part.trim();
      if (text) paragraphs.push({ text, bold });
    }
    buffer = '';
  }
  function visit(parent: Element, bold = false) {
    for (const node of parent.childNodes) {
      if (node.nodeType === Node.TEXT_NODE) {
        buffer += node.textContent;
      } else if (node instanceof Element) {
        const block = node.matches(
          'details, summary, div, p, br, hr, section, article, header, footer, aside, h1, h2, h3, h4, h5, h6, ' +
          'blockquote, pre, li, dt, dd, figure, figcaption, caption, tr, th, td'
        );
        const title = bold || node.localName === 'summary';
        if (block) flush(bold);
        if (node.localName === 'img') buffer += node.getAttribute('alt') || '';
        else visit(node, title);
        if (block) flush(title);
      }
    }
  }
  visit(body);
  flush(false);
  return paragraphs;
}

const wordWidth = Math.floor((sectionPageSizeDefaults.WIDTH - sectionMarginDefaults.LEFT - sectionMarginDefaults.RIGHT) / 15);

const WORD_CALLOUT_LABELS: Record<string, string> = {
  note: '说明',
  tip: '提示',
  warning: '注意',
  important: '重点',
  caution: '警示',
};

function wordCalloutTitle(kind: unknown): string {
  const key = typeof kind === 'string' ? kind.trim().toLowerCase() : '';
  return Object.prototype.hasOwnProperty.call(WORD_CALLOUT_LABELS, key) ? WORD_CALLOUT_LABELS[key] : '说明';
}

function wordBlocks(
  parent: JSONContent, images: Map<JSONContent, ImageRun | TextRun>, diagrams: Map<JSONContent, WordDiagram>,
  softLineBreaks?: boolean, depth = 0, prefix = '', containerWidth = wordWidth, inQuote = false,
) {
  const quoteStyle = inQuote ? {
    shading: { type: ShadingType.CLEAR, fill: 'F4F6F9' },
    border: { left: { style: BorderStyle.SINGLE, size: 18, color: '71839A' } },
  } : {};
  const children: Array<Paragraph | Table> = [];
  const indent = depth ? { left: depth * 360 } : undefined;
  for (const n of parent.content || []) {
    const marker = prefix ? [new TextRun(prefix)] : [];
    const available = containerWidth - depth * 24 - (prefix ? 36 : 0);
    prefix = '';
    if (n.type === 'heading') {
      const lv = Math.min(6, Math.max(1, Number(n.attrs?.level || 1)));
      children.push(
        new Paragraph({
          heading: HEADING_LEVELS[lv],
          indent,
          ...quoteStyle,
          children: [...marker, ...runsFromInline(images, n.content, softLineBreaks)],
          spacing: { before: 240, after: 120 },
        })
      );
    } else if (n.type === 'paragraph' || n.type === 'image') {
      children.push(
        new Paragraph({
          indent,
          ...(n.type === 'paragraph' ? quoteStyle : {}),
          children: [...marker, ...runsFromInline(images, n.type === 'image' ? [n] : n.content, softLineBreaks)],
          spacing: { after: 140, line: 340 },
        })
      );
    } else if (n.type === 'rawHtmlBlock') {
      const raw = n.attrs?.raw || n.attrs?.rawHtml || '';
      const html = raw.startsWith('---') || (softLineBreaks !== undefined && /^\s*<details\b/i.test(raw))
        ? renderRawHtmlPreview(raw, undefined, softLineBreaks) : raw;
      for (const [index, paragraph] of wordHtmlParagraphs(html).entries()) {
        children.push(new Paragraph({
          ...quoteStyle,
          indent,
          children: [...(index === 0 ? marker : []), new TextRun(paragraph)],
          spacing: { after: 140, line: 340 },
        }));
      }
    } else if (n.type === 'codeBlock') {
      const diagram = diagrams.get(n);
      if (diagram && available > 0) {
        const scale = Math.min(1, available / diagram.width, 900 / diagram.height);
        const width = Math.floor(diagram.width * scale);
        const height = Math.floor(diagram.height * scale);
        if (width > 0 && height > 0) {
          const image = new ImageRun({ type: 'png', data: diagram.bytes, transformation: { width, height } });
          children.push(new Paragraph({
            indent, alignment: AlignmentType.CENTER, spacing: { before: 120, after: 160 }, children: [...marker, image],
          }));
          continue;
        }
      }
      const raw = (n.content || []).map((c) => c.text || '').join('');
      const lines = raw.replace(/\n$/, '').split('\n');
      children.push(
        new Paragraph({
          indent,
          shading: { type: ShadingType.CLEAR, fill: 'F4F6FA' },
          border: {
            left: { style: BorderStyle.SINGLE, size: 12, color: '3B5BF5' },
          },
          spacing: { before: 120, after: 160, line: 280 },
          children: lines.flatMap((line, i) => [
            new TextRun({ text: line, font: 'Consolas', size: 20 }),
            ...(i < lines.length - 1 ? [new TextRun({ break: 1 })] : []),
          ]),
        })
      );
    } else if (n.type === 'blockquote') {
      children.push(...wordBlocks(n, images, diagrams, softLineBreaks, depth + 1, '', containerWidth, true));
    } else if (n.type === 'callout') {
      // Word 没有原生的提示框节点：先写一条加粗中文标题段落，再沿用引用块的左边框、底纹与缩进渲染内部子块。
      const title = wordCalloutTitle(n.attrs?.kind);
      children.push(
        new Paragraph({
          indent: { left: (depth + 1) * 360 },
          shading: { type: ShadingType.CLEAR, fill: 'F4F6F9' },
          border: { left: { style: BorderStyle.SINGLE, size: 18, color: '71839A' } },
          children: [new TextRun({ text: title, bold: true, font: 'Microsoft YaHei' })],
          spacing: { before: 120, after: 80, line: 340 },
        })
      );
      children.push(...wordBlocks(n, images, diagrams, softLineBreaks, depth + 1, '', containerWidth, true));
    } else if (n.type === 'bulletList' || n.type === 'orderedList' || n.type === 'taskList') {
      (n.content || []).forEach((li, idx) => {
        const prefix =
          n.type === 'orderedList'
            ? `${idx + Number(n.attrs?.start ?? 1)}. `
            : n.type === 'taskList'
              ? li.attrs?.checked
                ? '☑ '
                : '☐ '
              : '• ';
        children.push(...wordBlocks(li, images, diagrams, softLineBreaks, depth + 1, prefix, containerWidth, inQuote));
      });
    } else if (n.type === 'table') {
      const rows = (n.content || []).map(
        (row, rIdx) =>
          new TableRow({
            children: (row.content || []).map((cell) => {
              const cellWidth = Math.floor(available / row.content!.length) - 16;
              const blocks = wordBlocks(cell, images, diagrams, softLineBreaks, 0, '', cellWidth);
              return new TableCell({
                shading: rIdx === 0 ? { type: ShadingType.CLEAR, fill: 'EFF6FF' } : undefined,
                children: blocks.length ? blocks : [new Paragraph('')],
              });
            }),
          })
      );
      if (rows.length) {
        children.push(
          new Table({
            width: { size: 100, type: WidthType.PERCENTAGE },
            rows,
          })
        );
      }
    } else if (n.type === 'mathBlock') {
      children.push(
        new Paragraph({
          alignment: AlignmentType.CENTER,
          spacing: { before: 120, after: 120 },
          children: [wordMath(n)],
        })
      );
    }
  }

  return children;
}

// ---------- 单文件自包含 HTML 导出 ----------

const quoteCss = `
  blockquote { margin: 1.15em 0; padding: .7em 1em; border-left: 3px solid #71839A; background: #F4F6F9; color: #344054; border-radius: 0 6px 6px 0; overflow-wrap: anywhere; break-inside: avoid; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
  blockquote blockquote { margin: .55em 0; padding: .25em 0 .25em .75em; border-left-width: 2px; border-radius: 0; background: transparent; }
  blockquote > p { margin: .35em 0; }
  blockquote > :first-child { margin-top: 0; }
  blockquote > :last-child { margin-bottom: 0; }`;

const taskListCss = `
  ul[data-type="taskList"] { list-style: none; padding-left: 0.2em; }
  ul[data-type="taskList"] > li { display: flex; align-items: flex-start; gap: 8px; margin: 0.3em 0; }
  ul[data-type="taskList"] > li > label { height: 1lh; flex-shrink: 0; display: inline-flex; align-items: center; }
  ul[data-type="taskList"] > li > label input[type="checkbox"] { appearance: none; -webkit-appearance: none; display: inline-grid; place-content: center; width: 15px; height: 15px; margin: 0; border: 1.5px solid #64748b; border-radius: 4px; background: #fff; opacity: 1; }
  ul[data-type="taskList"] > li > label input[type="checkbox"]::before { content: ''; width: 9px; height: 9px; background-color: #fff; -webkit-mask: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='3.4' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpolyline points='20 6 9 17 4 12'/%3E%3C/svg%3E") no-repeat center / contain; mask: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='3.4' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpolyline points='20 6 9 17 4 12'/%3E%3C/svg%3E") no-repeat center / contain; transform: scale(0); }
  ul[data-type="taskList"] > li > label input[type="checkbox"]:checked { background-color: #2563eb; border-color: #2563eb; }
  ul[data-type="taskList"] > li > label input[type="checkbox"]:checked::before { transform: scale(1); }
  ul[data-type="taskList"] > li > div { flex: 1; min-width: 0; }
  ul[data-type="taskList"] > li > div > p { margin: 0; }
  ul[data-type="taskList"] > li > div > .task-body > p { margin: 0; }
  ul[data-type="taskList"] > li > div > .task-body { display: block; }
  ul[data-type="taskList"] > li[data-checked="true"] > div > .task-body { text-decoration: line-through; color: #64748b; }`;

const lightHljsCss = `
  /* 浅色语法高亮 */
  .hljs-comment, .hljs-quote { color: #6a737d; font-style: italic; }
  .hljs-keyword, .hljs-selector-tag, .hljs-subst { color: #cf222e; font-weight: 500; }
  .hljs-string, .hljs-doctag, .hljs-regexp { color: #0a3069; }
  .hljs-title, .hljs-section { color: #8250df; }
  .hljs-number, .hljs-literal, .hljs-variable, .hljs-attr { color: #0550ae; }
  .hljs-built_in, .hljs-type { color: #953800; }
  .hljs-meta { color: #6f42c1; }`;

type CellAlign = 'left' | 'center' | 'right';

function normalizeCellAlign(value: string | null | undefined): CellAlign | null {
  const align = String(value ?? '').trim().toLowerCase();
  return align === 'left' || align === 'center' || align === 'right' ? align : null;
}

function readCellAlign(el: HTMLElement): CellAlign | null {
  return normalizeCellAlign(el.style.textAlign) ?? normalizeCellAlign(el.getAttribute('align'));
}

// 单文件 HTML：旧式 align 属性也转成内联对齐，避免被默认的 th, td 左对齐规则覆盖。
function preserveStandaloneTableAlign(host: HTMLElement): void {
  host.querySelectorAll<HTMLElement>('th, td').forEach((cell) => {
    const align = readCellAlign(cell);
    cell.removeAttribute('align');
    if (align) cell.style.textAlign = align;
  });
}

function parseImageUrl(src: string): URL | null {
  try {
    return new URL(src.trim());
  } catch {
    return null;
  }
}

/** 应用内置的本地资源地址：asset:// 或 Tauri 的 http(s)://asset.localhost（完整主机名精确匹配） */
function isAssetProtocolUrl(src: string): boolean {
  const url = parseImageUrl(src);
  if (!url) return false;
  const protocol = url.protocol.toLowerCase();
  return protocol === 'asset:' || ((protocol === 'http:' || protocol === 'https:') && url.hostname.toLowerCase() === 'asset.localhost');
}

/** 需要联网才能加载的普通外链图片；asset.localhost 属于本地受控资源，不算外链 */
function isExternalHttpUrl(src: string): boolean {
  const url = parseImageUrl(src);
  if (!url) return false;
  const protocol = url.protocol.toLowerCase();
  return (protocol === 'http:' || protocol === 'https:') && url.hostname.toLowerCase() !== 'asset.localhost';
}

/** 相对路径、绝对路径、file:// 等本地图片引用；外链、data、blob、asset 与锚点不算 */
function isLocalImageSrc(src: string): boolean {
  const value = src.trim();
  if (!value || value.startsWith('#')) return false;
  if (/^(?:https?|data|blob|asset):/i.test(value)) return false;
  if (/^\/\//.test(value)) return false;
  if (/^[a-z][a-z\d+.-]*:/i.test(value) && !/^(?:[a-z]:[\\/]|file:\/\/)/i.test(value)) return false;
  return true;
}

export interface ExportHtmlReport {
  html: string;
  /** 未能内嵌的本地图片张数（外链与 data 图片不计入） */
  missingLocalImages: number;
}

async function renderStandaloneHtmlReport(
  title: string,
  markdown: string,
  docPath: string | null,
  softLineBreaks?: boolean,
): Promise<ExportHtmlReport> {
  const host = document.createElement('div');
  host.innerHTML = markdownToCleanHtml(markdown, { renderMath: true, softLineBreaks, decorateTasks: true, highlightCode: true });
  await embedDiagramSvgs(host, 'html', Date.now());
  preserveStandaloneTableAlign(host);
  const mathStyle = host.querySelector('.katex')
    ? `${await collectInlineKatexCss()}\n.katex { display: inline-block; max-width: 100%; overflow-x: auto; vertical-align: middle; }` : '';

  // 本地图片内嵌为 data URI，并统计未能内嵌的本地图片
  let missingLocalImages = 0;
  const imgs = [...host.querySelectorAll('img')];
  await Promise.all(
    imgs.map(async (img) => {
      const src = img.getAttribute('src') || '';
      const local = resolveLocalFilePath(src, docPath);
      if (!local) {
        // 未保存文档的相对路径、无法解析的本地路径以及未能内嵌的 asset 资源同样算缺图（与 Word / 长图 / PDF 口径一致）
        if (isLocalImageSrc(src) || isAssetProtocolUrl(src)) missingLocalImages += 1;
        return;
      }
      try {
        const res = await bridge.readImageBase64(local);
        img.setAttribute('src', `data:${res.mime};base64,${res.base64}`);
      } catch {
        // 读取不到保留原引用
        missingLocalImages += 1;
      }
    })
  );

  const safeTitle = title.replace(/[<>&"]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;' }[c] || c));
  const html = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${safeTitle}</title>
<style>
  ${mathStyle}
  .table-scroll { max-width: 100%; overflow-x: auto; }
  body { box-sizing: border-box; overflow-wrap: break-word; max-width: 780px; margin: 40px auto; padding: 0 24px; font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", "Microsoft YaHei", sans-serif; color: #181d27; line-height: 1.85; font-size: 15.5px; }
  h1,h2,h3 { line-height: 1.35; }
  pre { background: #f6f8fb; border: 1px solid #e5e9f0; border-radius: 8px; padding: 14px 16px; overflow-x: auto; font-family: Consolas, Menlo, monospace; font-size: 13.5px; }
  code { overflow-wrap: anywhere; background: #f3f5fa; padding: 2px 5px; border-radius: 4px; font-family: Consolas, Menlo, monospace; font-size: 0.9em; }
  pre code { white-space: pre; overflow-wrap: normal; background: transparent; padding: 0; }
  ${quoteCss}
  /* Callout：与编辑器一致的细框柔底 + 圆点标签 */
  .callout-box { --callout-tone: #4a6485; margin: 14px 0; padding: 12px 16px; border: 1px solid color-mix(in srgb, var(--callout-tone) 20%, #e8ecf1); border-radius: 8px; background: color-mix(in srgb, var(--callout-tone) 5%, #f7f8fa); }
  .callout-box[data-kind="note"] { --callout-tone: #4a6485; }
  .callout-box[data-kind="tip"] { --callout-tone: #3c7361; }
  .callout-box[data-kind="warning"] { --callout-tone: #9c6c2d; }
  .callout-box[data-kind="important"] { --callout-tone: #74568c; }
  .callout-box[data-kind="caution"] { --callout-tone: #a63446; }
  .callout-head { display: flex; align-items: center; gap: 6px; font-size: 0.8em; font-weight: 600; letter-spacing: 0.04em; color: color-mix(in srgb, var(--callout-tone) 78%, #181d27); margin-bottom: 6px; }
  .callout-head::before { content: ''; width: 6px; height: 6px; border-radius: 50%; background: var(--callout-tone); opacity: 0.85; flex-shrink: 0; }
  table { border-collapse: collapse; width: 100%; margin: 16px 0; }
  th, td { border: 1px solid #dce2ec; padding: 8px 12px; text-align: left; }
  th { background: #f6f8fb; }
  ${taskListCss}
  img { max-width: 100%; border-radius: 6px; }
  p.blue-img-row img { display: inline-block; vertical-align: middle; width: auto; height: auto; max-height: 28px; margin: 0 3px 4px 0; }
  figure.blue-diagram { background: white; text-align: center; margin: 1em 0; max-width: 100%; overflow-x: auto; }
  figure.blue-diagram > svg { display: block; margin: auto; height: auto; }
  ${lightHljsCss}
  ${diagramPrintCss}
</style>
</head>
<body>${host.innerHTML}</body>
</html>`;
  return { html, missingLocalImages };
}

export async function buildStandaloneHtml(
  title: string,
  markdown: string,
  docPath: string | null,
  softLineBreaks?: boolean,
): Promise<string> {
  return (await renderStandaloneHtmlReport(title, markdown, docPath, softLineBreaks)).html;
}

export async function buildStandaloneHtmlWithReport(
  title: string,
  markdown: string,
  docPath: string | null,
  softLineBreaks?: boolean,
): Promise<ExportHtmlReport> {
  return renderStandaloneHtmlReport(title, markdown, docPath, softLineBreaks);
}

// ---------- 无页眉页脚离屏 PDF 印刷版 HTML（白底 + 代码高亮 + KaTeX 字体内联 + 本地图片内嵌） ----------

// ---------- KaTeX 样式提取与 WOFF2 字体内联（打印 / 长图共用） ----------

interface KatexCssChunk {
  css: string;
  base: string;
}

// 用户自定义样式（内联微调与外部自定义主题）不属于内置 KaTeX 样式来源，收集时整张跳过。
const CUSTOM_STYLE_IDS = new Set(['blue-custom-css-style', 'blue-custom-theme-style']);

function isCustomStyleSheet(sheet: CSSStyleSheet): boolean {
  const owner = sheet.ownerNode;
  if (!owner || owner.nodeType !== 1) return false;
  const el = owner as Element;
  return CUSTOM_STYLE_IDS.has(el.id) || el.hasAttribute('data-blue-custom-style');
}

function collectKatexCssChunks(): KatexCssChunk[] {
  const chunks: KatexCssChunk[] = [];
  for (const sheet of Array.from(document.styleSheets)) {
    if (isCustomStyleSheet(sheet)) continue;
    let cssRules: CSSRuleList;
    try {
      cssRules = sheet.cssRules;
    } catch {
      continue;
    }
    const rules: string[] = [];
    for (const rule of Array.from(cssRules)) {
      const txt = rule.cssText;
      if (txt.includes('KaTeX') || txt.includes('.katex')) rules.push(txt);
    }
    if (rules.length) {
      const base = sheet.href || (typeof location !== 'undefined' ? location.href : '');
      chunks.push({ css: rules.join('\n'), base });
    }
  }
  return chunks;
}

function encodeBase64(buf: Uint8Array): string {
  let bin = '';
  for (let i = 0; i < buf.length; i += 0x8000) {
    bin += String.fromCharCode(...buf.subarray(i, i + 0x8000));
  }
  return btoa(bin);
}

function isWoff2(buf: Uint8Array): boolean {
  return buf.length >= 4 && buf[0] === 0x77 && buf[1] === 0x4f && buf[2] === 0x46 && buf[3] === 0x32;
}

function abortError(): Error {
  const error = new Error('导出已取消');
  error.name = 'AbortError';
  return error;
}

const CSS_URL = /url\(\s*(["']?)([^"')]+?)\1\s*\)/gi;

/** 检查样式里是否还有非 data: 的 url() 引用（忽略注释） */
function hasExternalCssUrl(css: string): boolean {
  const withoutComments = css.replace(/\/\*[\s\S]*?\*\//g, '');
  for (const match of withoutComments.matchAll(/url\(\s*(?:"([^"]*)"|'([^']*)'|([^)]*))\s*\)/gi)) {
    const value = (match[1] ?? match[2] ?? match[3] ?? '').trim();
    if (!/^data:/i.test(value)) return true;
  }
  return false;
}

export interface InlineWoff2Options {
  /** 严格模式：任意 WOFF2 读取失败或残留外部引用都会抛错，绝不返回残缺样式 */
  strict?: boolean;
  /** 样式表地址，用于把相对字体路径解析成可请求的地址 */
  base?: string;
  signal?: AbortSignal;
  /** 仅内部多表合并使用：单张表可以只含字体或只含规则，由调用方合并后再统一校验字体 */
  skipFontFaceCheck?: boolean;
}

function assertStrictKatexCss(css: string): void {
  if (/@import/i.test(css)) throw new Error('数学公式样式包含非法引用');
  if (css.toLowerCase().includes('</style')) throw new Error('数学公式样式包含非法标签');
  // 任何非 data: 的 url() 都视为外部引用
  if (hasExternalCssUrl(css)) throw new Error('数学公式样式包含外部资源引用');
}

function assertKatexFontFaces(css: string): void {
  const faces = css.match(/@font-face\s*\{[^}]*\}/gi) ?? [];
  if (!faces.length) throw new Error('数学公式样式不完整');
  for (const face of faces) {
    if (!/src\s*:[^;}]*url\(\s*["']?data:font\/woff2;base64,[a-z0-9+/]+=*["']?\s*\)/i.test(face)) {
      throw new Error('数学公式字体缺失');
    }
  }
}

async function inlineWoff2Core(css: string, options: InlineWoff2Options): Promise<{ css: string; complete: boolean }> {
  const { strict = false, base = '', signal } = options;
  if (signal?.aborted) throw abortError();
  const urls: string[] = [];
  for (const match of css.matchAll(CSS_URL)) {
    const url = match[2].trim();
    if (/^data:/i.test(url) || !/\.woff2(?:[?#].*)?$/i.test(url)) continue;
    if (!urls.includes(url)) urls.push(url);
  }
  const resolved = new Map<string, string>();
  let complete = true;
  await Promise.all(urls.map(async (url) => {
    try {
      let target = url;
      if (base) {
        try { target = new URL(url, base).href; } catch { target = url; }
      }
      const res = await fetch(target, signal ? { signal } : undefined);
      if (!res.ok) throw new Error(`字体请求失败（${res.status}）`);
      const buf = new Uint8Array(await res.arrayBuffer());
      if (signal?.aborted) throw abortError();
      if (!isWoff2(buf)) throw new Error('字体文件格式无效');
      resolved.set(url, `data:font/woff2;base64,${encodeBase64(buf)}`);
    } catch (err) {
      if (signal?.aborted || (err instanceof Error && err.name === 'AbortError')) throw abortError();
      complete = false;
    }
  }));
  if (signal?.aborted) throw abortError();
  let out = css;
  if (strict) {
    if (!complete) throw new Error('数学公式字体加载失败');
    // 仅保留内联后的 WOFF2 源，移除 woff/ttf 等外部回退地址
    out = out.replace(/src\s*:\s*([^;}]+)/gi, (_full, value: string) => {
      const items = String(value).split(',').map(s => s.trim()).filter(Boolean);
      const kept: string[] = [];
      for (const item of items) {
        const match = item.match(/^url\(\s*(["']?)([^"')]+?)\1\s*\)\s*(.*)$/i);
        if (!match) continue;
        const url = match[2].trim();
        const tail = match[3]?.trim();
        if (/^data:/i.test(url)) {
          kept.push(item);
        } else if (resolved.has(url)) {
          kept.push(`url("${resolved.get(url)}")${tail ? ` ${tail}` : ''}`);
        }
      }
      return `src: ${kept.join(', ')}`;
    });
  } else {
    out = out.replace(CSS_URL, (full, _quote, rawUrl) => {
      const url = String(rawUrl).trim();
      const data = resolved.get(url);
      return data ? `url("${data}")` : full;
    });
  }
  if (strict) {
    assertStrictKatexCss(out);
    if (!options.skipFontFaceCheck) assertKatexFontFaces(out);
  }
  return { css: out, complete };
}

/** 把 CSS 中的 WOFF2 字体地址内联为 data URI；strict 模式失败时抛错且不返回残缺样式 */
export async function inlineWoff2CssFonts(css: string, options: InlineWoff2Options = {}): Promise<string> {
  const result = await inlineWoff2Core(css, options);
  return result.css;
}

let cachedStrictKatexCss: string | null = null;

/** 严格模式提取完整 KaTeX 样式并内联全部 WOFF2 字体；失败的调用不会写入缓存 */
export async function collectStrictKatexCss(signal?: AbortSignal): Promise<string> {
  if (signal?.aborted) throw abortError();
  if (cachedStrictKatexCss !== null) return cachedStrictKatexCss;
  const chunks = collectKatexCssChunks();
  if (!chunks.length) throw new Error('未找到数学公式样式');
  const parts: string[] = [];
  for (const chunk of chunks) {
    // 字体与普通公式规则可能分属多张内置样式表，各自按来源地址解析资源后合并统一校验
    const result = await inlineWoff2Core(chunk.css, { strict: true, base: chunk.base, signal, skipFontFaceCheck: true });
    parts.push(result.css);
  }
  if (signal?.aborted) throw abortError();
  const css = parts.join('\n');
  assertKatexFontFaces(css);
  cachedStrictKatexCss = css;
  return css;
}

let cachedKatexCss: string | null = null;

async function collectInlineKatexCss(): Promise<string> {
  if (cachedKatexCss !== null) return cachedKatexCss;
  const chunks = collectKatexCssChunks();
  const parts: string[] = [];
  let complete = true;
  for (const chunk of chunks) {
    const result = await inlineWoff2Core(chunk.css, { strict: false, base: chunk.base });
    parts.push(result.css);
    if (!result.complete) complete = false;
  }
  const css = parts.join('\n');
  // 字体内联不完整时不写缓存，后续导出可重新尝试
  if (complete) cachedKatexCss = css;
  return css;
}

async function renderPrintHtmlReport(
  title: string,
  markdown: string,
  docPath: string | null,
  editorDom?: HTMLElement | null,
  softLineBreaks?: boolean,
): Promise<ExportHtmlReport> {
  const host = document.createElement('div');
  let useMarkdown = !editorDom;
  if (editorDom) {
    host.innerHTML = editorDom.innerHTML;
    // 编辑器里的勾选状态只在 DOM 属性 input.checked 上，innerHTML 序列化会丢掉；
    // 按任务项的 data-checked 写回 checked 属性，打印稿才能保留真实勾选状态。
    host.querySelectorAll('input[type="checkbox"]').forEach((input) => {
      const item = input.closest('li[data-checked], li[data-type="taskItem"]');
      if (!item) return;
      if (item.getAttribute('data-checked') === 'true') input.setAttribute('checked', 'checked');
      else input.removeAttribute('checked');
    });
    host.querySelectorAll('.ProseMirror-trailingBreak, .ProseMirror-separator').forEach(el => el.remove());
    host.querySelectorAll('br[data-blue-soft="1"],span[data-blue-soft="1"]').forEach(el => {
      // 徽章行与编辑器保持一致：软换行只留一个空格，不插 <br> 把横排徽章挤成竖排。
      const badgeRow = Boolean(el.closest('p.blue-img-row'));
      const show = !badgeRow && (softLineBreaks ?? (el.tagName === 'BR'));
      el.replaceWith(show ? document.createElement('br') : ' ');
    });
    for (const shell of host.querySelectorAll('.code-block-wrap[data-blue-diagram="mermaid"]')) {
      const original = shell.querySelector(':scope > pre > code');
      if (!original) {
        useMarkdown = true;
        break;
      }
      const pre = document.createElement('pre');
      const code = document.createElement('code');
      code.className = 'language-mermaid';
      code.textContent = original.textContent;
      pre.append(code);
      shell.replaceWith(pre);
    }
    // 移除编辑态 UI 控件（代码语言下拉、复制按钮、图片拖拽缩放手柄）
    host.querySelectorAll('.code-block-head, .img-resize-handle, .raw-html-edit-btn, .raw-html-editor').forEach((el) => el.remove());
    host.querySelectorAll('[contenteditable]').forEach((el) => el.removeAttribute('contenteditable'));
  }
  if (useMarkdown) host.innerHTML = markdownToCleanHtml(markdown, { renderMath: true, softLineBreaks, decorateTasks: true, highlightCode: true });
  await embedDiagramSvgs(host, 'print', Date.now());
  host.querySelectorAll<HTMLElement>('table, col, th, td').forEach((el) => {
    const isCell = el.tagName === 'TH' || el.tagName === 'TD';
    const align = isCell ? readCellAlign(el) : null;
    el.removeAttribute('width');
    el.removeAttribute('style');
    el.removeAttribute('align');
    if (isCell && align) el.style.textAlign = align;
  });

  // 把图片内嵌成 data URI（兼容原始相对路径与 asset:// URL），统计最终仍未内嵌的本地图片
  let missingLocalImages = 0;
  const imgs = [...host.querySelectorAll('img')];
  await Promise.all(
    imgs.map(async (img) => {
      const src = img.getAttribute('src') || '';
      if (!src || /^data:/i.test(src)) return;
      const local = resolveLocalFilePath(src, docPath);
      if (local) {
        try {
          const res = await bridge.readImageBase64(local);
          img.setAttribute('src', `data:${res.mime};base64,${res.base64}`);
          return;
        } catch {
          // 继续尝试从当前 WebView 拉取
        }
      }
      if (isAssetProtocolUrl(src)) {
        try {
          const r = await fetch(src);
          if (r.ok) {
            const blob = await r.blob();
            const dataUrl = await new Promise<string>((resolve, reject) => {
              const reader = new FileReader();
              reader.onerror = reader.onabort = () => reject(reader.error ?? new Error('图片读取已中止'));
              reader.onload = () => resolve(String(reader.result || ''));
              reader.readAsDataURL(blob);
            });
            if (dataUrl) {
              img.setAttribute('src', dataUrl);
              return;
            }
          }
        } catch {
          // 忽略无法内联的图片
        }
        missingLocalImages += 1;
        return;
      }
      // 未保存文档的相对路径或无法解析的本地路径同样算缺图；外链与 data 不计入
      if (isLocalImageSrc(src)) missingLocalImages += 1;
    })
  );

  const hasMath = Boolean(host.querySelector('.katex'));
  const katexCss = hasMath ? await collectInlineKatexCss() : '';
  const safeTitle = title.replace(/[<>&"]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;' }[c] || c));

  const html = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<title>${safeTitle}</title>
<style>
  @page { size: A4; margin: 18mm 18mm; }
  * { box-sizing: border-box; }
  html, body {
    margin: 0;
    padding: 0;
    background: #ffffff;
    color: #181d27;
    font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", "Segoe UI", "Microsoft YaHei", sans-serif;
    font-size: 14.5px;
    line-height: 1.82;
    -webkit-print-color-adjust: exact;
    print-color-adjust: exact;
  }
  .doc { width: 100%; overflow-wrap: anywhere; }
  code { overflow-wrap: anywhere; word-break: break-word; }
  .doc > * + * { margin-top: 0.7em; }
  h1 { font-size: 1.9em; line-height: 1.3; margin: 0 0 0.55em; border-bottom: 1.5px solid #e5e9f0; padding-bottom: 0.25em; }
  h2 { font-size: 1.42em; line-height: 1.35; margin: 1.2em 0 0.45em; }
  h3 { font-size: 1.16em; line-height: 1.4; margin: 1em 0 0.35em; }
  h4 { font-size: 1.02em; font-weight: 700; margin: 0.85em 0 0.3em; }
  h1, h2, h3, h4, h5, h6 { break-after: avoid; page-break-after: avoid; }
  p { margin: 0.55em 0; }
  a { color: #2563eb; text-decoration: none; }
  code { font-family: "JetBrains Mono", Consolas, Menlo, monospace; font-size: 0.88em; background: #f3f5fa; padding: 0.14em 0.4em; border-radius: 4px; color: #1e293b; }
  .code-block-wrap { margin: 0.9em 0; border: 1px solid #e2e8f0; border-radius: 6px; background: #f8fafc; overflow: hidden; break-inside: avoid; page-break-inside: avoid; }
  pre { margin: 0; padding: 12px 14px; font-family: "JetBrains Mono", Consolas, Menlo, monospace; font-size: 12.5px; line-height: 1.62; white-space: pre-wrap; word-break: break-word; background: #f8fafc; }
  pre code { background: transparent; padding: 0; font-size: inherit; }
  ${quoteCss}
  /* Callout：四边等宽细框 + 低饱和柔底 + 柔和圆点标签，与编辑器审美统一 */
  .callout-box { --callout-tone: #4a6485; margin: 0.9em 0; padding: 12px 16px; border: 1px solid color-mix(in srgb, var(--callout-tone) 20%, #e8ecf1); border-radius: 6px; background: color-mix(in srgb, var(--callout-tone) 5%, #f7f8fa); break-inside: avoid; }
  .callout-box[data-kind="note"] { --callout-tone: #4a6485; }
  .callout-box[data-kind="tip"] { --callout-tone: #3c7361; }
  .callout-box[data-kind="warning"] { --callout-tone: #9c6c2d; }
  .callout-box[data-kind="important"] { --callout-tone: #74568c; }
  .callout-box[data-kind="caution"] { --callout-tone: #a63446; }
  .callout-head { display: flex; align-items: center; gap: 6px; font-size: 0.8em; font-weight: 600; letter-spacing: 0.04em; color: color-mix(in srgb, var(--callout-tone) 78%, #181d27); margin-bottom: 6px; }
  .callout-head::before { content: ''; width: 6px; height: 6px; border-radius: 50%; background: var(--callout-tone); opacity: 0.85; flex-shrink: 0; }
  table { border-collapse: collapse; width: 100%; table-layout: auto; max-width: 100%; margin: 1em 0; font-size: 13.5px; break-inside: avoid; page-break-inside: avoid; }
  th, td { overflow-wrap: anywhere; word-break: break-word; border: 1px solid #d4dbe4; padding: 7px 10px; text-align: left; vertical-align: top; }
  th { background: #f3f6fb; font-weight: 600; }
  ul, ol { padding-left: 1.55em; margin: 0.5em 0; }
  li { margin: 0.22em 0; }
  li > p { margin: 0.15em 0; }
  ${taskListCss}
  hr { border: 0; border-top: 1px solid #d4dbe4; margin: 1.4em 0; }
  img { max-width: 100%; height: auto; border-radius: 6px; break-inside: avoid; }
  /* 编辑器装饰类对应的打印样式：居中区域、图片包装与徽章横排 */
  .blue-align-center { text-align: center; }
  .resizable-img-wrap { display: inline-block; max-width: 100%; }
  .raw-html-block-preview [align="center"] { text-align: center; }
  p.blue-img-row img,
  p.blue-img-row .resizable-img-wrap { display: inline-block; vertical-align: middle; margin: 0 3px 4px 0; }
  /* 徽章行只缩不放：限高 28px，保持比例，标准 20px 小徽章保持原尺寸，正文大图不受影响 */
  p.blue-img-row img { width: auto; height: auto; max-height: 28px; }
  .math-block { margin: 0.9em 0; padding: 10px 14px; background: #f8fafc; border-radius: 6px; text-align: center; break-inside: avoid; }
  ${lightHljsCss}
  ${katexCss}
  ${diagramPrintCss}
</style>
</head>
<body><div class="doc">${host.innerHTML}</div></body>
</html>`;
  return { html, missingLocalImages };
}

export async function buildPrintHtml(
  title: string,
  markdown: string,
  docPath: string | null,
  editorDom?: HTMLElement | null,
  softLineBreaks?: boolean,
): Promise<string> {
  return (await renderPrintHtmlReport(title, markdown, docPath, editorDom, softLineBreaks)).html;
}

export async function buildPrintHtmlWithReport(
  title: string,
  markdown: string,
  docPath: string | null,
  editorDom?: HTMLElement | null,
  softLineBreaks?: boolean,
): Promise<ExportHtmlReport> {
  return renderPrintHtmlReport(title, markdown, docPath, editorDom, softLineBreaks);
}
