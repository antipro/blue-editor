// 导出共用的底层图片能力：Base64 解码、字节魔数识别、像素与画布限制、取消控制、并发池与当次本地副本解析器

import { isAllowedImage } from './htmlSanitizer';
import { resolveLocalPath } from '../ui/paths';
import { bridge } from './bridge';
import type { LocalAssetResolver, LocalAssetSnapshot } from '../ui/imageUpload';

export const EXPORT_IMAGE_LIMITS = {
  /** 单张图片像素上限（头部嗅探与解码后的自然尺寸都受限） */
  maxImagePixels: 16_000_000,
  /** 同时加载的图片数量上限 */
  networkConcurrency: 3,
  /** 单张图片加载超时（毫秒） */
  perImageTimeoutMs: 5_000,
  /** 整个资源准备阶段超时（毫秒） */
  assetsTimeoutMs: 15_000,
  /** 转 PNG 时的正文宽度基准（按 2 倍输出） */
  rasterContentWidth: 1080,
  /** 输出图片单边像素上限 */
  maxOutputSide: 4096,
} as const;

export function abortError(): Error {
  const error = new Error('导出已取消');
  error.name = 'AbortError';
  return error;
}

export function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError';
}

export function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw abortError();
}

export function withSignal<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(abortError());
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(abortError());
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => { signal.removeEventListener('abort', onAbort); resolve(value); },
      (error) => { signal.removeEventListener('abort', onAbort); reject(error); },
    );
  });
}

export function runPool<T, R>(
  items: T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const size = Math.max(1, Math.min(limit, items.length));
  return Promise.all(Array.from({ length: size }, async () => {
    while (true) {
      const index = next;
      next += 1;
      if (index >= items.length) return;
      results[index] = await worker(items[index], index);
    }
  })).then(() => results);
}

/** 单次导出生成阶段创建一次本地副本解析器，并在 finally 中只释放一次；兼容只有 resolve 的旧测试桩 */
export async function withExportResolver<T>(
  snapshot: LocalAssetSnapshot | null | undefined,
  run: (resolver: LocalAssetResolver | null) => Promise<T> | T,
): Promise<T> {
  let resolver: LocalAssetResolver | null = null;
  if (snapshot) {
    resolver = snapshot.createResolver
      ? snapshot.createResolver()
      : { resolve: (url: string) => snapshot.resolve(url), dispose: () => {} };
  }
  try {
    return await run(resolver);
  } finally {
    resolver?.dispose();
  }
}

/** 严格解码 Base64 为字节，非法输入返回 null（忽略首尾空白） */
export function decodeValidatedBase64(base64: string): Uint8Array | null {
  if (typeof base64 !== 'string') return null;
  const clean = base64.replace(/\s+/g, '');
  if (!clean || !/^[a-z0-9+/]+={0,2}$/i.test(clean)) return null;
  if (clean.length % 4 === 1) return null;
  try {
    const binary = atob(clean);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
  } catch {
    return null;
  }
}

/** Base64 解码为 ArrayBuffer 视图，非法输入直接抛错（Word 沿用原有失败路径） */
export function decodeBase64Bytes(base64: string): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
}

export type ExportImageFormat = 'png' | 'jpeg' | 'gif' | 'webp' | 'bmp';

export const IMAGE_FORMAT_MIME: Record<ExportImageFormat, string> = {
  png: 'image/png',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  bmp: 'image/bmp',
};

export const IMAGE_FORMAT_EXTENSION: Record<ExportImageFormat, string> = {
  png: 'png',
  jpeg: 'jpg',
  gif: 'gif',
  webp: 'webp',
  bmp: 'bmp',
};

/** 按字节魔数识别图片格式；PNG 同时核对 IHDR 块，不信任扩展名或声明 MIME */
export function sniffImageFormat(bytes: Uint8Array): ExportImageFormat | null {
  const len = bytes.length;
  if (!len) return null;
  // PNG：8 字节签名 + IHDR 块
  if (len >= 24 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47
    && bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a) {
    let ihdr = true;
    for (let i = 0; i < 4; i++) {
      if (bytes[12 + i] !== [0x49, 0x48, 0x44, 0x52][i]) { ihdr = false; break; }
    }
    return ihdr ? 'png' : null;
  }
  // JPEG：SOI + 标记前缀
  if (len >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'jpeg';
  // GIF：GIF87a / GIF89a
  if (len >= 10 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46
    && bytes[3] === 0x38 && (bytes[4] === 0x37 || bytes[4] === 0x39) && bytes[5] === 0x61) return 'gif';
  // WebP：RIFF....WEBP
  if (len >= 12 && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46
    && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) return 'webp';
  // BMP：BM 文件头
  if (len >= 26 && bytes[0] === 0x42 && bytes[1] === 0x4d) return 'bmp';
  return null;
}

export function isWebpBytes(data: Uint8Array): boolean {
  if (data.byteLength < 12) return false;
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  return view.getUint32(0) === 0x52494646 && view.getUint32(8) === 0x57454250;
}

/** 从常见图片文件头读取像素总数；识别不了返回 null */
export function sniffPixelCount(bytes: Uint8Array): number | null {
  const len = bytes.length;
  if (len >= 24 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    return view.getUint32(16) * view.getUint32(20);
  }
  if (len >= 10 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46) {
    const width = bytes[6] | (bytes[7] << 8);
    const height = bytes[8] | (bytes[9] << 8);
    return width * height;
  }
  if (len >= 26 && bytes[0] === 0x42 && bytes[1] === 0x4d) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const width = view.getInt32(18, true);
    const height = view.getInt32(22, true);
    if (width > 0 && height > 0) return width * height;
  }
  if (len >= 26 && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const chunk = String.fromCharCode(bytes[12], bytes[13], bytes[14], bytes[15]);
    if (chunk === 'VP8X' && len >= 30) {
      const width = 1 + (bytes[24] | (bytes[25] << 8) | (bytes[26] << 16));
      const height = 1 + (bytes[27] | (bytes[28] << 8) | (bytes[29] << 16));
      return width * height;
    }
    if (chunk === 'VP8 ' && len >= 30) {
      const width = view.getUint16(26, true) & 0x3fff;
      const height = view.getUint16(28, true) & 0x3fff;
      return width * height;
    }
    if (chunk === 'VP8L' && len >= 25) {
      const bits = view.getUint32(21, true);
      return (1 + (bits & 0x3fff)) * (1 + ((bits >> 14) & 0x3fff));
    }
  }
  if (len >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8) {
    let i = 2;
    while (i + 9 < len) {
      if (bytes[i] !== 0xff) { i++; continue; }
      const marker = bytes[i + 1];
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { i += 2; continue; }
      if (marker === 0xd9 || marker === 0xda) break;
      const segLen = (bytes[i + 2] << 8) | bytes[i + 3];
      if (segLen < 2) break;
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        const height = (bytes[i + 5] << 8) | bytes[i + 6];
        const width = (bytes[i + 7] << 8) | bytes[i + 8];
        return width * height;
      }
      i += 2 + segLen;
    }
  }
  return null;
}

