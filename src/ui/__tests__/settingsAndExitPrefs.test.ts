import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { createBlueEditor } from '../../editor/createEditor';
import type { AppSettings, ImageUploadResult, SavedAssetForUpload } from '../../services/bridge';
import type { ImageUploadController } from '../imageUpload';
import { $ } from '../dom';

const rawIndex = readFileSync('index.html', 'utf8');
const page = new DOMParser().parseFromString(rawIndex, 'text/html');
const bootCode = readFileSync('public/boot.js', 'utf8');
const LS_SIDEBAR = 'blue-editor:boot-sidebar';
const LS_IMMERSIVE = 'blue-editor:boot-immersive';
const LS_OUTLINE_DOCK = 'blue-editor:boot-outline-dock';
const LS_SIDEBAR_WIDTH = 'blue-editor:boot-sidebar-width';
const cleanup: (() => void)[] = [];
let savedInnerWidth: PropertyDescriptor | undefined;

/** 在指定视口宽度下执行真实的 public/boot.js */
function runBootScriptAt(width: number, win: unknown = window) {
  if (!savedInnerWidth) savedInnerWidth = Object.getOwnPropertyDescriptor(window, 'innerWidth');
  Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: width });
  runBootScript(win);
}

function setViewportWidth(width: number) {
  if (!savedInnerWidth) savedInnerWidth = Object.getOwnPropertyDescriptor(window, 'innerWidth');
  Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: width });
}

const cssSidebarWidth = () => parseFloat(document.documentElement.style.getPropertyValue('--sidebar-width')) || 248;
const layoutRect = (width: number, left = 0) => ({
  left, top: 0, right: left + width, bottom: 800, width, height: 800, x: left, y: 0, toJSON: () => ({}),
}) as DOMRect;

const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms);
async function flush(times = 12) {
  for (let i = 0; i < times; i++) await vi.advanceTimersByTimeAsync(0);
}
const box = (id: string) => $<HTMLInputElement>(id);
function toggle(id: string, checked: boolean) {
  const el = box(id);
  el.checked = checked;
  el.dispatchEvent(new Event('change'));
}
function editSource(value: string) {
  const el = $<HTMLTextAreaElement>('source-editor');
  el.value = value;
  el.dispatchEvent(new Event('input'));
}
const closeShortcut = () => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'w', ctrlKey: true }));

function runBootScript(win: unknown = window) {
  new Function('window', 'document', bootCode)(win, document);
}

beforeEach(() => {
  document.body.replaceChildren(...page.body.cloneNode(true).childNodes);
  document.querySelectorAll('dialog').forEach(dlg => {
    dlg.showModal = () => { dlg.open = true; };
    dlg.close = () => { dlg.open = false; dlg.dispatchEvent(new Event('close')); };
  });
  localStorage.clear();
});

afterEach(() => {
  cleanup.splice(0).reverse().forEach(fn => fn());
  document.body.replaceChildren();
  document.body.className = '';
  document.documentElement.className = '';
  document.documentElement.removeAttribute('style');
  if (savedInnerWidth) { Object.defineProperty(window, 'innerWidth', savedInnerWidth); savedInnerWidth = undefined; }
  delete document.documentElement.dataset.skin;
  delete document.documentElement.dataset.immersiveWing;
  delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
  localStorage.clear();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.resetModules();
});

interface BootOptions {
  desktop?: boolean;
  tauri?: boolean;
  windows?: boolean;
  startupFiles?: string[];
  contents?: Record<string, string>;
  failBoot?: boolean;
  motion?: boolean;
  /** 测真实 bridge.settingsGet / settingsReadRaw 与 wasSettingsLoadFailed 状态，不绕过启动加载标志 */
  realSettings?: boolean;
  /** 模拟启动读取设置直接失败（损坏配置） */
  settingsFail?: boolean;
  /** 模拟 #workspace 与 #sidebar 的实测宽度；左栏宽度省略时读取当前 --sidebar-width */
  layout?: { workspaceWidth: number; sidebarWidth?: number };
}

async function boot(settings: AppSettings = {}, opts: BootOptions = {}) {
  const media = Object.assign(new EventTarget(), { matches: false });
  vi.stubGlobal('matchMedia', (query?: string) => {
    // 仅「减少动态效果」查询按需放行过渡动画，其余查询（如深色模式）保持 false
    if (opts.motion && String(query).includes('prefers-reduced-motion')) {
      return Object.assign(new EventTarget(), { matches: true });
    }
    return media;
  });
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  vi.stubGlobal('requestAnimationFrame', () => 0);
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
  // jsdom 没有实现 Range 的布局矩形，补一个空矩形让 ProseMirror 的光标定位可运行
  if (!Range.prototype.getClientRects) Range.prototype.getClientRects = () => [] as unknown as DOMRectList;
  if (!Range.prototype.getBoundingClientRect) {
    Range.prototype.getBoundingClientRect = () => ({
      top: 0, left: 0, bottom: 0, right: 0, width: 0, height: 0, x: 0, y: 0, toJSON: () => ({}),
    }) as DOMRect;
  }
  for (const target of [window as EventTarget, document as EventTarget]) {
    const add = target.addEventListener.bind(target);
    vi.spyOn(target, 'addEventListener').mockImplementation((type, listener, options) => {
      cleanup.push(() => target.removeEventListener(type, listener, options));
      add(type, listener, options);
    });
  }
  const runtime = await import('../../services/bridge');
  const { bridge } = runtime;
  const prefs: AppSettings = { autoSave: false, autoCheckUpdate: false, ...settings };
  let settingsGetImpl = async (): Promise<unknown> => {
    if (opts.settingsFail) throw new Error('模拟配置损坏');
    return prefs;
  };
  let tauriInvoke: ReturnType<typeof vi.fn> | undefined;
  let settingsGet: ReturnType<typeof vi.spyOn> | undefined;
  if (opts.realSettings) {
    tauriInvoke = vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === 'settings_get') return settingsGetImpl();
      switch (cmd) {
        case 'session_is_owner': return true;
        case 'get_app_version': return '1.9.5';
        case 'list_dir': return { path: String(args?.dir ?? ''), dirs: [], files: [] };
        default: return undefined;
      }
    });
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {
      invoke: tauriInvoke,
      transformCallback: () => 1,
      unregisterCallback: () => {},
      metadata: { currentWindow: { label: 'main' }, currentWebview: { label: 'main' } },
    };
    vi.spyOn(bridge, 'onOpenFiles').mockResolvedValue(() => {});
    vi.spyOn(bridge, 'onNativeFileDrop').mockResolvedValue(() => {});
    vi.spyOn(bridge, 'getAppVersion').mockResolvedValue('1.9.5');
    vi.spyOn(bridge, 'watchFile').mockResolvedValue(undefined);
    vi.spyOn(bridge, 'unwatchFile').mockResolvedValue(undefined);
  } else {
    settingsGet = vi.spyOn(bridge, 'settingsGet').mockResolvedValue(prefs);
  }
  const settingsReadRaw = opts.realSettings ? undefined : vi.spyOn(bridge, 'settingsReadRaw').mockResolvedValue(prefs);
  const setSettingsGetImpl = (impl: () => Promise<unknown>) => { settingsGetImpl = impl; };
  const saveSettings = vi.spyOn(bridge, 'settingsSet').mockResolvedValue(undefined);
  const windowsTake = vi.spyOn(bridge, 'windowsTakeOpenFiles').mockResolvedValue([]);
  const windowsClosing = vi.spyOn(bridge, 'windowsSetClosing').mockResolvedValue(true);
  if (opts.tauri !== undefined) vi.spyOn(bridge, 'isTauri').mockReturnValue(opts.tauri);
  if (opts.windows !== undefined) vi.spyOn(bridge, 'isWindows').mockReturnValue(opts.windows);
  vi.spyOn(bridge, 'consumeStartupFiles').mockResolvedValue(opts.startupFiles ?? []);
  vi.spyOn(bridge, 'draftList').mockResolvedValue([]);
  vi.spyOn(bridge, 'draftSave').mockResolvedValue(undefined);
  const draftClear = vi.spyOn(bridge, 'draftClear').mockResolvedValue(undefined);
  vi.spyOn(bridge, 'themesList').mockResolvedValue([]);
  let closeHandler: ((ev: { preventDefault: () => void }) => void | Promise<void>) | null = null;
  vi.spyOn(bridge, 'onWindowCloseRequested').mockImplementation(async cb => {
    closeHandler = cb as typeof closeHandler;
    return () => {};
  });
  const saveSession = vi.spyOn(bridge, 'sessionSave').mockResolvedValue(true);
  const error = opts.failBoot ? vi.spyOn(console, 'error').mockImplementation(() => {}) : undefined;
  if (opts.failBoot) {
    vi.spyOn(bridge, 'onExternalFileChanged').mockRejectedValue(new Error('模拟启动异常'));
  } else {
    vi.spyOn(bridge, 'onExternalFileChanged').mockResolvedValue(() => {});
  }
  if (opts.desktop) vi.spyOn(bridge, 'isDesktop').mockReturnValue(true);
  const read = vi.spyOn(bridge, 'readTextFile').mockImplementation(async (path: string) => ({
    path,
    name: path.split('/').pop() || path,
    content: opts.contents?.[path] ?? '原文\n',
    eol: 'LF' as const,
    encoding: 'utf8',
    fingerprint: 'a',
  }));
  const write = vi.spyOn(bridge, 'writeTextFile').mockResolvedValue({ fingerprint: 'b', snapshotStatus: 'saved' });
  const destroy = vi.spyOn(bridge, 'windowDestroy').mockResolvedValue(undefined);
  const win = window as unknown as {
    __blueV1?: {
      editor: ReturnType<typeof createBlueEditor>;
      imageUpload: ImageUploadController;
      openSettingsDialog: (tab?: string) => Promise<void>;
      openPublishDialog: (tab?: string) => void;
      openFileByPath: (path: string) => Promise<unknown>;
      openCmdPalette: (query?: string) => void;
      getMarkdown: () => string;
    };
  };
  delete win.__blueV1;
  const layoutState = opts.layout
    ? { workspaceWidth: opts.layout.workspaceWidth, sidebarWidth: opts.layout.sidebarWidth }
    : null;
  if (layoutState) {
    $('workspace').getBoundingClientRect = () => layoutRect(layoutState.workspaceWidth);
    $('sidebar').getBoundingClientRect = () => layoutRect(layoutState.sidebarWidth ?? cssSidebarWidth());
  }
  /** 运行中改变模拟的工作区/左栏宽度，并像真实浏览器一样触发一次尺寸观察 */
  const setLayout = async (next: { workspaceWidth?: number; sidebarWidth?: number }) => {
    if (!layoutState) throw new Error('本次启动未启用布局模拟');
    if (next.workspaceWidth !== undefined) layoutState.workspaceWidth = next.workspaceWidth;
    if (next.sidebarWidth !== undefined) layoutState.sidebarWidth = next.sidebarWidth;
    window.dispatchEvent(new Event('resize'));
    await Promise.resolve();
    await Promise.resolve();
  };
  const requestClose = async () => {
    expect(closeHandler).toBeTruthy();
    await closeHandler!({ preventDefault() {} });
  };
  await import('../../main');
  if (opts.failBoot) {
    await vi.waitFor(() => expect(error).toHaveBeenCalled());
    vi.useFakeTimers();
    return { runtime, bridge, app: undefined as never, prefs, settingsGet, settingsReadRaw, setSettingsGetImpl, tauriInvoke, saveSettings, saveSession, write, read, destroy, draftClear, media, error, windowsTake, windowsClosing, setLayout, requestClose };
  }
  await vi.waitFor(() => expect(win.__blueV1).toBeTruthy());
  const app = win.__blueV1!;
  app.editor.editor.view.setProps({ handleScrollToSelection: () => true });
  cleanup.push(() => app.editor.destroy());
  vi.useFakeTimers();
  return { runtime, bridge, app, prefs, settingsGet, settingsReadRaw, setSettingsGetImpl, tauriInvoke, saveSettings, saveSession, write, read, destroy, draftClear, media, error, windowsTake, windowsClosing, setLayout, requestClose };
}
describe('设置中心轻整理', () => {
  it('严格保持 3 个页签，第二个页签更名为「写作与文件」', () => {
    const tabs = [...page.querySelectorAll<HTMLElement>('.settab')];
    expect(tabs.map(tab => [tab.dataset.set, tab.textContent])).toEqual([
      ['appearance', '外观与主题'],
      ['writing', '写作与文件'],
      ['about', '更新与关于'],
    ]);
    for (const id of ['set-pane-appearance', 'set-pane-writing', 'set-pane-about']) {
      expect(page.getElementById(id)).toBeTruthy();
    }
  });

  it('「外观与主题」分为 4 个清晰小节，界面显示与高级外观就位', () => {
    const pane = page.getElementById('set-pane-appearance')!;
    const sections = [...pane.querySelectorAll(':scope > .set-section')];
    expect(sections).toHaveLength(4);

    const [skin, typography, display, advanced] = sections;
    expect(sections.map(section => section.querySelector('.set-section-title')!.textContent)).toEqual([
      '皮肤与明暗', '正文排版', '界面显示', '高级外观',
    ]);
    expect(skin.querySelector('.set-section-title')!.textContent).toBe('皮肤与明暗');
    expect(skin.querySelectorAll('.skin-card')).toHaveLength(6);
    expect(skin.querySelector('#set-theme-follow-system')).toBeTruthy();
    expect(skin.querySelector('#set-light-skin')).toBeTruthy();
    expect(skin.querySelector('#set-dark-skin')).toBeTruthy();

    expect(typography.querySelector('.set-section-title')!.textContent).toBe('正文排版');
    expect(typography.querySelector('#set-font-size')).toBeTruthy();
    expect(typography.querySelectorAll('[data-set-lh]')).toHaveLength(3);
    expect(typography.querySelector('#set-editor-width')).toBeTruthy();
    expect(typography.querySelector('#set-editor-full-width')).toBeTruthy();

    expect(display.querySelector('.set-section-title')!.textContent).toBe('界面显示');
    expect([...display.querySelectorAll<HTMLElement>('[data-wing]')].map(btn => btn.dataset.wing)).toEqual(['mist', 'desk']);
    expect(display.querySelector('#set-show-publish')).toBeTruthy();
    expect(display.querySelector('#set-show-reading-time')).toBeTruthy();
    expect(display.querySelector('.set-note')!.textContent).toBe(
      '侧边栏、专注模式和打字机模式可直接在顶栏、底栏「写作偏好」或 Ctrl+K 中切换，软件会自动记住上次状态。'
    );

    const fold = advanced.querySelector('details.set-fold')!;
    expect(fold).toBeTruthy();
    expect(fold.hasAttribute('open')).toBe(false);
    expect(fold.querySelector('summary')!.textContent).toBe('自定义 CSS 主题与附加样式（高级）');
    expect(fold.querySelector('#set-theme-select')).toBeTruthy();
    expect(fold.querySelector('#set-custom-css')).toBeTruthy();
  });

  it('「写作与文件」分为编辑与保存、启动与关闭、图片保存 3 个小节，新开关默认关闭', () => {
    const pane = page.getElementById('set-pane-writing')!;
    const sections = [...pane.querySelectorAll(':scope > .set-section')];
    expect(sections.map(section => section.querySelector('.set-section-title')!.textContent)).toEqual([
      '编辑与保存', '启动与关闭', '图片保存',
    ]);

    const [save, startup, assets] = sections;
    expect([...save.querySelectorAll('.set-toggle input')].map(el => el.id)).toEqual(['set-soft-line-breaks', 'set-auto-save']);
    expect([...startup.querySelectorAll('.set-toggle input')].map(el => el.id)).toEqual([
      'set-restore-session', 'set-launch-immersive', 'set-close-last-tab-exits',
    ]);

    const immersiveLabel = box('set-launch-immersive').closest('label')!;
    expect(immersiveLabel.querySelector('strong')!.textContent).toBe('启动时默认进入沉浸模式');
    expect(immersiveLabel.querySelector('small')!.textContent).toBe('打开软件时收起侧边栏并精简顶栏与底栏，专注阅读或写作，按 F11 可随时退出');
    expect(box('set-launch-immersive').hasAttribute('checked')).toBe(false);
    expect(box('set-launch-immersive').checked).toBe(false);

    const exitLabel = box('set-close-last-tab-exits').closest('label')!;
    expect(exitLabel.querySelector('strong')!.textContent).toBe('关闭最后一个标签页时直接退出应用');
    expect(exitLabel.querySelector('small')!.textContent).toBe(
      '看完文档按关闭键即可直接退出，不再自动新建空白「未命名.md」（有未保存修改时仍会先确认）'
    );
    expect(box('set-close-last-tab-exits').hasAttribute('checked')).toBe(false);
    expect(box('set-close-last-tab-exits').checked).toBe(false);

    expect(assets.querySelectorAll('[data-asset-mode]')).toHaveLength(2);
    expect(assets.querySelector('#set-asset-name')).toBeTruthy();
    expect(assets.querySelector('#asset-hint')).toBeTruthy();
  });

  it('移除 4 处冗余控件，但顶栏与底栏的对应入口原样保留', () => {
    for (const id of ['set-focus-mode', 'set-typewriter-mode', 'set-sidebar', 'btn-about-open-themes']) {
      expect(page.getElementById(id)).toBeNull();
    }
    expect(page.getElementById('btn-focus')).toBeTruthy();
    expect(page.getElementById('btn-typewriter')).toBeTruthy();
    expect(page.getElementById('btn-sidebar')).toBeTruthy();
    expect(page.getElementById('width-popover')!.querySelectorAll('[data-wing]')).toHaveLength(2);
  });

  it('首屏脚本只引用同源 /boot.js，没有内联脚本，高级折叠样式独立于正文 details', () => {
    const scripts = [...page.querySelectorAll('script')];
    expect(scripts.map(script => script.getAttribute('src'))).toEqual(['/boot.js', '/src/main.ts']);
    expect(scripts.every(script => !script.textContent?.trim())).toBe(true);
    expect(page.head.querySelector('script[src="/boot.js"]')).toBeTruthy();
    const css = readFileSync('src/styles/app.css', 'utf8');
    expect(css).toContain('html.boot-sidebar-hidden #sidebar');
    expect(css).toContain('html.boot-immersive #topbar');
    expect(css).toContain('.set-fold > summary');
    expect(css).toMatch(/\.raw-html-block-preview details\s*\{[^}]*margin: 0\.9em 0;/);
  });
});

