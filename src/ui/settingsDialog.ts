// 设置中心（外观 / 写作 / 关于）

import {
  bridge, resolveStoredImageUploadPort, parseImageUploadPortInput, wasSettingsLoadFailed, type AppSettings,
} from '../services/bridge';
import { resolveImageUploadConfig } from './imageUpload';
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
  /** 本机图床自动上传的开关或端口变化后通知上传队列即时生效/作废 */
  onImageUploadChange?: () => void;
  /** 用户开始改端口或关闭上传时立即通知上传队列作废旧批次（早于写入后端） */
  onImageUploadChangeStart?: (kind: 'port' | 'disable') => void;
  /** 端口保存结束（成功或失败）后通知上传队列恢复接收新请求 */
  onImageUploadChangeEnd?: () => void;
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

// ---------- 本机图床自动上传（PicGo / PicList） ----------
const IMAGE_UPLOAD_HINT_DEFAULT = '开启后，已保存文档里新粘贴，或直接拖进编辑区的图片文件，会先保存到本地并显示，再在后台交给本机图床；本地副本始终保留，上传失败会继续用本地图，不会丢图。从系统资源管理器或访达直接拖入图片仍不支持，请先复制再粘贴。';
let imageUploadSaving = false;
let imageUploadTesting = false;
let imageUploadTestSeq = 0;
let imageUploadTestKind: '' | 'pending' | 'ok' | 'error' = '';
let imageUploadTestText = '';

function renderImageUploadTestResult(): void {
  const el = document.getElementById('set-image-upload-test-result');
  if (!el) return;
  el.classList.remove('is-ok', 'is-error');
  if (!imageUploadTestKind) {
    el.classList.add('hidden');
    el.textContent = '';
    return;
  }
  el.classList.remove('hidden');
  if (imageUploadTestKind === 'ok') el.classList.add('is-ok');
  if (imageUploadTestKind === 'error') el.classList.add('is-error');
  el.textContent = imageUploadTestText;
}

function syncImageUploadTestButton(): void {
  const btn = $<HTMLButtonElement>('btn-image-upload-test');
  btn.disabled = wasSettingsLoadFailed() || imageUploadSaving || imageUploadTesting;
  btn.textContent = imageUploadTesting ? '正在测试…' : '测试连接';
}

function syncImageUploadControls({ keepPort = false } = {}): void {
  const fold = document.getElementById('set-image-upload-fold') as HTMLDetailsElement | null;
  const toggle = $<HTMLInputElement>('set-image-upload-enabled');
  const portInput = $<HTMLInputElement>('set-image-upload-port');
  const testBtn = $<HTMLButtonElement>('btn-image-upload-test');
  const hint = $('set-image-upload-hint');
  if (!toggle || !portInput || !testBtn) return;
  const settings = d().getSettings();
  const failed = wasSettingsLoadFailed();
  const { enabled, port } = resolveImageUploadConfig(settings, failed);
  if (fold) fold.open = enabled || fold.open;
  toggle.checked = enabled;
  toggle.disabled = failed || imageUploadSaving;
  if (!keepPort) portInput.value = String(port);
  portInput.disabled = failed || imageUploadSaving;
  syncImageUploadTestButton();
  if (hint) hint.textContent = failed ? '设置读取失败，本次本机图床自动上传已保持关闭' : IMAGE_UPLOAD_HINT_DEFAULT;
  $('set-image-upload-error').textContent = '';
  portInput.setAttribute('aria-invalid', 'false');
  renderImageUploadTestResult();
}

function setImageUploadTestResult(kind: '' | 'pending' | 'ok' | 'error', text: string): void {
  imageUploadTestKind = kind;
  imageUploadTestText = text;
  renderImageUploadTestResult();
}

function validateImageUploadPortField(): number | null {
  const input = $<HTMLInputElement>('set-image-upload-port');
  const errorEl = $('set-image-upload-error');
  const parsed = parseImageUploadPortInput(input.value);
  if (parsed === null) {
    errorEl.textContent = '端口请填 1024 到 65535 之间的整数';
    input.setAttribute('aria-invalid', 'true');
    return null;
  }
  errorEl.textContent = '';
  input.setAttribute('aria-invalid', 'false');
  return parsed;
}