/** 头部像素检查：已知尺寸必须有限、为正且不超过上限 */
export function withinPixelLimit(pixels: number | null, maxPixels = EXPORT_IMAGE_LIMITS.maxImagePixels): boolean {
  if (pixels === null) return true;
  return Number.isFinite(pixels) && pixels > 0 && pixels <= maxPixels;
}

export function clampTargetSize(
  width: number,
  height: number,
  contentWidth: number,
  allowLargeSource: boolean,
  limitSide = true,
): { width: number; height: number } | null {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return null;
  if (!allowLargeSource && width * height > EXPORT_IMAGE_LIMITS.maxImagePixels) return null;
  // 按正文宽度的 2 倍准备像素，不放大小图
  const targetWidth = Math.max(1, Math.round(Math.max(1, contentWidth) * 2));
  const scale = Math.min(1, targetWidth / width);
  let outWidth = Math.max(1, Math.round(width * scale));
  let outHeight = Math.max(1, Math.round(height * scale));
  if (limitSide && (outWidth > EXPORT_IMAGE_LIMITS.maxOutputSide || outHeight > EXPORT_IMAGE_LIMITS.maxOutputSide)) {
    const side = Math.min(
      EXPORT_IMAGE_LIMITS.maxOutputSide / outWidth,
      EXPORT_IMAGE_LIMITS.maxOutputSide / outHeight,
    );
    outWidth = Math.max(1, Math.floor(outWidth * side));
    outHeight = Math.max(1, Math.floor(outHeight * side));
  }
  if (outWidth * outHeight > EXPORT_IMAGE_LIMITS.maxImagePixels) {
    const factor = Math.sqrt(EXPORT_IMAGE_LIMITS.maxImagePixels / (outWidth * outHeight));
    outWidth = Math.max(1, Math.floor(outWidth * factor));
    outHeight = Math.max(1, Math.floor(outHeight * factor));
  }
  return { width: outWidth, height: outHeight };
}