describe('public/boot.js 首帧防闪标记', () => {
  it('按缓存添加侧边栏隐藏与沉浸首帧类名', () => {
    localStorage.setItem(LS_SIDEBAR, '0');
    localStorage.setItem(LS_IMMERSIVE, '1');
    runBootScript();
    expect(document.documentElement.classList.contains('boot-sidebar-hidden')).toBe(true);
    expect(document.documentElement.classList.contains('boot-immersive')).toBe(true);
  });

  it('缓存为 1 / 0 或未设置时不添加任何类', () => {
    runBootScript();
    expect(document.documentElement.classList.contains('boot-sidebar-hidden')).toBe(false);
    expect(document.documentElement.classList.contains('boot-immersive')).toBe(false);
    localStorage.setItem(LS_SIDEBAR, '1');
    localStorage.setItem(LS_IMMERSIVE, '0');
    runBootScript();
    expect(document.documentElement.classList.contains('boot-sidebar-hidden')).toBe(false);
    expect(document.documentElement.classList.contains('boot-immersive')).toBe(false);
  });

  it('localStorage 不可用时安静跳过', () => {
    const blocked = { get localStorage() { throw new Error('denied'); } };
    expect(() => runBootScript(blocked)).not.toThrow();
    expect(document.documentElement.classList.contains('boot-sidebar-hidden')).toBe(false);
    expect(document.documentElement.classList.contains('boot-immersive')).toBe(false);
  });
});

describe('启动与退出偏好', () => {
  it('设置中心回显两个新开关，切换后保存偏好并同步首帧缓存，不打断当前界面', async () => {
    const { app, saveSettings, prefs } = await boot();
    await app.openSettingsDialog('writing');
    expect(box('set-launch-immersive').checked).toBe(false);
    expect(box('set-close-last-tab-exits').checked).toBe(false);
    expect(localStorage.getItem(LS_IMMERSIVE)).toBe('0');

    toggle('set-launch-immersive', true);
    await flush();
    expect(prefs.launchImmersive).toBe(true);
    expect(saveSettings).toHaveBeenCalledWith({ launchImmersive: true });
    expect(localStorage.getItem(LS_IMMERSIVE)).toBe('1');
    expect(document.body.classList.contains('immersive-mode')).toBe(false);
    expect($<HTMLDialogElement>('settings-dialog').open).toBe(true);

    toggle('set-launch-immersive', false);
    await flush();
    expect(prefs.launchImmersive).toBe(false);
    expect(saveSettings).toHaveBeenLastCalledWith({ launchImmersive: false });
    expect(localStorage.getItem(LS_IMMERSIVE)).toBe('0');

    toggle('set-close-last-tab-exits', true);
    await flush();
    expect(prefs.closeLastTabExits).toBe(true);
    expect(saveSettings).toHaveBeenLastCalledWith({ closeLastTabExits: true });
    toggle('set-close-last-tab-exits', false);
    await flush();
    expect(prefs.closeLastTabExits).toBe(false);
    expect(saveSettings).toHaveBeenLastCalledWith({ closeLastTabExits: false });
  });

  it('已保存的两个偏好会在设置中心与启动缓存中正确回显', async () => {
    const { app } = await boot({ launchImmersive: true, closeLastTabExits: true });
    expect(localStorage.getItem(LS_IMMERSIVE)).toBe('1');
    await app.openSettingsDialog('writing');
    expect(box('set-launch-immersive').checked).toBe(true);
    expect(box('set-close-last-tab-exits').checked).toBe(true);
  });

  it('启动默认沉浸模式生效：老用户侧边栏、专注、打字机与沉浸两翼记忆照常恢复，F11 可退出', async () => {
    localStorage.setItem(LS_IMMERSIVE, '1');
    localStorage.setItem(LS_SIDEBAR, '0');
    runBootScript();
    const { app } = await boot({
      launchImmersive: true, sidebar: false, focusMode: true, typewriterMode: true, immersiveWing: 'desk',
    });
    expect(document.body.classList.contains('immersive-mode')).toBe(true);
    expect($('btn-immersive').querySelector('span')!.textContent).toBe('退出沉浸');
    expect($('btn-immersive').getAttribute('aria-label')).toBe('退出沉浸');
    expect($('sidebar').inert).toBe(true);
    expect($('sidebar').classList.contains('hidden')).toBe(true);
    expect($('btn-sidebar').classList.contains('active')).toBe(false);
    expect(document.body.classList.contains('focus-mode')).toBe(true);
    expect($('btn-focus').getAttribute('aria-checked')).toBe('true');
    expect(document.body.classList.contains('typewriter-mode')).toBe(true);
    expect($('btn-typewriter').getAttribute('aria-checked')).toBe('true');
    expect(document.documentElement.dataset.immersiveWing).toBe('desk');
    document.querySelectorAll<HTMLElement>('[data-wing="desk"]').forEach(btn => expect(btn.classList.contains('active')).toBe(true));
    expect(document.documentElement.classList.contains('boot-sidebar-hidden')).toBe(false);
    expect(document.documentElement.classList.contains('boot-immersive')).toBe(false);
    expect(localStorage.getItem(LS_IMMERSIVE)).toBe('1');
    expect(localStorage.getItem(LS_SIDEBAR)).toBe('0');

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'F11' }));
    expect(document.body.classList.contains('immersive-mode')).toBe(false);
    expect($('btn-immersive').querySelector('span')!.textContent).toBe('沉浸');
    expect($('sidebar').inert).toBe(false);
    expect($('sidebar').classList.contains('hidden')).toBe(true);
  });

  it('缓存与 settings.json 不一致时，启动完成会按真实状态纠正并撤下防闪类', async () => {
    localStorage.setItem(LS_SIDEBAR, '0');
    localStorage.setItem(LS_IMMERSIVE, '1');
    runBootScript();
    expect(document.documentElement.classList.contains('boot-sidebar-hidden')).toBe(true);
    expect(document.documentElement.classList.contains('boot-immersive')).toBe(true);
    await boot({ launchImmersive: false, sidebar: true });
    expect(document.documentElement.classList.contains('boot-sidebar-hidden')).toBe(false);
    expect(document.documentElement.classList.contains('boot-immersive')).toBe(false);
    expect(document.body.classList.contains('immersive-mode')).toBe(false);
    expect($('sidebar').classList.contains('hidden')).toBe(false);
    expect(localStorage.getItem(LS_SIDEBAR)).toBe('1');
    expect(localStorage.getItem(LS_IMMERSIVE)).toBe('0');
  });

  it('切换侧边栏会同步刷新首帧缓存', async () => {
    await boot();
    expect(localStorage.getItem(LS_SIDEBAR)).toBe('1');
    $('btn-sidebar').click();
    expect($('sidebar').classList.contains('hidden')).toBe(true);
    expect(localStorage.getItem(LS_SIDEBAR)).toBe('0');
    $('btn-sidebar').click();
    expect($('sidebar').classList.contains('hidden')).toBe(false);
    expect(localStorage.getItem(LS_SIDEBAR)).toBe('1');
  });

  it('隐藏侧边栏后按 Ctrl+Shift+F 临时展开，不污染下次启动的首帧缓存', async () => {
    await boot();
    $('btn-sidebar').click();
    expect($('sidebar').classList.contains('hidden')).toBe(true);
    expect(localStorage.getItem(LS_SIDEBAR)).toBe('0');
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'F', ctrlKey: true, shiftKey: true }));
    await flush();
    expect($('sidebar').classList.contains('hidden')).toBe(false);
    expect(localStorage.getItem(LS_SIDEBAR)).toBe('0');
  });

  it('启动默认沉浸跳过位移动画且无异常，撤下防闪类后再同步布局，按 F11 仍可正常退出', async () => {
    localStorage.setItem(LS_IMMERSIVE, '1');
    runBootScript();
    const panes = $('panes');
    const animate = vi.fn(() => ({ cancel() {}, onfinish: null } as unknown as Animation));
    Object.defineProperty(panes, 'animate', { configurable: true, writable: true, value: animate });
    vi.spyOn(panes, 'getBoundingClientRect').mockImplementation(() => {
      const left = document.body.classList.contains('immersive-mode') ? 0 : 240;
      return {
        left, top: 0, right: left + 800, bottom: 600, width: 800, height: 600, x: left, y: 0, toJSON: () => ({}),
      } as DOMRect;
    });
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { app } = await boot({ launchImmersive: true, sidebar: true }, { motion: true });
    expect(document.body.classList.contains('immersive-mode')).toBe(true);
    expect(document.documentElement.classList.contains('boot-immersive')).toBe(false);
    expect(document.documentElement.classList.contains('boot-sidebar-hidden')).toBe(false);
    expect(error).not.toHaveBeenCalled();
    expect(animate).not.toHaveBeenCalled();
    expect($('btn-immersive').querySelector('span')!.textContent).toBe('退出沉浸');
    expect(app).toBeTruthy();

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'F11' }));
    expect(document.body.classList.contains('immersive-mode')).toBe(false);
    expect($('btn-immersive').querySelector('span')!.textContent).toBe('沉浸');
    expect($('sidebar').inert).toBe(false);
    expect(animate).toHaveBeenCalledTimes(1);
  });

  it('bootstrap 异常兜底也会移除 boot-* 标记，避免界面元素永久隐藏', async () => {
    document.documentElement.classList.add('boot-sidebar-hidden', 'boot-immersive');
    const { error } = await boot({}, { failBoot: true });
    expect(error).toHaveBeenCalled();
    expect(document.documentElement.classList.contains('boot-sidebar-hidden')).toBe(false);
    expect(document.documentElement.classList.contains('boot-immersive')).toBe(false);
  });

  it('bootstrap 异常兜底同时清掉右栏占位与临时宽度，把列表归还左栏并恢复默认文件页', async () => {
    document.documentElement.classList.add('boot-sidebar-hidden', 'boot-immersive', 'boot-outline-right');
    document.documentElement.style.setProperty('--boot-sidebar-width', '300px');
    document.documentElement.style.setProperty('--sidebar-width', '300px');
    const { error } = await boot({ outlineDock: 'right' }, { failBoot: true });
    expect(error).toHaveBeenCalled();
    expect(document.documentElement.classList.contains('boot-outline-right')).toBe(false);
    expect(document.documentElement.classList.contains('boot-immersive')).toBe(false);
    expect(document.documentElement.style.getPropertyValue('--boot-sidebar-width')).toBe('');
    expect($('outline-dock').classList.contains('hidden')).toBe(true);
    expect($('outline-dock').hasAttribute('inert')).toBe(true);
    expect($('outline-list').parentElement?.id).toBe('pane-outline');
    expect($('workspace').style.getPropertyValue('--outline-reserve')).toBe('0px');
    expect($('pane-files').classList.contains('hidden')).toBe(false);
    expect($('pane-outline').classList.contains('hidden')).toBe(true);
    expect($('pane-search').classList.contains('hidden')).toBe(true);
    expect(document.querySelector('.stab.active')?.getAttribute('data-pane')).toBe('files');
  });

  it('启动异常清理后尺寸回调不再挤出空右栏：列表留在左栏、右栏隐藏、无预留、左侧大纲页签可见', async () => {
    const { error, setLayout } = await boot(
      { outlineDock: 'right', sidebar: true, sidebarWidth: 248 },
      { failBoot: true, layout: { workspaceWidth: 1366, sidebarWidth: 248 } },
    );
    expect(error).toHaveBeenCalled();
    expect($('outline-list').parentElement?.id).toBe('pane-outline');
    expect($('outline-dock').classList.contains('hidden')).toBe(true);
    expect($('workspace').style.getPropertyValue('--outline-reserve')).toBe('0px');
    expect(document.getElementById('tab-outline')!.classList.contains('hidden')).toBe(false);

    // 兜底态下工作区宽度变化触发 resize 与布局微任务：不再按右侧偏好摆放空右栏
    await setLayout({ workspaceWidth: 1367 });
    await Promise.resolve();
    await Promise.resolve();
    expect($('outline-list').parentElement?.id).toBe('pane-outline');
    expect($('outline-dock').classList.contains('hidden')).toBe(true);
    expect($('outline-dock').hasAttribute('inert')).toBe(true);
    expect($('workspace').style.getPropertyValue('--outline-reserve')).toBe('0px');
    expect(document.getElementById('tab-outline')!.classList.contains('hidden')).toBe(false);
    expect(document.querySelector('.stab.active')?.getAttribute('data-pane')).toBe('files');
    expect($('pane-files').classList.contains('hidden')).toBe(false);
    expect($('pane-outline').classList.contains('hidden')).toBe(true);
  });
});

