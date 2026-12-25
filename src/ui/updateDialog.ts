// 在线更新弹窗：自动更新通道、手动下载兜底与启动静默检查

import { openProjectRepo } from './projectShare';
import { bridge, isTauri, type AppSettings } from '../services/bridge';
import { markdownToCleanHtml } from '../services/markdown';
import {
  checkForUpdates,
  getUpdateVersion,
  checkGithubOnly,
  installAutoUpdate,
  onManualDownloadProgress,
  relaunchApp,
  RELEASES_URL,
  formatAssetSize,
  formatUpdateNotesFallback,
  isPlaceholderReleaseNotes,
  isVerificationError,
  type UpdateInfo,
  type UpdateProgress,
} from '../services/updater';
import { $ } from './dom';

export interface UpdateDialogDeps {
  withSavedDocuments: (install: () => Promise<void>) => Promise<void>;
  getSettings: () => AppSettings;
  /** main 负责同步内存中的 settings，模块负责持久化 */
  setSettings: (patch: Partial<AppSettings>) => void;
  showToast: (msg: string) => void;
}

let deps: UpdateDialogDeps | null = null;
let pendingUpdate: UpdateInfo | null = null;
let updBusy = false;
let notesFetchSeq = 0;

function d(): UpdateDialogDeps {
  if (!deps) throw new Error('更新弹窗尚未初始化');
  return deps;
}

export function initUpdateDialog(next: UpdateDialogDeps): void {
  deps = next;
}

/** 去掉可能重复的前导 v/V，统一用于比较与持久化 */
export function normalizeVer(v?: string | null): string {
  return (v || '').trim().replace(/^[vV]+/, '');
}

/** 统一展示为单个前导 v 的版本号，避免出现 vv0.5.6 */
export function fmtVer(v?: string | null): string {
  const clean = normalizeVer(v);
  return clean ? `v${clean}` : '—';
}

function markVersionBadge(hasUpdate: boolean): void {
  $('btn-version').classList.toggle('has-update', hasUpdate);
}

/** 下载或安装进行中锁定弹窗防误关闭 */
function setUpdateDialogLocked(locked: boolean): void {
  if (locked) ++notesFetchSeq;
  const dlg = $<HTMLDialogElement>('update-dialog');
  dlg.setAttribute('closedby', locked ? 'none' : 'any');
  ['upd-primary', 'upd-manual', 'upd-recheck', 'upd-skip', 'upd-later'].forEach((id) => {
    $<HTMLButtonElement>(id).disabled = locked;
  });
  const closeBtn = dlg.querySelector<HTMLButtonElement>('[data-close-dialog="update-dialog"]');
  if (closeBtn) closeBtn.disabled = locked;
}

function setUpdateProgress(p: UpdateProgress): void {
  $('upd-progress').classList.remove('hidden');
  const pct = Math.max(0, Math.min(100, Math.round(p.percent)));
  $('upd-progress').setAttribute('aria-valuenow', String(pct));
  $<HTMLElement>('upd-prog-fill').style.width = `${pct}%`;
  $('upd-prog-text').textContent = p.text || '正在处理…';
  $('upd-prog-pct').textContent = `${pct}%`;
}

function hideUpdateProgress(): void {
  $('upd-progress').classList.add('hidden');
  $<HTMLElement>('upd-prog-fill').style.width = '0%';
}

function renderUpdateNotes(markdown: string): void {
  const html = markdownToCleanHtml(markdown).trim();
  $('upd-notes').innerHTML = html;
  $('upd-notes-card').classList.toggle('hidden', !html);
}