function hasForbiddenSvgMarkup(text: string): boolean {
  if (/<!(?:DOCTYPE|ENTITY|ELEMENT|ATTLIST|NOTATION)\b/i.test(text)) return true;
  if (/<\?xml-stylesheet\b/i.test(text)) return true;
  if (/<\/?(?:script|foreignobject|iframe|object|embed|handler|listener)\b/i.test(text)) return true;
  if (/@import\b/i.test(text)) return true;
  if (/javascript\s*:/i.test(text)) return true;
  for (const match of text.matchAll(/url\s*\(\s*(?:"([^"]*)"|'([^']*)'|([^)]*?))\s*\)/gi)) {
    const value = (match[1] ?? match[2] ?? match[3] ?? '').trim();
    if (!value.startsWith('#')) return true;
  }
  return false;
}

function isSafeSvgElement(el: Element): boolean {
  const name = el.localName.toLowerCase();
  if (name === 'script' || name === 'foreignobject' || name === 'iframe' || name === 'object' || name === 'embed') return false;
  for (const attr of [...el.attributes]) {
    const attrName = attr.name.toLowerCase();
    const localName = (attr.localName || attrName).toLowerCase();
    if (attrName.startsWith('on') || localName.startsWith('on')) return false;
    if (attrName === 'href' || attrName === 'xlink:href' || attrName === 'src'
      || localName === 'href' || localName === 'src') {
      if (!attr.value.trim().startsWith('#')) return false;
    }
    if (attrName === 'style') {
      if (hasForbiddenSvgMarkup(attr.value)) return false;
      for (const match of attr.value.matchAll(/url\s*\(\s*(?:"([^"]*)"|'([^']*)'|([^)]*?))\s*\)/gi)) {
        const value = (match[1] ?? match[2] ?? match[3] ?? '').trim();
        if (!value.startsWith('#')) return false;
      }
    }
  }
  for (const match of (el.textContent ?? '').matchAll(/url\s*\(\s*(?:"([^"]*)"|'([^']*)'|([^)]*?))\s*\)/gi)) {
    if (name === 'style') {
      const value = (match[1] ?? match[2] ?? match[3] ?? '').trim();
      if (!value.startsWith('#')) return false;
    }
  }
  for (const child of [...el.children]) {
    if (!isSafeSvgElement(child)) return false;
  }
  return true;
}

/** 校验本机 SVG 字节：拒绝 DTD、实体、脚本、事件、foreignObject 与外部资源引用 */
export function isSafeSvgBytes(bytes: Uint8Array): boolean {
  if (!bytes.length) return false;
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return false;
  }
  if (!text.trim() || hasForbiddenSvgMarkup(text)) return false;
  if (typeof DOMParser === 'undefined') return false;
  let doc: Document;
  try {
    doc = new DOMParser().parseFromString(text, 'image/svg+xml');
  } catch {
    return false;
  }
  if (doc.getElementsByTagName('parsererror').length) return false;
  const root = doc.documentElement;
  if (!root || root.localName !== 'svg' || root.namespaceURI !== 'http://www.w3.org/2000/svg') return false;
  return isSafeSvgElement(root);
}

export function base64ToBytes(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

export type ExportImageSourceRef =
  | { kind: 'data'; src: string }
  | { kind: 'local'; path: string; src: string }
  | { kind: 'remote'; url: string; src: string }
  | { kind: 'invalid'; src: string };

function decodeAssetPath(raw: string): string {
  try {
    const url = new URL(raw);
    let pathname = url.pathname || '';
    try { pathname = decodeURIComponent(pathname); } catch { /* 保留原路径 */ }
    if (/^\/[a-z]:[\\/]/i.test(pathname)) pathname = pathname.slice(1);
    return pathname;
  } catch {
    return '';
  }
}

function isAssetUrl(src: string): boolean {
  if (/^asset:\/\//i.test(src)) {
    try {
      const url = new URL(src);
      return url.hostname === 'localhost' || url.hostname === '';
    } catch {
      return false;
    }
  }
  return /^https?:\/\/asset\.localhost(?::\d+)?(?:[/?#]|$)/i.test(src);
}

function isDevicePath(path: string): boolean {
  return /^[\\/]{2}[?.][\\/]/.test(path);
}

function isSafeResolvedLocalPath(path: string): boolean {
  return !!path && !/[\x00-\x1f\x7f-\x9f]/.test(path) && !/^[\\/]{2}/.test(path) && !isDevicePath(path);
}

/** 把图片地址分为 data、本地、外链与无效四类；不发起任何读取 */
export function classifyImageSource(docPath: string | null, src: string): ExportImageSourceRef {
  if (!src || /[\x00-\x1f\x7f-\x9f]/.test(src)) return { kind: 'invalid', src };
  if (/^file:\/\//i.test(src)) {
    const local = resolveLocalPath(docPath, src);
    if (!isSafeResolvedLocalPath(local)) return { kind: 'invalid', src };
    return { kind: 'local', path: local, src };
  }
  if (!isAllowedImage(src)) return { kind: 'invalid', src };
  if (/^data:/i.test(src)) return { kind: 'data', src };
  if (isAssetUrl(src)) {
    const local = decodeAssetPath(src);
    const resolved = local ? resolveLocalPath(docPath, local) : '';
    return isSafeResolvedLocalPath(resolved)
      ? { kind: 'local', path: resolved, src }
      : { kind: 'invalid', src };
  }
  if (/^https?:\/\//i.test(src)) return { kind: 'remote', url: src, src };
  const local = resolveLocalPath(docPath, src);
  return isSafeResolvedLocalPath(local)
    ? { kind: 'local', path: local, src }
    : { kind: 'invalid', src };
}

export async function readLocalImageBase64(localPath: string): Promise<{ mime?: string; base64?: string } | null> {
  return bridge.readImageBase64(localPath);
}

export interface LoadedImage {
  img: HTMLImageElement;
  width: number;
  height: number;
}

export function loadImageElement(
  src: string,
  options: { crossOrigin: boolean; timeoutMs: number; signal?: AbortSignal },
): Promise<LoadedImage> {
  return new Promise((resolve, reject) => {
    const { crossOrigin, timeoutMs, signal } = options;
    if (signal?.aborted) { reject(abortError()); return; }
    if (timeoutMs <= 0) { reject(new Error('图片加载超时')); return; }
    const img = new Image();
    if (crossOrigin) img.crossOrigin = 'anonymous';
    img.referrerPolicy = 'no-referrer';
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const clearSrc = () => {
      try {
        if (typeof (img as unknown as { removeAttribute?: (name: string) => void }).removeAttribute === 'function') {
          (img as unknown as { removeAttribute: (name: string) => void }).removeAttribute('src');
        }
      } catch { /* 忽略清理失败 */ }
    };
    const cleanup = (failed: boolean) => {
      if (timer !== undefined) clearTimeout(timer);
      img.onload = null;
      img.onerror = null;
      signal?.removeEventListener('abort', onAbort);
      if (failed) clearSrc();
    };
    const finish = (error: Error | null, value?: LoadedImage) => {
      if (settled) return;
      settled = true;
      cleanup(!!error);
      if (error) reject(error);
      else resolve(value!);
    };
    const onAbort = () => finish(abortError());
    timer = setTimeout(() => finish(new Error('图片加载超时')), Math.max(1, timeoutMs));
    signal?.addEventListener('abort', onAbort, { once: true });
    img.onload = () => {
      const width = Number(img.naturalWidth) || 0;
      const height = Number(img.naturalHeight) || 0;
      if (width <= 0 || height <= 0) { finish(new Error('图片尺寸无效')); return; }
      const done = () => finish(null, { img, width, height });
      if (typeof img.decode === 'function') {
        try {
          const pending = img.decode();
          if (pending && typeof pending.then === 'function') {
            pending.then(done, () => finish(new Error('图片解码失败')));
            return;
          }
        } catch {
          // 解码接口异常时按已加载尺寸继续
        }
      }
      done();
    };
    img.onerror = () => finish(new Error('图片加载失败'));
    try {
      img.src = src;
    } catch {
      finish(new Error('图片地址无效'));
      return;
    }
    // 兼容只实现 decode() 的图片桩与浏览器：解码完成且已有尺寸时直接结束，失败则等待 onload / onerror / 超时
    if (typeof img.decode === 'function') {
      try {
        const pending = img.decode();
        if (pending && typeof pending.then === 'function') {
          pending.then(() => {
            const width = Number(img.naturalWidth) || 0;
            const height = Number(img.naturalHeight) || 0;
            if (width > 0 && height > 0) finish(null, { img, width, height });
          }, () => { /* 等待其他回调或超时 */ });
        }
      } catch { /* 忽略 */ }
    }
  });
}

export function rasterizeToPngDataUrl(
  source: CanvasImageSource,
  naturalWidth: number,
  naturalHeight: number,
  contentWidth: number,
  allowLargeSource: boolean,
): string {
  const size = clampTargetSize(naturalWidth, naturalHeight, contentWidth, allowLargeSource, false);
  if (!size) throw new Error('图片像素超出上限');
  const canvas = document.createElement('canvas');
  canvas.width = size.width;
  canvas.height = size.height;
  try {
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('画布不可用');
    ctx.drawImage(source, 0, 0, size.width, size.height);
    const dataUrl = canvas.toDataURL('image/png');
    if (typeof dataUrl !== 'string' || !/^data:image\/png;base64,[a-z0-9+/]+={0,2}$/i.test(dataUrl)) {
      throw new Error('图片编码失败');
    }
    return dataUrl;
  } finally {
    canvas.width = 0;
    canvas.height = 0;
  }
}

function isValidPngHeader(bytes: Uint8Array): boolean {
  return bytes.length >= 24 && sniffImageFormat(bytes) === 'png';
}

function canvasToPngBytes(canvas: HTMLCanvasElement, signal?: AbortSignal): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(abortError()); return; }
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const cleanup = () => {
      if (timer !== undefined) clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    };
    const finish = (error: Error | null, value?: Uint8Array) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (error) reject(error);
      else resolve(value!);
    };
    const onAbort = () => finish(abortError());
    timer = setTimeout(() => finish(new Error('图片编码超时')), 5_000);
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      canvas.toBlob((blob) => {
        if (!blob) { finish(new Error('图片编码失败')); return; }
        if (signal?.aborted) { finish(abortError()); return; }
        blob.arrayBuffer().then((buffer) => {
          const bytes = new Uint8Array(buffer);
          if (!isValidPngHeader(bytes)) { finish(new Error('图片编码失败')); return; }
          finish(null, bytes);
        }, () => finish(new Error('图片编码失败')));
      }, 'image/png');
    } catch {
      finish(new Error('图片编码失败'));
    }
  });
}

