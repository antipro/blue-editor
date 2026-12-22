// 设置中心（外观 / 写作 / 关于）

import { bridge, wasSettingsLoadFailed, type AppSettings } from '../services/bridge';
import { getSkinMeta, type SkinId } from '../styles/skins';
import { $ } from './dom';
import { copyProjectRecommendation, openProjectRepo, PROJECT_ISSUES_URL } from './projectShare';
import {
  activateCustomTheme,
  applyShowPublishButton,
  applySkin,
  clearCustomTheme,
  evaluateCustomCssStatus,
  getCustomThemes,
  refreshCustomThemes,
  renderSettingsThemeOptions,
  setCssStatus,
  setPreferredSkin,
  setThemeMode,
  syncSkinUi,
} from './skinEngine';
import type { SettingsTab } from './types';
import { fmtVer, openUpdateDialog } from './updateDialog';

export interface SettingsDialogDeps {
  isLargeFile?: () => boolean;
  getSettings: () => AppSettings;
  onAutoSaveChange: () => void;
  onSoftLineBreaksChange: (on: boolean) => void;
  onRestoreSessionChange: (on: boolean) => void;
  showToast: (msg: string) => void;
  // 字号 / 行距 / 版心仍由 main 持有
  getEditorFontSize: () => number;
  applyEditorFontSize: (size: number, opts?: { toast?: boolean }) => void;
  resetEditorFontSize: () => void;
  formatFontSizeLabel: (size: number) => string;
  getEditorLineHeight: () => number;
  applyEditorLineHeight: (lh: number, opts?: { toast?: boolean }) => void;
  getEditorWidth: () => number;
  applyEditorWidth: (px: number, opts?: { fullWidth?: boolean; persist?: boolean }) => void;
  getDefaultEditorWidth: () => number;
  // 沉浸两翼
  setImmersiveWing: (wing: 'mist' | 'desk') => void;
  // 启动与退出偏好
  onLaunchImmersiveChange: (on: boolean) => void;
  onCloseLastTabExitsChange: (on: boolean) => void;
}

let deps: SettingsDialogDeps | null = null;

function d(): SettingsDialogDeps {
  if (!deps) throw new Error('设置中心尚未初始化');
  return deps;
}

export function initSettingsDialog(next: SettingsDialogDeps): void {
  deps = next;
}

export function applyShowReadingTime(show: boolean): void {
  show = show && !deps?.isLargeFile?.();
  $('stat-read').classList.toggle('hidden', !show);
  $('stat-read-sep').classList.toggle('hidden', !show);
}

function savePreference(patch: Partial<AppSettings>) {
  Object.assign(d().getSettings(), patch);
  void bridge.settingsSet(patch).catch(() => d().showToast('没能保存设置，请重试'));
}

// ---------- Windows 桌面：双击文件时的打开方式 ----------
const isWindowsDesktopSettings = (): boolean => bridge.isTauri() && bridge.isWindows();
let windowsModeEventsBound = false;
let windowsModeReadSeq = 0;
let windowsModeSaving = false;
let windowsModeReadFailed = false;

function normalizeWindowsOpenMode(value: unknown): 'tab' | 'window' {
  return value === 'window' ? 'window' : 'tab';
}

function renderWindowsOpenMode(mode: 'tab' | 'window' = normalizeWindowsOpenMode(d().getSettings().windowsOpenMode)): void {
  const group = document.getElementById('set-windows-open-mode');
  if (!group) return;
  const disabled = windowsModeSaving || windowsModeReadFailed;
  group.querySelectorAll<HTMLButtonElement>('[data-windows-open-mode]').forEach((btn) => {
    const active = btn.dataset.windowsOpenMode === mode;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-pressed', String(active));
    btn.disabled = disabled;
  });
}

