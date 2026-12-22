import { mountMermaid, renderMermaid, type DiagramFrame, type DiagramTheme } from './mermaid';
import { findMermaidBlocks } from './mermaidDom';
import { diagramPng } from './mermaidPng';
import { paperDiagramTheme } from './mermaidTheme';

export const diagramPrintCss = `
@media print {
  figure.blue-diagram {
    display: block; margin: 3mm 0; padding: 0; overflow: visible;
    break-inside: avoid; page-break-inside: avoid;
    background: white; print-color-adjust: exact; -webkit-print-color-adjust: exact;
  }
  figure.blue-diagram > svg {
    display: block; margin: 0 auto; width: var(--diagram-print-width, auto);
    max-width: 100%; max-height: 245mm; height: auto;
    break-inside: avoid; page-break-inside: avoid;
  }
}`;

const names: Record<string, string> = {
  flowchart: '流程图', graph: '流程图', sequence: '时序图', sequenceDiagram: '时序图',
  stateDiagram: '状态图', classDiagram: '类图', er: '实体关系图', erDiagram: '实体关系图',
  gantt: '甘特图', mindmap: '思维导图', gitGraph: '分支图', pie: '饼图',
};
function diagramName(frame: DiagramFrame) {
  return names[frame.diagramType.replace(/-v2$/, '')] || '图表';
}

function abortError(): Error {
  const error = new Error('导出已取消');
  error.name = 'AbortError';
  return error;
}

export interface EmbedDiagramOptions {
  /** 图表主题；旧调用方不传时沿用白底印刷主题 */
  theme?: DiagramTheme;
}

/** 嵌入独立 HTML / 打印页图表；返回未生成（保留源码）的图表数量 */
export async function embedDiagramSvgs(
  host: HTMLElement,
  mode: 'html' | 'print',
  now: number,
  signal?: AbortSignal,
  options: EmbedDiagramOptions = {},
): Promise<number> {
  const theme = options.theme ?? paperDiagramTheme();
  let remaining = 24 * 1024 * 1024;
  let failed = 0;
  const encoder = new TextEncoder();
  for (const { pre, source } of findMermaidBlocks(host)) {
    if (signal?.aborted) break;
    if (!remaining) { failed++; continue; }
    try {
      const result = await renderMermaid(source, { theme, now, signal, priority: 'export' });
      if (signal?.aborted) break;
      if (!result.ok) { failed++; continue; }
      const { frame } = result;
      const { width, height } = frame;
      const scale = Math.min(1, 174 * 96 / 25.4 / width, 245 * 96 / 25.4 / height);
      const figure = document.createElement('figure');
      figure.className = 'blue-diagram';
      figure.style.setProperty('--diagram-print-width', `${width * scale}px`);
      mountMermaid(frame, figure);
      const svg = figure.querySelector('svg')!;
      svg.setAttribute('width', String(mode === 'print' ? width * scale : width));
      svg.setAttribute('height', String(mode === 'print' ? height * scale : height));
      svg.setAttribute('preserveAspectRatio', 'xMidYMid meet');
      if (!svg.querySelector('title')) {
        const title = document.createElementNS(svg.namespaceURI, 'title');
        title.textContent = diagramName(frame);
        svg.prepend(title);
      }
      const size = encoder.encode(svg.outerHTML).length;
      if (size > remaining) { failed++; continue; }
      pre.replaceWith(figure);
      remaining -= size;
    } catch {
      // 图没画好时保留原来的代码块，继续处理下一张。
      if (!signal?.aborted) failed++;
    }
  }
  return failed;
}

export interface ArticleDiagramEmbedOptions {
  theme: DiagramTheme;
  /** 正文可用宽度（CSS px），超出时按比例缩小，避免横向溢出 */
  maxWidth: number;
  now?: number;
  signal?: AbortSignal;
}

export interface ArticleDiagramEmbedResult {
  rendered: number;
  failed: number;
}