describe('public/boot.js 右侧大纲首帧占位', () => {
  const root = () => document.documentElement;

  it('缓存命中且宽窗非沉浸：加占位类并写入临时左栏宽度', () => {
    localStorage.setItem(LS_SIDEBAR, '1');
    localStorage.setItem(LS_IMMERSIVE, '0');
    localStorage.setItem(LS_OUTLINE_DOCK, 'right');
    localStorage.setItem(LS_SIDEBAR_WIDTH, '248');
    runBootScriptAt(1366);
    expect(root().classList.contains('boot-outline-right')).toBe(true);
    expect(root().style.getPropertyValue('--boot-sidebar-width')).toBe('248px');
  });

  it('左栏收起时按 0 计算左宽且不写临时宽度：968 达标，967 与 610 不占位', () => {
    localStorage.setItem(LS_SIDEBAR, '0');
    localStorage.setItem(LS_OUTLINE_DOCK, 'right');
    localStorage.setItem(LS_SIDEBAR_WIDTH, '520');
    runBootScriptAt(968);
    expect(root().classList.contains('boot-outline-right')).toBe(true);
    expect(root().style.getPropertyValue('--boot-sidebar-width')).toBe('');
    root().className = '';
    root().removeAttribute('style');
    runBootScriptAt(967);
    expect(root().classList.contains('boot-outline-right')).toBe(false);
    root().className = '';
    runBootScriptAt(610);
    expect(root().classList.contains('boot-outline-right')).toBe(false);
  });

  it('启动沉浸优先：即使缓存为右停靠也不添加占位类', () => {
    localStorage.setItem(LS_IMMERSIVE, '1');
    localStorage.setItem(LS_OUTLINE_DOCK, 'right');
    localStorage.setItem(LS_SIDEBAR_WIDTH, '248');
    runBootScriptAt(1600);
    expect(root().classList.contains('boot-immersive')).toBe(true);
    expect(root().classList.contains('boot-outline-right')).toBe(false);
    expect(root().style.getPropertyValue('--boot-sidebar-width')).toBe('248px');
  });

  it('宽度缺失或非法按 248 计算；合法宽度 520 在 1216 宽时放不下', () => {
    localStorage.setItem(LS_OUTLINE_DOCK, 'right');
    for (const raw of [null, '', 'abc', '248.5', '179', '521', '0', '-5']) {
      root().className = '';
      root().removeAttribute('style');
      if (raw === null) localStorage.removeItem(LS_SIDEBAR_WIDTH);
      else localStorage.setItem(LS_SIDEBAR_WIDTH, raw);
      runBootScriptAt(1216); // 1216 - 248 = 968 恰好达标
      expect(root().classList.contains('boot-outline-right'), String(raw)).toBe(true);
    }
    root().className = '';
    root().removeAttribute('style');
    localStorage.setItem(LS_SIDEBAR_WIDTH, '520');
    runBootScriptAt(1216); // 左宽 min(520, 0.45×1216=547.2) = 520 → 696 < 968
    expect(root().classList.contains('boot-outline-right')).toBe(false);
    expect(root().style.getPropertyValue('--boot-sidebar-width')).toBe('520px');
  });

  it('1500 宽且宽左栏 520 时恰好达标，1400 或 760 宽不占位', () => {
    localStorage.setItem(LS_OUTLINE_DOCK, 'right');
    localStorage.setItem(LS_SIDEBAR_WIDTH, '520');
    runBootScriptAt(1500); // 1500 - 520 = 980 ≥ 968
    expect(root().classList.contains('boot-outline-right')).toBe(true);
    root().className = '';
    root().removeAttribute('style');
    runBootScriptAt(1400); // 1400 - 520 = 880 < 968
    expect(root().classList.contains('boot-outline-right')).toBe(false);
    root().className = '';
    root().removeAttribute('style');
    localStorage.setItem(LS_SIDEBAR_WIDTH, '248');
    runBootScriptAt(760);
    expect(root().classList.contains('boot-outline-right')).toBe(false);
  });

  it('localStorage 不可用时不阻断，也不添加任何占位类', () => {
    const blocked = { get localStorage() { throw new Error('denied'); } };
    expect(() => runBootScriptAt(1366, blocked)).not.toThrow();
    expect(root().classList.contains('boot-outline-right')).toBe(false);
  });
});

