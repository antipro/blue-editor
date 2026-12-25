import type { DiagramFrame } from './mermaid';

const maxBytes = 4 * 1024 * 1024;
function invalid(): never { throw new Error('图表无法转换成图片'); }

const channel = '(?:25[0-5]|2[0-4]\\d|1?\\d?\\d)';
const alpha = '(?:0(?:\\.\\d+)?|1(?:\\.0+)?|\\.\\d+)';
const colorPattern = new RegExp(
  `^(?:#[\\da-f]{3}|#[\\da-f]{6}|rgb\\(\\s*${channel}\\s*,\\s*${channel}\\s*,\\s*${channel}\\s*\\)`
  + `|rgba\\(\\s*${channel}\\s*,\\s*${channel}\\s*,\\s*${channel}\\s*,\\s*${alpha}\\s*\\))$`,
  'i',
);

/** 仅接受 #rgb / #rrggbb / rgb() / rgba() 形式的纯颜色值，其余一律视为不合法。 */
export function safeDiagramColor(value: unknown): string | undefined {
  if (typeof value !== 'string') return;
  const color = value.trim();
  return colorPattern.test(color) ? color : undefined;
}

export interface DiagramPngOptions {
  /** 画布底色，默认白色；传入不合法颜色时回退白色 */
  background?: string;
}

// 旧版 WebKit 也能在取消或超时时立即清理异步回调。
function step<T>(signal: AbortSignal, run: (done: (value: T) => void, fail: () => void) => void): Promise<T> {
  return new Promise((resolve, reject) => {
    let finished = false;
    function finish(error?: Error, value?: T) {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      if (error) reject(error);
      else resolve(value);
    }
    const abort = () => finish(new Error('已取消图片转换'));
    const timer = setTimeout(() => finish(new Error('图片转换超时')), 5000);
    if (signal?.aborted) return abort();
    signal?.addEventListener('abort', abort, { once: true });
    try { run(value => finish(undefined, value), () => finish(new Error('图表无法转换成图片'))); }
    catch { finish(new Error('图表无法转换成图片')); }
  });
}

export async function diagramPng(
  frame: DiagramFrame, target: 'platform' | 'word', signal?: AbortSignal, options?: DiagramPngOptions,
) {
  if (signal?.aborted) throw new Error('已取消图片转换');
  const root = new DOMParser().parseFromString(frame.svg, 'image/svg+xml').documentElement;
  const box = root.getAttribute('viewBox')?.trim().split(/[\s,]+/).map(Number);
  const { width: w, height: h } = frame;
  if (root.localName !== 'svg' || root.namespaceURI !== 'http://www.w3.org/2000/svg' || box?.length !== 4
    || ![...box, w, h].every(Number.isFinite) || Math.min(box[2], box[3], w, h) <= 0) invalid();
  const scale = target === 'platform' ? Math.min(1, 1080 / w, 2048 / h) : Math.min(1, 601 / w, 900 / h);
  const x = w * scale, y = h * scale;
  const ratio = Math.min(2, 4096 / x, 4096 / y, Math.sqrt(8000000 / (x * y)));
  const width = Math.floor(x * ratio), height = Math.floor(y * ratio);
  if (width < 1 || height < 1) invalid();
  root.setAttribute('width', String(width));
  root.setAttribute('height', String(height));
  root.removeAttribute('style');
  const svg = new XMLSerializer().serializeToString(root);
  const image = new Image();
  const canvas = document.createElement('canvas');
  let url: string;
  try {
    await step<void>(signal, (done, fail) => {
      image.onload = () => image.naturalWidth && image.naturalHeight ? done() : fail();
      function fallback() {
        image.onerror = fail;
        try { image.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg); }
        catch { fail(); }
      }
      image.onerror = fallback;
      try {
        url = URL.createObjectURL(new Blob([svg], { type: 'image/svg+xml;charset=utf-8' }));
        image.src = url;
      } catch { fallback(); }
    });
    if (signal?.aborted) throw new Error('已取消图片转换');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (!ctx) invalid();
    ctx.fillStyle = safeDiagramColor(options?.background) ?? '#FFFFFF';
    ctx.fillRect(0, 0, width, height);
    ctx.drawImage(image, 0, 0, width, height);
    const buffer = await step<ArrayBuffer>(signal, (done, fail) => {
      canvas.toBlob(blob => {
        if (!blob || blob.size > maxBytes || signal?.aborted) return fail();
        blob.arrayBuffer().then(done, fail);
      }, 'image/png');
    });
    const bytes = new Uint8Array(buffer);
    const header = new DataView(buffer);
    if (bytes.length < 24 || bytes.length > maxBytes || header.getUint32(0) !== 0x89504e47
      || header.getUint32(4) !== 0x0d0a1a0a || header.getUint32(8) !== 13 || header.getUint32(12) !== 0x49484452
      || header.getUint32(16) !== width || header.getUint32(20) !== height) invalid();
    return { bytes, width, height };
  } finally {
    image.onload = image.onerror = null;
    image.removeAttribute('src');
    if (url) URL.revokeObjectURL(url);
    canvas.width = canvas.height = 0;
  }
}