async function setImageUploadEnabled(on: boolean): Promise<void> {
  if (imageUploadSaving) {
    syncImageUploadControls({ keepPort: true });
    return;
  }
  const settings = d().getSettings();
  if (wasSettingsLoadFailed()) {
    syncImageUploadControls();
    d().showToast('设置读取失败，本机图床自动上传已保持关闭');
    return;
  }
  if (!on) {
    // 关闭立即生效：先作废在途/排队任务并暂停新请求，再把关闭写入后端
    settings.imageUploadEnabled = false;
    imageUploadSaving = true;
    d().onImageUploadChangeStart?.('disable');
    d().onImageUploadChange?.();
    syncImageUploadControls();
    try {
      await bridge.settingsSet({ imageUploadEnabled: false });
    } catch {
      d().showToast('没能保存设置，请重试');
    } finally {
      imageUploadSaving = false;
      d().onImageUploadChangeEnd?.();
      syncImageUploadControls();
    }
    return;
  }
  // 开启前先核对当前端口输入：非法时阻止开启，保留错误提示与 aria-invalid，绝不写入开启状态
  const parsedPort = validateImageUploadPortField();
  if (parsedPort === null) {
    $<HTMLInputElement>('set-image-upload-enabled').checked = false;
    return;
  }
  // 开启必须等后端保存成功后再更新内存生效；合法端口与开关一起写入
  imageUploadSaving = true;
  syncImageUploadControls({ keepPort: true });
  try {
    await bridge.settingsSet({ imageUploadEnabled: true, imageUploadPort: parsedPort });
  } catch {
    imageUploadSaving = false;
    syncImageUploadControls({ keepPort: true });
    $('set-image-upload-error').textContent = '设置保存失败，未开启上传，请重试';
    d().showToast('没能保存设置，请重试');
    return;
  }
  settings.imageUploadEnabled = true;
  settings.imageUploadPort = parsedPort;
  imageUploadSaving = false;
  syncImageUploadControls();
  d().onImageUploadChange?.();
  d().showToast('已开启本机图床自动上传，仅对之后粘贴或拖进编辑区的新图片生效');
}

async function commitImageUploadPort(): Promise<void> {
  const parsed = validateImageUploadPortField();
  if (parsed === null) return;
  const settings = d().getSettings();
  const previous = resolveStoredImageUploadPort(settings.imageUploadPort);
  const input = $<HTMLInputElement>('set-image-upload-port');
  if (parsed === previous) {
    input.value = String(previous);
    return;
  }
  if (imageUploadSaving) return;
  // 端口改了：写入后端之前先作废旧批次与在途/排队任务，并暂停新上传请求
  imageUploadTestSeq++;
  imageUploadTesting = false;
  setImageUploadTestResult('', '');
  imageUploadSaving = true;
  d().onImageUploadChangeStart?.('port');
  syncImageUploadControls({ keepPort: true });
  const patch = previous === null
    ? { imageUploadEnabled: false, imageUploadPort: parsed }
    : { imageUploadPort: parsed };
  try {
    await bridge.settingsSet(patch);
  } catch {
    imageUploadSaving = false;
    d().onImageUploadChangeEnd?.();
    syncImageUploadControls({ keepPort: true });
    $('set-image-upload-error').textContent = '端口保存失败，输入的端口尚未生效，请重试';
    d().showToast('没能保存端口，仍使用原来的端口');
    return;
  }
  Object.assign(settings, patch);
  imageUploadSaving = false;
  d().onImageUploadChange?.();
  d().onImageUploadChangeEnd?.();
  syncImageUploadControls();
  d().showToast(`已改用端口 ${parsed}，正在上传的图片将继续使用本地地址`);
}