describe('右侧大纲停靠的保存、启动与首帧缓存', () => {
  const runPalette = (app: { openCmdPalette: (q?: string) => void }, title: string) => {
    app.openCmdPalette(title);
    const item = [...document.querySelectorAll<HTMLElement>('#cmd-list .cmd-item')]
      .find(el => (el.querySelector('.cmd-item-title')?.textContent || '').trim() === title);
    expect(item, title).toBeTruthy();
    item!.click();
  };

  it('首次读取成功：初始化已确认方向与宽度并写入首帧缓存，不改写配置', async () => {
    const { saveSettings } = await boot({}, { layout: { workspaceWidth: 1366, sidebarWidth: 248 } });
    expect(document.documentElement.className).not.toContain('boot-');
    expect(localStorage.getItem(LS_OUTLINE_DOCK)).toBe('left');
    expect(localStorage.getItem(LS_SIDEBAR_WIDTH)).toBe('248');
    expect($('outline-dock').classList.contains('hidden')).toBe(true);
    expect($('outline-list').parentElement?.id).toBe('pane-outline');
    expect($('workspace').style.getPropertyValue('--outline-reserve')).toBe('0px');
    expect(saveSettings).not.toHaveBeenCalled();
  });

  it('缓存猜右但真实设置是左：启动完成按真实值纠正，不残留占位与启动类', async () => {
    localStorage.setItem(LS_SIDEBAR, '1');
    localStorage.setItem(LS_OUTLINE_DOCK, 'right');
    localStorage.setItem(LS_SIDEBAR_WIDTH, '248');
    runBootScriptAt(1366);
    expect(document.documentElement.classList.contains('boot-outline-right')).toBe(true);
    await boot({ outlineDock: 'left', sidebar: true, sidebarWidth: 300, sidebarPane: 'files' }, { layout: { workspaceWidth: 1366, sidebarWidth: 300 } });
    expect(document.documentElement.className).not.toContain('boot-');
    expect(document.documentElement.style.getPropertyValue('--boot-sidebar-width')).toBe('');
    expect($('outline-dock').classList.contains('hidden')).toBe(true);
    expect($('outline-list').parentElement?.id).toBe('pane-outline');
    expect($('workspace').style.getPropertyValue('--outline-reserve')).toBe('0px');
    expect(localStorage.getItem(LS_OUTLINE_DOCK)).toBe('left');
    expect(localStorage.getItem(LS_SIDEBAR_WIDTH)).toBe('300');
  });

  it('缓存为左但真实设置为右：启动完成显示右栏、隐藏左侧大纲页签，列表只有一份', async () => {
    const { saveSettings } = await boot(
      { outlineDock: 'right', sidebar: true, sidebarPane: 'outline', sidebarWidth: 248 },
      { layout: { workspaceWidth: 1366, sidebarWidth: 248 } },
    );
    expect(document.documentElement.className).not.toContain('boot-');
    expect($('outline-dock').classList.contains('hidden')).toBe(false);
    expect($('outline-dock').hasAttribute('inert')).toBe(false);
    expect($('outline-dock').inert).toBe(false);
    expect($('outline-list').parentElement).toBe($('outline-dock'));
    expect(document.querySelectorAll('#outline-list')).toHaveLength(1);
    expect($('pane-files').classList.contains('hidden')).toBe(false);
    expect($('pane-outline').classList.contains('hidden')).toBe(true);
    const tabOutline = document.getElementById('tab-outline') as HTMLButtonElement;
    expect(tabOutline.classList.contains('hidden')).toBe(true);
    expect(tabOutline.classList.contains('active')).toBe(false);
    expect(tabOutline.getAttribute('aria-selected')).toBe('false');
    expect(tabOutline.tabIndex).toBe(-1);
    expect(document.querySelector('.stab.active')?.getAttribute('data-pane')).toBe('files');
    expect($('workspace').style.getPropertyValue('--outline-reserve')).toBe('var(--outline-dock-width)');
    expect(localStorage.getItem(LS_OUTLINE_DOCK)).toBe('right');
    expect(localStorage.getItem(LS_SIDEBAR_WIDTH)).toBe('248');
    expect(saveSettings).not.toHaveBeenCalled();
  });

  it('启动沉浸期间不露右栏，退出 F11 当帧显示右栏且不改偏好', async () => {
    localStorage.setItem(LS_IMMERSIVE, '1');
    localStorage.setItem(LS_OUTLINE_DOCK, 'right');
    localStorage.setItem(LS_SIDEBAR_WIDTH, '248');
    runBootScriptAt(1366);
    const { saveSettings } = await boot(
      { outlineDock: 'right', launchImmersive: true, sidebar: true, sidebarPane: 'outline', sidebarWidth: 248 },
      { layout: { workspaceWidth: 1366, sidebarWidth: 248 } },
    );
    expect(document.body.classList.contains('immersive-mode')).toBe(true);
    expect(document.documentElement.className).not.toContain('boot-');
    expect($('outline-dock').classList.contains('hidden')).toBe(true);
    expect($('outline-list').parentElement).toBe($('outline-dock'));
    expect($('workspace').style.getPropertyValue('--outline-reserve')).toBe('var(--outline-dock-width)');
    expect(saveSettings).not.toHaveBeenCalledWith(expect.objectContaining({ outlineDock: expect.anything() }));
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'F11' }));
    expect(document.body.classList.contains('immersive-mode')).toBe(false);
    expect($('outline-dock').classList.contains('hidden')).toBe(false);
    expect($('outline-dock').hasAttribute('inert')).toBe(false);
    expect($('outline-list').parentElement).toBe($('outline-dock'));
    expect($('pane-files').classList.contains('hidden')).toBe(false);
    expect($('pane-outline').classList.contains('hidden')).toBe(true);
    expect(saveSettings).not.toHaveBeenCalledWith(expect.objectContaining({ outlineDock: expect.anything() }));
  });

  it('配置读取失败：按左侧运行、跳过新字段写入与缓存更新，同一条提示补充只在当前窗口生效', async () => {
    localStorage.setItem(LS_OUTLINE_DOCK, 'right');
    const { app, saveSettings, runtime } = await boot({}, { realSettings: true, settingsFail: true });
    expect(runtime.wasSettingsLoadFailed()).toBe(true);
    expect($('toast').textContent).toBe('设置读取失败，本次已暂停自动保存');
    expect(localStorage.getItem(LS_OUTLINE_DOCK)).toBe('right');
    expect(localStorage.getItem(LS_SIDEBAR_WIDTH)).toBe(null);
    runPalette(app, '大纲停靠到右侧');
    await flush();
    expect($('toast').textContent).toBe('窗口较窄，大纲暂留左侧。拉宽窗口后会移到右侧。这次调整只在当前窗口生效');
    expect(saveSettings).not.toHaveBeenCalledWith(expect.objectContaining({ outlineDock: expect.anything() }));
  });

  it('配置读取失败且窗口足够宽：停靠右侧与收回左侧都提示仅当前窗口生效，仍不写设置与缓存', async () => {
    localStorage.setItem(LS_OUTLINE_DOCK, 'left');
    localStorage.setItem(LS_SIDEBAR_WIDTH, '248');
    const { app, saveSettings, runtime } = await boot(
      { sidebar: true, sidebarPane: 'outline', sidebarWidth: 248 },
      { realSettings: true, settingsFail: true, layout: { workspaceWidth: 1366, sidebarWidth: 248 } },
    );
    expect(runtime.wasSettingsLoadFailed()).toBe(true);
    expect($('outline-dock').classList.contains('hidden')).toBe(true);

    runPalette(app, '大纲停靠到右侧');
    await flush();
    expect($('outline-list').parentElement).toBe($('outline-dock'));
    expect($('outline-dock').classList.contains('hidden')).toBe(false);
    expect($('toast').textContent).toBe('已停靠到右侧，设置读取失败，这次调整只在当前窗口生效');
    expect(saveSettings).not.toHaveBeenCalledWith(expect.objectContaining({ outlineDock: expect.anything() }));
    expect(localStorage.getItem(LS_OUTLINE_DOCK)).toBe('left');
    expect(localStorage.getItem(LS_SIDEBAR_WIDTH)).toBe('248');

    runPalette(app, '大纲收回左侧');
    await flush();
    expect($('outline-list').parentElement?.id).toBe('pane-outline');
    expect($('outline-dock').classList.contains('hidden')).toBe(true);
    expect($('toast').textContent).toBe('已收回左侧，设置读取失败，这次调整只在当前窗口生效');
    expect(saveSettings).not.toHaveBeenCalledWith(expect.objectContaining({ outlineDock: expect.anything() }));
    expect(localStorage.getItem(LS_OUTLINE_DOCK)).toBe('left');
    expect(localStorage.getItem(LS_SIDEBAR_WIDTH)).toBe('248');
  });

  it('停靠与收回只提交方向补丁，成功后更新首帧缓存；写入失败保留窗口布局与旧缓存并提示', async () => {
    const { app, saveSettings } = await boot(
      { outlineDock: 'left', sidebar: true, sidebarPane: 'outline', sidebarWidth: 248 },
      { layout: { workspaceWidth: 1366, sidebarWidth: 248 } },
    );
    await flush();
    saveSettings.mockClear();
    runPalette(app, '大纲停靠到右侧');
    await flush();
    expect(saveSettings).toHaveBeenCalledWith({ outlineDock: 'right' });
    expect(saveSettings.mock.calls.filter(call => 'outlineDock' in (call[0] as object))
      .every(call => Object.keys(call[0] as object).length === 1)).toBe(true);
    expect(localStorage.getItem(LS_OUTLINE_DOCK)).toBe('right');
    expect($('outline-list').parentElement).toBe($('outline-dock'));
    expect($('outline-dock').classList.contains('hidden')).toBe(false);

    saveSettings.mockClear();
    saveSettings.mockRejectedValueOnce(new Error('磁盘已满'));
    runPalette(app, '大纲收回左侧');
    await flush();
    expect(saveSettings).toHaveBeenCalledWith({ outlineDock: 'left' });
    expect($('outline-list').parentElement?.id).toBe('pane-outline');
    expect($('outline-dock').classList.contains('hidden')).toBe(true);
    expect(localStorage.getItem(LS_OUTLINE_DOCK)).toBe('right');
    expect($('toast').textContent).toBe('设置没能保存，重启后可能恢复');

    // 失败之后下一次保存仍可继续并更新缓存
    saveSettings.mockClear();
    runPalette(app, '大纲停靠到右侧');
    await flush();
    expect(saveSettings).toHaveBeenCalledWith({ outlineDock: 'right' });
    await flush();
    expect(localStorage.getItem(LS_OUTLINE_DOCK)).toBe('right');
  });

  it('连续保存先成功后失败：每次成功都同步已确认方向与启动缓存，最终缓存为最后一次真正成功写入', async () => {
    const { app, saveSettings } = await boot(
      { outlineDock: 'left', sidebar: true, sidebarPane: 'outline', sidebarWidth: 248 },
      { layout: { workspaceWidth: 1366, sidebarWidth: 248 } },
    );
    await flush();
    saveSettings.mockClear();
    const order: string[] = [];
    let resolveRight!: () => void;
    let rejectLeft!: (err: Error) => void;
    saveSettings.mockImplementation((patch: Record<string, unknown>) => {
      if (!('outlineDock' in patch)) return Promise.resolve();
      const dir = String(patch.outlineDock);
      order.push(dir);
      if (dir === 'right') return new Promise<void>((resolve) => { resolveRight = resolve; });
      return new Promise<void>((_, reject) => { rejectLeft = reject; });
    });

    // 初始 left → 点 right（延迟成功）→ 立刻点 left（延迟失败）
    runPalette(app, '大纲停靠到右侧');
    runPalette(app, '大纲收回左侧');
    await flush();
    expect(order).toEqual(['right']);
    expect(localStorage.getItem(LS_OUTLINE_DOCK)).toBe('left');

    resolveRight();
    await flush();
    expect(order).toEqual(['right', 'left']);
    // 第一笔成功后立即同步启动缓存，不因后面还有请求排队而跳过
    expect(localStorage.getItem(LS_OUTLINE_DOCK)).toBe('right');

    rejectLeft(new Error('磁盘已满'));
    await flush();
    // 第二笔失败：真实生效的仍是 right，启动缓存保持 right，并弹出保存失败提示
    expect(localStorage.getItem(LS_OUTLINE_DOCK)).toBe('right');
    expect($('toast').textContent).toBe('设置没能保存，重启后可能恢复');
  });

  it('快速右、左、右连续切换后立即关窗：按顺序提交方向补丁，全部写完后才关闭窗口', async () => {
    const { app, saveSettings, destroy, requestClose } = await boot(
      { sidebar: true, sidebarPane: 'outline', sidebarWidth: 248 },
      { desktop: true, startupFiles: ['/notes/a.md'], layout: { workspaceWidth: 1366, sidebarWidth: 248 } },
    );
    expect($('tabbar').textContent).toContain('a.md');
    const order: string[] = [];
    saveSettings.mockImplementation(async (patch: Record<string, unknown>) => {
      if ('outlineDock' in patch) order.push(`set:${patch.outlineDock}`);
    });
    destroy.mockImplementation(async () => { order.push('destroy'); });
    runPalette(app, '大纲停靠到右侧');
    runPalette(app, '大纲收回左侧');
    runPalette(app, '大纲停靠到右侧');
    await requestClose();
    await flush(20);
    expect(destroy).toHaveBeenCalledOnce();
    expect(order).toEqual(['set:right', 'set:left', 'set:right', 'destroy']);
    expect(localStorage.getItem(LS_OUTLINE_DOCK)).toBe('right');
    expect(localStorage.getItem(LS_SIDEBAR_WIDTH)).toBe('248');
  });

  it('右停靠时 Ctrl+Shift+F 临时展开左栏搜索：右栏与偏好保留，不污染 boot-sidebar 缓存', async () => {
    const { saveSettings } = await boot(
      { outlineDock: 'right', sidebar: false, sidebarPane: 'files', sidebarWidth: 248 },
      { layout: { workspaceWidth: 1366, sidebarWidth: 248 } },
    );
    expect(localStorage.getItem(LS_SIDEBAR)).toBe('0');
    expect(localStorage.getItem(LS_OUTLINE_DOCK)).toBe('right');
    expect($('outline-dock').classList.contains('hidden')).toBe(false);
    expect($('outline-list').parentElement).toBe($('outline-dock'));
    saveSettings.mockClear();
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'F', ctrlKey: true, shiftKey: true }));
    await flush();
    expect($('sidebar').classList.contains('hidden')).toBe(false);
    expect($('pane-search').classList.contains('hidden')).toBe(false);
    expect(document.querySelector('.stab.active')?.getAttribute('data-pane')).toBe('search');
    expect(document.activeElement).toBe($('ws-search-input'));
    expect($('outline-dock').classList.contains('hidden')).toBe(false);
    expect($('outline-list').parentElement).toBe($('outline-dock'));
    expect(localStorage.getItem(LS_SIDEBAR)).toBe('0');
    expect(localStorage.getItem(LS_OUTLINE_DOCK)).toBe('right');
    expect(saveSettings).not.toHaveBeenCalled();
  });

  it('拖动左栏跨过临界宽度立即切换右栏位置：途中不写缓存，松手保存成功后才更新宽度缓存', async () => {
    setViewportWidth(1366);
    const { saveSettings } = await boot(
      { outlineDock: 'right', sidebar: true, sidebarPane: 'outline', sidebarWidth: 248 },
      { layout: { workspaceWidth: 1366 } },
    );
    expect(localStorage.getItem(LS_SIDEBAR_WIDTH)).toBe('248');
    expect($('outline-list').parentElement).toBe($('outline-dock'));
    saveSettings.mockClear();
    const handle = $('sidebar-resizer');
    const drag = (from: number, to: number) => {
      handle.dispatchEvent(new MouseEvent('mousedown', { button: 0, clientX: from, bubbles: true }));
      window.dispatchEvent(new MouseEvent('mousemove', { clientX: to, bubbles: true }));
    };
    drag(500, 650); // 248 + 150 = 398：1366 - 398 - 208 = 760，恰好仍可停靠
    await flush();
    expect($('outline-list').parentElement).toBe($('outline-dock'));
    expect(document.documentElement.style.getPropertyValue('--sidebar-width')).toBe('398px');
    expect(localStorage.getItem(LS_SIDEBAR_WIDTH)).toBe('248');
    expect(saveSettings).not.toHaveBeenCalled();

    window.dispatchEvent(new MouseEvent('mousemove', { clientX: 651, bubbles: true })); // 399：759，回左
    await flush();
    expect($('outline-dock').classList.contains('hidden')).toBe(true);
    expect($('pane-outline').classList.contains('hidden')).toBe(false);
    expect($('outline-list').parentElement?.id).toBe('pane-outline');
    expect(document.querySelector('.stab.active')?.getAttribute('data-pane')).toBe('outline');
    expect(localStorage.getItem(LS_SIDEBAR_WIDTH)).toBe('248');
    expect(saveSettings).not.toHaveBeenCalled();

    window.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
    await flush();
    expect(saveSettings).toHaveBeenCalledWith({ sidebarWidth: 399 });
    expect(localStorage.getItem(LS_SIDEBAR_WIDTH)).toBe('399');

    // 往窄拖回 397：立刻恢复右侧大纲
    drag(700, 698);
    await flush();
    expect($('outline-list').parentElement).toBe($('outline-dock'));
    expect($('outline-dock').classList.contains('hidden')).toBe(false);
    window.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
    await flush();
    expect(saveSettings).toHaveBeenLastCalledWith({ sidebarWidth: 397 });
    expect(localStorage.getItem(LS_SIDEBAR_WIDTH)).toBe('397');
  });
});

