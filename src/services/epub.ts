// EPUB 3 电子书导出总控：校验空稿、管理一次性本地副本解析器、合并统计并输出最终字节

import type { LocalAssetSnapshot } from '../ui/imageUpload';
import { abortError, withExportResolver } from './exportImageAssets';
import {
  finalizeEpubContent,
  prepareEpubDocument,
  resolveEpubMedia,
  type EpubContentStats,
} from './epubContent';
import {
  buildEpubPackage,
  EPUB_ERRORS,
  EPUB_LIMITS,
} from './epubPackage';

export interface EpubExportInput {
  readonly title: string;
  readonly markdown: string;
  readonly filePath: string | null;
  readonly softLineBreaks: boolean;
}

export interface EpubExportOptions {
  /** 当次导出冻结的本地副本候选表；只在用户选择“使用上传前的本地图片”时传入 */
  localAssets?: LocalAssetSnapshot | null;
  signal?: AbortSignal;
  /** 仅供确定性测试：指定 OPF 修改时间 */
  now?: Date;
  /** 仅供确定性测试：指定出版物唯一标识（不含 urn:uuid: 前缀） */
  uuid?: string;
}

export interface EpubExportStats {
  reusedLocalCount: number;
  missingImageCount: number;
  diagramFallbackCount: number;
  mathFallbackCount: number;
}

export interface EpubExportResult {
  bytes: Uint8Array;
  stats: EpubExportStats;
}

export async function exportEpubBytes(
  input: EpubExportInput,
  options: EpubExportOptions = {},
): Promise<EpubExportResult> {
  if (options.signal?.aborted) throw abortError();
  const source: EpubExportInput = {
    title: typeof input?.title === 'string' ? input.title : '',
    markdown: typeof input?.markdown === 'string' ? input.markdown : '',
    filePath: typeof input?.filePath === 'string' ? input.filePath : null,
    softLineBreaks: input?.softLineBreaks === true,
  };
  // 同步解析并净化文档：空稿与明显结构问题在创建本地副本解析器之前就能确定
  const prepared = prepareEpubDocument(source);
  if (options.signal?.aborted) throw abortError();
  const stats: EpubContentStats = {
    reusedLocalCount: 0,
    missingImageCount: 0,
    diagramFallbackCount: 0,
    mathFallbackCount: prepared.mathFallbackCount,
  };
  try {
    const content = await withExportResolver(options.localAssets ?? null, async (resolver) => {
      if (options.signal?.aborted) throw abortError();
      const images = await resolveEpubMedia(prepared, {
        resolver,
        localAssets: options.localAssets ?? null,
        signal: options.signal,
        stats,
      });
      if (options.signal?.aborted) throw abortError();
      return finalizeEpubContent(prepared, images, stats);
    });
    const bytes = buildEpubPackage(content, { now: options.now, uuid: options.uuid });
    if (bytes.byteLength > EPUB_LIMITS.maxZipBytes) throw new Error(EPUB_ERRORS.tooLarge);
    return {
      bytes,
      stats: {
        reusedLocalCount: stats.reusedLocalCount,
        missingImageCount: stats.missingImageCount,
        diagramFallbackCount: stats.diagramFallbackCount,
        mathFallbackCount: stats.mathFallbackCount,
      },
    };
  } catch (error) {
    if (error instanceof Error && error.name === 'AbortError') throw abortError();
    throw error;
  }
}