async function testImageUploadConnection(): Promise<void> {
  const parsed = validateImageUploadPortField();
  if (parsed === null) {
    setImageUploadTestResult('error', '端口请填 1024 到 65535 之间的整数');
    return;
  }
  if (imageUploadTesting) return;
  const seq = ++imageUploadTestSeq;
  imageUploadTesting = true;
  syncImageUploadTestButton();
  setImageUploadTestResult('pending', '正在测试本机服务是否有响应…');
  let res: Awaited<ReturnType<typeof bridge.testImageUploadConnection>>;
  try {
    res = await bridge.testImageUploadConnection(parsed);
  } catch {
    res = { ok: false, code: 'network_error', message: '' };
  }
  if (seq !== imageUploadTestSeq) return;
  imageUploadTesting = false;
  syncImageUploadTestButton();
  if (res.ok && res.code === 'alive') {
    setImageUploadTestResult('ok', '连接成功：本机服务有响应，尚未验证图床账号，可粘贴一张图片试传。');
  } else if (res.code === 'connection_refused') {
    setImageUploadTestResult('error', '没有连上：请确认 PicGo 或 PicList 已启动，并核对软件里显示的服务端口。');
  } else if (res.code === 'timeout') {
    setImageUploadTestResult('error', '连接超时：本机服务暂时没有响应，请稍后再试。');
  } else if (res.code === 'incompatible') {
    setImageUploadTestResult('error', '这个端口有响应，但不是 PicGo 或 PicList 的服务，请检查端口。');
  } else if (res.code === 'invalid_port') {
    setImageUploadTestResult('error', '端口请填 1024 到 65535 之间的整数');
  } else {
    setImageUploadTestResult('error', '测试连接失败：请确认本机服务已启动后重试。');
  }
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
  syncImageUploadControls();
  syncWindowsOpenModeControls();
}

export async function openSettingsDialog(tab: SettingsTab = 'appearance'): Promise<void> {
  imageUploadTestSeq++;
  imageUploadTesting = false;
  imageUploadTestKind = '';
  imageUploadTestText = '';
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
  const imageUploadToggle = document.getElementById('set-image-upload-enabled') as HTMLInputElement | null;
  const imageUploadPort = document.getElementById('set-image-upload-port') as HTMLInputElement | null;
  // 鼠标按下后端口可能先触发 change，等开关切换时一起保存。滑出松手时补存端口。
  let press: AbortController | undefined;
  const startPress = (event: MouseEvent) => {
    if (event.button !== 0 || !imageUploadPort || document.activeElement !== imageUploadPort
      || imageUploadToggle?.checked || imageUploadToggle?.disabled || press) return;
    const saved = resolveStoredImageUploadPort(d().getSettings().imageUploadPort);
    if (imageUploadPort.value === String(saved)) return;
    const current = new AbortController();
    press = current;
    const { signal } = current;
    const cancel = () => {
      if (signal.aborted) return;
      current.abort();
      press = undefined;
      void commitImageUploadPort();
    };
    // click 和关联标签转发的 change 都在 mouseup 之后，留到下一轮再判断是否取消。
    window.addEventListener('mouseup', () => setTimeout(cancel, 0), { capture: true, once: true, signal });
    window.addEventListener('blur', cancel, { signal });
    window.addEventListener('pointercancel', cancel, { signal });
    $('settings-dialog').addEventListener('close', cancel, { signal });
  };
  imageUploadToggle?.addEventListener('mousedown', startPress);
  imageUploadToggle?.labels?.forEach(label => label.addEventListener('mousedown', startPress));
  imageUploadToggle?.addEventListener('change', () => {
    press?.abort();
    press = undefined;
    void setImageUploadEnabled(imageUploadToggle.checked);
  });
  imageUploadPort?.addEventListener('change', () => {
    if (!press) void commitImageUploadPort();
  });
  imageUploadPort?.addEventListener('input', () => {
    imageUploadTestSeq++;
    imageUploadTesting = false;
    syncImageUploadTestButton();
    setImageUploadTestResult('', '');
    validateImageUploadPortField();
  });
  document.getElementById('btn-image-upload-test')?.addEventListener('click', () => void testImageUploadConnection());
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