describe('关闭最后一个标签页直接退出', () => {
  it('偏好关闭时仍新建「未命名.md」，不退出', async () => {
    const { destroy } = await boot({ closeLastTabExits: false }, { desktop: true, startupFiles: ['/notes/a.md'] });
    expect($('tabbar').textContent).toContain('a.md');
    closeShortcut();
    await flush(20);
    expect(destroy).not.toHaveBeenCalled();
    expect($('tabbar').textContent).toContain('未命名.md');
    expect(document.querySelectorAll('.tab-item')).toHaveLength(1);
  });

  it('开启且桌面端：最后一个干净文档关闭后直接退出，不新建空白文档、不二次弹窗，并清空会话快照', async () => {
    const { destroy, saveSession } = await boot(
      { closeLastTabExits: true, restoreSession: true },
      { desktop: true, startupFiles: ['/notes/a.md'] },
    );
    const order: string[] = [];
    saveSession.mockImplementation(async () => { order.push('session'); return true; });
    destroy.mockImplementation(async () => { order.push('destroy'); });
    const showModal = vi.spyOn($<HTMLDialogElement>('confirm-dialog'), 'showModal');
    closeShortcut();
    await flush(20);
    expect(destroy).toHaveBeenCalledOnce();
    expect(showModal).not.toHaveBeenCalled();
    expect($<HTMLDialogElement>('confirm-dialog').open).toBe(false);
    expect(document.querySelectorAll('.tab-item')).toHaveLength(0);
    expect($('tabbar').textContent).not.toContain('未命名.md');
    expect(saveSession).toHaveBeenCalledWith({ workspaceDir: null, files: [], activePath: null });
    expect(order).toEqual(['session', 'destroy']);
  });

  it('开启且桌面端：未保存文档点「取消」既不关标签也不退出', async () => {
    const { destroy, write } = await boot({ closeLastTabExits: true }, { desktop: true, startupFiles: ['/notes/a.md'] });
    $('btn-source').click();
    editSource('未保存的新内容\n');
    expect(document.querySelector('.tab-dirty')).not.toBeNull();
    closeShortcut();
    await flush();
    expect($<HTMLDialogElement>('confirm-dialog').open).toBe(true);
    expect($('confirm-btn-primary').textContent).toBe('保存并关闭');
    $('confirm-btn-cancel').click();
    await flush(20);
    expect(destroy).not.toHaveBeenCalled();
    expect($<HTMLDialogElement>('confirm-dialog').open).toBe(false);
    expect($('tabbar').textContent).toContain('a.md');
    expect(document.querySelector('.tab-dirty')).not.toBeNull();
    expect(write).not.toHaveBeenCalled();
    expect($('tabbar').textContent).not.toContain('未命名.md');
  });

  it('开启且桌面端：未保存文档点「不保存直接关闭」会丢弃草稿并退出，只确认一次', async () => {
    const { destroy, write, draftClear } = await boot({ closeLastTabExits: true }, { desktop: true, startupFiles: ['/notes/a.md'] });
    $('btn-source').click();
    editSource('丢弃的内容\n');
    const showModal = vi.spyOn($<HTMLDialogElement>('confirm-dialog'), 'showModal');
    closeShortcut();
    await flush();
    expect(showModal).toHaveBeenCalledTimes(1);
    $('confirm-btn-secondary').click();
    await flush(20);
    expect(showModal).toHaveBeenCalledTimes(1);
    expect(destroy).toHaveBeenCalledOnce();
    expect(write).not.toHaveBeenCalled();
    expect(draftClear).toHaveBeenCalledWith(expect.any(String));
    expect(document.querySelectorAll('.tab-item')).toHaveLength(0);
    expect($('tabbar').textContent).not.toContain('未命名.md');
  });

  it('开启且桌面端：未保存文档点「保存并关闭」会先保存再退出', async () => {
    const { destroy, write } = await boot({ closeLastTabExits: true }, { desktop: true, startupFiles: ['/notes/a.md'] });
    $('btn-source').click();
    editSource('保存后的内容\n');
    const order: string[] = [];
    write.mockImplementation(async () => { order.push('write'); return { fingerprint: 'b', snapshotStatus: 'saved' }; });
    destroy.mockImplementation(async () => { order.push('destroy'); });
    const showModal = vi.spyOn($<HTMLDialogElement>('confirm-dialog'), 'showModal');
    closeShortcut();
    await flush();
    expect(showModal).toHaveBeenCalledTimes(1);
    $('confirm-btn-primary').click();
    await flush(30);
    expect(write).toHaveBeenCalledOnce();
    expect(write.mock.calls[0][0]).toBe('/notes/a.md');
    expect(write.mock.calls[0][1]).toBe('保存后的内容\n');
    expect(destroy).toHaveBeenCalledOnce();
    expect(order).toEqual(['write', 'destroy']);
    expect(showModal).toHaveBeenCalledTimes(1);
    expect(document.querySelectorAll('.tab-item')).toHaveLength(0);
    expect($('tabbar').textContent).not.toContain('未命名.md');
  });

  it('开启但非桌面网页模式：不退出，照旧新建「未命名.md」', async () => {
    const { destroy } = await boot({ closeLastTabExits: true }, { desktop: false, startupFiles: ['/notes/a.md'] });
    closeShortcut();
    await flush(20);
    expect(destroy).not.toHaveBeenCalled();
    expect($('tabbar').textContent).toContain('未命名.md');
    expect(document.querySelectorAll('.tab-item')).toHaveLength(1);
  });

  it('开启且桌面端：还有多个标签时只关闭当前标签，关到最后一个才退出', async () => {
    const { destroy } = await boot(
      { closeLastTabExits: true },
      { desktop: true, startupFiles: ['/notes/a.md', '/notes/b.md'] },
    );
    expect(document.querySelectorAll('.tab-item')).toHaveLength(2);
    closeShortcut();
    await flush(20);
    expect(destroy).not.toHaveBeenCalled();
    expect(document.querySelectorAll('.tab-item')).toHaveLength(1);
    expect($('tabbar').textContent).not.toContain('未命名.md');
    closeShortcut();
    await flush(20);
    expect(destroy).toHaveBeenCalledOnce();
    expect(document.querySelectorAll('.tab-item')).toHaveLength(0);
  });

  it('开启且桌面端：标签已关闭但窗口销毁失败时，提示手动关闭窗口并补回空白文档', async () => {
    const { destroy } = await boot({ closeLastTabExits: true }, { desktop: true, startupFiles: ['/notes/a.md'] });
    destroy.mockRejectedValueOnce(new Error('模拟窗口关闭失败'));
    closeShortcut();
    await flush(30);
    expect(destroy).toHaveBeenCalledOnce();
    expect($('toast').textContent).toBe('标签已关闭，但窗口未能自动退出，请手动关闭窗口');
    expect($('toast').textContent).not.toContain('文档已保留');
    expect(document.querySelectorAll('.tab-item')).toHaveLength(1);
    expect($('tabbar').textContent).toContain('未命名.md');
  });
});

describe('Windows 双击打开方式设置', () => {
  const winGroup = () => document.getElementById('set-windows-open-mode')!;
  const modeBtn = (mode: 'tab' | 'window') => winGroup().querySelector<HTMLButtonElement>(`[data-windows-open-mode="${mode}"]`)!;
  const expectMode = (mode: 'tab' | 'window') => {
    expect(modeBtn('tab').classList.contains('active')).toBe(mode === 'tab');
    expect(modeBtn('window').classList.contains('active')).toBe(mode === 'window');
    expect(modeBtn('tab').getAttribute('aria-pressed')).toBe(String(mode === 'tab'));
    expect(modeBtn('window').getAttribute('aria-pressed')).toBe(String(mode === 'window'));
  };

  it('HTML 在启动与关闭标题后提供整组隐藏的双击打开方式控件，原有 3 个开关顺序数量不变', () => {
    const startup = page.getElementById('set-sec-startup')!.closest('.set-section')!;
    const group = page.getElementById('set-windows-open-mode')!;
    expect(group.classList.contains('hidden')).toBe(true);
    expect(group.classList.contains('set-group')).toBe(true);
    expect(group.previousElementSibling?.id).toBe('set-sec-startup');
    const heading = group.querySelector('h2')!;
    expect(heading.textContent).toBe('双击文件时');
    expect(heading.id).toBeTruthy();
    const presets = group.querySelector('.lh-presets')!;
    expect(presets.getAttribute('role')).toBe('group');
    expect(presets.getAttribute('aria-labelledby')).toBe(heading.id);
    const buttons = [...presets.querySelectorAll<HTMLButtonElement>('button')];
    expect(buttons.map(btn => [btn.type, btn.dataset.windowsOpenMode, btn.textContent])).toEqual([
      ['button', 'tab', '在现有窗口新标签页打开'],
      ['button', 'window', '在新窗口打开'],
    ]);
    expect(group.querySelector('small')!.textContent).toBe('从下次双击起生效，已打开的窗口保持不变。');
    expect([...startup.querySelectorAll('.set-toggle input')].map(el => el.id)).toEqual([
      'set-restore-session', 'set-launch-immersive', 'set-close-last-tab-exits',
    ]);
  });

  it('仅 Windows 桌面显示并绑定：默认 tab，点击后只保存单字段并同步选中态', async () => {
    const { app, prefs, saveSettings } = await boot({}, { desktop: true, tauri: true, windows: true });
    await app.openSettingsDialog('writing');
    expect(winGroup().classList.contains('hidden')).toBe(false);
    expect(modeBtn('tab').disabled).toBe(false);
    expect(modeBtn('window').disabled).toBe(false);
    expectMode('tab');
    modeBtn('window').click();
    await flush();
    expect(saveSettings).toHaveBeenLastCalledWith({ windowsOpenMode: 'window' });
    expect(prefs.windowsOpenMode).toBe('window');
    expectMode('window');
    modeBtn('tab').click();
    await flush();
    expect(saveSettings).toHaveBeenLastCalledWith({ windowsOpenMode: 'tab' });
    expect(prefs.windowsOpenMode).toBe('tab');
    expectMode('tab');
  });

  it('保存中禁用两按钮，失败不改本地设置、还原原选择并提示重试', async () => {
    const { app, prefs, saveSettings } = await boot({ windowsOpenMode: 'tab' }, { desktop: true, tauri: true, windows: true });
    await app.openSettingsDialog('writing');
    saveSettings.mockRejectedValueOnce(new Error('磁盘已满'));
    modeBtn('window').click();
    await flush();
    expect(saveSettings).toHaveBeenCalledWith({ windowsOpenMode: 'window' });
    expect(prefs.windowsOpenMode).toBe('tab');
    expectMode('tab');
    expect(modeBtn('tab').disabled).toBe(false);
    expect(modeBtn('window').disabled).toBe(false);
    expect($('toast').textContent).toBe('没能保存打开方式，请重试');

    let resolveSave!: () => void;
    saveSettings.mockImplementationOnce(() => new Promise<void>(resolve => { resolveSave = resolve; }));
    modeBtn('window').click();
    expect(modeBtn('tab').disabled).toBe(true);
    expect(modeBtn('window').disabled).toBe(true);
    expectMode('tab');
    resolveSave();
    await flush();
    expect(modeBtn('tab').disabled).toBe(false);
    expectMode('window');
    expect(prefs.windowsOpenMode).toBe('window');
  });

  it.each([
    ['macOS 桌面', { tauri: true, windows: false }],
    ['Windows 普通浏览器', { tauri: false, windows: true }],
  ])('%s 整组隐藏且不绑定事件', async (_name, platform) => {
    const { app, saveSettings, prefs } = await boot({}, { desktop: platform.tauri, ...platform });
    await app.openSettingsDialog('writing');
    expect(winGroup().classList.contains('hidden')).toBe(true);
    modeBtn('window').click();
    await flush();
    expect(saveSettings).not.toHaveBeenCalled();
    expect(prefs.windowsOpenMode).toBeUndefined();
    expect(modeBtn('window').getAttribute('aria-pressed')).toBe('false');
  });

  it.each([undefined, 'weird', 'WINDOW', null])('缺失或非法值 %s 统一回退为 tab', async (raw) => {
    const settings: AppSettings = {};
    if (raw !== undefined) (settings as Record<string, unknown>).windowsOpenMode = raw;
    const { app } = await boot(settings, { desktop: true, tauri: true, windows: true });
    await app.openSettingsDialog('writing');
    expectMode('tab');
  });

  it('每次打开、切到写作页与弹窗重获焦点都刷新；写入开始作废尚未返回的旧读', async () => {
    const { app, prefs, settingsReadRaw, saveSettings } = await boot({ windowsOpenMode: 'tab' }, { desktop: true, tauri: true, windows: true });
    settingsReadRaw!.mockClear();
    await app.openSettingsDialog('appearance');
    expect(settingsReadRaw).toHaveBeenCalledTimes(1);

    // 另一窗口改成「新窗口打开」后，切到写作页刷新
    settingsReadRaw!.mockResolvedValueOnce({ ...prefs, windowsOpenMode: 'window' });
    document.querySelector<HTMLElement>('.settab[data-set="writing"]')!.click();
    await flush();
    expect(settingsReadRaw).toHaveBeenCalledTimes(2);
    expectMode('window');
    expect(prefs.windowsOpenMode).toBe('window');

    // 设置弹窗打开期间窗口重新获得焦点时刷新（B 窗口又改回 tab）
    settingsReadRaw!.mockResolvedValueOnce({ ...prefs, windowsOpenMode: 'tab' });
    window.dispatchEvent(new Event('focus'));
    await flush();
    expect(settingsReadRaw).toHaveBeenCalledTimes(3);
    expectMode('tab');

    // 弹窗关闭后窗口重获焦点不再刷新该字段
    $<HTMLDialogElement>('settings-dialog').close();
    window.dispatchEvent(new Event('focus'));
    await flush();
    expect(settingsReadRaw).toHaveBeenCalledTimes(3);

    // 重新打开时刷新：旧读挂起期间用户点了保存，旧读晚到也不能覆盖刚保存的新选择
    let resolveStale!: (value: AppSettings) => void;
    settingsReadRaw!.mockImplementationOnce(() => new Promise<AppSettings>(resolve => { resolveStale = resolve; }));
    const reopening = app.openSettingsDialog('writing');
    await flush();
    let resolveSave!: () => void;
    saveSettings.mockImplementationOnce(() => new Promise<void>(resolve => { resolveSave = resolve; }));
    modeBtn('window').click();
    expect(modeBtn('tab').disabled).toBe(true);
    resolveSave();
    await flush();
    expect(prefs.windowsOpenMode).toBe('window');
    expectMode('window');
    expect(modeBtn('window').disabled).toBe(false);
    resolveStale({ ...prefs, windowsOpenMode: 'tab' });
    await flush();
    await reopening;
    expectMode('window');
    expect(prefs.windowsOpenMode).toBe('window');
  });

  it('读取失败时禁用两按钮并提示，之后刷新成功可恢复', async () => {
    const { app, prefs, settingsReadRaw } = await boot({ windowsOpenMode: 'window' }, { desktop: true, tauri: true, windows: true });
    settingsReadRaw!.mockRejectedValueOnce(new Error('读取失败'));
    await app.openSettingsDialog('writing');
    expect(modeBtn('tab').disabled).toBe(true);
    expect(modeBtn('window').disabled).toBe(true);
    expectMode('window');
    expect($('toast').textContent).toBe('没能读取打开方式，请重试');
    settingsReadRaw!.mockResolvedValueOnce({ ...prefs, windowsOpenMode: 'tab' });
    window.dispatchEvent(new Event('focus'));
    await flush();
    expect(modeBtn('tab').disabled).toBe(false);
    expect(modeBtn('window').disabled).toBe(false);
    expectMode('tab');
  });

  it('运行期刷新读取失败不污染启动期 settingsLoadFailed，随后成功读回空对象立即恢复按钮与自动保存', async () => {
    const booted = await boot(
      { autoSave: true, windowsOpenMode: 'window' },
      { desktop: true, tauri: true, windows: true, realSettings: true, startupFiles: ['/notes/a.md'] },
    );
    const { app, runtime, setSettingsGetImpl, write, read } = booted;
    expect(runtime.wasSettingsLoadFailed()).toBe(false);
    expect($('tabbar').textContent).toContain('a.md');

    // 运行期刷新 settings_get 暂时失败一次
    setSettingsGetImpl(async () => { throw new Error('模拟 settings_get 暂时失败'); });
    await app.openSettingsDialog('writing');
    expect(runtime.wasSettingsLoadFailed()).toBe(false);
    expect(modeBtn('tab').disabled).toBe(true);
    expect(modeBtn('window').disabled).toBe(true);
    expect($('toast').textContent).toBe('没能读取打开方式，请重试');
    const autoSave = box('set-auto-save');
    expect(autoSave.disabled).toBe(false);
    expect(autoSave.checked).toBe(true);

    // 后端在无配置文件时成功返回空对象：重开设置立即恢复按钮、选中 tab，自动保存仍可用
    setSettingsGetImpl(async () => ({}));
    $<HTMLDialogElement>('settings-dialog').close();
    await app.openSettingsDialog('writing');
    expect(runtime.wasSettingsLoadFailed()).toBe(false);
    expect(modeBtn('tab').disabled).toBe(false);
    expect(modeBtn('window').disabled).toBe(false);
    expectMode('tab');
    expect(autoSave.disabled).toBe(false);
    expect(autoSave.checked).toBe(true);
    expect(runtime.wasSettingsLoadFailed()).toBe(false);

    // 真实编辑后自动保存仍照常落盘
    app.editor.editor.commands.insertContent('自动保存仍可用');
    await vi.advanceTimersByTimeAsync(2_300);
    await flush();
    expect(write).toHaveBeenCalledWith('/notes/a.md', expect.stringContaining('自动保存仍可用'), 'LF', expect.objectContaining({ saveMode: 'auto' }));
    expect(read).toHaveBeenCalled();
  });
});