let canvasQueue: Promise<void> = Promise.resolve();

/** 画布转换逐张排队执行，网络获取可以并发，但同一时刻只保留一张转换中的画布 */
export async function withCanvasQueue<T>(run: () => Promise<T>): Promise<T> {
  const previous = canvasQueue;
  let release!: () => void;
  canvasQueue = new Promise<void>((resolve) => { release = resolve; });
  await previous;
  try {
    return await run();
  } finally {
    release();
  }
}

export function rasterizeToPngBytes(
  source: CanvasImageSource,
  naturalWidth: number,
  naturalHeight: number,
  contentWidth: number,
  allowLargeSource: boolean,
  signal?: AbortSignal,
): Promise<{ bytes: Uint8Array; width: number; height: number }> {
  if (signal?.aborted) return Promise.reject(abortError());
  return withCanvasQueue(async () => {
    if (signal?.aborted) throw abortError();
    const size = clampTargetSize(naturalWidth, naturalHeight, contentWidth, allowLargeSource);
    if (!size) throw new Error('图片像素超出上限');
    const canvas = document.createElement('canvas');
    canvas.width = size.width;
    canvas.height = size.height;
    try {
      const ctx = canvas.getContext('2d');
      if (!ctx) throw new Error('画布不可用');
      ctx.drawImage(source, 0, 0, size.width, size.height);
      const bytes = await canvasToPngBytes(canvas, signal);
      return { bytes, width: size.width, height: size.height };
    } finally {
      canvas.width = 0;
      canvas.height = 0;
    }
  });
}

export interface ImageDataUrlOutcome {
  ok: boolean;
  dataUrl?: string;
  reason?: 'failed' | 'too-large' | 'timeout';
}

export interface ImageBytesOutcome {
  ok: boolean;
  bytes?: Uint8Array;
  reason?: 'failed' | 'too-large' | 'timeout';
}

function blobUrlForBytes(bytes: Uint8Array, mime: string): string {
  return URL.createObjectURL(new Blob([bytes as unknown as BlobPart], { type: mime }));
}

function revokeBlobUrl(url: string): void {
  if (!url) return;
  try { URL.revokeObjectURL(url); } catch { /* 忽略释放失败 */ }
}