/** 渲染更新弹窗内容（两种通道共用） */
function renderUpdateDialog(info: UpdateInfo, checking = false): void {
  const seq = ++notesFetchSeq;
  pendingUpdate = info;
  const curText = fmtVer(info.currentVersion);
  const latestText = fmtVer(info.latestVersion);
  $('upd-current').textContent = curText;
  $('upd-latest').textContent = latestText;

  const dlg = $<HTMLDialogElement>('update-dialog');
  const state = checking ? 'checking' : info.hasUpdate ? 'available' : normalizeVer(info.latestVersion) ? 'current' : 'offline';
  dlg.dataset.state = state;
  const [title, subtitle] = {
    checking: ['正在检查更新', '正在查询最新正式版本…'],
    available: ['发现新版本', ''],
    current: ['已是最新版本', `Blue Editor ${curText} · 当前已是最新正式版`],
    offline: ['暂时无法连接更新服务', '请检查网络后重试，或前往发布页查看。'],
  }[state];
  $('upd-title').textContent = title;
  $('upd-status').textContent = subtitle;
  $('upd-channel').textContent = info.mode === 'auto' ? '自动更新' : '手动更新';
  renderUpdateNotes(info.hasUpdate ? formatUpdateNotesFallback(info) : '');

  const canInstall = info.mode === 'auto' || Boolean(info.downloadUrl && info.assetName);
  const reason = $('upd-reason');
  const reasonText = info.hasUpdate ? info.downgradeReason || (canInstall ? '' : '此版本需要前往 GitHub 发布页手动下载安装。') : '';
  reason.classList.toggle('hidden', !reasonText);
  reason.textContent = reasonText;

  $<HTMLInputElement>('upd-auto-check').checked = d().getSettings().autoCheckUpdate !== false;

  const show = (id: string, on: boolean) => $(id).classList.toggle('hidden', !on);
  const skip = $('upd-skip');
  const site = $('upd-site');
  const manual = $('upd-manual');
  const recheck = $('upd-recheck');
  const primary = $<HTMLButtonElement>('upd-primary');
  const later = $('upd-later');

  const showClose = !checking && !info.hasUpdate;
  later.textContent = checking ? '取消' : showClose ? '关闭' : '稍后提醒';
  later.classList.toggle('primary-btn', showClose);
  later.classList.toggle('secondary-btn', !showClose);
  show('upd-recheck', showClose);
  show('upd-site', !checking);
  show('upd-skip', info.hasUpdate);
  show('upd-manual', info.hasUpdate && info.mode === 'auto');
  show('upd-primary', info.hasUpdate);
  site.onclick = () => void bridge.openExternal(info.htmlUrl);
  recheck.onclick = () => void openUpdateDialog(true);
  if (info.hasUpdate) {
    skip.textContent = `跳过 ${latestText}`;
    if (info.mode === 'auto') {
      primary.textContent = '立即自动更新';
      primary.onclick = () => void runAutoUpdate();
      manual.onclick = () => {
        if (updBusy) return;
        // 强制只走方案 2；切换开始后不再接收自动通道的补充说明。
        const manualSeq = ++notesFetchSeq;
        void checkGithubOnly('已按你的选择切换至手动更新通道').then((res) => {
          if (manualSeq === notesFetchSeq && !updBusy && $<HTMLDialogElement>('update-dialog').open) {
            renderUpdateDialog(res);
          }
        });
      };
    } else if (canInstall) {
      primary.textContent = '下载并安装';
      primary.onclick = () => void runManualDownload(info);
    } else {
      primary.textContent = '前往 GitHub 发布页';
      primary.onclick = () => site.click();
      show('upd-site', false);
    }
    skip.onclick = () => {
      const normLatest = normalizeVer(info.latestVersion);
      d().setSettings({ skipUpdateVersion: normLatest });
      void bridge.settingsSet({ skipUpdateVersion: normLatest });
      markVersionBadge(false);
      $<HTMLDialogElement>('update-dialog').close();
      d().showToast(`已跳过 ${latestText}，下次不再提醒`);
    };
  }
  primary.title = info.mode === 'manual' && canInstall ? formatAssetSize(info.assetSize) : '';
  hideUpdateProgress();

  if (!checking && info.hasUpdate && dlg.open && isTauri()
    && isPlaceholderReleaseNotes(info.releaseNotes, info.latestVersion)) {
    void bridge.checkGithubRelease().then((release) => {
      if (seq !== notesFetchSeq || !dlg.open || updBusy) return;
      // GitHub 的最新正式版不一定是自动通道检出的版本。
      if (normalizeVer(release.latestVersion) !== normalizeVer(info.latestVersion)
        || isPlaceholderReleaseNotes(release.releaseNotes, release.latestVersion)) return;
      renderUpdateNotes(release.releaseNotes);
      if (release.htmlUrl) site.onclick = () => void bridge.openExternal(release.htmlUrl);
    }).catch(() => {
      // 补充说明失败时保留兜底提示，不影响更新按钮。
    });
  }
}

/** 启动后纯后台静默检查更新：绝不自动弹出模态框打断写作 */
export async function checkUpdatesSilently(): Promise<void> {
  const dlg = $<HTMLDialogElement>('update-dialog');
  if (updBusy || dlg.open) return;
  try {
    const info = await checkForUpdates();
    if (updBusy || dlg.open) return;
    const normLatest = normalizeVer(info.latestVersion);
    const normSkip = normalizeVer(d().getSettings().skipUpdateVersion);
    const shouldNotify = info.hasUpdate && (!normSkip || normLatest !== normSkip);
    markVersionBadge(shouldNotify);
    if (shouldNotify) {
      d().showToast(`发现新版本 ${fmtVer(info.latestVersion)}，点击底部版本号查看`);
    }
  } catch {
    // 后台静默检查失败时不打扰用户
  }
}