async function saveWindowsOpenMode(mode: 'tab' | 'window'): Promise<void> {
  if (windowsModeSaving || !isWindowsDesktopSettings()) return;
  const settings = d().getSettings();
  const previous = normalizeWindowsOpenMode(settings.windowsOpenMode);
  // 写入开始即作废仍在路上的旧读请求，避免旧值回来覆盖刚保存的选择
  windowsModeReadSeq++;
  windowsModeSaving = true;
  windowsModeReadFailed = false;
  renderWindowsOpenMode(previous);
  try {
    await bridge.settingsSet({ windowsOpenMode: mode });
  } catch {
    windowsModeSaving = false;
    renderWindowsOpenMode(previous);
    d().showToast('没能保存打开方式，请重试');
    return;
  }
  settings.windowsOpenMode = mode;
  windowsModeSaving = false;
  renderWindowsOpenMode(mode);
}

async function refreshWindowsOpenMode(): Promise<void> {
  if (!isWindowsDesktopSettings() || windowsModeSaving) return;
  const seq = ++windowsModeReadSeq;
  let fetched: AppSettings | null = null;
  let failed = false;
  try {
    // 运行期局部刷新走不污染启动期 settingsLoadFailed 的读取通道
    fetched = await bridge.settingsReadRaw();
  } catch {
    failed = true;
  }
  if (seq !== windowsModeReadSeq || windowsModeSaving) return;
  if (failed || !fetched || typeof fetched !== 'object' || Array.isArray(fetched)) {
    windowsModeReadFailed = true;
    renderWindowsOpenMode(normalizeWindowsOpenMode(d().getSettings().windowsOpenMode));
    d().showToast('没能读取打开方式，请重试');
    return;
  }
  windowsModeReadFailed = false;
  const mode = normalizeWindowsOpenMode(fetched.windowsOpenMode);
  d().getSettings().windowsOpenMode = mode;
  renderWindowsOpenMode(mode);
}

/** 仅 Windows 桌面移除整组 hidden 并绑定；macOS 桌面与普通浏览器保持整组隐藏不占位 */
function syncWindowsOpenModeControls(): void {
  const group = document.getElementById('set-windows-open-mode');
  if (!group) return;
  const visible = isWindowsDesktopSettings();
  group.classList.toggle('hidden', !visible);
  if (!visible) return;
  if (!windowsModeEventsBound) {
    windowsModeEventsBound = true;
    group.addEventListener('click', (e) => {
      const target = e.target instanceof Element ? e.target.closest<HTMLButtonElement>('[data-windows-open-mode]') : null;
      if (!target || !group.contains(target) || target.disabled) return;
      void saveWindowsOpenMode(target.dataset.windowsOpenMode === 'window' ? 'window' : 'tab');
    });
  }
  renderWindowsOpenMode();
}

export function syncSoftLineBreaksControls(on: boolean) {
  $<HTMLInputElement>('set-soft-line-breaks').checked = on;
  $('btn-soft-line-breaks').setAttribute('aria-checked', String(on));
}

export function setSoftLineBreaks(on: boolean) {
  d().onSoftLineBreaksChange(on);
}

export function setReadingTime(show: boolean) {
  applyShowReadingTime(show);
  savePreference({ showReadingTime: show });
}

export function setAutoSave(on: boolean) {
  if (wasSettingsLoadFailed()) {
    d().showToast('设置读取失败，本次已暂停自动保存');
    return;
  }
  savePreference({ autoSave: on });
  d().onAutoSaveChange();
}

