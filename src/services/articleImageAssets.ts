// 整篇长图导出的图片资源准备：本地图片内联为受限 data URI，网络图片安全解码并缩放为 PNG，失败保留占位

import type { LocalAssetSnapshot } from '../ui/imageUpload';
import {
  abortError,
  base64ToBytes,
  classifyImageSource,
  isAbortError,
  loadRemoteImageDataUrl,
  rasterizeSvgBytes,
  readLocalImageBase64,
  runPool,
  sniffPixelCount,
  throwIfAborted,
  withExportResolver,
  withSignal,
  type ExportImageSourceRef,
} from './exportImageAssets';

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
  /** 当次导出冻结的本地副本候选表；只在用户选择“使用上传前的本地图片”时传入 */
  localAssets?: LocalAssetSnapshot;
}

export interface ArticleImagePrepareResult {
  warnings: string[];
  /** 实际保留在正文中的图片 data URI 长度合计 */
  embeddedBytes: number;
  /** 实际复用了几张上传前的本地副本 */
  reusedLocalCount: number;
  /** 最终有几张图片以占位文字代替（读取失败、过大或地址不受支持） */
  failedCount: number;
}

type SourceRef = ExportImageSourceRef;

interface ImageOutcome {
  ok: boolean;
  dataUrl?: string;
  reason?: 'failed' | 'too-large' | 'timeout';
}

const RASTER_IMAGE_MIMES = new Set([
  'image/png', 'image/jpeg', 'image/jpg', 'image/gif', 'image/webp', 'image/bmp', 'image/x-icon', 'image/ico', 'image/avif',
]);

function classifySource(docPath: string | null, src: string): SourceRef {
  return classifyImageSource(docPath, src);
}

async function readLocalImage(localPath: string, contentWidth: number, signal?: AbortSignal): Promise<ImageOutcome> {
  throwIfAborted(signal);
  const res = await readLocalImageBase64(localPath);
  throwIfAborted(signal);
  return localAssetOutcome(res, localPath, contentWidth, signal);
}

/** 把本地读取或验指纹后拿到的字节按同一套规则转为可嵌入的 data URI（体积、格式、像素上限一致） */
async function localAssetOutcome(
  res: { mime?: string; base64?: string } | null | undefined,
  localPath: string | null,
  contentWidth: number,
  signal?: AbortSignal,
): Promise<ImageOutcome> {
  if (!res || typeof res.base64 !== 'string' || !res.base64) return { ok: false, reason: 'failed' };
  const base64 = res.base64.replace(/\s+/g, '');
  if (!base64 || base64.length % 4 !== 0 || !/^[a-z0-9+/]+={0,2}$/i.test(base64)) return { ok: false, reason: 'failed' };
  const estimatedBytes = Math.floor(base64.length * 3 / 4);
  if (estimatedBytes > ARTICLE_IMAGE_LIMITS.maxEmbedBytes) return { ok: false, reason: 'too-large' };
  const mime = String(res.mime || '').split(';')[0].trim().toLowerCase();
  let head = '';
  try { head = atob(base64.slice(0, 64)).trimStart().toLowerCase(); } catch { return { ok: false, reason: 'failed' }; }
  const looksSvg = mime === 'image/svg+xml' || (localPath !== null && /\.svg$/i.test(localPath)) || head.startsWith('<svg') || head.startsWith('<?xml');
  let bytes: Uint8Array;
  try { bytes = base64ToBytes(base64); } catch { return { ok: false, reason: 'failed' }; }
  if (looksSvg) {
    // 长图沿用原有隔离加载行为，不额外拒绝内嵌脚本的旧样例
    return rasterizeSvgBytes(bytes, contentWidth, ARTICLE_IMAGE_LIMITS.perImageTimeoutMs, signal, {
      validate: false,
      allowLargeSource: true,
    });
  }
  if (!RASTER_IMAGE_MIMES.has(mime)) return { ok: false, reason: 'failed' };
  const pixels = sniffPixelCount(bytes);
  if (pixels !== null && pixels > ARTICLE_IMAGE_LIMITS.maxImagePixels) return { ok: false, reason: 'too-large' };
  return { ok: true, dataUrl: `data:${mime};base64,${base64}` };
}