// 只记录每个词条展开后的长度，逐帧核对像素总数，不分配像素缓冲区。
function completeGif(bytes: Uint8Array, view: DataView): boolean {
  if (bytes.length < 14) return false;
  const u16 = (i: number) => view.getUint16(i, true);
  const width = u16(6), height = u16(8);
  if (!withinPixelLimit(width * height)) return false;
  const palette = (flags: number) => flags & 128 ? 3 << ((flags & 7) + 1) : 0;
  const lengths = new Uint16Array(4096);
  let i = 13 + palette(bytes[10]), frames = 0;
  while (i < bytes.length) {
    const tag = bytes[i++];
    if (tag === 0x3b) return frames > 0 && i === bytes.length;
    if (tag === 0x21) {
      i++; // 扩展标签
      while (bytes[i]) i += 1 + bytes[i];
      i++;
      continue;
    }
    if (tag !== 0x2c || i + 9 >= bytes.length) return false;
    const w = u16(i + 4), h = u16(i + 6);
    if (!w || !h || u16(i) + w > width || u16(i + 2) + h > height) return false;
    i += 9 + palette(bytes[i + 8]);
    const min = bytes[i++];
    if (!(min >= 2 && min <= 8)) return false;
    const clear = 1 << min;
    let size = min + 1, next = clear + 2, previous = 0, pixels = 0;
    let bits = 0, buffer = 0, ended = false;
    while (bytes[i]) {
      const end = i + 1 + bytes[i];
      if (ended || end >= bytes.length) return false;
      for (i++; i < end; i++) {
        buffer |= bytes[i] << bits;
        bits += 8;
        while (bits >= size) {
          const code = buffer & ((1 << size) - 1);
          buffer >>>= size;
          bits -= size;
          if (code === clear) {
            size = min + 1;
            next = clear + 2;
            previous = 0;
          } else if (code === clear + 1) {
            if (i + 1 !== end || pixels !== w * h) return false;
            ended = true;
            break;
          } else {
            if (code > next || (code === next && !previous)) return false;
            const length = code < clear ? 1 : code === next ? previous + 1 : lengths[code];
            pixels += length;
            if (pixels > w * h) return false;
            if (previous && next < 4096) {
              lengths[next++] = previous + 1;
              if (next === 1 << size && size < 12) size++;
            }
            previous = length;
          }
        }
      }
    }
    if (!ended || bytes[i++] !== 0) return false;
    frames++;
  }
  return false;
}

interface JpegTable {
  limit: number[];
  offset: number[];
}

