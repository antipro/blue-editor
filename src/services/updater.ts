// 在线更新统一编排：方案 1 自动更新优先，失效无缝降级到方案 2 手动更新兜底

import { listen } from '@tauri-apps/api/event';
import { check as checkAutoUpdate, type Update, type DownloadEvent } from '@tauri-apps/plugin-updater';
import { relaunch } from '@tauri-apps/plugin-process';
import { bridge, isTauri } from './bridge';
import { version } from '../../package.json';

/** 后端 check_github_release 返回的发行版信息 */
export type GithubReleaseInfo = Awaited<ReturnType<typeof bridge.checkGithubRelease>>;

/** 统一后的更新信息：两种通道共用的呈现模型 */
export interface UpdateInfo {
  mode: 'auto' | 'manual';
  currentVersion: string;
  latestVersion: string;
  hasUpdate: boolean;
  releaseName: string;
  releaseNotes: string;
  publishedAt: string;
  htmlUrl: string;
  /** 降级原因（手动通道时给出大白话解释） */
  downgradeReason?: string;
  /** 仅自动更新通道有效：真实的更新对象 */
  autoUpdate?: Update;
  /** 仅手动更新通道有效：匹配到的安装包信息 */
  downloadUrl?: string | null;
  assetName?: string | null;
  assetSize?: number | null;
}

/** 进度事件：自动与手动通道共用 */
export interface UpdateProgress {
  percent: number;
  text: string;
}

export const RELEASES_URL = 'https://github.com/antipro/blue-editor/releases';

/** 原生版本读取失败时，与浏览器预览一样使用本次构建的版本。 */
export function getUpdateVersion(): Promise<string> {
  return bridge.getAppVersion().catch(() => version);
}