describe('本机图床自动上传（PicGo / PicList）设置与主流程联动', () => {
  it('开启要等后端保存成功才生效，写入失败保持关闭并提示；关闭立刻通知队列作废', async () => {
    const { app, saveSettings, prefs } = await boot();
    const onChange = vi.spyOn(app.imageUpload, 'onSettingsChanged');
    await app.openSettingsDialog('writing');
    const fold = document.getElementById('set-image-upload-fold') as HTMLDetailsElement;
    expect(fold.open).toBe(false);
    expect(box('set-image-upload-enabled').checked).toBe(false);
    expect(box('set-image-upload-port').value).toBe('36677');
    saveSettings.mockClear();

    saveSettings.mockRejectedValueOnce(new Error('写入失败'));
    toggle('set-image-upload-enabled', true);
    await flush();
    expect(saveSettings).toHaveBeenCalledWith({ imageUploadEnabled: true, imageUploadPort: 36677 });
    expect(prefs.imageUploadEnabled).not.toBe(true);
    expect(box('set-image-upload-enabled').checked).toBe(false);
    expect($('toast').textContent).toBe('没能保存设置，请重试');
    expect(onChange).not.toHaveBeenCalled();

    toggle('set-image-upload-enabled', true);
    await flush();
    expect(prefs.imageUploadEnabled).toBe(true);
    expect(box('set-image-upload-enabled').checked).toBe(true);
    expect(fold.open).toBe(true);
    expect(onChange).toHaveBeenCalledTimes(1);

    toggle('set-image-upload-enabled', false);
    await flush();
    expect(prefs.imageUploadEnabled).toBe(false);
    expect(saveSettings).toHaveBeenLastCalledWith({ imageUploadEnabled: false });
    expect(onChange).toHaveBeenCalledTimes(2);
    expect(box('set-image-upload-enabled').checked).toBe(false);
  });

  it('H3 端口输入非法时阻止开启并保留错误提示与 aria-invalid；合法时开关与端口一起保存成功后才生效', async () => {
    const { app, saveSettings, prefs } = await boot();
    await app.openSettingsDialog('writing');
    saveSettings.mockClear();
    const port = box('set-image-upload-port');
    const toggleEl = box('set-image-upload-enabled');
    port.value = '65536';
    port.dispatchEvent(new Event('input'));
    toggle('set-image-upload-enabled', true);
    await flush();
    expect(saveSettings).not.toHaveBeenCalled();
    expect(prefs.imageUploadEnabled).not.toBe(true);
    expect(toggleEl.checked).toBe(false);
    expect(port.value).toBe('65536');
    expect(port.getAttribute('aria-invalid')).toBe('true');
    expect($('set-image-upload-error').textContent).toContain('1024 到 65535');

    // 清空或浮点同样不能开启
    for (const bad of ['', '36677.5', 'abc']) {
      port.value = bad;
      port.dispatchEvent(new Event('input'));
      toggle('set-image-upload-enabled', true);
      await flush();
      expect(saveSettings).not.toHaveBeenCalled();
      expect(toggleEl.checked).toBe(false);
      expect(port.getAttribute('aria-invalid')).toBe('true');
    }

    // 改成合法端口后开启：开关与端口一起写入后端，保存成功后才在内存生效
    port.value = '36678';
    port.dispatchEvent(new Event('input'));
    expect(port.getAttribute('aria-invalid')).toBe('false');
    saveSettings.mockRejectedValueOnce(new Error('写入失败'));
    toggle('set-image-upload-enabled', true);
    await flush();
    expect(saveSettings).toHaveBeenLastCalledWith({ imageUploadEnabled: true, imageUploadPort: 36678 });
    expect(prefs.imageUploadEnabled).not.toBe(true);
    expect(toggleEl.checked).toBe(false);
    expect(port.value).toBe('36678');

    toggle('set-image-upload-enabled', true);
    await flush();
    expect(saveSettings).toHaveBeenLastCalledWith({ imageUploadEnabled: true, imageUploadPort: 36678 });
    expect(prefs.imageUploadEnabled).toBe(true);
    expect(prefs.imageUploadPort).toBe(36678);
    expect(toggleEl.checked).toBe(true);
    expect(port.value).toBe('36678');
  });

  async function editUploadPort() {
    const { app, saveSettings } = await boot({ imageUploadEnabled: false, imageUploadPort: 36683 });
    await app.openSettingsDialog('writing');
    saveSettings.mockClear();
    $<HTMLDetailsElement>('set-image-upload-fold').open = true;
    const port = box('set-image-upload-port');
    const checkbox = box('set-image-upload-enabled');
    port.focus();
    port.value = '36684';
    port.dispatchEvent(new Event('input', { bubbles: true }));
    const leavePort = () => {
      port.blur();
      port.dispatchEvent(new Event('change', { bubbles: true }));
    };
    const config = () => app.imageUpload['opts'].getSettings();
    return { app, port, checkbox, saveSettings, leavePort, config };
  }

  it.each(['立即拒绝', '延迟拒绝', '成功', '滑出取消'])('改端口后直接点击开启上传，保存结果为%s', async result => {
    const { port, checkbox, saveSettings, leavePort, config } = await editUploadPort();
    const target = result === '延迟拒绝' || result === '滑出取消' ? checkbox.labels![0] : checkbox;
    let rejectSave!: (error: Error) => void;
    if (result === '立即拒绝') saveSettings.mockRejectedValueOnce(new Error('写入失败'));
    if (result === '延迟拒绝') {
      saveSettings.mockImplementationOnce(() => new Promise<void>((_, reject) => { rejectSave = reject; }));
    }
    target.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    leavePort();
    await flush();
    expect(saveSettings).not.toHaveBeenCalled();
    const cancelled = result === '滑出取消';
    (cancelled ? document.body : target).dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
    if (!cancelled) target.click(); // 原生点击自动触发开关 change
    if (result === '延迟拒绝') {
      expect(checkbox.disabled).toBe(true);
      expect(config().enabled).toBe(false);
      await vi.advanceTimersByTimeAsync(20);
      rejectSave(new Error('写入失败'));
    }
    await vi.advanceTimersByTimeAsync(1);
    expect(checkbox.disabled).toBe(false);
    expect(port.value).toBe('36684');
    if (cancelled) {
      expect(saveSettings.mock.calls).toEqual([[{ imageUploadPort: 36684 }]]);
      expect(config()).toMatchObject({ enabled: false, port: 36684 });
      return;
    }
    expect(saveSettings.mock.calls).toEqual([[{ imageUploadEnabled: true, imageUploadPort: 36684 }]]);
    const enabled = result === '成功';
    expect(checkbox.checked).toBe(enabled);
    expect(config()).toMatchObject({ enabled, port: enabled ? 36684 : 36683 });
    if (!enabled) expect($('set-image-upload-error').textContent).toContain('保存失败');
  });

  it.each(['同步抛错', '立即拒绝', '延迟拒绝'])('Tab 离开端口框保存%s后，点击开启只使用未保存的新端口', async mode => {
    const { port, checkbox, saveSettings, leavePort, config } = await editUploadPort();
    let rejectSave!: (error: Error) => void;
    if (mode === '同步抛错') saveSettings.mockImplementationOnce(() => { throw new Error('写入失败'); });
    else if (mode === '立即拒绝') saveSettings.mockRejectedValueOnce(new Error('写入失败'));
    else saveSettings.mockImplementationOnce(() => new Promise<void>((_, reject) => { rejectSave = reject; }));
    port.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true }));
    leavePort();
    if (mode === '延迟拒绝') {
      expect(checkbox.disabled).toBe(true);
      checkbox.click();
      toggle('set-image-upload-enabled', true);
      expect(checkbox.checked).toBe(false);
      expect(port.value).toBe('36684');
      rejectSave(new Error('写入失败'));
    }
    await flush();
    expect(config()).toMatchObject({ enabled: false, port: 36683 });
    expect(port.value).toBe('36684');
    expect($('set-image-upload-error').textContent).toContain('保存失败');
    checkbox.click();
    await flush();
    expect(saveSettings.mock.calls).toEqual([[{ imageUploadPort: 36684 }], [{ imageUploadEnabled: true, imageUploadPort: 36684 }]]);
    expect(config()).toMatchObject({ enabled: true, port: 36684 });
  });

  it('端口只接受 1024～65535 整数，保存失败保留输入，重开设置回显已保存端口', async () => {
    const { app, saveSettings, prefs } = await boot();
    const onChange = vi.spyOn(app.imageUpload, 'onSettingsChanged');
    await app.openSettingsDialog('writing');
    saveSettings.mockClear();
    const port = box('set-image-upload-port');
    for (const bad of ['80', '70000', 'abc', '36677.5', '']) {
      port.value = bad;
      port.dispatchEvent(new Event('change'));
      await flush();
      expect($('set-image-upload-error').textContent).toContain('1024 到 65535');
      expect(port.getAttribute('aria-invalid')).toBe('true');
    }
    expect(saveSettings).not.toHaveBeenCalled();
    expect(onChange).not.toHaveBeenCalled();

    port.value = '36678';
    port.dispatchEvent(new Event('input'));
    expect($('set-image-upload-error').textContent).toBe('');
    port.dispatchEvent(new Event('change'));
    await flush();
    expect(saveSettings).toHaveBeenCalledWith({ imageUploadPort: 36678 });
    expect(prefs.imageUploadPort).toBe(36678);
    expect(port.value).toBe('36678');
    expect(onChange).toHaveBeenCalledTimes(1);

    saveSettings.mockRejectedValueOnce(new Error('写入失败'));
    port.value = '40000';
    port.dispatchEvent(new Event('change'));
    await flush();
    expect(prefs.imageUploadPort).toBe(36678);
    expect(port.value).toBe('40000');
    expect($('toast').textContent).toBe('没能保存端口，仍使用原来的端口');
    $<HTMLDialogElement>('settings-dialog').close();
    await app.openSettingsDialog('writing');
    expect(port.value).toBe('36678');
    expect($('set-image-upload-error').textContent).toBe('');
    expect(onChange).toHaveBeenCalledTimes(1);
  });

  it.each(['65536', '36682'])('旧心跳回包不覆盖新输入的端口 %s 或校验状态', async value => {
    const { app, runtime, saveSettings } = await boot({ imageUploadPort: 36681 }, { tauri: true });
    let finish!: () => void;
    const probe = vi.spyOn(runtime.bridge, 'testImageUploadConnection').mockImplementation(() =>
      new Promise((resolve, reject) => {
        finish = () => value === '65536' ? resolve({ ok: true, code: 'alive', message: '' }) : reject(new Error('超时'));
      }));
    await app.openSettingsDialog('writing');
    saveSettings.mockClear();
    const btn = $<HTMLButtonElement>('btn-image-upload-test');
    const port = box('set-image-upload-port');
    btn.click();
    expect(probe).toHaveBeenCalledWith(36681);
    expect(btn.disabled).toBe(true);
    port.value = value;
    port.dispatchEvent(new Event('input'));
    expect(btn.disabled).toBe(false);
    finish();
    await flush();
    expect(port.value).toBe(value);
    expect(port.getAttribute('aria-invalid')).toBe(String(value === '65536'));
    expect($('set-image-upload-test-result').textContent).toBe('');
    box('set-image-upload-enabled').click();
    await flush();
    if (value === '65536') {
      expect(saveSettings).not.toHaveBeenCalled();
      expect(box('set-image-upload-enabled').checked).toBe(false);
    } else {
      expect(saveSettings).toHaveBeenCalledTimes(1);
      expect(saveSettings).toHaveBeenCalledWith({ imageUploadEnabled: true, imageUploadPort: 36682 });
    }
  });

  it.each([36677, 36678])('损坏配置回显关闭，单独保存端口 %i 不会开启上传', async parsed => {
    const { app, prefs, saveSettings } = await boot({ imageUploadEnabled: true, imageUploadPort: 'bad' as unknown as number });
    await app.openSettingsDialog('writing');
    saveSettings.mockClear();
    const port = box('set-image-upload-port');
    const toggleEl = box('set-image-upload-enabled');
    expect(toggleEl.checked).toBe(false);
    expect(port.value).toBe('36677');
    port.value = String(parsed);
    port.dispatchEvent(new Event('change'));
    await flush();
    const patch = { imageUploadEnabled: false, imageUploadPort: parsed };
    expect(saveSettings).toHaveBeenCalledWith(patch);
    expect(prefs).toMatchObject(patch);
    expect(toggleEl.checked).toBe(false);
    toggleEl.click();
    await flush();
    expect(saveSettings).toHaveBeenLastCalledWith({ imageUploadEnabled: true, imageUploadPort: parsed });
  });

  it('测试连接按结果给出清晰提示，只调用心跳测试而不触发上传', async () => {
    const { app, runtime } = await boot({}, { tauri: true });
    const probe = vi.spyOn(runtime.bridge, 'testImageUploadConnection')
      .mockResolvedValueOnce({ ok: true, code: 'alive', message: '' })
      .mockResolvedValueOnce({ ok: false, code: 'connection_refused', message: '' })
      .mockResolvedValueOnce({ ok: false, code: 'timeout', message: '' })
      .mockResolvedValueOnce({ ok: false, code: 'incompatible', message: '' })
      .mockResolvedValueOnce({ ok: false, code: 'network_error', message: '' });
    const upload = vi.spyOn(runtime.bridge, 'uploadImageTicket');
    await app.openSettingsDialog('writing');
    const btn = $<HTMLButtonElement>('btn-image-upload-test');
    const result = $('set-image-upload-test-result');
    const click = async () => { btn.click(); await flush(); };
    await click();
    expect(probe).toHaveBeenLastCalledWith(36677);
    expect(result.classList.contains('is-ok')).toBe(true);
    expect(result.textContent).toContain('连接成功');
    expect(result.textContent).toContain('尚未验证图床账号');
    await click();
    expect(result.classList.contains('is-error')).toBe(true);
    expect(result.textContent).toContain('没有连上');
    await click();
    expect(result.textContent).toContain('连接超时');
    await click();
    expect(result.textContent).toContain('不是 PicGo 或 PicList');
    await click();
    expect(result.textContent).toContain('测试连接失败');
    expect(upload).not.toHaveBeenCalled();

    box('set-image-upload-port').value = '999';
    await click();
    expect(probe).toHaveBeenCalledTimes(5);
    expect(result.textContent).toContain('1024 到 65535');
  });

  it('配置读取失败时本机图床开关保持关闭且不可操作，不写入设置', async () => {
    const { app, saveSettings, runtime } = await boot({}, { realSettings: true, settingsFail: true });
    expect(runtime.wasSettingsLoadFailed()).toBe(true);
    await app.openSettingsDialog('writing');
    const toggleEl = box('set-image-upload-enabled');
    expect(toggleEl.checked).toBe(false);
    expect(toggleEl.disabled).toBe(true);
    expect(box('set-image-upload-port').disabled).toBe(true);
    expect($<HTMLButtonElement>('btn-image-upload-test').disabled).toBe(true);
    expect($('set-image-upload-hint').textContent).toContain('设置读取失败');
    saveSettings.mockClear();
    toggle('set-image-upload-enabled', true);
    await flush();
    expect(saveSettings).not.toHaveBeenCalled();
    expect(toggleEl.checked).toBe(false);
  });

  it('已保存的开启状态重新打开设置中心时回显并展开折叠区', async () => {
    const { app } = await boot({ imageUploadEnabled: true, imageUploadPort: 36690 });
    await app.openSettingsDialog('writing');
    expect(box('set-image-upload-enabled').checked).toBe(true);
    expect(box('set-image-upload-port').value).toBe('36690');
    expect((document.getElementById('set-image-upload-fold') as HTMLDetailsElement).open).toBe(true);
  });

  it('主流程：粘贴图片后自动上传并回填外链，发布弹窗可选用刚上传的本地副本', async () => {
    const loadable = class {
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      naturalWidth = 10;
      naturalHeight = 10;
      set src(_value: string) { queueMicrotask(() => this.onload?.()); }
    };
    vi.stubGlobal('Image', loadable);
    const { app, runtime } = await boot(
      { imageUploadEnabled: true, imageUploadPort: 36677 },
      { desktop: true, tauri: true, contents: { '/docs/a.md': '原文\n' } },
    );
    const saveForUpload = vi.spyOn(runtime.bridge, 'saveAssetForUpload').mockResolvedValue({
      relPath: 'a.assets/p.png', mime: 'image/png', size: 3, sha1: 'a'.repeat(40), uploadTicket: 'ticket-1', skipReason: null,
    });
    const upload = vi.spyOn(runtime.bridge, 'uploadImageTicket').mockResolvedValue({ ok: true, url: 'https://cdn.example.com/p.png' });
    vi.spyOn(runtime.bridge, 'readVerifiedLocalAsset').mockResolvedValue({ matched: true, mime: 'image/png', base64: 'iVBORw0KGgo=' });
    await app.openFileByPath('/docs/a.md');
    await flush();
    const view = app.editor.editor.view;
    const file = { name: 'p.png', type: 'image/png', arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer };
    const event = { clipboardData: { files: [file] }, preventDefault: vi.fn() } as unknown as ClipboardEvent;
    view.props.handlePaste!.call(view, view, event, undefined!);
    await app.editor.waitForImages();
    await flush(20);
    expect(saveForUpload).toHaveBeenCalledWith('/docs/a.md', 'p.png', new Uint8Array([1, 2, 3]), {
      assetDirMode: 'per-doc', assetDirName: 'assets', requestTicket: true,
    });
    expect(upload).toHaveBeenCalledWith('ticket-1', 36677);
    expect(app.getMarkdown()).toContain('![p.png](https://cdn.example.com/p.png)');
    expect(app.imageUpload.getPendingCount()).toBe(0);

    // 打开导出弹窗：能识别本次刚上传的本地副本，供 Word 与长图当次选择；默认不预选，必须由用户当次明确选择
    app.openPublishDialog('export');
    await flush();
    expect(document.getElementById('docx-local-copy-choice')?.classList.contains('hidden')).toBe(false);
    expect(document.getElementById('docx-local-copy-label')?.textContent).toBe('本次会话刚上传的 1 张图片：使用上传前的本地图片');
    expect($<HTMLInputElement>('docx-local-copy-option-local').checked).toBe(false);
    expect($<HTMLInputElement>('docx-local-copy-option-remote').checked).toBe(false);
    expect($<HTMLButtonElement>('btn-export-docx').disabled).toBe(true);
    expect($<HTMLButtonElement>('btn-export-epub').disabled).toBe(true);
    expect(document.getElementById('docx-local-copy-choice')?.querySelector('legend')?.textContent).toBe('本次 Word 和 EPUB 导出共用的图片方式');
    $<HTMLDialogElement>('publish-dialog').close();
  });
});