// 渐进扫描只保留 AC 非零位置，不还原系数值或像素。
function completeJpeg(bytes: Uint8Array, view: DataView): boolean {
  const tables = new Map<number, JpegTable>();
  const quant = new Set<number>();
  const components = new Map<number, { h: number; v: number; q: number; bands: Int8Array; nonzero?: Uint8Array }>();
  let width = 0, height = 0, maxH = 0, maxV = 0, precision = 0, interval = 0;
  let progressive = false, i = 2;
  if (bytes[0] !== 255 || bytes[1] !== 216) return false;
  while (i < bytes.length) {
    if (bytes[i++] !== 255) return false;
    while (bytes[i] === 255) i++;
    const marker = bytes[i++];
    if (marker === 0xd9) return i === bytes.length && components.size > 0
      && [...components.values()].every(c => c.bands[0] >= 0);
    if (i + 2 > bytes.length) return false;
    const end = i + view.getUint16(i);
    i += 2;
    if (end < i || end > bytes.length) return false;
    if (marker === 0xfe || (marker >= 0xe0 && marker <= 0xef)) {
      i = end;
      continue;
    }
    if (i === end) return false;
    if (marker === 0xdb) {
      while (i < end) {
        const spec = bytes[i++], step = 1 + (spec >> 4);
        if (step > 2 || (spec & 15) > 3 || i + 64 * step > end) return false;
        for (let k = 0; k < 64; k++, i += step) {
          if (!(step === 1 ? bytes[i] : view.getUint16(i))) return false;
        }
        quant.add(spec & 15);
      }
    } else if (marker === 0xc4) {
      while (i < end) {
        const id = bytes[i++];
        if ((id & ~0x13) || i + 16 > end) return false;
        const table: JpegTable = { limit: [], offset: [] };
        let code = 0, count = 0;
        for (let n = 1; n <= 16; n++) {
          const size = bytes[i++];
          table.offset.push(i + 16 - n + count - code);
          code += size;
          count += size;
          // 全 1 码留给扫描段末尾的填充位。
          if (code >= 1 << n || count > 256) return false;
          table.limit.push(code);
          code *= 2;
        }
        if (!count || i + count > end) return false;
        tables.set(id, table);
        i += count;
      }
    } else if (marker === 0xdd) {
      if (i + 2 !== end) return false;
      interval = view.getUint16(i);
      i = end;
    } else if (marker >= 0xc0 && marker <= 0xc2) {
      if (components.size || i + 6 > end) return false;
      progressive = marker === 0xc2;
      precision = bytes[i++];
      if (precision !== 8 && (precision !== 12 || marker === 0xc0)) return false;
      height = view.getUint16(i);
      width = view.getUint16(i + 2);
      i += 4;
      const count = bytes[i++];
      if (!count || !width || !height || !withinPixelLimit(width * height) || i + count * 3 !== end) return false;
      while (i < end) {
        const id = bytes[i++], sampling = bytes[i++], q = bytes[i++];
        const h = sampling >> 4, v = sampling & 15;
        if (!h || !v || h > 4 || v > 4 || q > 3 || components.has(id)) return false;
        maxH = Math.max(h, maxH);
        maxV = Math.max(v, maxV);
        components.set(id, { h, v, q, bands: new Int8Array(64).fill(-1) });
      }
    } else if (marker === 0xda) {
      const count = bytes[i++];
      if (!count || count > 4 || i + 2 * count + 3 !== end) return false;
      const first = bytes[end - 3], last = bytes[end - 2];
      const high = bytes[end - 1] >> 4, low = bytes[end - 1] & 15;
      if (progressive ? (first > last || last > 63 || (first ? count !== 1 : last !== 0)
        || low > 13 || (high && high !== low + 1)) : (first || last !== 63 || high || low)) return false;
      // 渐进 AC 扫描只有一个分量，每个 MCU 对应一个 8×8 块。
      const component = first ? components.get(bytes[i]) : undefined;
      let nonzero = component?.nonzero;
      const blocks: { dc?: JpegTable; ac?: JpegTable }[] = [];
      let cols = Math.ceil(width / (8 * maxH)), rows = Math.ceil(height / (8 * maxV));
      for (let n = 0; n < count; n++) {
        const c = components.get(bytes[i++]), sel = bytes[i++];
        if (!c || !quant.has(c.q) || (sel & ~0x33) || (first && c.bands[0] < 0)) return false;
        const dc = tables.get(sel >> 4), ac = tables.get(16 + (sel & 15));
        if ((!first && !high && !dc) || (last && !ac) || (first && (sel >> 4)) || (!last && (sel & 15))) return false;
        for (let k = first; k <= last; k++) {
          if (c.bands[k] !== (high || -1)) return false;
          c.bands[k] = low;
        }
        if (count === 1) {
          cols = Math.ceil(width * c.h / (8 * maxH));
          rows = Math.ceil(height * c.v / (8 * maxV));
        }
        for (let k = count === 1 ? 1 : c.h * c.v; k > 0; k--) blocks.push({ dc, ac });
      }
      i = end;
      const total = cols * rows;
      let bits = 0, buffer = 0, run = 0, restart = 0;
      const read = (n: number) => {
        while (bits < n) {
          if (i >= bytes.length || (bytes[i] === 255 && bytes[i + 1] !== 0)) return -1;
          const b = bytes[i++];
          if (b === 255) i++;
          buffer = (buffer << 8) | b;
          bits += 8;
        }
        bits -= n;
        return (buffer >>> bits) & ((1 << n) - 1);
      };
      const symbol = (table: JpegTable) => {
        let code = 0;
        for (let j = 0; j < 16; j++) {
          const bit = read(1);
          if (bit < 0) break;
          code = code * 2 + bit;
          if (code < table.limit[j]) return bytes[table.offset[j] + code];
        }
        return -1;
      };
      for (let m = 0; m < total;) {
        const stop = Math.min(total, m + (interval || total));
        for (; m < stop; m++) {
          for (const block of blocks) {
            if (!first) {
              const size = high ? 1 : symbol(block.dc!);
              if (size < 0 || size > precision + 3 || read(size) < 0) return false;
            }
            if (first && high) {
              // T.81 G.1.2.3：游程只数零系数，途经的非零系数各消耗一位。
              let k = first;
              while (!run && k <= last) {
                const value = symbol(block.ac!);
                const zeros = value >> 4, size = value & 15;
                if (value < 0 || size > 1) return false;
                if (!size && zeros < 15) {
                  const extra = read(zeros);
                  if (extra < 0) return false;
                  run = (1 << zeros) + extra;
                  break;
                }
                if (size && read(1) < 0) return false; // 新系数的符号位在校正位之前。
                let remaining = zeros + 1; // 新系数的位置，或 ZRL 的第 16 个零。
                for (; remaining; k++) {
                  if (k > last) return false;
                  const index = m * 8 + (k >> 3), mask = 1 << (k & 7);
                  if (nonzero && (nonzero[index] & mask)) {
                    if (read(1) < 0) return false;
                  } else if (--remaining === 0 && size) {
                    nonzero ??= new Uint8Array(total * 8);
                    nonzero[index] |= mask;
                  }
                }
              }
              if (run) {
                for (; nonzero && k <= last; k++) {
                  if ((nonzero[m * 8 + (k >> 3)] & (1 << (k & 7))) && read(1) < 0) return false;
                }
                run--;
              }
              continue;
            }
            if (run) { run--; continue; }
            for (let k = first || 1; k <= last;) {
              const value = symbol(block.ac!);
              const zeros = value >> 4, size = value & 15;
              if (value < 0 || size > precision + 2) return false;
              if (size) {
                k += zeros;
                if (k > last || read(size) < 0) return false;
                if (first && low) {
                  nonzero ??= new Uint8Array(total * 8);
                  nonzero[m * 8 + (k >> 3)] |= 1 << (k & 7);
                }
                k++;
              } else if (zeros === 15) k += 16;
              else {
                if (zeros && !progressive) return false;
                const extra = read(zeros);
                if (extra < 0) return false;
                run = (1 << zeros) + extra - 1;
                break;
              }
              if (k > last + 1) return false;
            }
          }
        }
        if (run || ((buffer + 1) & ((1 << bits) - 1)) || bytes[i] !== 255) return false;
        bits = 0;
        if (m < total) {
          while (bytes[i] === 255) i++;
          if (bytes[i++] !== 0xd0 + (restart++ & 7)) return false;
        }
      }
      if (component) component.nonzero = nonzero;
    } else return false;
  }
  return false;
}