async function loadRemoteImage(url: string, contentWidth: number, signal?: AbortSignal): Promise<ImageOutcome> {
  if (signal?.aborted) throw abortError();
  try {
    return await loadRemoteImageDataUrl(url, contentWidth, ARTICLE_IMAGE_LIMITS.perImageTimeoutMs, signal);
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

export async function prepareArticleImages(
  root: ParentNode,
  opts: ArticleImagePrepareOptions,
): Promise<ArticleImagePrepareResult> {
  const { docPath, contentWidth, signal, localAssets } = opts;
  const images = Array.from(root.querySelectorAll<HTMLImageElement>('img'));
  if (!images.length) return { warnings: [], embeddedBytes: 0, reusedLocalCount: 0, failedCount: 0 };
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
    // 本地副本字节只在本次长图渲染期间临时缓存，渲染结束或取消时立即释放，下次渲染重新向后端校验
    return await withExportResolver(localAssets ?? null, async (resolver) => {
      // 只有正文里只出现一次的图床外链才尝试复用本地副本（出现多次无法区分原节点）
      const srcCounts = new Map<string, number>();
      for (const { src } of entries) srcCounts.set(src, (srcCounts.get(src) ?? 0) + 1);
      const reuseUrls: string[] = [];
      for (const { ref } of entries) {
        if (ref.kind !== 'remote' || !localAssets?.has(ref.url) || srcCounts.get(ref.url) !== 1) continue;
        if (!reuseUrls.includes(ref.url)) reuseUrls.push(ref.url);
      }

      const runReuse = async (url: string): Promise<ImageOutcome> => {
        try {
          const verified = await withSignal(Promise.resolve(resolver!.resolve(url)), phase.signal);
          if (externalAborted) throw abortError();
          if (!verified || verified.matched !== true || typeof verified.base64 !== 'string' || !verified.base64) {
            return { ok: false, reason: 'failed' };
          }
          return await withSignal(localAssetOutcome(verified, null, contentWidth, phase.signal), phase.signal);
        } catch {
          if (externalAborted) throw abortError();
          return { ok: false, reason: 'failed' };
        }
      };

      // 先在网络队列之前分流：校验通过的本地副本直接复用，失败或未命中的地址才排入网络队列
      const reuseOutcomes = new Map<string, ImageOutcome>();
      if (reuseUrls.length) {
        const reuseResults = await runPool(reuseUrls, ARTICLE_IMAGE_LIMITS.networkConcurrency, async (url) => {
          if (externalAborted || phase.signal.aborted) return [url, { ok: false, reason: 'failed' } as ImageOutcome] as const;
          return [url, await runReuse(url)] as const;
        });
        for (const [url, outcome] of reuseResults) {
          if (outcome.ok && outcome.dataUrl) reuseOutcomes.set(url, outcome);
        }
      }

      const remoteTasks = new Map<string, string>();
      const localTasks = new Map<string, string>();
      for (const { ref } of entries) {
        if (ref.kind === 'remote') {
          if (!reuseOutcomes.has(ref.url)) remoteTasks.set(`remote:${ref.url}`, ref.url);
        } else if (ref.kind === 'local') localTasks.set(`local:${ref.path}`, ref.path);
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
      let reusedLocalCount = 0;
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
        const reused = ref.kind === 'remote' ? reuseOutcomes.get(ref.url) : undefined;
        const outcome = reused ?? outcomes.get(key) ?? { ok: false, reason: 'failed' };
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
        if (reused) reusedLocalCount += 1;
      }

      const warnings: string[] = [];
      if (remoteFailed > 0) warnings.push(`有 ${remoteFailed} 张网络图片未能加载，已保留占位`);
      if (localFailed > 0) warnings.push(`有 ${localFailed} 张本地图片未能读取，已保留占位`);
      if (oversized > 0) warnings.push(`有 ${oversized} 张图片过大，已保留占位`);
      if (invalid > 0) warnings.push(`有 ${invalid} 张图片地址不受支持，已保留占位`);
      const failedCount = remoteFailed + localFailed + oversized + invalid;
      return { warnings, embeddedBytes: usedBytes, reusedLocalCount, failedCount };
    });
  } finally {
    if (phaseTimer !== undefined) clearTimeout(phaseTimer);
    signal?.removeEventListener('abort', onExternalAbort);
  }
}