/** 只把空白或单独的版本号标题视为占位，不误判带正文的更新说明。 */
export function isPlaceholderReleaseNotes(notes?: string | null, version?: string | null): boolean {
  const text = notes?.trim();
  if (!text) return true;
  const heading = text.replace(/^#{1,6}[ \t]+/, '').replace(/^Blue Editor[ \t]+/i, '');
  const ver = version?.trim().replace(/^v+/i, '');
  return Boolean(ver && heading.replace(/^v/i, '') === ver)
    || /^v?\d+\.\d+\.\d+(?:-[\w.-]+)?(?:\+[\w.-]+)?$/i.test(heading);
}

/** 更新说明暂缺时，不猜测本次版本具体改了什么。 */
export function formatUpdateNotesFallback(info: Pick<UpdateInfo, 'latestVersion' | 'releaseNotes'> & Partial<Pick<UpdateInfo, 'mode' | 'downloadUrl' | 'assetName'>>): string {
  if (!isPlaceholderReleaseNotes(info.releaseNotes, info.latestVersion)) return info.releaseNotes;
  if (info.mode === 'manual' && !(info.downloadUrl && info.assetName)) return '';
  const ver = info.latestVersion.trim().replace(/^v+/i, '');
  return ver
    ? `已发布 v${ver} 新版本。你可以直接更新，或前往 GitHub 查看完整变更。`
    : '';
}

export function isVerificationError(err: unknown): boolean {
  return /签名|公钥|校验|signature|pubkey|public key|minisign|\.sig\b/i.test(String(err));
}

/** 把英文异常翻译成用户看得懂的中文提示 */
function friendlyError(err: unknown): string {
  const s = String(err || '').toLowerCase();
  if (s.includes('network') || s.includes('dns') || s.includes('timeout') || s.includes('timed out') || s.includes('connect')) {
    return '当前网络无法连接更新服务器，请检查网络后重试';
  }
  if (isVerificationError(err)) {
    return '无法确认自动更新包的来源，已切换至手动更新';
  }
  if (s.includes('404') || s.includes('not found') || s.includes('latest.json')) {
    return '自动更新清单尚未发布，已切换至手动更新';
  }
  return '应用内自动更新暂不可用，已切换至手动更新通道';
}

/**
 * 统一检查入口：先走方案 1 自动更新，失败或无结果时自动核验 GitHub API。
 * 两条通道都不可用时返回 hasUpdate:false 且带离线提示，由弹窗友好展示。
 */
export async function checkForUpdates(): Promise<UpdateInfo> {
  const currentVersion = await getUpdateVersion();
  if (!isTauri()) {
    // 纯浏览器调试环境：给一个演示态，方便验收 UI
    return {
      mode: 'manual',
      currentVersion,
      latestVersion: currentVersion,
      hasUpdate: false,
      releaseName: '本地调试模式',
      releaseNotes: '当前处于浏览器预览环境，在线更新检查在桌面应用中可用。',
      publishedAt: '',
      htmlUrl: RELEASES_URL,
      downloadUrl: null,
      assetName: null,
      assetSize: null,
    };
  }

  let downgradeReason = '';
  let autoUpdate: Update | null = null;

  try {
    autoUpdate = await checkAutoUpdate({ timeout: 8000 });
  } catch (err) {
    downgradeReason = friendlyError(err);
  }

  if (autoUpdate) {
    return {
      mode: 'auto',
      currentVersion: autoUpdate.currentVersion || currentVersion,
      latestVersion: autoUpdate.version,
      hasUpdate: true,
      releaseName: `新版本 ${autoUpdate.version}`,
      releaseNotes: autoUpdate.body || '',
      publishedAt: autoUpdate.date || '',
      htmlUrl: RELEASES_URL,
      autoUpdate,
    };
  }

  return loadGithubRelease(currentVersion, downgradeReason || '应用内自动更新暂不可用，已切换至手动更新');
}

/**
 * 仅走方案 2（手动通道）：直接核验 GitHub API。
 * 用于用户在弹窗里主动「改用手动更新」或自动安装失败后兜底，避免再次回到自动通道。
 */
export async function checkGithubOnly(reason: string): Promise<UpdateInfo> {
  return loadGithubRelease(await getUpdateVersion(), reason);
}

async function loadGithubRelease(currentVersion: string, reason: string): Promise<UpdateInfo> {
  try {
    const gh: GithubReleaseInfo = await bridge.checkGithubRelease();
    const canInstall = Boolean(gh.downloadUrl && gh.assetName);
    return {
      mode: 'manual',
      currentVersion: gh.currentVersion || currentVersion,
      latestVersion: gh.latestVersion,
      hasUpdate: gh.hasUpdate,
      releaseName: gh.releaseName || gh.latestVersion,
      releaseNotes: gh.releaseNotes || '',
      publishedAt: gh.publishedAt || '',
      htmlUrl: gh.htmlUrl || RELEASES_URL,
      downgradeReason: gh.hasUpdate && canInstall ? reason : undefined,
      downloadUrl: canInstall ? gh.downloadUrl : null,
      assetName: canInstall ? gh.assetName : null,
      assetSize: canInstall ? gh.assetSize : null,
    };
  } catch (err) {
    return {
      mode: 'manual',
      currentVersion,
      latestVersion: '',
      hasUpdate: false,
      releaseName: '暂时无法检查更新',
      releaseNotes: `${friendlyError(err)}。你仍可前往 GitHub 发布页手动查看最新版本。`,
      publishedAt: '',
      htmlUrl: RELEASES_URL,
      downloadUrl: null,
      assetName: null,
      assetSize: null,
    };
  }
}

/** 自动更新通道：下载并安装，实时上报进度；完成后由调用方触发 relaunch */
export async function installAutoUpdate(
  update: Update,
  onProgress: (p: UpdateProgress) => void
): Promise<void> {
  let downloaded = 0;
  let contentLength = 0;
  await update.downloadAndInstall((ev: DownloadEvent) => {
    if (ev.event === 'Started') {
      contentLength = ev.data.contentLength || 0;
      onProgress({ percent: 0, text: '正在下载更新包…' });
    } else if (ev.event === 'Progress') {
      downloaded += ev.data.chunkLength;
      const pct = contentLength > 0 ? Math.min(99, Math.round((downloaded / contentLength) * 100)) : 0;
      onProgress({ percent: pct, text: '正在下载更新包…' });
    } else {
      onProgress({ percent: 100, text: '更新包下载完成，正在安装…' });
    }
  });
}

/** 重启应用使自动更新生效 */
export async function relaunchApp(): Promise<void> {
  await relaunch();
}

/** 手动更新通道：监听 Rust 下载进度事件 */
export async function onManualDownloadProgress(
  cb: (p: UpdateProgress & { downloaded?: number; total?: number }) => void
): Promise<() => void> {
  if (!isTauri()) return () => {};
  return listen<{ percent: number; downloaded: number; total: number; text: string }>('update:progress', (ev) => {
    cb({
      percent: ev.payload.percent,
      downloaded: ev.payload.downloaded,
      total: ev.payload.total,
      text: ev.payload.text,
    });
  });
}

/** 格式化安装包体积 */
export function formatAssetSize(size: number | null | undefined): string {
  if (!size || size <= 0) return '';
  return size >= 1024 * 1024
    ? `${(size / 1024 / 1024).toFixed(1)} MB`
    : `${(size / 1024).toFixed(0)} KB`;
}
