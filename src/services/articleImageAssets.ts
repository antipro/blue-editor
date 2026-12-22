// 整篇长图导出的图片资源准备：本地图片内联为受限 data URI，网络图片安全解码并缩放为 PNG，失败保留占位

import { isAllowedImage } from './htmlSanitizer';
import { resolveLocalPath } from '../ui/paths';
import { bridge } from './bridge';

export const ARTICLE_IMAGE_LIMITS = {
  /** 单张图片像素上限（自然尺寸与输出尺寸都受限） */
  maxImagePixels: 16_000_000,
  /** 最终嵌入正文的 data URI 总大小上限（UTF-8 字节） */
  maxEmbedBytes: 12 * 1024 * 1024,
  /** 同时加载的网络图片数量上限 */
  networkConcurrency: 3,
  /** 单张网络图片加载超时（毫秒） */
  perImageTimeoutMs: 5_000,
  /** 整个资源准备阶段超时（毫秒） */
  assetsTimeoutMs: 15_000,
} as const;

export interface ArticleImagePrepareOptions {
  docPath: string | null;
  /** 正文内容宽度（CSS px）：桌面 720，手机 335 */
  contentWidth: number;
  signal?: AbortSignal;
}

export interface ArticleImagePrepareResult {
  warnings: string[];
  /** 实际保留在正文中的图片 data URI 长度合计 */
  embeddedBytes: number;
}

type SourceRef =
  | { kind: 'data'; src: string }
  | { kind: 'local'; path: string; src: string }
  | { kind: 'remote'; url: string; src: string }
  | { kind: 'invalid'; src: string };

interface ImageOutcome {
  ok: boolean;
  dataUrl?: string;
  reason?: 'failed' | 'too-large' | 'timeout';
}

const RASTER_IMAGE_MIMES = new Set([
  'image/png', 'image/jpeg', 'image/jpg', 'image/gif', 'image/webp', 'image/bmp', 'image/x-icon', 'image/ico', 'image/avif',
]);

function abortError(): Error {
  const error = new Error('导出已取消');
  error.name = 'AbortError';
  return error;
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError';
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw abortError();
}

function withSignal<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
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