/** 手动打开更新弹窗检查（无视跳过版本） */
export async function openUpdateDialog(force = true): Promise<void> {
  const dlg = $<HTMLDialogElement>('update-dialog');
  if (updBusy) return;
  renderUpdateDialog(
    {
      mode: 'manual',
      currentVersion: '',
      latestVersion: '',
      hasUpdate: false,
      releaseName: '',
      releaseNotes: '',
      publishedAt: '',
      htmlUrl: RELEASES_URL,
    },
    true
  );
  if (!dlg.open) dlg.showModal();
  else $('upd-later').focus();
  // 取消后允许立即重开，忽略上次检查迟到的结果。
  const seq = notesFetchSeq;
  try {
    let info = await checkForUpdates();
    if (seq !== notesFetchSeq || !dlg.open) return;
    const normLatest = normalizeVer(info.latestVersion);
    const normSkip = normalizeVer(d().getSettings().skipUpdateVersion);
    if (!force && info.hasUpdate && normSkip && normLatest === normSkip) {
      info = { ...info, hasUpdate: false, releaseNotes: `已跳过 ${fmtVer(info.latestVersion)}，你可随时点击版本号重新检查。` };
    }
    renderUpdateDialog(info);
    markVersionBadge(info.hasUpdate && (!normSkip || normLatest !== normSkip));
  } catch {
    const currentVersion = await getUpdateVersion();
    if (seq !== notesFetchSeq || !dlg.open) return;
    renderUpdateDialog({
      mode: 'manual',
      currentVersion,
      latestVersion: '',
      hasUpdate: false,
      releaseName: '',
      releaseNotes: '检查更新时出现问题，请稍后重试。',
      publishedAt: '',
      htmlUrl: RELEASES_URL,
    });
  }
}

function showVerificationFailure(info: UpdateInfo): void {
  const message = '安装包未通过验证，安装已中止。请前往 GitHub 发布页核对版本和下载文件。';
  renderUpdateDialog({
    ...info, mode: 'manual', autoUpdate: undefined, downloadUrl: null, assetName: null, assetSize: null,
    downgradeReason: message,
  });
  $('upd-title').textContent = '安装已中止';
  d().showToast(message);
}

/** 自动更新通道：下载安装 + 重启 */
async function runAutoUpdate(): Promise<void> {
  if (!pendingUpdate?.autoUpdate || updBusy) return;
  updBusy = true;
  setUpdateDialogLocked(true);
  try {
    const update = pendingUpdate.autoUpdate;
    await d().withSavedDocuments(async () => {
      await installAutoUpdate(update, setUpdateProgress);
      setUpdateProgress({ percent: 100, text: '安装完成，正在重启应用…' });
      await new Promise((r) => setTimeout(r, 500));
      await relaunchApp();
    });
  } catch (err) {
    if (isVerificationError(err)) return showVerificationFailure(pendingUpdate);
    setUpdateProgress({ percent: 0, text: '自动更新安装失败' });
    d().showToast('自动更新失败，请尝试手动更新');
    const fallback = await checkGithubOnly('自动更新安装失败，已为你切换至手动更新通道');
    renderUpdateDialog(fallback);
  } finally {
    updBusy = false;
    setUpdateDialogLocked(false);
  }
}

/** 手动更新通道：应用内下载并拉起安装包 */
async function runManualDownload(info: UpdateInfo): Promise<void> {
  if (!info.downloadUrl || !info.assetName || updBusy) return;
  updBusy = true;
  setUpdateDialogLocked(true);
  try {
    await d().withSavedDocuments(async () => {
      setUpdateProgress({ percent: 0, text: '正在准备下载…' });
      const unlisten = await onManualDownloadProgress(setUpdateProgress);
      try {
        const result = await bridge.downloadAndLaunchInstaller(info.downloadUrl!, info.assetName!);
        setUpdateProgress({ percent: 100, text: '安装包已就绪，请按提示完成安装' });
        d().showToast(`安装包已保存：${result.split('\n')[0].split(/[\\/]/).pop()}`);
      } finally { unlisten(); }
    });
  } catch (err) {
    if (isVerificationError(err)) return showVerificationFailure(info);
    setUpdateProgress({ percent: 0, text: '下载失败，请重试或前往 GitHub 发布页手动下载' });
    d().showToast('未能下载安装包，请重试或前往 GitHub 发布页手动下载');
  } finally {
    updBusy = false;
    setUpdateDialogLocked(false);
  }
}

/** 绑定更新弹窗事件（main 的 bindEvents 调用一次） */
export function bindUpdateDialogEvents(): void {
  $('upd-star').addEventListener('click', () => void openProjectRepo());
  const dlg = $<HTMLDialogElement>('update-dialog');
  dlg.addEventListener('close', () => {
    if (!dlg.open) ++notesFetchSeq;
  });
  dlg.addEventListener('cancel', (event) => {
    if (updBusy) event.preventDefault();
  });
  $<HTMLInputElement>('upd-auto-check').addEventListener('change', (e) => {
    const on = (e.target as HTMLInputElement).checked;
    d().setSettings({ autoCheckUpdate: on });
    const box = document.getElementById('set-auto-update') as HTMLInputElement | null;
    if (box) box.checked = on;
    void bridge.settingsSet({ autoCheckUpdate: on });
  });
}