/** 长图导出：按皮肤主题绘制图表并按正文宽度缩放；失败的图表保留源码并计入 failed */
export async function embedArticleDiagramSvgs(
  root: ParentNode,
  options: ArticleDiagramEmbedOptions,
): Promise<ArticleDiagramEmbedResult> {
  const { theme, signal } = options;
  const maxWidth = options.maxWidth > 0 ? options.maxWidth : 720;
  const now = options.now ?? Date.now();
  let remaining = 12 * 1024 * 1024;
  let rendered = 0;
  let failed = 0;
  const encoder = new TextEncoder();
  for (const { pre, source } of findMermaidBlocks(root)) {
    if (signal?.aborted) throw abortError();
    if (!remaining) { failed++; continue; }
    let result: Awaited<ReturnType<typeof renderMermaid>> | null = null;
    try {
      result = await renderMermaid(source, { theme, now, signal, priority: 'export' });
    } catch {
      result = null;
    }
    if (signal?.aborted) throw abortError();
    if (!result || !result.ok) { failed++; continue; }
    try {
      const { frame } = result;
      const { width, height } = frame;
      if (!(width > 0) || !(height > 0) || !Number.isFinite(width) || !Number.isFinite(height)) {
        failed++;
        continue;
      }
      const scale = Math.min(1, maxWidth / width);
      const scaledWidth = Math.round(width * scale * 100) / 100;
      const scaledHeight = Math.round(height * scale * 100) / 100;
      const figure = document.createElement('figure');
      figure.className = 'blue-diagram blue-article-diagram';
      mountMermaid(frame, figure);
      const svg = figure.querySelector('svg');
      if (!svg) { failed++; continue; }
      svg.setAttribute('width', String(scaledWidth));
      svg.setAttribute('height', String(scaledHeight));
      svg.setAttribute('preserveAspectRatio', 'xMidYMid meet');
      if (!svg.querySelector('title')) {
        const title = document.createElementNS(svg.namespaceURI, 'title');
        title.textContent = diagramName(frame);
        svg.prepend(title);
      }
      const size = encoder.encode(svg.outerHTML).length;
      if (size > remaining) { failed++; continue; }
      pre.replaceWith(figure);
      remaining -= size;
      rendered++;
    } catch {
      failed++;
    }
  }
  return { rendered, failed };
}

export type WordDiagram = Pick<DiagramFrame, 'width' | 'height'> & { bytes: Uint8Array };

// 每份稿件各自计数。调用方逐张等待，避免同时分配多个高清画布。
export function createDiagramPngBatch(
  target: 'platform' | 'word',
  signal?: AbortSignal,
  theme: DiagramTheme = paperDiagramTheme(),
) {
  const now = Date.now();
  let remaining = 16 * 1024 * 1024;
  return async (source: string) => {
    if (signal?.aborted || !remaining) return;
    try {
      const result = await renderMermaid(source, { theme, now, signal, priority: 'export' });
      if (!result.ok || signal?.aborted) return;
      const { frame } = result;
      const { bytes } = await diagramPng(frame, target, signal);
      if (signal?.aborted || bytes.byteLength > remaining) return;
      remaining -= bytes.byteLength;
      return { bytes, width: frame.width, height: frame.height, name: diagramName(frame) };
    } catch {
      return;
    }
  };
}

function pngDataUrl(bytes: Uint8Array, signal?: AbortSignal) {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    const abort = () => reader.abort();
    reader.onloadend = () => signal?.removeEventListener('abort', abort);
    reader.onerror = reader.onabort = () => reject(reader.error);
    reader.onload = () => {
      const url = String(reader.result);
      if (url.startsWith('data:image/png;base64,')) resolve(url);
      else reject(new Error('图表图片读取失败'));
    };
    reader.readAsDataURL(new Blob([new Uint8Array(bytes)], { type: 'image/png' }));
    signal?.addEventListener('abort', abort, { once: true });
  });
}

export async function platformDiagramImages(
  blocks: ReturnType<typeof findMermaidBlocks>,
  signal?: AbortSignal,
  theme?: DiagramTheme,
) {
  const generate = createDiagramPngBatch('platform', signal, theme);
  const images = new Map<HTMLPreElement, HTMLImageElement>();
  for (const { pre, source } of blocks) {
    if (signal?.aborted) break;
    const image = await generate(source);
    if (!image || signal?.aborted) continue;
    try {
      const { width, height, bytes, name } = image;
      const scale = Math.min(1, 1080 / width, 2048 / height);
      const url = await pngDataUrl(bytes, signal);
      if (signal?.aborted) break;
      const img = document.createElement('img');
      img.alt = name;
      img.src = url;
      img.style.cssText = `display:block;margin:14px auto;width:100%;max-width:${width * scale}px;height:auto;background:#fff`;
      images.set(pre, img);
    } catch {
      // 读取 PNG 失败也只影响这一张。
    }
  }
  return images;
}