// 原样入书的图片还要检查结束标记，部分浏览器会容忍截断的图像流。
function completeImage(bytes: Uint8Array, format: 'png' | 'gif' | 'jpeg'): boolean {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
  let hasData = false;
  if (format === 'png') {
    if (view.getUint32(8) !== 13) return false;
    for (let i = 8; i + 12 <= bytes.length;) {
      const size = view.getUint32(i);
      const tag = view.getUint32(i + 4);
      i += size + 12;
      if (i > bytes.length) return false;
      if (tag === 0x49444154 && size) hasData = true; // IDAT
      if (tag === 0x49454e44) return hasData && size === 0 && i === bytes.length; // IEND
    }
  } else if (format === 'gif') return completeGif(bytes, view);
  else return completeJpeg(bytes, view);
  return false;
}

/** 只限制本次等待，桥接和原生解码即使迟到也不会再改变导出结果。 */
export async function withImageTimeout<T>(pending: Promise<T>, signal?: AbortSignal): Promise<T> {
  const timer = new AbortController();
  const timeout = setTimeout(() => timer.abort(), EXPORT_IMAGE_LIMITS.perImageTimeoutMs);
  const cancel = () => timer.abort();
  if (signal?.aborted) timer.abort();
  else signal?.addEventListener('abort', cancel, { once: true });
  try {
    return await withSignal(pending, timer.signal);
  } finally {
    clearTimeout(timeout);
    signal?.removeEventListener('abort', cancel);
  }
}

export async function validateBookBitmap(bytes: Uint8Array, format: 'png' | 'gif' | 'jpeg', signal?: AbortSignal): Promise<boolean> {
  throwIfAborted(signal);
  if (!completeImage(bytes, format)) return false;
  const validSize = ({ width, height }: { width: number; height: number }) =>
    width > 0 && height > 0 && withinPixelLimit(width * height);
  if (typeof createImageBitmap === 'function') {
    const blob = new Blob([bytes as BlobPart], { type: IMAGE_FORMAT_MIME[format] });
    return withImageTimeout(createImageBitmap(blob).then(bitmap => {
      try { return validSize(bitmap); } finally { bitmap.close(); }
    }), signal);
  }
  // 无原生解码器的 DOM 测试环境只能检查字节结构和文件头尺寸。
  if (typeof HTMLImageElement === 'undefined' || typeof HTMLImageElement.prototype.decode !== 'function') return true;
  const url = blobUrlForBytes(bytes, IMAGE_FORMAT_MIME[format]);
  try {
    return validSize(await loadImageElement(url, { crossOrigin: false, timeoutMs: EXPORT_IMAGE_LIMITS.perImageTimeoutMs, signal }));
  } finally {
    revokeBlobUrl(url);
  }
}

export async function rasterizeSvgBytes(
  bytes: Uint8Array,
  contentWidth: number,
  timeoutMs: number,
  signal?: AbortSignal,
  options: { validate?: boolean; allowLargeSource?: boolean } = {},
): Promise<ImageDataUrlOutcome> {
  const validate = options.validate !== false;
  const allowLargeSource = options.allowLargeSource ?? !validate;
  if (typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') {
    return { ok: false, reason: 'failed' };
  }
  if (validate && !isSafeSvgBytes(bytes)) return { ok: false, reason: 'failed' };
  let url = '';
  try {
    url = blobUrlForBytes(bytes, 'image/svg+xml');
    // SVG 仅作为图片加载，脚本不会执行；再栅格化为静态 PNG，绝不把原始标记写回正文
    const loaded = await loadImageElement(url, { crossOrigin: false, timeoutMs, signal });
    if (signal?.aborted) throw abortError();
    if (!allowLargeSource && loaded.width * loaded.height > EXPORT_IMAGE_LIMITS.maxImagePixels) {
      return { ok: false, reason: 'too-large' };
    }
    return {
      ok: true,
      dataUrl: rasterizeToPngDataUrl(loaded.img, loaded.width, loaded.height, contentWidth, allowLargeSource),
    };
  } catch (error) {
    if (isAbortError(error) && signal?.aborted) throw error;
    return { ok: false, reason: 'failed' };
  } finally {
    revokeBlobUrl(url);
  }
}

/** EPUB 专用：严格校验安全 SVG 后转成静态 PNG 字节 */
export async function rasterizeSvgToPngBytes(
  bytes: Uint8Array,
  options: { contentWidth: number; timeoutMs: number; signal?: AbortSignal },
): Promise<ImageBytesOutcome> {
  const { contentWidth, timeoutMs, signal } = options;
  if (typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') {
    return { ok: false, reason: 'failed' };
  }
  if (!isSafeSvgBytes(bytes)) return { ok: false, reason: 'failed' };
  let url = '';
  try {
    url = blobUrlForBytes(bytes, 'image/svg+xml');
    const loaded = await loadImageElement(url, { crossOrigin: false, timeoutMs, signal });
    if (signal?.aborted) throw abortError();
    if (!Number.isFinite(loaded.width) || !Number.isFinite(loaded.height)
      || loaded.width <= 0 || loaded.height <= 0) return { ok: false, reason: 'failed' };
    if (loaded.width * loaded.height > EXPORT_IMAGE_LIMITS.maxImagePixels) {
      return { ok: false, reason: 'too-large' };
    }
    const result = await rasterizeToPngBytes(loaded.img, loaded.width, loaded.height, contentWidth, false, signal);
    return { ok: true, bytes: result.bytes };
  } catch (error) {
    if (isAbortError(error) && signal?.aborted) throw error;
    return { ok: false, reason: 'failed' };
  } finally {
    revokeBlobUrl(url);
  }
}