describe('R1 本机图床并发、改名、另存与分屏回归（主流程）', () => {
  class LoadableImage {
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    naturalWidth = 10;
    naturalHeight = 10;
    set src(_value: string) { queueMicrotask(() => this.onload?.()); }
  }
  const imageFile = (name = 'p.png') => ({ name, type: 'image/png', arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer });
  const saved = (name: string, ticket: string | null): SavedAssetForUpload => ({
    relPath: `a.assets/${name}`, mime: 'image/png', size: 3, sha1: 'a'.repeat(40), uploadTicket: ticket, skipReason: null,
  });
  function pasteImage(app: { editor: ReturnType<typeof createBlueEditor> }, name = 'p.png') {
    const view = app.editor.editor.view;
    const event = { clipboardData: { files: [imageFile(name)] }, preventDefault: vi.fn() } as unknown as ClipboardEvent;
    return view.props.handlePaste!.call(view, view, event, undefined!);
  }

  it('H4 改端口在写入后端之前立即递增编号、作废旧批次并暂停新请求；保存成功后新端口生效', async () => {
    vi.stubGlobal('Image', LoadableImage);
    const { app, runtime, saveSettings, prefs } = await boot(
      { imageUploadEnabled: true, imageUploadPort: 36677 },
      { desktop: true, tauri: true, contents: { '/docs/a.md': '原文\n' } },
    );
    await app.openFileByPath('/docs/a.md');
    await flush();
    const saveForUpload = vi.spyOn(runtime.bridge, 'saveAssetForUpload')
      .mockImplementation(async (_docPath, name) => saved(name, `ticket-${name}`));
    const saveAsset = vi.spyOn(runtime.bridge, 'saveAsset').mockResolvedValue('a.assets/3.png');
    const discard = vi.spyOn(runtime.bridge, 'discardImageUploadTickets').mockResolvedValue(undefined);
    const pendingUploads: Array<{ ticket: string; port: number; resolve: (r: ImageUploadResult) => void }> = [];
    const upload = vi.spyOn(runtime.bridge, 'uploadImageTicket').mockImplementation((ticket, port) => new Promise(res => {
      pendingUploads.push({ ticket, port: port!, resolve: res });
    }));

    pasteImage(app, '1.png');
    await app.editor.waitForImages();
    await flush(20);
    pasteImage(app, '2.png');
    await app.editor.waitForImages();
    await flush(20);
    expect(upload).toHaveBeenCalledTimes(1);
    expect(pendingUploads[0]).toMatchObject({ ticket: 'ticket-1.png', port: 36677 });
    expect(app.imageUpload.getPendingCount()).toBe(2);

    await app.openSettingsDialog('writing');
    let resolveSettings!: () => void;
    saveSettings.mockImplementationOnce(() => new Promise<void>(res => { resolveSettings = res; }));
    const port = box('set-image-upload-port');
    port.value = '36678';
    port.dispatchEvent(new Event('change'));
    await flush();
    expect(saveSettings).toHaveBeenLastCalledWith({ imageUploadPort: 36678 });
    // 后端写入还挂着：旧队列已立即作废、排队凭据已丢弃、新请求暂停
    expect(app.imageUpload.getPendingCount()).toBe(0);
    expect(discard).toHaveBeenCalledWith(['ticket-2.png']);
    pasteImage(app, '3.png');
    await app.editor.waitForImages();
    await flush(20);
    expect(saveForUpload).toHaveBeenCalledTimes(2);
    expect(saveAsset).toHaveBeenCalledTimes(1);
    expect(upload).toHaveBeenCalledTimes(1);
    // 旧的在途请求迟到返回不会改稿
    pendingUploads[0].resolve({ ok: true, url: 'https://cdn.example.com/1.png' });
    await flush(20);
    expect(app.getMarkdown()).not.toContain('cdn.example.com/1.png');
    expect(app.getMarkdown()).toContain('a.assets/1.png');
    // 保存成功：新端口生效，提示改为“正在上传的图片将继续使用本地地址”
    resolveSettings();
    await flush(20);
    expect(prefs.imageUploadPort).toBe(36678);
    expect($('toast').textContent).toBe('已改用端口 36678，正在上传的图片将继续使用本地地址');
    pasteImage(app, '4.png');
    await app.editor.waitForImages();
    await flush(20);
    expect(pendingUploads[pendingUploads.length - 1]).toMatchObject({ ticket: 'ticket-4.png', port: 36678 });
  });

  it('H4 点击关闭上传立即作废旧批次；挂起的本地保存返回旧凭据不会上传', async () => {
    vi.stubGlobal('Image', LoadableImage);
    const { app, runtime, prefs } = await boot(
      { imageUploadEnabled: true, imageUploadPort: 36677 },
      { desktop: true, tauri: true, contents: { '/docs/a.md': '原文\n' } },
    );
    await app.openFileByPath('/docs/a.md');
    await flush();
    let resolveSave!: (v: SavedAssetForUpload) => void;
    vi.spyOn(runtime.bridge, 'saveAssetForUpload').mockImplementationOnce(() => new Promise(res => { resolveSave = res; }));
    const upload = vi.spyOn(runtime.bridge, 'uploadImageTicket');
    const discard = vi.spyOn(runtime.bridge, 'discardImageUploadTickets').mockResolvedValue(undefined);
    pasteImage(app, 'p.png');
    await flush(5);
    expect(resolveSave).toBeTruthy();
    await app.openSettingsDialog('writing');
    toggle('set-image-upload-enabled', false);
    await flush();
    expect(prefs.imageUploadEnabled).toBe(false);
    toggle('set-image-upload-enabled', true);
    await flush();
    expect(prefs.imageUploadEnabled).toBe(true);
    resolveSave(saved('p.png', 'ticket-p'));
    expect(await app.editor.waitForImages()).toBe(true);
    await flush(20);
    expect(upload).not.toHaveBeenCalled();
    expect(discard).toHaveBeenCalledWith(['ticket-p']);
    expect(app.getMarkdown()).toContain('a.assets/p.png');
  });

  it('H4 关闭标签时先标记关闭态，挂起的本地保存返回凭据不会送入上传队列', async () => {
    vi.stubGlobal('Image', LoadableImage);
    const { app, runtime } = await boot(
      { imageUploadEnabled: true, imageUploadPort: 36677 },
      { desktop: true, tauri: true, contents: { '/docs/a.md': '原文\n' } },
    );
    await app.openFileByPath('/docs/a.md');
    await flush();
    let resolveSave!: (v: SavedAssetForUpload) => void;
    vi.spyOn(runtime.bridge, 'saveAssetForUpload').mockImplementationOnce(() => new Promise(res => { resolveSave = res; }));
    const upload = vi.spyOn(runtime.bridge, 'uploadImageTicket');
    const discard = vi.spyOn(runtime.bridge, 'discardImageUploadTickets').mockResolvedValue(undefined);
    pasteImage(app, 'p.png');
    await flush(5);
    closeShortcut();
    await flush(5);
    // 关闭流程正在等待本地插图完成；此时本地保存才返回旧凭据
    expect(upload).not.toHaveBeenCalled();
    resolveSave(saved('p.png', 'ticket-closing'));
    await flush(30);
    expect(upload).not.toHaveBeenCalled();
    expect(discard).toHaveBeenCalledWith(['ticket-closing']);
    // 插图本身已完成但凭据作废；关闭被新插入的图片打断，标签保留且正文只有本地图片
    expect($<HTMLDialogElement>('confirm-dialog').open).toBe(false);
    expect(document.querySelectorAll('.tab-item')).toHaveLength(2);
    expect(document.querySelector('.tab-item.active .tab-title')?.textContent).toBe('a.md');
    expect(app.getMarkdown()).toContain('a.assets/p.png');
    expect(app.getMarkdown()).not.toContain('cdn.example.com');
    expect(app.imageUpload.getPendingCount()).toBe(0);
  });

  it('H4 关闭窗口先标记全部标签关闭态，挂起的本地保存返回凭据被丢弃不上传', async () => {
    vi.stubGlobal('Image', LoadableImage);
    const { app, runtime, requestClose } = await boot(
      { imageUploadEnabled: true, imageUploadPort: 36677 },
      { desktop: true, tauri: true, contents: { '/docs/a.md': '原文\n' } },
    );
    await app.openFileByPath('/docs/a.md');
    await flush();
    let resolveSave!: (v: SavedAssetForUpload) => void;
    vi.spyOn(runtime.bridge, 'saveAssetForUpload').mockImplementationOnce(() => new Promise(res => { resolveSave = res; }));
    const upload = vi.spyOn(runtime.bridge, 'uploadImageTicket');
    const discard = vi.spyOn(runtime.bridge, 'discardImageUploadTickets').mockResolvedValue(undefined);
    pasteImage(app, 'p.png');
    await flush(5);
    const closing = requestClose();
    await flush(5);
    resolveSave(saved('p.png', 'ticket-window'));
    await flush(30);
    expect(upload).not.toHaveBeenCalled();
    expect(discard).toHaveBeenCalledWith(['ticket-window']);
    expect($<HTMLDialogElement>('confirm-dialog').open).toBe(true);
    $('confirm-btn-cancel').click();
    await closing;
    await flush(20);
    expect(app.getMarkdown()).toContain('a.assets/p.png');
  });

  it('H6 文件改名后再改回原名：加载代数递增、任务与记录作废，迟到回包不改稿也不增记录', async () => {
    vi.stubGlobal('Image', LoadableImage);
    const { imageUploadRegistry } = await import('../imageUpload');
    imageUploadRegistry.clear();
    const { app, runtime } = await boot(
      { imageUploadEnabled: true, imageUploadPort: 36677, sidebarPane: 'files' },
      { desktop: true, tauri: true, contents: { '/ws/a.md': '原文\n' } },
    );
    let fileName = 'a.md';
    vi.spyOn(runtime.bridge, 'listDir').mockImplementation(async dir => ({
      path: dir, dirs: [], files: dir === '/ws' ? [{ name: fileName, path: `/ws/${fileName}` }] : [],
    }));
    vi.spyOn(runtime.bridge, 'renameItem').mockImplementation(async (_from, nextName) => {
      fileName = nextName;
      return `/ws/${nextName}`;
    });
    vi.spyOn(runtime.bridge, 'watchFile').mockResolvedValue(undefined);
    vi.spyOn(runtime.bridge, 'unwatchFile').mockResolvedValue(undefined);
    vi.spyOn(runtime.bridge, 'syncWatchedDirs').mockResolvedValue({ watched: [], failed: [] });
    vi.spyOn(runtime.bridge, 'statFileFingerprint').mockResolvedValue({ exists: true, fingerprint: 'a', diskBytes: 10, tooLarge: false });
    await (app as unknown as { setWorkspaceDir: (dir: string) => Promise<void> }).setWorkspaceDir('/ws');
    await flush(30);
    await app.openFileByPath('/ws/a.md');
    await flush(30);
    expect(app.getMarkdown()).toContain('原文');

    vi.spyOn(runtime.bridge, 'saveAssetForUpload').mockImplementation(async (_docPath, name) => saved(name, `ticket-${name}`));
    const pendingUploads: Array<{ ticket: string; resolve: (r: ImageUploadResult) => void }> = [];
    vi.spyOn(runtime.bridge, 'uploadImageTicket').mockImplementation(ticket => new Promise(res => {
      pendingUploads.push({ ticket, resolve: res });
    }));

    // 第一张完成上传并登记记录
    pasteImage(app, '1.png');
    await app.editor.waitForImages();
    await flush(20);
    pendingUploads[0].resolve({ ok: true, url: 'https://cdn.example.com/1.png' });
    await flush(20);
    expect(app.getMarkdown()).toContain('![1.png](https://cdn.example.com/1.png)');
    expect(imageUploadRegistry.size).toBe(1);

    // 第二张在途时把文件改成 b.md 再改回 a.md
    pasteImage(app, '2.png');
    await app.editor.waitForImages();
    await flush(20);
    expect(pendingUploads.map(u => u.ticket)).toEqual(['ticket-1.png', 'ticket-2.png']);
    expect(app.imageUpload.getPendingCount()).toBe(1);
    const genBefore = app.editor.getDocumentGeneration();
    const renameTo = async (from: string, to: string) => {
      const li = $('file-tree').querySelector<HTMLElement>(`li[data-path="/ws/${from}"]`)!;
      expect(li).toBeTruthy();
      li.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 10, clientY: 10 }));
      $('tree-context-menu').querySelector<HTMLButtonElement>('[data-tree-act="rename"]')!.click();
      const input = $('file-tree').querySelector<HTMLInputElement>('.tree-inline-input')!;
      expect(input).toBeTruthy();
      input.value = to;
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      await flush(40);
    };
    await renameTo('a.md', 'b.md');
    expect(fileName).toBe('b.md');
    expect(app.editor.getDocumentGeneration()).toBeGreaterThan(genBefore);
    expect(app.imageUpload.getPendingCount()).toBe(0);
    expect(imageUploadRegistry.size).toBe(0);
    await renameTo('b.md', 'a.md');
    expect(fileName).toBe('a.md');
    const genAfter = app.editor.getDocumentGeneration();
    expect(genAfter).toBeGreaterThan(genBefore);

    // 改回原名后放行迟到回包：绝不改稿，也不新增记录
    pendingUploads[1].resolve({ ok: true, url: 'https://cdn.example.com/2.png' });
    await flush(30);
    expect(app.getMarkdown()).not.toContain('cdn.example.com/2.png');
    expect(app.getMarkdown()).toContain('a.assets/2.png');
    expect(imageUploadRegistry.size).toBe(0);
    expect(app.imageUpload.getPendingCount()).toBe(0);
  });

  it('H8 跨目录另存为且正文含本地相对图片时先提醒：取消不写盘，确认后才写盘', async () => {
    const { app, runtime, write } = await boot(
      { autoSave: false },
      { desktop: true, tauri: true, contents: { '/docs/a.md': '# 标题\n\n![图](a.assets/p.png)\n' } },
    );
    await app.openFileByPath('/docs/a.md');
    await flush(20);
    vi.spyOn(runtime.bridge, 'listDir').mockResolvedValue({ path: '/', dirs: [], files: [] });
    const pick = vi.spyOn(runtime.bridge, 'pickSaveFile').mockResolvedValue('/other/b.md');
    const saveAs = () => window.dispatchEvent(new KeyboardEvent('keydown', { key: 's', ctrlKey: true, shiftKey: true }));

    saveAs();
    await flush(10);
    expect($<HTMLDialogElement>('confirm-dialog').open).toBe(true);
    expect($('confirm-title').textContent).toBe('另存到其他文件夹？');
    expect($('confirm-message').textContent).toContain('/docs');
    expect($('confirm-message').textContent).toContain('不会自动复制或搬走');
    expect($('confirm-btn-primary').textContent).toBe('仍然另存');
    $('confirm-btn-cancel').click();
    await flush(30);
    expect(write).not.toHaveBeenCalled();
    expect(document.querySelector('.tab-item.active .tab-title')?.textContent).toBe('a.md');

    saveAs();
    await flush(10);
    expect($<HTMLDialogElement>('confirm-dialog').open).toBe(true);
    $('confirm-btn-primary').click();
    await flush(40);
    expect(write).toHaveBeenCalledWith('/other/b.md', expect.stringContaining('![图](a.assets/p.png)'), 'LF', expect.objectContaining({ saveMode: 'manual' }));
    expect(document.querySelector('.tab-item.active .tab-title')?.textContent).toBe('b.md');

    // 同目录另存为不需要提醒
    write.mockClear();
    pick.mockResolvedValue('/other/c.md');
    // 当前文档路径已是 /other/b.md，另存到 /other/c.md 与原文同一目录：直接写入
    saveAs();
    await flush(40);
    expect($<HTMLDialogElement>('confirm-dialog').open).toBe(false);
    expect(write).toHaveBeenCalledWith('/other/c.md', expect.stringContaining('![图](a.assets/p.png)'), 'LF', expect.objectContaining({ saveMode: 'manual' }));
  });

  it('M1 分屏左侧正常写作同步右栏期间不丢回填，同步结束后自动复核并换成外链', async () => {
    vi.stubGlobal('Image', LoadableImage);
    const { app, runtime } = await boot(
      { imageUploadEnabled: true, imageUploadPort: 36677 },
      { desktop: true, tauri: true, contents: { '/docs/a.md': '原文\n' } },
    );
    await app.openFileByPath('/docs/a.md');
    await flush(20);
    $('btn-split').click();
    await flush(20);
    expect($('pub-pane-image')).toBeTruthy();
    vi.spyOn(runtime.bridge, 'saveAssetForUpload').mockImplementation(async (_docPath, name) => saved(name, `ticket-${name}`));
    const pendingUploads: Array<{ ticket: string; resolve: (r: ImageUploadResult) => void }> = [];
    vi.spyOn(runtime.bridge, 'uploadImageTicket').mockImplementation(ticket => new Promise(res => {
      pendingUploads.push({ ticket, resolve: res });
    }));
    pasteImage(app, '1.png');
    await app.editor.waitForImages();
    await flush(20);
    pasteImage(app, '2.png');
    await app.editor.waitForImages();
    await flush(20);
    // 队列串行：只有第一张已提交，第二张在排队
    expect(pendingUploads.map(u => u.ticket)).toEqual(['ticket-1.png']);
    const view = app.editor.editor.view;
    const before = view.state.doc;

    // 左侧富文本继续正常打字 → 右栏源码同步短暂挂起（pendingSplit side 0）
    app.editor.editor.commands.insertContent('后续输入');
    expect(view.state.doc).not.toBe(before);
    pendingUploads[0].resolve({ ok: true, url: 'https://cdn.example.com/1.png' });
    // 先让微任务走完（此时右栏同步尚未结束，回填被延后而不是作废），再推进时间让同步完成后自动复核
    await flush(1);
    await tick(60);
    await tick(60);
    expect($('toast').textContent).toBe('');
    expect(app.getMarkdown()).toContain('![1.png](https://cdn.example.com/1.png)');
    // 第一张完成后队列继续提交第二张
    expect(pendingUploads.map(u => u.ticket)).toEqual(['ticket-1.png', 'ticket-2.png']);
    pendingUploads[1].resolve({ ok: true, url: 'https://cdn.example.com/2.png' });
    await tick(60);
    await tick(60);
    expect(app.getMarkdown()).toContain('![2.png](https://cdn.example.com/2.png)');
    expect(app.imageUpload.getPendingCount()).toBe(0);
    expect($('toast').textContent).toContain('已上传 2 张图片');
  });
});