function classifySource(docPath: string | null, src: string): SourceRef {
  if (!src || /[\x00-\x1f\x7f-\x9f]/.test(src)) return { kind: 'invalid', src };
  // markdown 里的 file:// 图片和原始 HTML 共用同一套本地路径解析；拒绝 UNC 网络共享路径
  if (/^file:\/\//i.test(src)) {
    const local = resolveLocalPath(docPath, src);
    if (!local || /^[\\/]{2}/.test(local)) return { kind: 'invalid', src };
    return { kind: 'local', path: local, src };
  }
  if (!isAllowedImage(src)) return { kind: 'invalid', src };
  if (/^data:/i.test(src)) return { kind: 'data', src };
  if (isAssetUrl(src)) {
    const local = decodeAssetPath(src);
    const resolved = local ? resolveLocalPath(docPath, local) : '';
    return resolved ? { kind: 'local', path: resolved, src } : { kind: 'invalid', src };
  }
  if (/^https?:\/\//i.test(src)) return { kind: 'remote', url: src, src };
  const local = resolveLocalPath(docPath, src);
  return local ? { kind: 'local', path: local, src } : { kind: 'invalid', src };
}

function base64ToBytes(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/** 从常见图片文件头读取像素总数；识别不了返回 null */
function sniffPixelCount(bytes: Uint8Array): number | null {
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

function clampTargetSize(
  width: number,
  height: number,
  contentWidth: number,
  allowLargeSource: boolean,
): { width: number; height: number } | null {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return null;
  if (!allowLargeSource && width * height > ARTICLE_IMAGE_LIMITS.maxImagePixels) return null;
  // 离屏截图按 2 倍输出，内嵌图片按正文宽度的 2 倍像素准备以保持清晰
  const targetWidth = Math.max(1, Math.round(Math.max(1, contentWidth) * 2));
  const scale = Math.min(1, targetWidth / width);
  let outWidth = Math.max(1, Math.round(width * scale));
  let outHeight = Math.max(1, Math.round(height * scale));
  if (outWidth * outHeight > ARTICLE_IMAGE_LIMITS.maxImagePixels) {
    const factor = Math.sqrt(ARTICLE_IMAGE_LIMITS.maxImagePixels / (outWidth * outHeight));
    outWidth = Math.max(1, Math.floor(outWidth * factor));
    outHeight = Math.max(1, Math.floor(outHeight * factor));
  }
  return { width: outWidth, height: outHeight };
}

function rasterizeToPng(
  source: CanvasImageSource,
  naturalWidth: number,
  naturalHeight: number,
  contentWidth: number,
  allowLargeSource: boolean,
): string {
  const size = clampTargetSize(naturalWidth, naturalHeight, contentWidth, allowLargeSource);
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

interface LoadedImage {
  img: HTMLImageElement;
  width: number;
  height: number;
}

function loadImageElement(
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
    const cleanup = () => {
      if (timer !== undefined) clearTimeout(timer);
      img.onload = null;
      img.onerror = null;
      signal?.removeEventListener('abort', onAbort);
    };
    const finish = (error: Error | null, value?: LoadedImage) => {
      if (settled) return;
      settled = true;
      cleanup();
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
    }
  });
}

async function rasterizeSvgBytes(
  bytes: Uint8Array,
  contentWidth: number,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<ImageOutcome> {
  if (typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') {
    return { ok: false, reason: 'failed' };
  }
  let url = '';
  try {
    const blob = new Blob([bytes as unknown as BlobPart], { type: 'image/svg+xml' });
    url = URL.createObjectURL(blob);
    // SVG 仅作为图片加载，脚本不会执行；再栅格化为静态 PNG，绝不把原始标记写回正文
    const loaded = await loadImageElement(url, { crossOrigin: false, timeoutMs, signal });
    if (signal?.aborted) throw abortError();
    return {
      ok: true,
      dataUrl: rasterizeToPng(loaded.img, loaded.width, loaded.height, contentWidth, true),
    };
  } catch (error) {
    if (isAbortError(error) && signal?.aborted) throw error;
    return { ok: false, reason: 'failed' };
  } finally {
    if (url) {
      try { URL.revokeObjectURL(url); } catch { /* 忽略释放失败 */ }
    }
  }
}

async function readLocalImage(localPath: string, contentWidth: number, signal?: AbortSignal): Promise<ImageOutcome> {
  throwIfAborted(signal);
  const res = await bridge.readImageBase64(localPath);
  throwIfAborted(signal);
  if (!res || typeof res.base64 !== 'string' || !res.base64) return { ok: false, reason: 'failed' };
  const base64 = res.base64.replace(/\s+/g, '');
  if (!base64 || base64.length % 4 !== 0 || !/^[a-z0-9+/]+={0,2}$/i.test(base64)) return { ok: false, reason: 'failed' };
  const estimatedBytes = Math.floor(base64.length * 3 / 4);
  if (estimatedBytes > ARTICLE_IMAGE_LIMITS.maxEmbedBytes) return { ok: false, reason: 'too-large' };
  const mime = String(res.mime || '').split(';')[0].trim().toLowerCase();
  let head = '';
  try { head = atob(base64.slice(0, 64)).trimStart().toLowerCase(); } catch { return { ok: false, reason: 'failed' }; }
  const looksSvg = mime === 'image/svg+xml' || /\.svg$/i.test(localPath) || head.startsWith('<svg') || head.startsWith('<?xml');
  let bytes: Uint8Array;
  try { bytes = base64ToBytes(base64); } catch { return { ok: false, reason: 'failed' }; }
  if (looksSvg) {
    return rasterizeSvgBytes(bytes, contentWidth, ARTICLE_IMAGE_LIMITS.perImageTimeoutMs, signal);
  }
  if (!RASTER_IMAGE_MIMES.has(mime)) return { ok: false, reason: 'failed' };
  const pixels = sniffPixelCount(bytes);
  if (pixels !== null && pixels > ARTICLE_IMAGE_LIMITS.maxImagePixels) return { ok: false, reason: 'too-large' };
  return { ok: true, dataUrl: `data:${mime};base64,${base64}` };
}

async function loadRemoteImage(url: string, contentWidth: number, signal?: AbortSignal): Promise<ImageOutcome> {
  if (signal?.aborted) throw abortError();
  try {
    const loaded = await loadImageElement(url, {
      crossOrigin: true,
      timeoutMs: ARTICLE_IMAGE_LIMITS.perImageTimeoutMs,
      signal,
    });
    if (signal?.aborted) throw abortError();
    if (loaded.width * loaded.height > ARTICLE_IMAGE_LIMITS.maxImagePixels) {
      return { ok: false, reason: 'too-large' };
    }
    return {
      ok: true,
      dataUrl: rasterizeToPng(loaded.img, loaded.width, loaded.height, contentWidth, false),
    };
  } catch (error) {
    if (isAbortError(error) && signal?.aborted) throw error;
    return { ok: false, reason: 'failed' };
  }
}

function replaceWithPlaceholder(img: HTMLImageElement, text: string): void {
  const doc = img.ownerDocument;
  const span = doc.createElement('span');
  span.className = 'blue-img-placeholder';
  span.textContent = text;
  img.replaceWith(span);
}

async function runPool<T, R>(
  items: T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const size = Math.max(1, Math.min(limit, items.length));
  await Promise.all(Array.from({ length: size }, async () => {
    while (true) {
      const index = next;
      next += 1;
      if (index >= items.length) return;
      results[index] = await worker(items[index], index);
    }
  }));
  return results;
}

export async function prepareArticleImages(
  root: ParentNode,
  opts: ArticleImagePrepareOptions,
): Promise<ArticleImagePrepareResult> {
  const { docPath, contentWidth, signal } = opts;
  const images = Array.from(root.querySelectorAll<HTMLImageElement>('img'));
  if (!images.length) return { warnings: [], embeddedBytes: 0 };
  throwIfAborted(signal);

  // 先记录原始地址并剥离 src/srcset，异步处理期间不会触发任何提前请求
  const entries = images.map((img) => {
    const raw = img.getAttribute('data-blue-src') ?? img.getAttribute('src') ?? '';
    img.removeAttribute('src');
    img.removeAttribute('srcset');
    img.removeAttribute('loading');
    img.removeAttribute('data-blue-src');
    return { img, src: raw, ref: classifySource(docPath, raw) };
  });

  const phase = new AbortController();
  let externalAborted = false;
  const onExternalAbort = () => { externalAborted = true; phase.abort(); };
  if (signal) signal.addEventListener('abort', onExternalAbort, { once: true });
  let phaseTimer: ReturnType<typeof setTimeout> | undefined;
  try {
    if (signal?.aborted) throw abortError();
    phaseTimer = setTimeout(() => phase.abort(), ARTICLE_IMAGE_LIMITS.assetsTimeoutMs);

    const remoteTasks = new Map<string, string>();
    const localTasks = new Map<string, string>();
    for (const { ref } of entries) {
      if (ref.kind === 'remote') remoteTasks.set(`remote:${ref.url}`, ref.url);
      else if (ref.kind === 'local') localTasks.set(`local:${ref.path}`, ref.path);
    }

    const runRemote = async (url: string): Promise<ImageOutcome> => {
      try {
        return await withSignal(loadRemoteImage(url, contentWidth, phase.signal), phase.signal);
      } catch {
        if (externalAborted) throw abortError();
        return { ok: false, reason: 'failed' };
      }
    };
    const runLocal = async (localPath: string): Promise<ImageOutcome> => {
      try {
        return await withSignal(readLocalImage(localPath, contentWidth, phase.signal), phase.signal);
      } catch {
        if (externalAborted) throw abortError();
        return { ok: false, reason: 'failed' };
      }
    };

    const [remoteOutcomes, localOutcomes] = await Promise.all([
      runPool([...remoteTasks.entries()], ARTICLE_IMAGE_LIMITS.networkConcurrency, async ([key, url]) => {
        if (externalAborted || phase.signal.aborted) return [key, { ok: false, reason: 'failed' } as ImageOutcome] as const;
        return [key, await runRemote(url)] as const;
      }),
      runPool([...localTasks.entries()], ARTICLE_IMAGE_LIMITS.networkConcurrency, async ([key, localPath]) => {
        if (externalAborted || phase.signal.aborted) return [key, { ok: false, reason: 'failed' } as ImageOutcome] as const;
        return [key, await runLocal(localPath)] as const;
      }),
    ]);
    if (externalAborted) throw abortError();

    const outcomes = new Map<string, ImageOutcome>();
    for (const [key, outcome] of remoteOutcomes) outcomes.set(key, outcome);
    for (const [key, outcome] of localOutcomes) outcomes.set(key, outcome);

    let usedBytes = 0;
    let remoteFailed = 0;
    let localFailed = 0;
    let oversized = 0;
    let invalid = 0;
    for (const { img, src, ref } of entries) {
      const alt = (img.getAttribute('alt') || '').trim();
      const placeholder = () => replaceWithPlaceholder(img, alt || '图片未加载');
      if (ref.kind === 'invalid') {
        invalid += 1;
        placeholder();
        continue;
      }
      if (ref.kind === 'data') {
        if (usedBytes + src.length > ARTICLE_IMAGE_LIMITS.maxEmbedBytes) {
          oversized += 1;
          placeholder();
          continue;
        }
        img.setAttribute('src', src);
        usedBytes += src.length;
        continue;
      }
      const key = ref.kind === 'remote' ? `remote:${ref.url}` : `local:${ref.path}`;
      const outcome = outcomes.get(key) ?? { ok: false, reason: 'failed' };
      if (!outcome.ok || !outcome.dataUrl) {
        if (outcome.reason === 'too-large') oversized += 1;
        else if (ref.kind === 'remote') remoteFailed += 1;
        else localFailed += 1;
        placeholder();
        continue;
      }
      if (usedBytes + outcome.dataUrl.length > ARTICLE_IMAGE_LIMITS.maxEmbedBytes) {
        oversized += 1;
        placeholder();
        continue;
      }
      img.setAttribute('src', outcome.dataUrl);
      usedBytes += outcome.dataUrl.length;
    }

    const warnings: string[] = [];
    if (remoteFailed > 0) warnings.push(`有 ${remoteFailed} 张网络图片未能加载，已保留占位`);
    if (localFailed > 0) warnings.push(`有 ${localFailed} 张本地图片未能读取，已保留占位`);
    if (oversized > 0) warnings.push(`有 ${oversized} 张图片过大，已保留占位`);
    if (invalid > 0) warnings.push(`有 ${invalid} 张图片地址不受支持，已保留占位`);
    return { warnings, embeddedBytes: usedBytes };
  } finally {
    if (phaseTimer !== undefined) clearTimeout(phaseTimer);
    signal?.removeEventListener('abort', onExternalAbort);
  }
}