/** 长图沿用：远程图片解码后按 data URI 输出 PNG */
export async function loadRemoteImageDataUrl(
  url: string,
  contentWidth: number,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<ImageDataUrlOutcome> {
  if (signal?.aborted) throw abortError();
  try {
    const loaded = await loadImageElement(url, {
      crossOrigin: true,
      timeoutMs,
      signal,
    });
    if (signal?.aborted) throw abortError();
    if (loaded.width * loaded.height > EXPORT_IMAGE_LIMITS.maxImagePixels) {
      return { ok: false, reason: 'too-large' };
    }
    return {
      ok: true,
      dataUrl: rasterizeToPngDataUrl(loaded.img, loaded.width, loaded.height, contentWidth, false),
    };
  } catch (error) {
    if (isAbortError(error) && signal?.aborted) throw error;
    return { ok: false, reason: 'failed' };
  }
}

/** EPUB 专用：远程图片只拿像素，统一转成静态 PNG 字节 */
export async function loadRemoteImagePngBytes(
  url: string,
  options: { contentWidth: number; timeoutMs: number; signal?: AbortSignal },
): Promise<ImageBytesOutcome> {
  const { contentWidth, timeoutMs, signal } = options;
  if (signal?.aborted) throw abortError();
  try {
    const loaded = await loadImageElement(url, { crossOrigin: true, timeoutMs, signal });
    if (signal?.aborted) throw abortError();
    if (!Number.isFinite(loaded.width) || !Number.isFinite(loaded.height)
      || loaded.width <= 0 || loaded.height <= 0) return { ok: false, reason: 'failed' };
    if (loaded.width * loaded.height > EXPORT_IMAGE_LIMITS.maxImagePixels) {
      return { ok: false, reason: 'too-large' };
    }
    const result = await rasterizeToPngBytes(loaded.img, loaded.width, loaded.height, contentWidth, false, signal);
    return { ok: true, bytes: result.bytes };
  } catch (error) {
    if (isAbortError(error) && signal?.aborted) throw error;
    return { ok: false, reason: 'failed' };
  }
}

/** 把 WebP/BMP 字节经隔离的 Blob URL 与图片元素绘制为静态 PNG 字节（按正文宽度缩放） */
export async function transcodeBitmapBytesToPng(
  bytes: Uint8Array,
  mime: 'image/webp' | 'image/bmp',
  options: { contentWidth: number; timeoutMs: number; signal?: AbortSignal },
): Promise<ImageBytesOutcome> {
  const { contentWidth, timeoutMs, signal } = options;
  if (typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') {
    return { ok: false, reason: 'failed' };
  }
  let url = '';
  try {
    url = blobUrlForBytes(bytes, mime);
    const loaded = await loadImageElement(url, { crossOrigin: false, timeoutMs, signal });
    if (signal?.aborted) throw abortError();
    if (!Number.isFinite(loaded.width) || !Number.isFinite(loaded.height)
      || loaded.width <= 0 || loaded.height <= 0) return { ok: false, reason: 'failed' };
    if (loaded.width * loaded.height > EXPORT_IMAGE_LIMITS.maxImagePixels) {
      return { ok: false, reason: 'too-large' };
    }
    const result = await rasterizeToPngBytes(loaded.img, loaded.width, loaded.height, contentWidth, false, signal);
    return { ok: true, bytes: result.bytes };
  } catch (error) {
    if (isAbortError(error) && signal?.aborted) throw error;
    return { ok: false, reason: 'failed' };
  } finally {
    revokeBlobUrl(url);
  }
}

/** Word 沿用：WebP 按原始解码尺寸绘制为 PNG，不缩放 */
export async function decodeWebpBytesToPng(bytes: Uint8Array): Promise<Uint8Array<ArrayBuffer>> {
  let url = '';
  try {
    url = blobUrlForBytes(bytes, 'image/webp');
    const loaded = await loadImageElement(url, { crossOrigin: false, timeoutMs: 30_000 });
    const canvas = document.createElement('canvas');
    canvas.width = loaded.width;
    canvas.height = loaded.height;
    try {
      const ctx = canvas.getContext('2d');
      if (!ctx) throw new Error('画布不可用');
      ctx.drawImage(loaded.img, 0, 0);
      const png = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'));
      if (!png) throw new Error('图片编码失败');
      return new Uint8Array(await png.arrayBuffer());
    } finally {
      canvas.width = 0;
      canvas.height = 0;
    }
  } finally {
    revokeBlobUrl(url);
  }
}

/** 与长图沿用同一剥离规则：先摘掉图片地址，异步处理期间不会提前发请求 */
export function detachImageSources(content: DocumentFragment): void {
  content.querySelectorAll('source').forEach((el) => el.remove());
  content.querySelectorAll('picture').forEach((picture) => {
    const img = picture.querySelector('img');
    if (img) picture.replaceWith(img);
    else picture.remove();
  });
  content.querySelectorAll('img').forEach((img) => {
    const src = img.getAttribute('src');
    img.removeAttribute('src');
    img.removeAttribute('srcset');
    img.removeAttribute('loading');
    img.removeAttribute('decoding');
    img.removeAttribute('referrerpolicy');
    if (src !== null) img.setAttribute('data-blue-src', src);
  });
}