export function assetDirectoryError(raw: string): string {
  const name = raw.trim();
  if (/[\\/:<>"|?*\x00-\x1f\x7f-\x9f]|\.\./.test(raw)) return '请只填文件夹名，不能含路径符号、连续两点或特殊字符';
  if (!name) return '';
  if (/[. ]$/.test(raw) || name.endsWith('.')) return '文件夹名不能以点或空格结尾';
  if (/\.assets$/i.test(name)) return '请换个名字，以 .assets 结尾的文件夹留给单篇文档使用';
  if (/^(con|nul|prn|aux|(?:com|lpt)[1-9¹²³])$/i.test(name.split('.')[0].trimEnd())) return '这是系统保留的名称，请换一个';
  return '';
}

function checkAssetName(): boolean {
  const field = $<HTMLInputElement>('set-asset-name');
  const error = assetDirectoryError(field.value);
  $('set-asset-error').textContent = error;
  field.setCustomValidity(error);
  field.setAttribute('aria-invalid', String(!!error));
  return !error;
}

function syncAssetMode() {
  const mode = d().getSettings().assetDirMode ?? 'per-doc';
  document.querySelectorAll<HTMLElement>('[data-asset-mode]').forEach(btn => {
    const active = btn.dataset.assetMode === mode;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-pressed', String(active));
  });
  $('set-asset-shared').classList.toggle('hidden', mode !== 'shared');
  checkAssetName();
}

let cachedAppVersion = '';

export function setCachedAppVersion(v: string): void {
  cachedAppVersion = v;
}

// ---------- 设置中心 ----------
export function switchSettingsTab(name: SettingsTab, opts: { refreshWindowsOpenMode?: boolean } = {}): void {
  document.querySelectorAll<HTMLElement>('.settab').forEach((btn) => {
    const active = btn.dataset.set === name;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-selected', String(active));
  });
  $('set-pane-appearance').classList.toggle('hidden', name !== 'appearance');
  $('set-pane-writing').classList.toggle('hidden', name !== 'writing');
  $('set-pane-about').classList.toggle('hidden', name !== 'about');
  document.getElementById('set-pane-ai')?.classList.toggle('hidden', name !== 'ai');
  if (name === 'writing' && opts.refreshWindowsOpenMode !== false) void refreshWindowsOpenMode();
}

export function syncSettingsDialog(): void {
  const settings = d().getSettings();
  syncSkinUi();
  const fontSize = d().getEditorFontSize();
  const lineHeight = d().getEditorLineHeight();
  const editorWidth = d().getEditorWidth();
  $<HTMLInputElement>('set-font-size').value = String(fontSize);
  $('set-font-size-val').textContent = d().formatFontSizeLabel(fontSize);
  document.querySelectorAll<HTMLElement>('[data-set-lh]').forEach((btn) => {
    btn.classList.toggle('active', Math.abs(Number(btn.dataset.setLh) - lineHeight) < 0.005);
  });
  const fullWidth = document.body.classList.contains('editor-full-width');
  $<HTMLInputElement>('set-editor-width').value = String(editorWidth);
  $<HTMLInputElement>('set-editor-width').disabled = fullWidth;
  $('set-editor-width-val').textContent = $('pop-editor-width-val').textContent;
  $<HTMLInputElement>('set-editor-full-width').checked = fullWidth;
  renderSettingsThemeOptions();
  $<HTMLTextAreaElement>('set-custom-css').value = settings.customCss || '';
  setCssStatus(evaluateCustomCssStatus(settings.customCss || ''));
  $<HTMLInputElement>('set-show-publish').checked = settings.showPublishButton !== false;
  syncSoftLineBreaksControls(settings.softLineBreaks !== false);
  $<HTMLInputElement>('set-show-reading-time').checked = settings.showReadingTime !== false;
  const auto = $<HTMLInputElement>('set-auto-save');
  auto.disabled = wasSettingsLoadFailed();
  auto.checked = !auto.disabled && settings.autoSave !== false;
  if (auto.disabled) $('set-auto-save-hint').textContent = '设置读取失败，本次已暂停自动保存';
  $<HTMLInputElement>('set-asset-name').value = settings.assetDirName || 'assets';
  syncAssetMode();
  $<HTMLInputElement>('set-restore-session').checked = settings.restoreSession === true;
  $<HTMLInputElement>('set-launch-immersive').checked = settings.launchImmersive === true;
  $<HTMLInputElement>('set-close-last-tab-exits').checked = settings.closeLastTabExits === true;
  $<HTMLInputElement>('set-auto-update').checked = settings.autoCheckUpdate !== false;
  $('set-version').textContent = cachedAppVersion ? fmtVer(cachedAppVersion) : '—';
  syncWindowsOpenModeControls();
}

export async function openSettingsDialog(tab: SettingsTab = 'appearance'): Promise<void> {
  switchSettingsTab(tab, { refreshWindowsOpenMode: false });
  syncSettingsDialog();
  const dlg = $<HTMLDialogElement>('settings-dialog');
  if (!dlg.open) dlg.showModal();
  const windowsRefresh = refreshWindowsOpenMode();
  if (!cachedAppVersion) {
    cachedAppVersion = await bridge.getAppVersion();
    $('set-version').textContent = fmtVer(cachedAppVersion);
  }
  await windowsRefresh;
}

async function refreshThemesAndToast(): Promise<void> {
  await refreshCustomThemes();
  const count = getCustomThemes().length;
  d().showToast(count > 0 ? `已加载 ${count} 个自定义主题` : '暂无自定义主题');
}

/** 设置中心的专属事件绑定 */
export function bindSettingsDialogEvents(): void {
  syncWindowsOpenModeControls();
  // A/B 两个窗口可能先后改过打开方式：设置弹窗打开期间窗口重新获得焦点时单独刷新这一项
  window.addEventListener('focus', () => {
    const dlg = document.getElementById('settings-dialog') as HTMLDialogElement | null;
    if (dlg?.open) void refreshWindowsOpenMode();
  });
  $('set-soft-line-breaks').addEventListener('change', e => setSoftLineBreaks((e.target as HTMLInputElement).checked));
  $('set-show-reading-time').addEventListener('change', e => setReadingTime((e.target as HTMLInputElement).checked));
  $('set-auto-save').addEventListener('change', e => setAutoSave((e.target as HTMLInputElement).checked));
  document.querySelectorAll<HTMLElement>('[data-asset-mode]').forEach(btn => {
    btn.addEventListener('click', () => {
      savePreference({ assetDirMode: btn.dataset.assetMode === 'shared' ? 'shared' : 'per-doc' });
      syncAssetMode();
    });
  });
  const name = $<HTMLInputElement>('set-asset-name');
  name.addEventListener('input', checkAssetName);
  name.addEventListener('change', () => {
    if (!checkAssetName()) {
      d().showToast('文件夹名无效，仍使用原来的图片目录');
      return;
    }
    name.value = name.value.trim() || 'assets';
    savePreference({ assetDirName: name.value });
  });
  $<HTMLInputElement>('set-restore-session').addEventListener('change', (e) =>
    d().onRestoreSessionChange((e.target as HTMLInputElement).checked)
  );
  $<HTMLInputElement>('set-launch-immersive').addEventListener('change', (e) =>
    d().onLaunchImmersiveChange((e.target as HTMLInputElement).checked)
  );
  $<HTMLInputElement>('set-close-last-tab-exits').addEventListener('change', (e) =>
    d().onCloseLastTabExitsChange((e.target as HTMLInputElement).checked)
  );
  document.querySelectorAll<HTMLElement>('[data-wing]').forEach(btn => {
    btn.addEventListener('click', () => d().setImmersiveWing(btn.dataset.wing === 'desk' ? 'desk' : 'mist'));
  });
  document.querySelectorAll<HTMLElement>('.settab').forEach((btn) => {
    btn.addEventListener('click', () => switchSettingsTab(btn.dataset.set as SettingsTab));
  });
  document.querySelectorAll<HTMLElement>('.skin-card').forEach((btn) => {
    btn.addEventListener('click', () => applySkin(btn.dataset.skinCard as SkinId));
  });
  $<HTMLInputElement>('set-theme-follow-system').addEventListener('change', (e) => {
    const on = (e.target as HTMLInputElement).checked;
    if (on) {
      setThemeMode('system');
    } else {
      const tone = getSkinMeta(document.documentElement.dataset.skin || d().getSettings().skin).tone;
      setThemeMode(tone);
    }
  });
  for (const tone of ['light', 'dark'] as const) {
    const select = $<HTMLSelectElement>(`set-${tone}-skin`);
    select.addEventListener('change', () => setPreferredSkin(tone, select.value));
  }
  $<HTMLInputElement>('set-font-size').addEventListener('input', (e) => {
    d().applyEditorFontSize(Number((e.target as HTMLInputElement).value), { toast: false });
  });
  $('btn-font-size-reset').addEventListener('click', () => d().resetEditorFontSize());
  document.querySelectorAll<HTMLElement>('[data-set-lh]').forEach((btn) => {
    btn.addEventListener('click', () => {
      d().applyEditorLineHeight(Number(btn.dataset.setLh), { toast: false });
    });
  });
  $<HTMLInputElement>('set-editor-width').addEventListener('input', (e) => {
    d().applyEditorWidth(Number((e.target as HTMLInputElement).value), { persist: false });
  });
  $<HTMLInputElement>('set-editor-width').addEventListener('change', (e) => {
    d().applyEditorWidth(Number((e.target as HTMLInputElement).value));
  });
  $('btn-editor-width-reset').addEventListener('click', () => {
    d().applyEditorWidth(d().getDefaultEditorWidth(), { fullWidth: false });
    d().showToast('正文版心已恢复默认');
  });
  $<HTMLInputElement>('set-editor-full-width').addEventListener('change', (e) => {
    const on = (e.target as HTMLInputElement).checked;
    d().applyEditorWidth(d().getEditorWidth(), { fullWidth: on });
    d().showToast(on ? '正文已铺满全宽' : '已恢复原来的版心');
  });
  $<HTMLSelectElement>('set-theme-select').addEventListener('change', (e) => {
    const id = (e.target as HTMLSelectElement).value;
    if (id) void activateCustomTheme(id);
    else clearCustomTheme();
  });
  $('btn-theme-import').addEventListener('click', async () => {
    try {
      const meta = await bridge.themesImport();
      if (!meta) return;
      await refreshCustomThemes();
      await activateCustomTheme(meta.id);
      d().showToast(`已导入主题：${meta.name}`);
    } catch (err) {
      d().showToast(`导入主题失败：${err}`);
    }
  });
  $('btn-theme-template').addEventListener('click', async () => {
    try {
      const meta = await bridge.themesCreateTemplate();
      await refreshCustomThemes();
      await activateCustomTheme(meta.id);
      d().showToast(`示例主题已就绪：${meta.name}`);
    } catch (err) {
      d().showToast(`创建示例主题失败：${err}`);
    }
  });
  $('btn-theme-open').addEventListener('click', async () => {
    const dir = await bridge.themesOpenDir();
    d().showToast(dir);
  });
  $('btn-theme-refresh').addEventListener('click', () => void refreshThemesAndToast());
  $<HTMLInputElement>('set-show-publish').addEventListener('change', (e) => {
    const show = (e.target as HTMLInputElement).checked;
    applyShowPublishButton(show);
    d().showToast(show ? '已显示顶栏「发布 / 导出」按钮' : '已隐藏顶栏「发布 / 导出」按钮');
  });
  $<HTMLInputElement>('set-auto-update').addEventListener('change', (e) => {
    const on = (e.target as HTMLInputElement).checked;
    d().getSettings().autoCheckUpdate = on;
    $<HTMLInputElement>('upd-auto-check').checked = on;
    void bridge.settingsSet({ autoCheckUpdate: on });
  });
  $('btn-check-update').addEventListener('click', () => {
    $<HTMLDialogElement>('settings-dialog').close();
    void openUpdateDialog(true);
  });
  $('btn-about-github-star').addEventListener('click', () => {
    void openProjectRepo();
  });
  $('btn-about-share').addEventListener('click', () => {
    void copyProjectRecommendation(d().showToast);
  });
  $('btn-about-github-issue').addEventListener('click', () => {
    void bridge.openExternal(PROJECT_ISSUES_URL);
  });

}
