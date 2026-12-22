import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { createBlueEditor } from '../../editor/createEditor';
import type { AppSettings } from '../../services/bridge';
import { $ } from '../dom';

const rawIndex = readFileSync('index.html', 'utf8');
const page = new DOMParser().parseFromString(rawIndex, 'text/html');
const bootCode = readFileSync('public/boot.js', 'utf8');
const LS_SIDEBAR = 'blue-editor:boot-sidebar';
const LS_IMMERSIVE = 'blue-editor:boot-immersive';
const cleanup: (() => void)[] = [];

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
  let settingsGetImpl = async (): Promise<unknown> => prefs;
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
  vi.spyOn(bridge, 'onWindowCloseRequested').mockResolvedValue(() => {});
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
      openSettingsDialog: (tab?: string) => Promise<void>;
      getMarkdown: () => string;
    };
  };
  delete win.__blueV1;
  await import('../../main');
  if (opts.failBoot) {
    await vi.waitFor(() => expect(error).toHaveBeenCalled());
    vi.useFakeTimers();
    return { runtime, bridge, app: undefined as never, prefs, settingsGet, settingsReadRaw, setSettingsGetImpl, tauriInvoke, saveSettings, saveSession, write, read, destroy, draftClear, media, error, windowsTake, windowsClosing };
  }
  await vi.waitFor(() => expect(win.__blueV1).toBeTruthy());
  const app = win.__blueV1!;
  app.editor.editor.view.setProps({ handleScrollToSelection: () => true });
  cleanup.push(() => app.editor.destroy());
  vi.useFakeTimers();
  return { runtime, bridge, app, prefs, settingsGet, settingsReadRaw, setSettingsGetImpl, tauriInvoke, saveSettings, saveSession, write, read, destroy, draftClear, media, error, windowsTake, windowsClosing };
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
