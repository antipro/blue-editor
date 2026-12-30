import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { createBlueEditor } from '../../editor/createEditor';
import type { AppSettings, ListDirResp, ReadFileResp, SearchHit } from '../../services/bridge';
import { utf8Bytes } from '../largeFile';

const rawIndex = readFileSync('index.html', 'utf8');
const page = new DOMParser().parseFromString(rawIndex, 'text/html');
const cleanup: (() => void)[] = [];
let rafCallbacks: FrameRequestCallback[] = [];
let resizeCallbacks: (() => void)[] = [];
let resizeObserved: Element[] = [];

const el = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const settle = (ms = 30) => new Promise(resolve => setTimeout(resolve, ms));
const activePane = () => document.querySelector<HTMLElement>('.stab.active')?.dataset.pane ?? '';
const visiblePane = () => {
  for (const pane of ['files', 'outline', 'search'] as const) {
    if (!el(`pane-${pane}`).classList.contains('hidden')) return pane;
  }
  return '';
};
const tabTitles = () => [...document.querySelectorAll('.tab-title')].map(node => node.textContent);
const clickTab = (title: string) => {
  const tab = [...document.querySelectorAll<HTMLElement>('.tab-item')]
    .find(item => item.querySelector('.tab-title')?.textContent === title);
  expect(tab).toBeTruthy();
  tab!.click();
};

function readFile(path: string, content: string, extra: Partial<ReadFileResp> = {}): ReadFileResp {
  return {
    path, name: path.split('/').pop() || path, content, eol: 'LF', encoding: 'utf8',
    fingerprint: `fp:${path}`, diskBytes: utf8Bytes(content), ...extra,
  };
}

interface BootOptions {
  settings?: AppSettings;
  startupFiles?: string[];
  contents?: Record<string, string>;
  readImpl?: (path: string, smallOnly?: boolean) => Promise<ReadFileResp>;
  listDir?: (dir: string) => Promise<ListDirResp>;
  tauri?: boolean;
  rafQueue?: boolean;
  /** 模拟 #workspace 与 #sidebar 的实测宽度；左栏宽度省略时读取当前 --sidebar-width */
  layout?: { workspaceWidth: number; sidebarWidth?: number };
}

const cssSidebarWidth = () => parseFloat(document.documentElement.style.getPropertyValue('--sidebar-width')) || 248;
const layoutRect = (width: number) => ({
  left: 0, top: 0, right: width, bottom: 800, width, height: 800, x: 0, y: 0, toJSON: () => ({}),
}) as DOMRect;
const tabButton = (pane: string) => document.querySelector<HTMLButtonElement>(`.stab[data-pane="${pane}"]`)!;
const outlineParentId = () => el('outline-list').parentElement?.id ?? '';
const outlineItems = () => [...document.querySelectorAll<HTMLElement>('#outline-list li')];
const settleMicrotasks = async () => { await Promise.resolve(); await Promise.resolve(); };
const runPalette = (app: { openCmdPalette: (q?: string) => void }, title: string) => {
  app.openCmdPalette(title);
  const item = [...document.querySelectorAll<HTMLElement>('#cmd-list .cmd-item')]
    .find(el => (el.querySelector('.cmd-item-title')?.textContent || '').trim() === title);
  expect(item, title).toBeTruthy();
  item!.click();
};

type AppHandle = {
  editor: ReturnType<typeof createBlueEditor>;
  openFileByPath: (path: string, canOpen?: () => boolean) => Promise<unknown>;
  openCmdPalette: (initialQuery?: string) => void;
  setWorkspaceDir: (dir: string) => Promise<void>;
  getMarkdown: () => string;
};

async function boot(opts: BootOptions = {}) {
  document.body.replaceChildren(...page.body.cloneNode(true).childNodes);
  document.querySelectorAll('dialog').forEach(dlg => {
    dlg.showModal = () => { dlg.open = true; };
    dlg.close = () => { dlg.open = false; dlg.dispatchEvent(new Event('close')); };
  });
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {} }));
  vi.stubGlobal('ResizeObserver', class {
    constructor(cb: () => void) { resizeCallbacks.push(cb); }
    observe(target: Element) { resizeObserved.push(target); }
    unobserve() {}
    disconnect() {}
  });
  rafCallbacks = [];
  resizeCallbacks = [];
  resizeObserved = [];
  if (opts.rafQueue) {
    let id = 0;
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => { rafCallbacks.push(cb); return ++id; });
    vi.stubGlobal('cancelAnimationFrame', () => {});
  } else {
    vi.stubGlobal('requestAnimationFrame', () => 0);
  }
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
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
  const prefs: AppSettings = { autoSave: false, autoCheckUpdate: false, ...opts.settings };
  vi.spyOn(bridge, 'settingsGet').mockResolvedValue(prefs);
  const saveSettings = vi.spyOn(bridge, 'settingsSet').mockResolvedValue(undefined);
  vi.spyOn(bridge, 'consumeStartupFiles').mockResolvedValue(opts.startupFiles ?? []);
  const draftList = vi.spyOn(bridge, 'draftList').mockResolvedValue([]);
  const draftSave = vi.spyOn(bridge, 'draftSave').mockResolvedValue(undefined);
  vi.spyOn(bridge, 'draftClear').mockResolvedValue(undefined);
  vi.spyOn(bridge, 'draftRead').mockRejectedValue(new Error('没有草稿'));
  vi.spyOn(bridge, 'themesList').mockResolvedValue([]);
  let closeRequestHandler: ((ev: { preventDefault: () => void }) => void | Promise<void>) | null = null;
  vi.spyOn(bridge, 'onWindowCloseRequested').mockImplementation(async cb => {
    closeRequestHandler = cb;
    return () => {};
  });
  let externalFileHandler: ((ev: { path: string; kind: 'modified' | 'removed'; timestamp: number }) => void) | null = null;
  vi.spyOn(bridge, 'onExternalFileChanged').mockImplementation(async cb => {
    externalFileHandler = cb;
    return () => {};
  });
  vi.spyOn(bridge, 'onOpenFiles').mockResolvedValue(() => {});
  const saveSession = vi.spyOn(bridge, 'sessionSave').mockResolvedValue(true);
  vi.spyOn(bridge, 'windowsTakeOpenFiles').mockResolvedValue([]);
  vi.spyOn(bridge, 'windowsSetClosing').mockResolvedValue(true);
  if (opts.tauri !== undefined) vi.spyOn(bridge, 'isTauri').mockReturnValue(opts.tauri);
  const readTextFile = vi.spyOn(bridge, 'readTextFile').mockImplementation(opts.readImpl ?? (async (path: string) => (
    readFile(path, opts.contents?.[path] ?? '')
  )));
  const listDir = vi.spyOn(bridge, 'listDir').mockImplementation(opts.listDir ?? (async dir => ({ path: dir, dirs: [], files: [] })));
  const writeTextFile = vi.spyOn(bridge, 'writeTextFile').mockResolvedValue({ fingerprint: 'b', snapshotStatus: 'saved' as const });
  const historySnap = vi.spyOn(bridge, 'historySnap').mockResolvedValue('saved');
  const windowDestroy = vi.spyOn(bridge, 'windowDestroy').mockResolvedValue(undefined);
  const pickFolder = vi.spyOn(bridge, 'pickFolder').mockResolvedValue(null);
  const pickOpenFile = vi.spyOn(bridge, 'pickOpenFile').mockResolvedValue(null);
  const pickSaveFile = vi.spyOn(bridge, 'pickSaveFile').mockResolvedValue(null);
  const searchWorkspace = vi.spyOn(bridge, 'searchWorkspace').mockResolvedValue([] as SearchHit[]);
  const createFile = vi.spyOn(bridge, 'createFile').mockImplementation(async (dir, name) => `${dir}/${name}`);
  const createDir = vi.spyOn(bridge, 'createDir').mockImplementation(async (dir, name) => `${dir}/${name}`);
  const win = window as unknown as { __blueV1?: AppHandle };
  delete win.__blueV1;
  const layoutState = opts.layout ? { workspaceWidth: opts.layout.workspaceWidth, sidebarWidth: opts.layout.sidebarWidth } : null;
  if (layoutState) {
    el('workspace').getBoundingClientRect = () => layoutRect(layoutState.workspaceWidth);
    el('sidebar').getBoundingClientRect = () => layoutRect(layoutState.sidebarWidth ?? cssSidebarWidth());
  }
  const setLayout = async (next: { workspaceWidth?: number; sidebarWidth?: number }) => {
    if (!layoutState) throw new Error('本次启动未启用布局模拟');
    if (next.workspaceWidth !== undefined) layoutState.workspaceWidth = next.workspaceWidth;
    if (next.sidebarWidth !== undefined) layoutState.sidebarWidth = next.sidebarWidth;
    window.dispatchEvent(new Event('resize'));
    await settleMicrotasks();
  };
  await import('../../main');
  await vi.waitFor(() => expect(win.__blueV1).toBeTruthy());
  const app = win.__blueV1!;
  app.editor.editor.view.setProps({ handleScrollToSelection: () => true });
  cleanup.push(() => { if (!app.editor.editor.isDestroyed) app.editor.destroy(); });
  const requestClose = async () => {
    expect(closeRequestHandler).toBeTruthy();
    await closeRequestHandler!({ preventDefault() {} });
  };
  return {
    app, bridge, prefs, saveSettings, saveSession, draftList, draftSave, readTextFile, listDir,
    writeTextFile, historySnap, windowDestroy, pickFolder, pickOpenFile, pickSaveFile, searchWorkspace,
    createFile, createDir, requestClose, setLayout,
    externalFile: (ev: { path: string; kind: 'modified' | 'removed'; timestamp: number }) => externalFileHandler?.(ev),
  };
}

function resetBoot() {
  cleanup.splice(0).reverse().forEach(fn => fn());
  document.body.replaceChildren();
  document.body.className = '';
  document.documentElement.className = '';
  delete document.documentElement.dataset.skin;
  delete document.documentElement.dataset.immersiveWing;
  localStorage.clear();
  rafCallbacks = [];
  resizeCallbacks = [];
  resizeObserved = [];
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.resetModules();
}

afterEach(resetBoot);

function expectNoWorkspaceAttached(booted: { listDir: ReturnType<typeof vi.spyOn> }) {
  expect(el('workspace-dir').textContent).toBe('未打开文件夹');
  expect(el('workspace-dir').title).toBe('');
  expect(el('btn-close-folder').classList.contains('hidden')).toBe(true);
  expect(booted.listDir).not.toHaveBeenCalled();
}

describe('无目录打开单文件的侧栏体验', () => {
  it('冷启动打开单文件：不自动挂父目录，侧栏临时切到「大纲」且不覆盖持久化偏好', async () => {
    const booted = await boot({
      tauri: true,
      startupFiles: ['/notes/sub/a.md'],
      contents: { '/notes/sub/a.md': '# 一级标题\n\n正文' },
      settings: { sidebarPane: 'files' },
    });
    expect(document.querySelector('.tab-item.active .tab-title')?.textContent).toBe('a.md');
    expectNoWorkspaceAttached(booted);
    expect(activePane()).toBe('outline');
    expect(visiblePane()).toBe('outline');
    expect(el('pane-outline').classList.contains('hidden')).toBe(false);
    expect(el('pane-files').classList.contains('hidden')).toBe(true);
    expect(booted.prefs.sidebarPane).toBe('files');
    expect(booted.saveSettings).not.toHaveBeenCalledWith(expect.objectContaining({ sidebarPane: expect.anything() }));
    // 无目录空态已就绪，不会留下空 <ul>
    expect(el('file-tree').textContent).toContain('当前未打开文件夹');
    expect(el('file-tree').textContent).toContain('打开笔记目录后可浏览文件树与全文搜索');
    expect(el('btn-open-current-folder')).toBeTruthy();
  });

  it('运行中热打开单文件同样不挂父目录并临时切到「大纲」', async () => {
    const booted = await boot({
      tauri: true,
      contents: { '/notes/b.md': '# 热打开\n\n正文' },
      settings: { sidebarPane: 'files' },
    });
    expect(activePane()).toBe('files');
    expect(document.querySelector('.tab-item.active .tab-title')?.textContent).toBe('欢迎体验.md');
    const opened = await booted.app.openFileByPath('/notes/b.md');
    expect(opened).toBeTruthy();
    expect(document.querySelector('.tab-item.active .tab-title')?.textContent).toBe('b.md');
    expectNoWorkspaceAttached(booted);
    expect(activePane()).toBe('outline');
    expect(booted.prefs.sidebarPane).toBe('files');
  });

  it('浏览器拖入单文件也会临时切到「大纲」，且不写入偏好', async () => {
    const booted = await boot({ settings: { sidebarPane: 'files' } });
    const content = '# 拖入文档\n\n正文';
    const file = new window.File([content], 'drop.md', { type: 'text/markdown' });
    if (typeof file.text !== 'function') Object.defineProperty(file, 'text', { value: async () => content });
    const event = new Event('drop', { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'dataTransfer', { value: { files: [file], types: ['Files'] } });
    window.dispatchEvent(event);
    await vi.waitFor(() => expect(document.querySelector('.tab-item.active .tab-title')?.textContent).toBe('drop.md'));
    expect(activePane()).toBe('outline');
    expect(booted.prefs.sidebarPane).toBe('files');
    expect(booted.saveSettings).not.toHaveBeenCalledWith(expect.objectContaining({ sidebarPane: expect.anything() }));
    // 浏览器拖入文档没有真实本地路径：不显示「打开当前文件所在文件夹」
    expect(el('btn-open-current-folder')).toBeNull();
  });

  it('原本停在「搜索」页签时不抢走用户当前页签', async () => {
    const booted = await boot({
      tauri: true,
      startupFiles: ['/notes/a.md'],
      contents: { '/notes/a.md': '# A' },
      settings: { sidebarPane: 'search' },
    });
    expect(activePane()).toBe('search');
    expect(visiblePane()).toBe('search');
    expect(booted.prefs.sidebarPane).toBe('search');
    expectNoWorkspaceAttached(booted);
  });

  it('用户主动切回「文件」页签后，仅切换标签不会被弹回「大纲」；再次主动打开单文件才按规则切一次', async () => {
    const booted = await boot({
      tauri: true,
      contents: { '/a.md': '# A', '/b.md': '# B' },
      settings: { sidebarPane: 'files' },
    });
    await booted.app.openFileByPath('/a.md');
    expect(document.querySelector('.tab-item.active .tab-title')?.textContent).toBe('a.md');
    expect(activePane()).toBe('outline');
    document.querySelector<HTMLElement>('.stab[data-pane="files"]')!.click();
    expect(activePane()).toBe('files');
    expect(booted.prefs.sidebarPane).toBe('files');
    // 主动切换标签（点标签页）不应把用户弹回大纲
    clickTab('欢迎体验.md');
    expect(document.querySelector('.tab-item.active .tab-title')?.textContent).toBe('欢迎体验.md');
    expect(activePane()).toBe('files');
    clickTab('a.md');
    expect(document.querySelector('.tab-item.active .tab-title')?.textContent).toBe('a.md');
    expect(activePane()).toBe('files');
    // 再次通过「打开文件」动作打开另一篇，才按无目录规则临时切一次大纲
    await booted.app.openFileByPath('/b.md');
    expect(document.querySelector('.tab-item.active .tab-title')?.textContent).toBe('b.md');
    expect(activePane()).toBe('outline');
    document.querySelector<HTMLElement>('.stab[data-pane="files"]')!.click();
    clickTab('a.md');
    expect(document.querySelector('.tab-item.active .tab-title')?.textContent).toBe('a.md');
    expect(activePane()).toBe('files');
    expect(booted.prefs.sidebarPane).toBe('files');
  });
});

describe('单文件打开严格尊重侧栏隐藏与沉浸态', () => {
  it('侧栏原本隐藏：打开单文件不强行展开，缓存保持 0 且偏好不变', async () => {
    const booted = await boot({
      tauri: true,
      startupFiles: ['/notes/a.md'],
      contents: { '/notes/a.md': '# A' },
      settings: { sidebar: false, sidebarPane: 'files' },
    });
    expect(el('sidebar').classList.contains('hidden')).toBe(true);
    expect(el('btn-sidebar').classList.contains('active')).toBe(false);
    expect(localStorage.getItem('blue-editor:boot-sidebar')).toBe('0');
    expect(booted.prefs.sidebar).toBe(false);
    expect(booted.prefs.sidebarPane).toBe('files');
    expect(booted.saveSettings).not.toHaveBeenCalledWith(expect.objectContaining({ sidebar: true }));
    expectNoWorkspaceAttached(booted);
  });

  it('沉浸模式下打开单文件保持隐藏：不取消沉浸、不污染首帧缓存', async () => {
    const booted = await boot({
      tauri: true,
      startupFiles: ['/notes/a.md'],
      contents: { '/notes/a.md': '# A' },
      settings: { sidebar: false, launchImmersive: true, sidebarPane: 'files' },
    });
    expect(document.body.classList.contains('immersive-mode')).toBe(true);
    expect(el('sidebar').inert).toBe(true);
    expect(el('sidebar').classList.contains('hidden')).toBe(true);
    expect(localStorage.getItem('blue-editor:boot-sidebar')).toBe('0');
    expect(booted.prefs.sidebar).toBe(false);
    expect(booted.prefs.sidebarPane).toBe('files');
    expectNoWorkspaceAttached(booted);
  });
});

describe('已有工作区目录时打开其他目录的单文件', () => {
  it('保持现有工作区与「文件」页签不变', async () => {
    const booted = await boot({
      tauri: true,
      contents: { '/other/b.md': '# 另一目录\n\n正文' },
      settings: { sidebarPane: 'files' },
    });
    booted.pickFolder.mockResolvedValue('/ws');
    booted.listDir.mockImplementation(async dir => ({
      path: dir, dirs: [], files: dir === '/ws' ? [{ name: 'a.md', path: '/ws/a.md' }] : [],
    }));
    el('btn-open-folder').click();
    await vi.waitFor(() => expect(el('workspace-dir').textContent).toBe('ws'));
    expect(activePane()).toBe('files');
    expect(el('btn-close-folder').classList.contains('hidden')).toBe(false);
    booted.listDir.mockClear();

    await booted.app.openFileByPath('/other/b.md');
    expect(document.querySelector('.tab-item.active .tab-title')?.textContent).toBe('b.md');
    expect(el('workspace-dir').textContent).toBe('ws');
    expect(el('workspace-dir').title).toBe('/ws');
    expect(el('btn-close-folder').classList.contains('hidden')).toBe(false);
    expect(activePane()).toBe('files');
    expect(visiblePane()).toBe('files');
    expect(booted.listDir).not.toHaveBeenCalledWith('/other');
    expect(booted.prefs.sidebarPane).toBe('files');
    expect((await import('../fileTree')).getWorkspaceDir()).toBe('/ws');
  });
});

describe('关闭当前文件夹', () => {
  it('点击关闭按钮：清空目录、缓存与搜索，隐藏按钮，会话写入空目录，已开标签与未保存修改完好', async () => {
    const booted = await boot({
      tauri: true,
      settings: { restoreSession: true },
      contents: { '/ws/a.md': '# A\n\n原文', '/ws/b.md': '# B\n\n原文' },
    });
    booted.pickFolder.mockResolvedValue('/ws');
    booted.listDir.mockImplementation(async dir => ({
      path: dir,
      dirs: dir === '/ws' ? [{ name: 'sub', path: '/ws/sub' }] : [],
      files: dir === '/ws'
        ? [{ name: 'a.md', path: '/ws/a.md' }, { name: 'b.md', path: '/ws/b.md' }]
        : dir === '/ws/sub' ? [{ name: 'c.md', path: '/ws/sub/c.md' }] : [],
    }));
    el('btn-open-folder').click();
    await vi.waitFor(() => expect(el('workspace-dir').textContent).toBe('ws'));
    await booted.app.openFileByPath('/ws/a.md');
    await booted.app.openFileByPath('/ws/b.md');
    await vi.waitFor(() => expect(tabTitles()).toEqual(['欢迎体验.md', 'a.md', 'b.md']));
    // 展开子目录并填充目录缓存、展开集合
    el('file-tree').querySelector<HTMLElement>('[data-kind="dir"]')!.click();
    await vi.waitFor(() => expect(el('file-tree').textContent).toContain('c.md'));
    // 填充文件夹搜索结果
    booted.searchWorkspace.mockResolvedValue([{ name: 'a.md', path: '/ws/a.md', relPath: 'a.md', line: 1, snippet: '# A' }]);
    el<HTMLInputElement>('ws-search-input').value = 'A';
    const tree = await import('../fileTree');
    await tree.runWorkspaceSearch();
    expect(el('ws-search-results').children).toHaveLength(1);

    // 切到 a.md 做未保存修改
    clickTab('a.md');
    await vi.waitFor(() => expect(document.querySelector('.tab-item.active .tab-title')?.textContent).toBe('a.md'));
    el('btn-source').click();
    const src = el<HTMLTextAreaElement>('source-editor');
    src.value = '# A 改写\n\n还没有保存的修改';
    src.dispatchEvent(new Event('input'));
    expect(document.querySelectorAll('.tab-dirty')).toHaveLength(1);

    const listCalls = booted.listDir.mock.calls.length;
    el('btn-close-folder').click();
    expect(el('toast').textContent).toBe('已关闭当前文件夹');
    expect(el('workspace-dir').textContent).toBe('未打开文件夹');
    expect(el('workspace-dir').title).toBe('');
    expect(el('btn-close-folder').classList.contains('hidden')).toBe(true);
    expect(tree.hasWorkspaceDir()).toBe(false);
    expect(tree.getWorkspaceDir()).toBeNull();
    expect(tree.getWorkspaceFilesFlat()).toEqual([]);
    expect(el('file-tree').querySelectorAll('li[data-path]')).toHaveLength(0);
    expect(el('file-tree').textContent).toContain('当前未打开文件夹');
    expect(el('file-tree').textContent).not.toContain('c.md');
    expect(el('ws-search-results').children).toHaveLength(0);
    expect(el('ws-search-meta').textContent).toBe('输入关键词检索整个目录');
    expect(el<HTMLInputElement>('ws-search-input').value).toBe('');
    expect(el('btn-open-current-folder')).toBeTruthy();

    // 切标签：已打开文档、未保存修改完好，也不会再自动挂回父目录
    clickTab('b.md');
    await vi.waitFor(() => expect(document.querySelector('.tab-item.active .tab-title')?.textContent).toBe('b.md'));
    expect(el('workspace-dir').textContent).toBe('未打开文件夹');
    expect(el('btn-close-folder').classList.contains('hidden')).toBe(true);
    clickTab('a.md');
    await vi.waitFor(() => expect(document.querySelector('.tab-item.active .tab-title')?.textContent).toBe('a.md'));
    expect(el('workspace-dir').textContent).toBe('未打开文件夹');
    expect(el('btn-close-folder').classList.contains('hidden')).toBe(true);
    expect(booted.listDir.mock.calls.length).toBe(listCalls);
    expect(document.querySelectorAll('.tab-dirty')).toHaveLength(1);
    expect(el<HTMLTextAreaElement>('source-editor').value).toBe('# A 改写\n\n还没有保存的修改');

    // 会话写入空 workspaceDir，下次启动不再恢复刚关掉的目录
    await vi.waitFor(() => {
      const calls = booted.saveSession.mock.calls;
      expect(calls.length).toBeGreaterThan(0);
      expect(calls.at(-1)![0]).toMatchObject({ workspaceDir: null });
    }, { timeout: 2500 });

    // 重新主动打开同一目录时，之前的展开状态与旧缓存已被清空
    el('btn-open-folder').click();
    await vi.waitFor(() => expect(el('workspace-dir').textContent).toBe('ws'));
    await vi.waitFor(() => expect(el('file-tree').textContent).toContain('sub'));
    expect(el('file-tree').textContent).not.toContain('c.md');
  });

  it('命令面板「关闭当前文件夹」：有目录时关闭并提示，无目录时仅轻提示', async () => {
    const booted = await boot({ tauri: true });
    expect(activePane()).toBe('files');
    booted.app.openCmdPalette('关闭当前文件夹');
    const noWorkspaceItem = [...document.querySelectorAll<HTMLElement>('#cmd-list .cmd-item')]
      .find(li => li.textContent?.includes('关闭当前文件夹'));
    expect(noWorkspaceItem).toBeTruthy();
    noWorkspaceItem!.click();
    expect(el('toast').textContent).toBe('当前未打开文件夹');
    expect(el('workspace-dir').textContent).toBe('未打开文件夹');

    booted.pickFolder.mockResolvedValue('/ws');
    booted.listDir.mockResolvedValue({ path: '/ws', dirs: [], files: [] });
    el('btn-open-folder').click();
    await vi.waitFor(() => expect(el('workspace-dir').textContent).toBe('ws'));
    expect(el('btn-close-folder').classList.contains('hidden')).toBe(false);

    booted.app.openCmdPalette('关闭当前文件夹');
    const item = [...document.querySelectorAll<HTMLElement>('#cmd-list .cmd-item')]
      .find(li => li.textContent?.includes('关闭当前文件夹'));
    item!.click();
    expect(el('toast').textContent).toBe('已关闭当前文件夹');
    expect(el('workspace-dir').textContent).toBe('未打开文件夹');
    expect(el('btn-close-folder').classList.contains('hidden')).toBe(true);
    expect((await import('../fileTree')).hasWorkspaceDir()).toBe(false);
  });
});

describe('异步竞态：关闭文件夹后迟到结果自动作废', () => {
  it('打开目录尚未返回时点击关闭：迟到的目录列表不会写回', async () => {
    const booted = await boot({ tauri: true, settings: { sidebarPane: 'files' } });
    let releaseDir!: (value: ListDirResp) => void;
    const slow = new Promise<ListDirResp>(resolve => { releaseDir = resolve; });
    booted.listDir.mockReturnValueOnce(slow);
    booted.pickFolder.mockResolvedValue('/slow');
    el('btn-open-folder').click();
    await vi.waitFor(() => expect(el('workspace-dir').textContent).toBe('slow'));
    expect(el('btn-close-folder').classList.contains('hidden')).toBe(false);

    el('btn-close-folder').click();
    expect(el('workspace-dir').textContent).toBe('未打开文件夹');
    expect(el('btn-close-folder').classList.contains('hidden')).toBe(true);

    releaseDir({ path: '/slow', dirs: [], files: [{ name: 'late.md', path: '/slow/late.md' }] });
    await settle(40);
    expect(el('workspace-dir').textContent).toBe('未打开文件夹');
    expect(el('btn-close-folder').classList.contains('hidden')).toBe(true);
    expect(el('file-tree').textContent).toContain('当前未打开文件夹');
    expect(el('file-tree').textContent).not.toContain('late.md');
    expect(el('file-tree').querySelectorAll('li[data-path]')).toHaveLength(0);
    expect((await import('../fileTree')).hasWorkspaceDir()).toBe(false);
  });

  it('后台会话恢复进行中关闭文件夹：旧 workspaceDir 返回后也不会复活', async () => {
    let releaseOld!: (value: ListDirResp) => void;
    const oldDir = new Promise<ListDirResp>(resolve => { releaseOld = resolve; });
    const booted = await boot({
      rafQueue: true,
      tauri: true,
      startupFiles: ['/notes/target.md'],
      contents: { '/notes/target.md': '# 目标正文' },
      settings: {
        restoreSession: true,
        sidebarPane: 'files',
        lastSession: { workspaceDir: '/old', files: [], activePath: null },
      },
      listDir: async dir => dir === '/old' ? oldDir : { path: dir, dirs: [], files: [] },
    });
    expect(document.querySelector('.tab-item.active .tab-title')?.textContent).toBe('target.md');
    expect(activePane()).toBe('outline');
    rafCallbacks.splice(0).forEach(cb => cb(0));
    await vi.waitFor(() => expect(booted.listDir).toHaveBeenCalledWith('/old'));

    // 后台仍卡在旧目录读取：用户通过命令面板关闭当前文件夹
    booted.app.openCmdPalette('关闭当前文件夹');
    const item = [...document.querySelectorAll<HTMLElement>('#cmd-list .cmd-item')]
      .find(li => li.textContent?.includes('关闭当前文件夹'));
    item!.click();
    expect(el('toast').textContent).toBe('当前未打开文件夹');

    releaseOld({ path: '/old', dirs: [], files: [{ name: 'old.md', path: '/old/old.md' }] });
    await vi.waitFor(() => expect(booted.draftList).toHaveBeenCalledTimes(1), { timeout: 2500 });
    await settle(40);
    expect(el('workspace-dir').textContent).toBe('未打开文件夹');
    expect(el('btn-close-folder').classList.contains('hidden')).toBe(true);
    expect(el('file-tree').textContent).toContain('当前未打开文件夹');
    expect(el('file-tree').textContent).not.toContain('old.md');
    expect(activePane()).toBe('outline');
    expect((await import('../fileTree')).hasWorkspaceDir()).toBe(false);
    // 收尾后的会话也不会再保存旧目录
    await vi.waitFor(() => {
      const calls = booted.saveSession.mock.calls;
      expect(calls.length).toBeGreaterThan(0);
      expect(calls.at(-1)![0]).toMatchObject({ workspaceDir: null });
    }, { timeout: 2500 });
  });
});

describe('无目录空态的「打开当前文件所在文件夹」入口', () => {
  it('点击后主动打开当前文件所在目录、显示关闭按钮并切到「文件」页', async () => {
    const booted = await boot({
      tauri: true,
      startupFiles: ['/notes/sub/a.md'],
      contents: { '/notes/sub/a.md': '# A' },
      listDir: async dir => ({
        path: dir, dirs: [],
        files: dir === '/notes/sub' ? [{ name: 'a.md', path: '/notes/sub/a.md' }] : [],
      }),
    });
    expect(activePane()).toBe('outline');
    expect(el('btn-open-current-folder')).toBeTruthy();
    expect((await import('../fileTree')).hasWorkspaceDir()).toBe(false);

    document.querySelector<HTMLElement>('.stab[data-pane="files"]')!.click();
    expect(activePane()).toBe('files');
    const openBtn = el<HTMLButtonElement>('btn-open-current-folder');
    expect(openBtn.textContent).toBe('打开当前文件所在文件夹');
    openBtn.click();

    await vi.waitFor(() => expect(el('workspace-dir').textContent).toBe('sub'));
    expect(booted.listDir).toHaveBeenCalledWith('/notes/sub');
    expect(el('workspace-dir').title).toBe('/notes/sub');
    expect(el('btn-close-folder').classList.contains('hidden')).toBe(false);
    expect(activePane()).toBe('files');
    expect(visiblePane()).toBe('files');
    await vi.waitFor(() => expect(el('file-tree').textContent).toContain('a.md'));
    expect((await import('../fileTree')).getWorkspaceDir()).toBe('/notes/sub');
    expect(document.querySelector('.tab-item.active .tab-title')?.textContent).toBe('a.md');
  });

  it('欢迎页与未命名文档不显示该按钮；非桌面环境有路径时也不显示', async () => {
    const booted = await boot({ tauri: true });
    expect(document.querySelector('.tab-item.active .tab-title')?.textContent).toBe('欢迎体验.md');
    expect(el('btn-open-current-folder')).toBeNull();
    expect(el('file-tree').textContent).toContain('当前未打开文件夹');
    el('btn-new-tab').click();
    expect(document.querySelector('.tab-item.active .tab-title')?.textContent).toBe('未命名.md');
    expect(el('btn-open-current-folder')).toBeNull();
    expectNoWorkspaceAttached(booted);
    resetBoot();

    const browser = await boot({
      startupFiles: ['/notes/a.md'],
      contents: { '/notes/a.md': '# A' },
    });
    expect(document.querySelector('.tab-item.active .tab-title')?.textContent).toBe('a.md');
    expect(activePane()).toBe('outline');
    expect(el('btn-open-current-folder')).toBeNull();
    expect(el('file-tree').textContent).toContain('当前未打开文件夹');
    expectNoWorkspaceAttached(browser);
  });
});

describe('带文件冷启动并开启恢复上次会话', () => {
  it('后台恢复出旧工作区目录且用户未操作侧栏：按持久化偏好还原页签', async () => {
    let releaseDir!: (value: ListDirResp) => void;
    const oldDir = new Promise<ListDirResp>(resolve => { releaseDir = resolve; });
    const booted = await boot({
      rafQueue: true,
      tauri: true,
      startupFiles: ['/notes/target.md'],
      contents: { '/notes/target.md': '# 目标正文' },
      settings: {
        restoreSession: true,
        sidebarPane: 'files',
        lastSession: { workspaceDir: '/old', files: [], activePath: null },
      },
      listDir: async dir => dir === '/old' ? oldDir : { path: dir, dirs: [], files: [] },
    });
    expect(document.querySelector('.tab-item.active .tab-title')?.textContent).toBe('target.md');
    expect(el('workspace-dir').textContent).toBe('未打开文件夹');
    expect(activePane()).toBe('outline');
    expect(booted.listDir).not.toHaveBeenCalledWith('/notes');

    rafCallbacks.splice(0).forEach(cb => cb(0));
    await vi.waitFor(() => expect(booted.listDir).toHaveBeenCalledWith('/old'));
    releaseDir({ path: '/old', dirs: [], files: [{ name: 'old.md', path: '/old/old.md' }] });
    await vi.waitFor(() => expect(el('workspace-dir').textContent).toBe('old'));
    await vi.waitFor(() => expect(booted.draftList).toHaveBeenCalledTimes(1), { timeout: 2500 });
    expect(activePane()).toBe('files');
    expect(visiblePane()).toBe('files');
    expect(el('btn-close-folder').classList.contains('hidden')).toBe(false);
    expect(document.querySelector('.tab-item.active .tab-title')?.textContent).toBe('target.md');
    expect(booted.prefs.sidebarPane).toBe('files');
  });

  it('用户在后台恢复期间亲手点过侧栏页签：收尾不覆盖用户当前页签', async () => {
    let releaseDir!: (value: ListDirResp) => void;
    const oldDir = new Promise<ListDirResp>(resolve => { releaseDir = resolve; });
    const booted = await boot({
      rafQueue: true,
      tauri: true,
      startupFiles: ['/notes/target.md'],
      contents: { '/notes/target.md': '# 目标正文' },
      settings: {
        restoreSession: true,
        sidebarPane: 'files',
        lastSession: { workspaceDir: '/old', files: [], activePath: null },
      },
      listDir: async dir => dir === '/old' ? oldDir : { path: dir, dirs: [], files: [] },
    });
    expect(activePane()).toBe('outline');
    document.querySelector<HTMLElement>('.stab[data-pane="search"]')!.click();
    expect(activePane()).toBe('search');

    rafCallbacks.splice(0).forEach(cb => cb(0));
    await vi.waitFor(() => expect(booted.listDir).toHaveBeenCalledWith('/old'));
    releaseDir({ path: '/old', dirs: [], files: [{ name: 'old.md', path: '/old/old.md' }] });
    await vi.waitFor(() => expect(booted.draftList).toHaveBeenCalledTimes(1), { timeout: 2500 });
    expect(el('workspace-dir').textContent).toBe('old');
    expect(activePane()).toBe('search');
    expect(visiblePane()).toBe('search');
  });

  it('原会话没有 workspaceDir：后台收尾后保持无目录与「大纲」页，不回退挂父目录', async () => {
    const booted = await boot({
      rafQueue: true,
      tauri: true,
      startupFiles: ['/notes/target.md'],
      contents: { '/notes/target.md': '# 目标正文', '/old/h1.md': '# 旧一' },
      settings: {
        restoreSession: true,
        sidebarPane: 'files',
        lastSession: { workspaceDir: null, files: ['/old/h1.md'], activePath: '/old/h1.md' },
      },
    });
    expect(document.querySelector('.tab-item.active .tab-title')?.textContent).toBe('target.md');
    expect(activePane()).toBe('outline');
    rafCallbacks.splice(0).forEach(cb => cb(0));
    await vi.waitFor(() => expect(booted.draftList).toHaveBeenCalledTimes(1), { timeout: 2500 });
    await vi.waitFor(() => expect(tabTitles()).toEqual(['h1.md', 'target.md']));
    await settle(30);
    expect(document.querySelector('.tab-item.active .tab-title')?.textContent).toBe('target.md');
    expectNoWorkspaceAttached(booted);
    expect(el('workspace-dir').textContent).toBe('未打开文件夹');
    expect(activePane()).toBe('outline');
    expect(visiblePane()).toBe('outline');
    expect(el('btn-close-folder').classList.contains('hidden')).toBe(true);
    expect(el('file-tree').textContent).toContain('当前未打开文件夹');
    expect(booted.prefs.sidebarPane).toBe('files');
  });
});

describe('保存与另存为无目录单文件', () => {
  it('获得新路径后不自动挂父目录，刷新空态入口并按单文件规则临时切到「大纲」', async () => {
    const booted = await boot({ tauri: true, settings: { sidebarPane: 'files' } });
    booted.readTextFile.mockRejectedValue(new Error('[MISSING] 文件不存在'));
    booted.pickSaveFile.mockResolvedValueOnce('/saved/note.md').mockResolvedValueOnce('/other/renamed.md');
    el('btn-new-tab').click();
    el('btn-source').click();
    const src = el<HTMLTextAreaElement>('source-editor');
    src.value = '# 草稿标题\n\n正文';
    src.dispatchEvent(new Event('input'));
    expect(el('btn-open-current-folder')).toBeNull();
    expect(activePane()).toBe('files');

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 's', ctrlKey: true }));
    await vi.waitFor(() => expect(booted.writeTextFile).toHaveBeenCalledWith(
      '/saved/note.md', '# 草稿标题\n\n正文', 'LF', expect.objectContaining({ saveMode: 'manual' }),
    ));
    await vi.waitFor(() => expect(document.querySelector('.tab-item.active .tab-title')?.textContent).toBe('note.md'));
    expectNoWorkspaceAttached(booted);
    expect(document.querySelector('.tab-item.active')?.getAttribute('title')).toBe('/saved/note.md');
    expect((await import('../fileTree')).hasWorkspaceDir()).toBe(false);
    expect(el('btn-open-current-folder')).toBeTruthy();
    // 首次保存拿到真实路径后临时切到「大纲」，不写入偏好
    expect(activePane()).toBe('outline');
    expect(visiblePane()).toBe('outline');
    expect(booted.prefs.sidebarPane).toBe('files');
    expect(booted.saveSettings).not.toHaveBeenCalledWith(expect.objectContaining({ sidebarPane: expect.anything() }));
    expect(el('sidebar').classList.contains('hidden')).toBe(false);

    // 用户切回「文件」页后另存为：同样临时切到「大纲」
    document.querySelector<HTMLElement>('.stab[data-pane="files"]')!.click();
    expect(activePane()).toBe('files');
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 's', ctrlKey: true, shiftKey: true }));
    await vi.waitFor(() => expect(booted.writeTextFile).toHaveBeenCalledWith(
      '/other/renamed.md', expect.any(String), 'LF', expect.objectContaining({ saveMode: 'manual' }),
    ));
    await vi.waitFor(() => expect(document.querySelector('.tab-item.active .tab-title')?.textContent).toBe('renamed.md'));
    expect(activePane()).toBe('outline');
    expect(visiblePane()).toBe('outline');
    expect(el('workspace-dir').textContent).toBe('未打开文件夹');
    expect(el('btn-close-folder').classList.contains('hidden')).toBe(true);
    expect((await import('../fileTree')).hasWorkspaceDir()).toBe(false);
    expect(booted.listDir).not.toHaveBeenCalled();
    expect(el('btn-open-current-folder')).toBeTruthy();
    expect(booted.prefs.sidebarPane).toBe('files');

    // 点击空态入口后，按新路径打开 /other 而不是旧的 /saved
    booted.listDir.mockImplementation(async dir => ({
      path: dir, dirs: [], files: [{ name: 'renamed.md', path: '/other/renamed.md' }],
    }));
    el<HTMLButtonElement>('btn-open-current-folder').click();
    await vi.waitFor(() => expect(el('workspace-dir').textContent).toBe('other'));
    expect(booted.listDir).toHaveBeenCalledWith('/other');
    expect(activePane()).toBe('files');
    expect(el('btn-close-folder').classList.contains('hidden')).toBe(false);
    // 等正文编辑后的字数/大纲防抖刷新在页面仍存在时落完，避免测试清理 DOM 后触发迟到定时器
    await settle(260);
  });

  it('侧栏原本隐藏：首次保存临时切到「大纲」也不强行展开侧栏、不污染首帧缓存与偏好', async () => {
    const booted = await boot({ tauri: true, settings: { sidebar: false, sidebarPane: 'files' } });
    booted.readTextFile.mockRejectedValue(new Error('[MISSING] 文件不存在'));
    booted.pickSaveFile.mockResolvedValueOnce('/saved/hidden.md');
    el('btn-new-tab').click();
    el('btn-source').click();
    const src = el<HTMLTextAreaElement>('source-editor');
    src.value = '# 隐藏侧栏草稿';
    src.dispatchEvent(new Event('input'));

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 's', ctrlKey: true }));
    await vi.waitFor(() => expect(document.querySelector('.tab-item.active .tab-title')?.textContent).toBe('hidden.md'));
    expect(activePane()).toBe('outline');
    expect(el('sidebar').classList.contains('hidden')).toBe(true);
    expect(el('btn-sidebar').classList.contains('active')).toBe(false);
    expect(localStorage.getItem('blue-editor:boot-sidebar')).toBe('0');
    expect(booted.prefs.sidebar).toBe(false);
    expect(booted.prefs.sidebarPane).toBe('files');
    expect(booted.saveSettings).not.toHaveBeenCalledWith(expect.objectContaining({ sidebar: true }));
    expect(booted.saveSettings).not.toHaveBeenCalledWith(expect.objectContaining({ sidebarPane: expect.anything() }));
  });
});

describe('文件树新建异步竞态', () => {
  it('延迟 listDir 期间切换到新目录：旧输入框不会插进新目录树，也不会向旧目录创建', async () => {
    const booted = await boot({ tauri: true, settings: { sidebarPane: 'files' } });
    let releaseOld!: (value: ListDirResp) => void;
    const delayedOld = new Promise<ListDirResp>(resolve => { releaseOld = resolve; });
    let oldCalls = 0;
    booted.listDir.mockImplementation(async dir => {
      if (dir === '/old') {
        oldCalls++;
        if (oldCalls >= 2) return delayedOld;
        return { path: '/old', dirs: [], files: [{ name: 'old.md', path: '/old/old.md' }] };
      }
      return {
        path: dir, dirs: [],
        files: dir === '/new' ? [{ name: 'new.md', path: '/new/new.md' }] : [],
      };
    });
    booted.pickFolder.mockResolvedValueOnce('/old').mockResolvedValueOnce('/new');
    el('btn-open-folder').click();
    await vi.waitFor(() => expect(el('workspace-dir').textContent).toBe('old'));
    await vi.waitFor(() => expect(el('file-tree').textContent).toContain('old.md'));

    // 点击新建时刷新文件树的 listDir 延迟返回，期间用户切到 /new
    el('btn-new-file').click();
    await vi.waitFor(() => expect(oldCalls).toBe(2));
    el('btn-open-folder').click();
    await vi.waitFor(() => expect(el('workspace-dir').textContent).toBe('new'));
    await vi.waitFor(() => expect(el('file-tree').textContent).toContain('new.md'));

    releaseOld({ path: '/old', dirs: [], files: [{ name: 'old.md', path: '/old/old.md' }] });
    await settle(40);
    expect(el('workspace-dir').textContent).toBe('new');
    expect(el('file-tree').textContent).toContain('new.md');
    expect(el('file-tree').textContent).not.toContain('old.md');
    expect(el('file-tree').querySelector('.tree-inline-input')).toBeNull();
    expect(document.querySelector('.tree-inline-input')).toBeNull();
    expect(booted.createFile).not.toHaveBeenCalled();
    expect(booted.createDir).not.toHaveBeenCalled();
  });

  it('输入框已出现后关闭目录或切换目录再按回车：绝不向旧目录创建文件或文件夹', async () => {
    const booted = await boot({ tauri: true, settings: { sidebarPane: 'files' } });
    booted.listDir.mockImplementation(async dir => ({
      path: dir, dirs: [], files: [{ name: 'old.md', path: `${dir}/old.md` }],
    }));
    booted.pickFolder.mockResolvedValue('/old');
    el('btn-open-folder').click();
    await vi.waitFor(() => expect(el('workspace-dir').textContent).toBe('old'));
    await vi.waitFor(() => expect(el('file-tree').textContent).toContain('old.md'));

    // 新建文件输入框已出现后关闭文件夹再回车：绝不向 /old 建文件
    el('btn-new-file').click();
    await vi.waitFor(() => expect(el('file-tree').querySelector('.tree-inline-input')).toBeTruthy());
    const fileInput = el('file-tree').querySelector<HTMLInputElement>('.tree-inline-input')!;
    fileInput.value = '晚到.md';
    el('btn-close-folder').click();
    fileInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await settle(30);
    expect(booted.createFile).not.toHaveBeenCalled();
    expect((await import('../fileTree')).hasWorkspaceDir()).toBe(false);

    // 重新打开 /old，新建文件夹输入框出现后切到 /new 再回车：绝不向 /old 建文件夹
    booted.pickFolder.mockResolvedValueOnce('/old').mockResolvedValueOnce('/new');
    el('btn-open-folder').click();
    await vi.waitFor(() => expect(el('workspace-dir').textContent).toBe('old'));
    await vi.waitFor(() => expect(el('file-tree').textContent).toContain('old.md'));
    el('btn-new-folder').click();
    await vi.waitFor(() => expect(el('file-tree').querySelector('.tree-inline-input')).toBeTruthy());
    const dirInput = el('file-tree').querySelector<HTMLInputElement>('.tree-inline-input')!;
    dirInput.value = '新建子目录';
    el('btn-open-folder').click();
    await vi.waitFor(() => expect(el('workspace-dir').textContent).toBe('new'));
    dirInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await settle(30);
    expect(booted.createDir).not.toHaveBeenCalled();
    expect(booted.createFile).not.toHaveBeenCalled();
    expect(el('workspace-dir').textContent).toBe('new');
  });
});

describe('后台恢复期间的页签与退出保护', () => {
  const oldWorkspaceLastSession = (files: string[], activePath: string | null = null) => ({
    workspaceDir: '/old', files, activePath,
  });

  it('后台恢复期间按 Ctrl+Shift+F 切到「搜索」：恢复收尾不再抢切回旧页签', async () => {
    let releaseDir!: (value: ListDirResp) => void;
    const oldDir = new Promise<ListDirResp>(resolve => { releaseDir = resolve; });
    const booted = await boot({
      rafQueue: true,
      tauri: true,
      startupFiles: ['/notes/target.md'],
      contents: { '/notes/target.md': '# 目标正文' },
      settings: {
        restoreSession: true,
        sidebarPane: 'files',
        lastSession: oldWorkspaceLastSession([]),
      },
      listDir: async dir => dir === '/old' ? oldDir : { path: dir, dirs: [], files: [] },
    });
    expect(activePane()).toBe('outline');
    rafCallbacks.splice(0).forEach(cb => cb(0));
    await vi.waitFor(() => expect(booted.listDir).toHaveBeenCalledWith('/old'));

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'F', ctrlKey: true, shiftKey: true }));
    expect(activePane()).toBe('search');
    expect(visiblePane()).toBe('search');

    releaseDir({ path: '/old', dirs: [], files: [{ name: 'old.md', path: '/old/old.md' }] });
    await vi.waitFor(() => expect(booted.draftList).toHaveBeenCalledTimes(1), { timeout: 2500 });
    await settle(30);
    expect(el('workspace-dir').textContent).toBe('old');
    expect(activePane()).toBe('search');
    expect(visiblePane()).toBe('search');
    expect(booted.prefs.sidebarPane).toBe('files');
  });

  it('后台恢复期间通过命令面板切到「搜索」：恢复收尾不再抢切回旧页签', async () => {
    let releaseDir!: (value: ListDirResp) => void;
    const oldDir = new Promise<ListDirResp>(resolve => { releaseDir = resolve; });
    const booted = await boot({
      rafQueue: true,
      tauri: true,
      startupFiles: ['/notes/target.md'],
      contents: { '/notes/target.md': '# 目标正文' },
      settings: {
        restoreSession: true,
        sidebarPane: 'files',
        lastSession: oldWorkspaceLastSession([]),
      },
      listDir: async dir => dir === '/old' ? oldDir : { path: dir, dirs: [], files: [] },
    });
    rafCallbacks.splice(0).forEach(cb => cb(0));
    await vi.waitFor(() => expect(booted.listDir).toHaveBeenCalledWith('/old'));

    booted.app.openCmdPalette('搜索整个文件夹');
    const item = [...document.querySelectorAll<HTMLElement>('#cmd-list .cmd-item')]
      .find(li => li.textContent?.includes('搜索整个文件夹'));
    expect(item).toBeTruthy();
    item!.click();
    expect(activePane()).toBe('search');
    expect(visiblePane()).toBe('search');

    releaseDir({ path: '/old', dirs: [], files: [{ name: 'old.md', path: '/old/old.md' }] });
    await vi.waitFor(() => expect(booted.draftList).toHaveBeenCalledTimes(1), { timeout: 2500 });
    await settle(30);
    expect(el('workspace-dir').textContent).toBe('old');
    expect(activePane()).toBe('search');
    expect(visiblePane()).toBe('search');
  });

  it('启动目标缺失且旧会话无目录：用户主动点「文件」页后，历史文档替换欢迎页也不抢切「大纲」', async () => {
    let releaseHistory!: (value: ReadFileResp) => void;
    const historyRead = new Promise<ReadFileResp>(resolve => { releaseHistory = resolve; });
    const booted = await boot({
      rafQueue: true,
      tauri: true,
      startupFiles: ['/notes/missing.md'],
      readImpl: async (path: string) => {
        if (path === '/notes/missing.md') throw new Error('[MISSING] 文件不存在');
        if (path === '/old/h1.md') return historyRead;
        return readFile(path, '');
      },
      settings: {
        restoreSession: true,
        sidebarPane: 'files',
        lastSession: { workspaceDir: null, files: ['/old/h1.md'], activePath: '/old/h1.md' },
      },
    });
    expect(document.querySelector('.tab-item.active .tab-title')?.textContent).toBe('欢迎体验.md');
    expect(activePane()).toBe('files');
    rafCallbacks.splice(0).forEach(cb => cb(0));
    await vi.waitFor(() => expect(booted.readTextFile).toHaveBeenCalledWith('/old/h1.md'));

    // 后台历史文档还在读取时，用户主动点了「文件」页
    document.querySelector<HTMLElement>('.stab[data-pane="files"]')!.click();
    expect(activePane()).toBe('files');

    releaseHistory(readFile('/old/h1.md', '# 旧一'));
    await vi.waitFor(() => expect(booted.draftList).toHaveBeenCalledTimes(1), { timeout: 2500 });
    await vi.waitFor(() => expect(tabTitles()).toEqual(['h1.md']));
    await settle(30);
    expect(document.querySelector('.tab-item.active .tab-title')?.textContent).toBe('h1.md');
    expect(activePane()).toBe('files');
    expect(visiblePane()).toBe('files');
  });

  it('后台恢复未完时关闭目录并立刻退出：仍保存 workspaceDir 为 null 且完整保留未恢复的历史文件', async () => {
    let releaseHistory!: (value: ReadFileResp) => void;
    const historyRead = new Promise<ReadFileResp>(resolve => { releaseHistory = resolve; });
    const booted = await boot({
      rafQueue: true,
      tauri: true,
      startupFiles: ['/notes/target.md'],
      readImpl: async (path: string) => {
        if (path === '/notes/target.md') return readFile(path, '# 目标正文');
        if (path === '/old/h1.md') return historyRead;
        return readFile(path, '# 旧二');
      },
      settings: {
        restoreSession: true,
        sidebarPane: 'files',
        lastSession: oldWorkspaceLastSession(['/old/h1.md', '/old/h2.md'], '/old/h1.md'),
      },
      listDir: async dir => ({
        path: dir, dirs: [],
        files: dir === '/old' ? [{ name: 'h1.md', path: '/old/h1.md' }, { name: 'h2.md', path: '/old/h2.md' }] : [],
      }),
    });
    expect(document.querySelector('.tab-item.active .tab-title')?.textContent).toBe('target.md');
    rafCallbacks.splice(0).forEach(cb => cb(0));
    await vi.waitFor(() => expect(el('workspace-dir').textContent).toBe('old'));
    // 历史文档 h1 仍在读取，后台恢复尚未完成
    await vi.waitFor(() => expect(booted.readTextFile).toHaveBeenCalledWith('/old/h1.md'));

    const order: string[] = [];
    booted.saveSession.mockImplementation(async () => { order.push('session'); return true; });
    booted.windowDestroy.mockImplementation(async () => { order.push('destroy'); });

    el('btn-close-folder').click();
    expect(el('workspace-dir').textContent).toBe('未打开文件夹');
    await booted.requestClose();

    expect(booted.windowDestroy).toHaveBeenCalledOnce();
    const savedCall = booted.saveSession.mock.calls.find(call => (call[0] as { workspaceDir?: unknown }).workspaceDir === null);
    expect(savedCall).toBeTruthy();
    expect(savedCall![0]).toMatchObject({
      workspaceDir: null,
      files: ['/old/h1.md', '/old/h2.md', '/notes/target.md'],
      activePath: '/notes/target.md',
    });
    expect(order[0]).toBe('session');
    expect(order.at(-1)).toBe('destroy');
    expect(order.indexOf('session')).toBeLessThan(order.indexOf('destroy'));

    // 迟到的历史读取结果不会把旧目录或历史标签复活
    releaseHistory(readFile('/old/h1.md', '# 旧一'));
    await settle(30);
    expect(el('workspace-dir').textContent).toBe('未打开文件夹');
    expect(tabTitles()).toEqual(['target.md']);
  });

  it('后台恢复未完时打开新目录并退出：workspaceDir 写入用户新选择并保留未恢复的历史文件', async () => {
    let releaseHistory!: (value: ReadFileResp) => void;
    const historyRead = new Promise<ReadFileResp>(resolve => { releaseHistory = resolve; });
    const booted = await boot({
      rafQueue: true,
      tauri: true,
      startupFiles: ['/notes/target.md'],
      readImpl: async (path: string) => {
        if (path === '/notes/target.md') return readFile(path, '# 目标正文');
        if (path === '/old/h1.md') return historyRead;
        return readFile(path, '# 旧二');
      },
      settings: {
        restoreSession: true,
        sidebarPane: 'files',
        lastSession: oldWorkspaceLastSession(['/old/h1.md', '/old/h2.md'], '/old/h1.md'),
      },
      listDir: async dir => ({
        path: dir, dirs: [],
        files: dir === '/old' ? [{ name: 'h1.md', path: '/old/h1.md' }, { name: 'h2.md', path: '/old/h2.md' }] : [],
      }),
    });
    rafCallbacks.splice(0).forEach(cb => cb(0));
    await vi.waitFor(() => expect(el('workspace-dir').textContent).toBe('old'));
    await vi.waitFor(() => expect(booted.readTextFile).toHaveBeenCalledWith('/old/h1.md'));

    booted.pickFolder.mockResolvedValue('/new');
    el('btn-open-folder').click();
    await vi.waitFor(() => expect(el('workspace-dir').textContent).toBe('new'));
    await booted.requestClose();
    expect(booted.windowDestroy).toHaveBeenCalledOnce();
    expect(booted.saveSession).toHaveBeenCalledWith({
      workspaceDir: '/new',
      files: ['/old/h1.md', '/old/h2.md', '/notes/target.md'],
      activePath: '/notes/target.md',
    });
    releaseHistory(readFile('/old/h1.md', '# 旧一'));
    await settle(30);
    expect(el('workspace-dir').textContent).toBe('new');
    expect(tabTitles()).toEqual(['target.md']);
  });

  it('后台恢复未完但用户未改过工作区：退出保持原有行为，不额外写入会话', async () => {
    let releaseHistory!: (value: ReadFileResp) => void;
    const historyRead = new Promise<ReadFileResp>(resolve => { releaseHistory = resolve; });
    const booted = await boot({
      rafQueue: true,
      tauri: true,
      startupFiles: ['/notes/target.md'],
      readImpl: async (path: string) => {
        if (path === '/notes/target.md') return readFile(path, '# 目标正文');
        if (path === '/old/h1.md') return historyRead;
        return readFile(path, '# 旧二');
      },
      settings: {
        restoreSession: true,
        sidebarPane: 'files',
        lastSession: oldWorkspaceLastSession(['/old/h1.md', '/old/h2.md'], '/old/h1.md'),
      },
      listDir: async dir => ({
        path: dir, dirs: [],
        files: dir === '/old' ? [{ name: 'h1.md', path: '/old/h1.md' }, { name: 'h2.md', path: '/old/h2.md' }] : [],
      }),
    });
    rafCallbacks.splice(0).forEach(cb => cb(0));
    await vi.waitFor(() => expect(el('workspace-dir').textContent).toBe('old'));
    await vi.waitFor(() => expect(booted.readTextFile).toHaveBeenCalledWith('/old/h1.md'));

    await booted.requestClose();
    expect(booted.windowDestroy).toHaveBeenCalledOnce();
    expect(booted.saveSession).not.toHaveBeenCalled();
    releaseHistory(readFile('/old/h1.md', '# 旧一'));
    await settle(30);
  });
});

describe('右侧大纲：开机、单文件引导与手动切页', () => {
  const wide = { workspaceWidth: 1366, sidebarWidth: 248 };

  it('右停靠冷启动单文件：不挂父目录，左栏显示文件页且不选隐藏大纲页签，列表在右栏', async () => {
    const booted = await boot({
      tauri: true,
      startupFiles: ['/notes/sub/a.md'],
      contents: { '/notes/sub/a.md': '# 一级标题\n\n## 二级\n\n正文' },
      settings: { outlineDock: 'right', sidebarPane: 'outline', sidebarWidth: 248 },
      layout: wide,
    });
    expectNoWorkspaceAttached(booted);
    expect(el('outline-dock').classList.contains('hidden')).toBe(false);
    expect(el('outline-dock').hasAttribute('inert')).toBe(false);
    expect(outlineParentId()).toBe('outline-dock');
    expect(document.querySelectorAll('#outline-list')).toHaveLength(1);
    expect(outlineItems().map(li => li.textContent)).toEqual(['一级标题', '二级']);
    expect(visiblePane()).toBe('files');
    expect(activePane()).toBe('files');
    expect(tabButton('outline').classList.contains('hidden')).toBe(true);
    expect(tabButton('outline').getAttribute('aria-selected')).toBe('false');
    expect(tabButton('outline').tabIndex).toBe(-1);
    expect(tabButton('files').tabIndex).toBe(0);
    expect(el('pane-outline').classList.contains('hidden')).toBe(true);
    expect(el('workspace').style.getPropertyValue('--outline-reserve')).toBe('var(--outline-dock-width)');
    expect(booted.prefs.sidebarPane).toBe('outline');
    expect(booted.prefs.outlineDock).toBe('right');
    expect(booted.saveSettings).not.toHaveBeenCalled();
  });

  it('右停靠热打开单文件、拖入单文件与已有工作区：左栏保持文件，右栏显示大纲', async () => {
    const booted = await boot({
      tauri: true,
      contents: { '/notes/b.md': '# 热打开\n\n## 第二节', '/other/c.md': '# 目录外' },
      settings: { outlineDock: 'right', sidebarPane: 'files', sidebarWidth: 248 },
      layout: wide,
    });
    expect(activePane()).toBe('files');
    expect(outlineParentId()).toBe('outline-dock');
    const opened = await booted.app.openFileByPath('/notes/b.md');
    expect(opened).toBeTruthy();
    expect(document.querySelector('.tab-item.active .tab-title')?.textContent).toBe('b.md');
    expectNoWorkspaceAttached(booted);
    expect(activePane()).toBe('files');
    expect(visiblePane()).toBe('files');
    expect(tabButton('outline').classList.contains('hidden')).toBe(true);
    expect(el('outline-dock').classList.contains('hidden')).toBe(false);
    expect(outlineItems().map(li => li.textContent)).toEqual(['热打开', '第二节']);
    expect(booted.saveSettings).not.toHaveBeenCalledWith(expect.objectContaining({ sidebarPane: expect.anything() }));

    // 打开工作区后再打开目录外单文件：保留工作区与文件页，右栏大纲照常显示
    booted.pickFolder.mockResolvedValue('/ws');
    booted.listDir.mockImplementation(async dir => ({
      path: dir, dirs: [], files: dir === '/ws' ? [{ name: 'a.md', path: '/ws/a.md' }] : [],
    }));
    el('btn-open-folder').click();
    await vi.waitFor(() => expect(el('workspace-dir').textContent).toBe('ws'));
    expect(activePane()).toBe('files');
    booted.listDir.mockClear();
    await booted.app.openFileByPath('/other/c.md');
    expect(document.querySelector('.tab-item.active .tab-title')?.textContent).toBe('c.md');
    expect(activePane()).toBe('files');
    expect(visiblePane()).toBe('files');
    expect(outlineParentId()).toBe('outline-dock');
    expect(el('outline-dock').classList.contains('hidden')).toBe(false);
    expect(outlineItems().map(li => li.textContent)).toEqual(['目录外']);
    expect(booted.listDir).not.toHaveBeenCalledWith('/other');
    resetBoot();

    // 浏览器拖入单文件同样只记意图：右边显示大纲，左边仍是文件页
    const browser = await boot({
      settings: { outlineDock: 'right', sidebarPane: 'files', sidebarWidth: 248 },
      layout: wide,
    });
    const content = '# 拖入文档\n\n## 小节';
    const file = new window.File([content], 'drop.md', { type: 'text/markdown' });
    if (typeof file.text !== 'function') Object.defineProperty(file, 'text', { value: async () => content });
    const event = new Event('drop', { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'dataTransfer', { value: { files: [file], types: ['Files'] } });
    window.dispatchEvent(event);
    await vi.waitFor(() => expect(document.querySelector('.tab-item.active .tab-title')?.textContent).toBe('drop.md'));
    expect(activePane()).toBe('files');
    expect(visiblePane()).toBe('files');
    expect(tabButton('outline').classList.contains('hidden')).toBe(true);
    expect(outlineParentId()).toBe('outline-dock');
    expect(outlineItems().map(li => li.textContent)).toEqual(['拖入文档', '小节']);
    expect(browser.prefs.sidebarPane).toBe('files');
    expect(browser.saveSettings).not.toHaveBeenCalledWith(expect.objectContaining({ sidebarPane: expect.anything() }));
  });

  it('右停靠首次保存与另存为：获得路径后只请求大纲页，左栏不切到隐藏页也不写偏好', async () => {
    const booted = await boot({
      tauri: true,
      settings: { outlineDock: 'right', sidebarPane: 'files', sidebarWidth: 248 },
      layout: wide,
    });
    booted.readTextFile.mockRejectedValue(new Error('[MISSING] 文件不存在'));
    booted.pickSaveFile.mockResolvedValueOnce('/saved/note.md').mockResolvedValueOnce('/other/renamed.md');
    el('btn-new-tab').click();
    el('btn-source').click();
    const src = el<HTMLTextAreaElement>('source-editor');
    src.value = '# 草稿标题\n\n## 第二段\n\n正文';
    src.dispatchEvent(new Event('input'));
    expect(activePane()).toBe('files');
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 's', ctrlKey: true }));
    await vi.waitFor(() => expect(booted.writeTextFile).toHaveBeenCalledWith(
      '/saved/note.md', '# 草稿标题\n\n## 第二段\n\n正文', 'LF', expect.objectContaining({ saveMode: 'manual' }),
    ));
    await vi.waitFor(() => expect(document.querySelector('.tab-item.active .tab-title')?.textContent).toBe('note.md'));
    expectNoWorkspaceAttached(booted);
    expect(booted.listDir).not.toHaveBeenCalled();
    // 只请求大纲页：左侧实际显示文件、不选中隐藏页签，右栏显示大纲
    expect(activePane()).toBe('files');
    expect(visiblePane()).toBe('files');
    expect(tabButton('outline').classList.contains('hidden')).toBe(true);
    expect(outlineParentId()).toBe('outline-dock');
    expect(outlineItems().map(li => li.textContent)).toEqual(['草稿标题', '第二段']);
    expect(booted.prefs.sidebarPane).toBe('files');
    expect(booted.saveSettings).not.toHaveBeenCalledWith(expect.objectContaining({ sidebarPane: expect.anything() }));

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 's', ctrlKey: true, shiftKey: true }));
    await vi.waitFor(() => expect(booted.writeTextFile).toHaveBeenCalledWith(
      '/other/renamed.md', expect.any(String), 'LF', expect.objectContaining({ saveMode: 'manual' }),
    ));
    await vi.waitFor(() => expect(document.querySelector('.tab-item.active .tab-title')?.textContent).toBe('renamed.md'));
    expect(activePane()).toBe('files');
    expect(outlineParentId()).toBe('outline-dock');
    expect(booted.prefs.sidebarPane).toBe('files');
    await settle(260);
  });

  it('右停靠时单文件后手动切搜索或文件：用户选择优先，新打开单文件只记请求不抢搜索', async () => {
    const booted = await boot({
      tauri: true,
      contents: {
        '/notes/a.md': '# A\n\n## A2', '/notes/b.md': '# B\n\n## B2', '/notes/c.md': '# C',
      },
      settings: { outlineDock: 'right', sidebarPane: 'files', sidebarWidth: 248 },
      layout: wide,
    });
    await booted.app.openFileByPath('/notes/a.md');
    expect(activePane()).toBe('files');
    expect(outlineParentId()).toBe('outline-dock');
    expect(outlineItems().map(li => li.textContent)).toEqual(['A', 'A2']);

    tabButton('search').click();
    expect(activePane()).toBe('search');
    expect(visiblePane()).toBe('search');
    expect(document.activeElement).toBe(el('ws-search-input'));
    expect(el('outline-dock').classList.contains('hidden')).toBe(false);
    expect(outlineParentId()).toBe('outline-dock');
    // 已手动选搜索：再打开单文件保持搜索
    await booted.app.openFileByPath('/notes/b.md');
    expect(activePane()).toBe('search');
    expect(visiblePane()).toBe('search');
    expect(el('outline-dock').classList.contains('hidden')).toBe(false);
    expect(outlineItems().map(li => li.textContent)).toEqual(['B', 'B2']);

    tabButton('files').click();
    expect(activePane()).toBe('files');
    await booted.app.openFileByPath('/notes/c.md');
    expect(activePane()).toBe('files');
    expect(visiblePane()).toBe('files');
    expect(tabButton('outline').classList.contains('hidden')).toBe(true);
    expect(outlineItems().map(li => li.textContent)).toEqual(['C']);

    // 空间不足自动避让时，之前记下的大纲请求自然回到左侧显示
    await booted.setLayout({ workspaceWidth: 1000 });
    expect(el('outline-dock').classList.contains('hidden')).toBe(true);
    expect(outlineParentId()).toBe('pane-outline');
    expect(visiblePane()).toBe('outline');
    expect(activePane()).toBe('outline');
    expect(tabButton('outline').classList.contains('hidden')).toBe(false);
    expect(el('workspace').style.getPropertyValue('--outline-reserve')).toBe('0px');
  });

  it('右停靠时临时展开搜索与关闭左栏：右栏和预留保留，首帧左栏缓存不被临时操作污染', async () => {
    const booted = await boot({
      tauri: true,
      contents: { '/notes/a.md': '# A\n\n## A2' },
      settings: { outlineDock: 'right', sidebar: true, sidebarPane: 'outline', sidebarWidth: 248 },
      layout: wide,
    });
    await booted.app.openFileByPath('/notes/a.md');
    expect(localStorage.getItem('blue-editor:boot-sidebar')).toBe('1');
    expect(localStorage.getItem('blue-editor:boot-outline-dock')).toBe('right');
    // 收起左栏：右栏保持，左栏上次记住的开关不变
    el('btn-sidebar').click();
    expect(el('sidebar').classList.contains('hidden')).toBe(true);
    expect(localStorage.getItem('blue-editor:boot-sidebar')).toBe('0');
    expect(el('outline-dock').classList.contains('hidden')).toBe(false);
    expect(outlineParentId()).toBe('outline-dock');
    expect(el('workspace').style.getPropertyValue('--outline-reserve')).toBe('var(--outline-dock-width)');
    // Ctrl+Shift+F 临时展开左栏搜索：不污染 boot-sidebar，右栏保留
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'F', ctrlKey: true, shiftKey: true }));
    await settleMicrotasks();
    expect(el('sidebar').classList.contains('hidden')).toBe(false);
    expect(activePane()).toBe('search');
    expect(visiblePane()).toBe('search');
    expect(document.activeElement).toBe(el('ws-search-input'));
    expect(localStorage.getItem('blue-editor:boot-sidebar')).toBe('0');
    expect(localStorage.getItem('blue-editor:boot-outline-dock')).toBe('right');
    expect(el('outline-dock').classList.contains('hidden')).toBe(false);
    expect(outlineParentId()).toBe('outline-dock');
    expect(booted.prefs.sidebarPane).toBe('outline');
    expect(booted.prefs.outlineDock).toBe('right');
  });

  it('右停靠时后台恢复旧工作区收尾：按持久化页签请求显示，左栏仍是文件页，不重复选中隐藏页签', async () => {
    let releaseDir!: (value: ListDirResp) => void;
    const oldDir = new Promise<ListDirResp>(resolve => { releaseDir = resolve; });
    const booted = await boot({
      rafQueue: true,
      tauri: true,
      startupFiles: ['/notes/target.md'],
      contents: { '/notes/target.md': '# 目标正文', '/old/old.md': '# 旧文档' },
      settings: {
        restoreSession: true,
        outlineDock: 'right',
        sidebar: true,
        sidebarPane: 'outline',
        sidebarWidth: 248,
        lastSession: { workspaceDir: '/old', files: [], activePath: null },
      },
      listDir: async dir => dir === '/old' ? oldDir : { path: dir, dirs: [], files: [] },
      layout: wide,
    });
    expect(document.querySelector('.tab-item.active .tab-title')?.textContent).toBe('target.md');
    expect(activePane()).toBe('files');
    expect(outlineParentId()).toBe('outline-dock');
    expect(outlineItems().map(li => li.textContent)).toEqual(['目标正文']);
    rafCallbacks.splice(0).forEach(cb => cb(0));
    await vi.waitFor(() => expect(booted.listDir).toHaveBeenCalledWith('/old'));
    releaseDir({ path: '/old', dirs: [], files: [{ name: 'old.md', path: '/old/old.md' }] });
    await vi.waitFor(() => expect(el('workspace-dir').textContent).toBe('old'));
    await vi.waitFor(() => expect(booted.draftList).toHaveBeenCalledTimes(1), { timeout: 2500 });
    expect(activePane()).toBe('files');
    expect(visiblePane()).toBe('files');
    expect(tabButton('outline').classList.contains('hidden')).toBe(true);
    expect(tabButton('outline').getAttribute('aria-selected')).toBe('false');
    expect(outlineParentId()).toBe('outline-dock');
    expect(el('outline-dock').classList.contains('hidden')).toBe(false);
    expect(booted.prefs.sidebarPane).toBe('outline');
    resetBoot();

    // 后台恢复期间用户亲手点了搜索：收尾不抢回，右栏仍可继续看大纲
    let releaseDir2!: (value: ListDirResp) => void;
    const oldDir2 = new Promise<ListDirResp>(resolve => { releaseDir2 = resolve; });
    const second = await boot({
      rafQueue: true,
      tauri: true,
      startupFiles: ['/notes/target.md'],
      contents: { '/notes/target.md': '# 目标正文' },
      settings: {
        restoreSession: true,
        outlineDock: 'right',
        sidebar: true,
        sidebarPane: 'outline',
        sidebarWidth: 248,
        lastSession: { workspaceDir: '/old', files: [], activePath: null },
      },
      listDir: async dir => dir === '/old' ? oldDir2 : { path: dir, dirs: [], files: [] },
      layout: wide,
    });
    expect(activePane()).toBe('files');
    tabButton('search').click();
    expect(activePane()).toBe('search');
    expect(document.activeElement).toBe(el('ws-search-input'));
    rafCallbacks.splice(0).forEach(cb => cb(0));
    await vi.waitFor(() => expect(second.listDir).toHaveBeenCalledWith('/old'));
    releaseDir2({ path: '/old', dirs: [], files: [] });
    await vi.waitFor(() => expect(second.draftList).toHaveBeenCalledTimes(1), { timeout: 2500 });
    await settle(30);
    expect(activePane()).toBe('search');
    expect(visiblePane()).toBe('search');
    expect(outlineParentId()).toBe('outline-dock');
    expect(el('outline-dock').classList.contains('hidden')).toBe(false);
  });
});

describe('右侧大纲：按钮、命令、避让、键盘与焦点', () => {
  const wide = { workspaceWidth: 1366, sidebarWidth: 248 };

  function expectOutlineHeaders(left: string, right: string) {
    expect(el('outline-count').textContent).toBe(left);
    expect(el('outline-dock-title').textContent).toBe(right);
    expect(el('outline-dock-title').childElementCount).toBe(0);
  }

  it('两个栏头随标题编辑、切换模式、停靠、新建与关闭标签同步更新', async () => {
    await boot({
      startupFiles: ['/notes/a.md'],
      contents: { '/notes/a.md': '# 甲\n\n## 乙' },
      settings: { sidebarPane: 'outline' }, layout: wide,
    });
    expectOutlineHeaders('共 2 节', '大纲 · 2 节');
    el('btn-outline-right').click();
    expectOutlineHeaders('共 2 节', '大纲 · 2 节');
    el('btn-source').click();
    const src = el<HTMLTextAreaElement>('source-editor');
    src.value = '# 甲\n\n## 乙\n\n### 丙\n\n```\n# 代码\n```';
    src.dispatchEvent(new Event('input'));
    await vi.waitFor(() => expectOutlineHeaders('共 3 节', '大纲 · 3 节'));
    el('btn-source').click();
    expectOutlineHeaders('共 3 节', '大纲 · 3 节');
    el('btn-new-tab').click();
    expectOutlineHeaders('大纲', '大纲');
    expect(el('outline-list').textContent).toBe('当前文档暂无标题');
    document.querySelector<HTMLButtonElement>('.tab-item.active .tab-close')!.click();
    await vi.waitFor(() => expectOutlineHeaders('共 3 节', '大纲 · 3 节'));
    el('btn-outline-left').click();
    expectOutlineHeaders('共 3 节', '大纲 · 3 节');
  });

  it('关闭最后一页等待退出时清空旧标题和两侧计数', async () => {
    const { bridge, windowDestroy } = await boot({
      startupFiles: ['/a.md'], contents: { '/a.md': '# 旧稿' },
      settings: { sidebarPane: 'outline', closeLastTabExits: true }, layout: wide,
    });
    vi.spyOn(bridge, 'isDesktop').mockReturnValue(true);
    let finish!: () => void;
    windowDestroy.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
    expect(el('outline-list').textContent).toBe('旧稿');
    document.querySelector<HTMLButtonElement>('.tab-item.active .tab-close')!.click();
    await vi.waitFor(() => expect(windowDestroy).toHaveBeenCalled());
    expectOutlineHeaders('大纲', '大纲');
    expect(el('outline-list').textContent).toBe('');
    finish();
    await settleMicrotasks();
  });

  it('关闭短稿后等待相邻长稿挂载时清空大纲，挂载后显示长稿标题和节数', async () => {
    await boot({
      startupFiles: ['/big.md', '/short.md'], rafQueue: true,
      contents: { '/big.md': '# 长稿\n\n## 下节\n\n' + 'a'.repeat(410_000), '/short.md': '# 短稿' },
      settings: { sidebarPane: 'outline' }, layout: wide,
    });
    expect(el('outline-list').textContent).toBe('短稿');
    vi.useFakeTimers();
    document.querySelector<HTMLButtonElement>('.tab-item.active .tab-close')!.click();
    await vi.advanceTimersByTimeAsync(0);
    expect(document.querySelector('.tab-item.active')).toBeNull();
    expectOutlineHeaders('大纲', '大纲');
    expect(el('outline-list').textContent).toBe('');
    rafCallbacks.splice(0).forEach(cb => cb(0));
    await vi.advanceTimersByTimeAsync(50);
    expect(outlineItems().map(li => li.textContent)).toEqual(['长稿', '下节']);
    expectOutlineHeaders('共 2 节', '大纲 · 2 节');
  });

  it('大文件暂停时两侧都只显示大纲，切回普通稿后恢复节数', async () => {
    const booted = await boot({
      startupFiles: ['/notes/a.md'],
      readImpl: async path => path.endsWith('big.md')
        ? readFile(path, '# 暂停解析', { diskBytes: 2_000_000 })
        : readFile(path, '# 普通稿'),
      settings: { sidebarPane: 'outline' }, layout: wide,
    });
    expectOutlineHeaders('共 1 节', '大纲 · 1 节');
    await booted.app.openFileByPath('/notes/big.md');
    expect(el('outline-list').textContent).toBe('大文件已暂停大纲');
    expectOutlineHeaders('大纲', '大纲');
    tabButton('files').click();
    clickTab('a.md');
    tabButton('outline').click();
    expectOutlineHeaders('共 1 节', '大纲 · 1 节');
    tabButton('files').click();
    el('btn-new-tab').click();
    expectOutlineHeaders('大纲', '大纲');
  });

  it('从左栏点「停靠右侧」能放下：只保存方向，列表移入右栏并隐藏大纲页签，焦点转到「收回左侧」', async () => {
    const booted = await boot({
      tauri: true,
      settings: { outlineDock: 'left', sidebar: true, sidebarPane: 'outline', sidebarWidth: 248 },
      layout: wide,
    });
    expect(activePane()).toBe('outline');
    expect(visiblePane()).toBe('outline');
    expect(outlineParentId()).toBe('pane-outline');
    const ul = el('outline-list');
    const oldItems = outlineItems();
    for (const [id, label] of [['btn-outline-right', '停靠右侧'], ['btn-outline-left', '收回左侧']]) {
      expect(el(id).getAttribute('aria-label')).toBe(label);
      expect(el(id).querySelector('svg')?.getAttribute('aria-hidden')).toBe('true');
      expect(el(id).textContent?.trim()).toBe('');
    }
    expect(el('btn-outline-left').title).toBe('收回左侧');
    expect(el('btn-outline-right').title).toBe('停靠到右侧');
    expect(el('btn-outline-right').getAttribute('aria-description')).toBe('');
    expect(el('btn-outline-right').dataset.avoided).toBe('false');
    el('btn-outline-right').focus();
    expect(document.activeElement).toBe(el('btn-outline-right'));
    el('btn-outline-right').click();
    await settle(10);
    expect(el('outline-dock').classList.contains('hidden')).toBe(false);
    expect(el('outline-dock').hasAttribute('inert')).toBe(false);
    expect(outlineParentId()).toBe('outline-dock');
    expect(el('outline-list')).toBe(ul);
    expect(document.querySelectorAll('#outline-list')).toHaveLength(1);
    // 当前快照有效且只换容器：沿用原有列表项
    expect(outlineItems()).toEqual(oldItems);
    expect(visiblePane()).toBe('files');
    expect(activePane()).toBe('files');
    expect(tabButton('outline').classList.contains('hidden')).toBe(true);
    expect(tabButton('outline').getAttribute('aria-selected')).toBe('false');
    expect(tabButton('outline').tabIndex).toBe(-1);
    expect(document.activeElement).toBe(el('btn-outline-left'));
    expect(document.querySelectorAll('.stab.active')).toHaveLength(1);
    expect(el('workspace').style.getPropertyValue('--outline-reserve')).toBe('var(--outline-dock-width)');
    expect(booted.saveSettings.mock.calls.filter(c => c[0] && typeof c[0] === 'object' && 'outlineDock' in c[0])).toEqual([[{ outlineDock: 'right' }]]);
    expect(booted.prefs.sidebarPane).toBe('outline');
    expect(booted.prefs.outlineDock).toBe('right');
    expect(el('toast').classList.contains('hidden')).toBe(true);

    // 点「收回左侧」：回到左侧大纲页并聚焦页签，只提交方向补丁
    booted.saveSettings.mockClear();
    el('btn-outline-left').focus();
    el('btn-outline-left').click();
    await settle(10);
    expect(el('outline-dock').classList.contains('hidden')).toBe(true);
    expect(el('outline-dock').hasAttribute('inert')).toBe(true);
    expect(outlineParentId()).toBe('pane-outline');
    expect(el('outline-list')).toBe(ul);
    expect(outlineItems()).toEqual(oldItems);
    expect(visiblePane()).toBe('outline');
    expect(activePane()).toBe('outline');
    expect(tabButton('outline').classList.contains('hidden')).toBe(false);
    expect(tabButton('outline').tabIndex).toBe(0);
    expect(document.activeElement).toBe(document.getElementById('tab-outline'));
    expect(booted.saveSettings.mock.calls.filter(c => c[0] && typeof c[0] === 'object' && 'outlineDock' in c[0])).toEqual([[{ outlineDock: 'left' }]]);
    expect(booted.prefs.sidebarPane).toBe('outline');
    expect(el('workspace').style.getPropertyValue('--outline-reserve')).toBe('0px');
  });

  it('暂时放不下时记住右侧偏好并提示首个原因，再次按同一按钮只重算提示不重复写入；收起左栏立刻恢复右栏', async () => {
    const booted = await boot({
      tauri: true,
      settings: { outlineDock: 'left', sidebar: true, sidebarPane: 'outline', sidebarWidth: 248 },
      layout: { workspaceWidth: 1000, sidebarWidth: 248 },
    });
    el('btn-outline-right').focus();
    el('btn-outline-right').click();
    await settle(10);
    expect(el('toast').textContent).toBe('大纲暂留左侧。收起左栏或拉宽窗口后会移到右侧。');
    expect(el('outline-dock').classList.contains('hidden')).toBe(true);
    expect(outlineParentId()).toBe('pane-outline');
    expect(visiblePane()).toBe('outline');
    expect(activePane()).toBe('outline');
    expect(document.activeElement).toBe(el('btn-outline-right'));
    expect(el('btn-outline-right').title).toBe('已选择右侧，空间够用时自动移过去。可在命令面板收回左侧');
    expect(el('btn-outline-right').dataset.avoided).toBe('true');
    expect(el('btn-outline-right').getAttribute('aria-description')).toBe('已选择右侧，空间够用时自动移过去。可在命令面板收回左侧');
    expect(el('workspace').style.getPropertyValue('--outline-reserve')).toBe('0px');
    expect(booted.prefs.outlineDock).toBe('right');
    const dockWrites = () => booted.saveSettings.mock.calls.filter(c => c[0] && typeof c[0] === 'object' && 'outlineDock' in c[0]);
    expect(dockWrites()).toEqual([[{ outlineDock: 'right' }]]);

    // 再次按同一按钮：只重算并提示，不重复写入也不把偏好翻回去
    booted.saveSettings.mockClear();
    el('btn-outline-right').click();
    await settle(10);
    expect(dockWrites()).toEqual([]);
    expect(booted.prefs.outlineDock).toBe('right');
    expect(el('toast').textContent).toBe('大纲暂留左侧。收起左栏或拉宽窗口后会移到右侧。');
    expect(outlineParentId()).toBe('pane-outline');

    // 收起左栏后空间足够：自动移到右侧，不弹提示、不改偏好
    el('toast').textContent = '';
    el('btn-sidebar').click();
    expect(el('sidebar').classList.contains('hidden')).toBe(true);
    expect(el('outline-dock').classList.contains('hidden')).toBe(false);
    expect(outlineParentId()).toBe('outline-dock');
    expect(el('workspace').style.getPropertyValue('--outline-reserve')).toBe('var(--outline-dock-width)');
    expect(visiblePane()).toBe('files');
    expect(activePane()).toBe('files');
    expect(tabButton('outline').classList.contains('hidden')).toBe(true);
    expect(document.activeElement).toBe(el('btn-outline-left'));
    expect(el('btn-outline-right').title).toBe('停靠到右侧');
    expect(el('btn-outline-right').getAttribute('aria-description')).toBe('');
    expect(el('btn-outline-right').dataset.avoided).toBe('false');
    expect(el('toast').textContent).toBe('');
    expect(booted.prefs.outlineDock).toBe('right');

    // 窄到放开左栏也放不下：自动回左并改提示；有效焦点转移到仍可见的顶栏侧栏按钮
    await booted.setLayout({ workspaceWidth: 900 });
    expect(el('outline-dock').classList.contains('hidden')).toBe(true);
    expect(outlineParentId()).toBe('pane-outline');
    expect(tabButton('outline').classList.contains('hidden')).toBe(false);
    expect(document.activeElement).toBe(el('btn-sidebar'));
    el('btn-outline-right').click();
    expect(el('toast').textContent).toBe('窗口较窄，大纲暂留左侧。拉宽窗口后会移到右侧。');
    expect(booted.prefs.outlineDock).toBe('right');

    // 恢复宽度后重新显示右栏
    await booted.setLayout({ workspaceWidth: 1366 });
    expect(el('outline-dock').classList.contains('hidden')).toBe(false);
    expect(outlineParentId()).toBe('outline-dock');
  });

  it('分屏受阻按分屏原因提示；避让期间命令面板仍按偏好显示「大纲收回左侧」并可取消自动恢复', async () => {
    const booted = await boot({
      tauri: true,
      settings: { outlineDock: 'left', sidebar: true, sidebarPane: 'outline', sidebarWidth: 248 },
      layout: wide,
    });
    // 先打开分屏再要求右停靠：不关分屏，提示关闭分屏后自动显示
    el('btn-split').click();
    el('btn-outline-right').click();
    await settle(10);
    expect(el('split-pane').classList.contains('hidden')).toBe(false);
    expect(el('toast').textContent).toBe('已选择右侧大纲。关闭分屏后，空间够用时会显示。');
    expect(el('outline-dock').classList.contains('hidden')).toBe(true);
    expect(visiblePane()).toBe('outline');
    expect(activePane()).toBe('outline');
    expect(booted.prefs.outlineDock).toBe('right');
    // 避让时命令面板按偏好显示反向操作，可随时取消自动恢复
    booted.saveSettings.mockClear();
    runPalette(booted.app, '大纲收回左侧');
    await settle(10);
    expect(booted.prefs.outlineDock).toBe('left');
    expect(el('split-pane').classList.contains('hidden')).toBe(false);
    expect(visiblePane()).toBe('outline');
    expect(activePane()).toBe('outline');
    expect(outlineParentId()).toBe('pane-outline');
    expect(booted.saveSettings.mock.calls.filter(c => c[0] && typeof c[0] === 'object' && 'outlineDock' in c[0])).toEqual([[{ outlineDock: 'left' }]]);
    // 关闭分屏后偏好已为左，仍留在左侧大纲
    el('btn-split').click();
    expect(el('split-pane').classList.contains('hidden')).toBe(true);
    expect(visiblePane()).toBe('outline');
    expect(el('outline-dock').classList.contains('hidden')).toBe(true);
    resetBoot();

    // 原先就在右侧、打开分屏后自动回左：原意图为大纲则选中大纲页签，偏好吗不改
    const docked = await boot({
      tauri: true,
      settings: { outlineDock: 'right', sidebar: true, sidebarPane: 'outline', sidebarWidth: 248 },
      layout: wide,
    });
    expect(el('outline-dock').classList.contains('hidden')).toBe(false);
    expect(visiblePane()).toBe('files');
    docked.saveSettings.mockClear();
    el('btn-split').click();
    expect(el('outline-dock').classList.contains('hidden')).toBe(true);
    expect(outlineParentId()).toBe('pane-outline');
    expect(visiblePane()).toBe('outline');
    expect(activePane()).toBe('outline');
    expect(tabButton('outline').classList.contains('hidden')).toBe(false);
    expect(docked.prefs.outlineDock).toBe('right');
    expect(docked.saveSettings.mock.calls.filter(c => c[0] && typeof c[0] === 'object' && ('sidebarPane' in c[0] || 'sidebar' in c[0] || 'outlineDock' in c[0]))).toEqual([]);
    // 关闭分屏后自动回右；此前已请求的大纲页签在左边再次隐藏，只留右栏列表
    el('btn-split').click();
    await settleMicrotasks();
    expect(el('outline-dock').classList.contains('hidden')).toBe(false);
    expect(outlineParentId()).toBe('outline-dock');
    expect(visiblePane()).toBe('files');
    expect(tabButton('outline').classList.contains('hidden')).toBe(true);
    expect(docked.saveSettings.mock.calls.filter(c => c[0] && typeof c[0] === 'object' && ('sidebarPane' in c[0] || 'sidebar' in c[0] || 'outlineDock' in c[0]))).toEqual([]);
  });

  it('已在右侧时拖宽左栏或缩窗自动避让，用户后来选了文件或搜索则该页保留', async () => {
    const booted = await boot({
      tauri: true,
      settings: { outlineDock: 'right', sidebar: true, sidebarPane: 'files', sidebarWidth: 248 },
      layout: { workspaceWidth: 1366 },
    });
    expect(visiblePane()).toBe('files');
    expect(el('outline-dock').classList.contains('hidden')).toBe(false);
    const api = (window as unknown as { __blueV1: { applySidebarWidth: (px: number, persist?: boolean) => void } }).__blueV1;
    // 转宽左栏越过临界：399 时回左，但用户当前是文件页，不被大纲覆盖
    api.applySidebarWidth(399, false);
    await settleMicrotasks();
    expect(el('outline-dock').classList.contains('hidden')).toBe(true);
    expect(outlineParentId()).toBe('pane-outline');
    expect(visiblePane()).toBe('files');
    expect(activePane()).toBe('files');
    expect(tabButton('outline').classList.contains('hidden')).toBe(false);
    expect(tabButton('outline').getAttribute('aria-selected')).toBe('false');
    // 点大纲即可切换；再缩回 398 立刻恢复右栏，左边仍看大纲请求
    tabButton('outline').click();
    expect(visiblePane()).toBe('outline');
    expect(activePane()).toBe('outline');
    api.applySidebarWidth(398, false);
    await settleMicrotasks();
    expect(el('outline-dock').classList.contains('hidden')).toBe(false);
    expect(outlineParentId()).toBe('outline-dock');
    expect(visiblePane()).toBe('files');
    expect(tabButton('outline').classList.contains('hidden')).toBe(true);
    // 左栏恢复 248 后缩窗到 1215 宽：967 的候选舞台不足，自动回左并恢复大纲页签
    api.applySidebarWidth(248, false);
    await settleMicrotasks();
    expect(el('outline-dock').classList.contains('hidden')).toBe(false);
    await booted.setLayout({ workspaceWidth: 1215 });
    expect(el('outline-dock').classList.contains('hidden')).toBe(true);
    expect(visiblePane()).toBe('outline');
    expect(activePane()).toBe('outline');
    // 1220 恢复三栏（764 舞台）
    await booted.setLayout({ workspaceWidth: 1220 });
    expect(el('outline-dock').classList.contains('hidden')).toBe(false);
    expect(outlineParentId()).toBe('outline-dock');
    expect(visiblePane()).toBe('files');
  });

  it('沉浸时隐藏右栏并保留预留，焦点转到退出沉浸；F11 退出当帧恢复右栏', async () => {
    const booted = await boot({
      tauri: true,
      settings: { outlineDock: 'right', sidebar: true, sidebarPane: 'outline', sidebarWidth: 248 },
      layout: wide,
    });
    expect(el('outline-dock').classList.contains('hidden')).toBe(false);
    expect(outlineItems().map(li => li.textContent)).toEqual([
      '欢迎使用 Blue Editor', '为什么你会离不开它', '今日写作清单（点击方框勾选）',
      '代码块体验（右上角一键纯代码复制）', '所见即所得表格（点击表格任意单元格浮出操作条）', '数学公式（点击公式原地编辑）',
    ]);
    el('btn-outline-left').focus();
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'F11' }));
    expect(document.body.classList.contains('immersive-mode')).toBe(true);
    expect(el('outline-dock').classList.contains('hidden')).toBe(true);
    expect(el('outline-dock').hasAttribute('inert')).toBe(true);
    expect(el('sidebar').inert).toBe(true);
    expect(el('workspace').style.getPropertyValue('--outline-reserve')).toBe('var(--outline-dock-width)');
    expect(document.activeElement).toBe(el('btn-immersive'));
    expect(booted.prefs.outlineDock).toBe('right');
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'F11' }));
    expect(document.body.classList.contains('immersive-mode')).toBe(false);
    expect(el('outline-dock').classList.contains('hidden')).toBe(false);
    expect(el('outline-dock').hasAttribute('inert')).toBe(false);
    expect(outlineParentId()).toBe('outline-dock');
    expect(visiblePane()).toBe('files');
    expect(tabButton('outline').classList.contains('hidden')).toBe(true);
    expect(document.activeElement).toBe(el('btn-immersive'));
    expect(booted.prefs.outlineDock).toBe('right');
  });

  it('沉浸中执行「大纲收回左侧」：同一轮退出沉浸并显示左侧大纲，组字中则提示且不改状态', async () => {
    const booted = await boot({
      tauri: true,
      settings: { outlineDock: 'right', sidebar: false, launchImmersive: true, sidebarPane: 'files', sidebarWidth: 248 },
      layout: wide,
    });
    expect(document.body.classList.contains('immersive-mode')).toBe(true);
    expect(el('outline-dock').classList.contains('hidden')).toBe(true);
    expect(localStorage.getItem('blue-editor:boot-sidebar')).toBe('0');

    // 输入法组字中：提示并整次不改状态
    const src = el<HTMLTextAreaElement>('source-editor');
    src.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
    runPalette(booted.app, '大纲收回左侧');
    await settle(10);
    expect(el('toast').textContent).toBe('请先完成输入');
    expect(document.body.classList.contains('immersive-mode')).toBe(true);
    expect(booted.prefs.outlineDock).toBe('right');
    src.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
    await settle(10);

    booted.saveSettings.mockClear();
    runPalette(booted.app, '大纲收回左侧');
    await settle(10);
    expect(document.body.classList.contains('immersive-mode')).toBe(false);
    expect(el('sidebar').classList.contains('hidden')).toBe(false);
    expect(visiblePane()).toBe('outline');
    expect(activePane()).toBe('outline');
    expect(outlineParentId()).toBe('pane-outline');
    expect(el('outline-dock').classList.contains('hidden')).toBe(true);
    expect(document.activeElement).toBe(document.getElementById('tab-outline'));
    expect(booted.prefs.outlineDock).toBe('left');
    expect(booted.prefs.sidebar).toBe(false);
    expect(booted.prefs.launchImmersive).toBe(true);
    expect(booted.prefs.sidebarPane).toBe('files');
    expect(localStorage.getItem('blue-editor:boot-sidebar')).toBe('0');
    expect(booted.saveSettings.mock.calls.filter(c => c[0] && typeof c[0] === 'object' && 'outlineDock' in c[0])).toEqual([[{ outlineDock: 'left' }]]);
    expect(booted.saveSettings.mock.calls.filter(c => c[0] && typeof c[0] === 'object' && ('sidebar' in c[0] || 'sidebarPane' in c[0]))).toEqual([]);
  });

  it('从右栏收回左侧时左栏原本收起也会强制展开；只保存方向，不改左栏开关偏好与页签偏好', async () => {
    const booted = await boot({
      tauri: true,
      settings: { outlineDock: 'right', sidebar: false, sidebarPane: 'files', sidebarWidth: 248 },
      layout: wide,
    });
    expect(el('sidebar').classList.contains('hidden')).toBe(true);
    expect(el('outline-dock').classList.contains('hidden')).toBe(false);
    expect(visiblePane()).toBe('files');
    booted.saveSettings.mockClear();
    el('btn-outline-left').click();
    await settle(10);
    expect(el('sidebar').classList.contains('hidden')).toBe(false);
    expect(visiblePane()).toBe('outline');
    expect(activePane()).toBe('outline');
    expect(outlineParentId()).toBe('pane-outline');
    expect(el('outline-dock').classList.contains('hidden')).toBe(true);
    expect(document.activeElement).toBe(document.getElementById('tab-outline'));
    expect(booted.prefs.sidebar).toBe(false);
    expect(booted.prefs.sidebarPane).toBe('files');
    expect(booted.prefs.outlineDock).toBe('left');
    expect(localStorage.getItem('blue-editor:boot-sidebar')).toBe('0');
    expect(booted.saveSettings.mock.calls.filter(c => c[0] && typeof c[0] === 'object' && 'outlineDock' in c[0])).toEqual([[{ outlineDock: 'left' }]]);
    expect(booted.saveSettings.mock.calls.filter(c => c[0] && typeof c[0] === 'object' && ('sidebar' in c[0] || 'sidebarPane' in c[0]))).toEqual([]);
  });

  it('命令面板打开后窗口变窄：执行「停靠到右侧」按最新宽度受阻提示，仍保存偏好；可再用命令取消', async () => {
    const booted = await boot({
      tauri: true,
      settings: { outlineDock: 'left', sidebar: true, sidebarPane: 'outline', sidebarWidth: 248 },
      layout: wide,
    });
    booted.app.openCmdPalette('大纲停靠到右侧');
    // 命令列表已打开后窗口变窄，主界面执行时重新量宽
    await booted.setLayout({ workspaceWidth: 1000 });
    const item = [...document.querySelectorAll<HTMLElement>('#cmd-list .cmd-item')]
      .find(el => (el.querySelector('.cmd-item-title')?.textContent || '').trim() === '大纲停靠到右侧')!;
    item.click();
    await settle(10);
    expect(booted.prefs.outlineDock).toBe('right');
    expect(el('outline-dock').classList.contains('hidden')).toBe(true);
    expect(outlineParentId()).toBe('pane-outline');
    expect(el('toast').textContent).toBe('大纲暂留左侧。收起左栏或拉宽窗口后会移到右侧。');
    runPalette(booted.app, '大纲收回左侧');
    await settle(10);
    expect(booted.prefs.outlineDock).toBe('left');
    expect(visiblePane()).toBe('outline');
    expect(outlineParentId()).toBe('pane-outline');
  });

  it('页签方向键按当前可见项循环、Home/End 正常；隐藏页签点击被忽略；隐藏或 inert 时按键不响应', async () => {
    const booted = await boot({
      tauri: true,
      settings: { outlineDock: 'right', sidebar: true, sidebarPane: 'outline', sidebarWidth: 248 },
      layout: wide,
    });
    // 右停靠时左侧大纲页签被隐藏，方向键跳过它
    const key = (btn: HTMLElement, k: string) => btn.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true }));
    tabButton('files').focus();
    key(tabButton('files'), 'ArrowRight');
    expect(activePane()).toBe('search');
    expect(document.activeElement).toBe(tabButton('search'));
    expect(tabButton('search').getAttribute('aria-selected')).toBe('true');
    expect(tabButton('search').tabIndex).toBe(0);
    expect(tabButton('files').tabIndex).toBe(-1);
    key(tabButton('search'), 'ArrowRight');
    expect(activePane()).toBe('files');
    expect(document.activeElement).toBe(tabButton('files'));
    key(tabButton('files'), 'End');
    expect(activePane()).toBe('search');
    key(tabButton('search'), 'Home');
    expect(activePane()).toBe('files');
    key(tabButton('files'), 'ArrowLeft');
    expect(activePane()).toBe('search');
    // 程序点击被隐藏的大纲页签：忽略，不切换、不选中、不把列表挪回左栏
    expect(tabButton('outline').classList.contains('hidden')).toBe(true);
    tabButton('outline').click();
    expect(activePane()).toBe('search');
    expect(tabButton('outline').classList.contains('active')).toBe(false);
    expect(tabButton('outline').getAttribute('aria-selected')).toBe('false');
    expect(outlineParentId()).toBe('outline-dock');
    // 隐藏侧栏后按键不响应（不发保存请求）
    booted.saveSettings.mockClear();
    el('btn-sidebar').click();
    expect(el('sidebar').classList.contains('hidden')).toBe(true);
    const before = activePane();
    key(tabButton('files'), 'ArrowRight');
    expect(activePane()).toBe(before);
    resetBoot();

    // 左侧模式：三个页签全部可见，方向键与 Home/End 正常切换并只让当前页签可 Tab 聚焦
    const left = await boot({ tauri: true, settings: { sidebarPane: 'files', sidebarWidth: 248 }, layout: wide });
    expect(tabButton('files').tabIndex).toBe(0);
    expect(tabButton('outline').tabIndex).toBe(-1);
    expect(tabButton('search').tabIndex).toBe(-1);
    tabButton('files').focus();
    key(tabButton('files'), 'ArrowRight');
    expect(activePane()).toBe('outline');
    expect(document.activeElement).toBe(tabButton('outline'));
    expect(tabButton('outline').tabIndex).toBe(0);
    expect(tabButton('files').tabIndex).toBe(-1);
    key(tabButton('outline'), 'ArrowLeft');
    expect(activePane()).toBe('files');
    key(tabButton('files'), 'End');
    expect(activePane()).toBe('search');
    key(tabButton('search'), 'Home');
    expect(activePane()).toBe('files');
    // 键盘切页沿用原规则保存 sidebarPane
    expect(left.saveSettings).toHaveBeenCalledWith({ sidebarPane: 'outline' });
    expect(left.saveSettings).toHaveBeenCalledWith({ sidebarPane: 'search' });
  });

  it('焦点停在右栏按钮时 F2 与 Delete 不触发左侧文件树重命名或删除', async () => {
    const booted = await boot({
      tauri: true,
      settings: { outlineDock: 'right', sidebar: true, sidebarPane: 'files', sidebarWidth: 248 },
      contents: { '/ws/a.md': '# A 文档\n\n## 小节' },
      layout: wide,
    });
    booted.pickFolder.mockResolvedValue('/ws');
    booted.listDir.mockImplementation(async dir => ({
      path: dir, dirs: [], files: dir === '/ws' ? [{ name: 'a.md', path: '/ws/a.md' }] : [],
    }));
    el('btn-open-folder').click();
    await vi.waitFor(() => expect(el('file-tree').textContent).toContain('a.md'));
    el('file-tree').querySelector<HTMLElement>('li[data-path="/ws/a.md"]')!.click();
    await vi.waitFor(() => expect(document.querySelector('.tab-item.active .tab-title')?.textContent).toBe('a.md'));
    const tree = await import('../fileTree');
    expect(tree.getSelectedTree().path).toBe('/ws/a.md');
    expect(visiblePane()).toBe('files');
    expect(el('pane-files').classList.contains('hidden')).toBe(false);
    el('btn-outline-left').focus();
    expect(document.activeElement).toBe(el('btn-outline-left'));
    document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'F2', bubbles: true, cancelable: true }));
    await settle(10);
    expect(el('file-tree').querySelector('.tree-inline-input')).toBeNull();
    document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Delete', bubbles: true, cancelable: true }));
    await settle(10);
    expect(el<HTMLDialogElement>('confirm-dialog').open).toBe(false);
    expect(tree.getSelectedTree().path).toBe('/ws/a.md');
    // 焦点回到左栏文件树正常范围时，原文件树快捷键照旧可用
    el('file-tree').focus();
    el('file-tree').dispatchEvent(new KeyboardEvent('keydown', { key: 'F2', bubbles: true, cancelable: true }));
    await vi.waitFor(() => expect(el('file-tree').querySelector('.tree-inline-input')).toBeTruthy());
    expect(visiblePane()).toBe('files');
  });

  it('WebKit 直接点「停靠右侧」未给按钮焦点时，停靠后按 Delete 与 F2 仍不误触文件树，文件树自身快捷键照常可用', async () => {
    const booted = await boot({
      tauri: true,
      settings: { sidebarPane: 'files', sidebarWidth: 248 },
      contents: { '/ws/a.md': '# A 文档\n\n## 小节' },
      layout: wide,
    });
    booted.pickFolder.mockResolvedValue('/ws');
    booted.listDir.mockImplementation(async dir => ({
      path: dir, dirs: [], files: dir === '/ws' ? [{ name: 'a.md', path: '/ws/a.md' }] : [],
    }));
    el('btn-open-folder').click();
    await vi.waitFor(() => expect(el('file-tree').textContent).toContain('a.md'));
    el('file-tree').querySelector<HTMLElement>('li[data-path="/ws/a.md"]')!.click();
    await vi.waitFor(() => expect(document.querySelector('.tab-item.active .tab-title')?.textContent).toBe('a.md'));
    const tree = await import('../fileTree');
    expect(tree.getSelectedTree().path).toBe('/ws/a.md');
    // 鼠标切到「大纲」页后直接点击「停靠右侧」：不预先 focus，活动元素仍是 body（模拟 WebKit 鼠标点击不给按钮焦点）
    tabButton('outline').click();
    expect(activePane()).toBe('outline');
    (document.activeElement as HTMLElement | null)?.blur?.();
    expect(document.activeElement).toBe(document.body);
    el('btn-outline-right').click();
    await settleMicrotasks();
    expect(outlineParentId()).toBe('outline-dock');
    expect(el('outline-dock').classList.contains('hidden')).toBe(false);
    expect(document.activeElement).toBe(el('btn-outline-left'));
    // 停靠后发 Delete 与 F2：焦点不在文件树，也不应触发删除确认或内联重命名
    document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Delete', bubbles: true, cancelable: true }));
    await settle(10);
    expect(el<HTMLDialogElement>('confirm-dialog').open).toBe(false);
    expect(tree.getSelectedTree().path).toBe('/ws/a.md');
    document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'F2', bubbles: true, cancelable: true }));
    await settle(10);
    expect(el('file-tree').querySelector('.tree-inline-input')).toBeNull();
    // 同样不预先聚焦点「收回左侧」：焦点落到左侧「大纲」页签
    (document.activeElement as HTMLElement | null)?.blur?.();
    expect(document.activeElement).toBe(document.body);
    el('btn-outline-left').click();
    await settleMicrotasks();
    expect(outlineParentId()).toBe('pane-outline');
    expect(visiblePane()).toBe('outline');
    expect(document.activeElement).toBe(document.getElementById('tab-outline'));
    // 焦点回到文件树正常范围：F2 内联重命名与 Delete 删除确认照旧可用
    tabButton('files').click();
    expect(visiblePane()).toBe('files');
    el('file-tree').focus();
    el('file-tree').dispatchEvent(new KeyboardEvent('keydown', { key: 'F2', bubbles: true, cancelable: true }));
    await vi.waitFor(() => expect(el('file-tree').querySelector('.tree-inline-input')).toBeTruthy());
    const input = el('file-tree').querySelector<HTMLInputElement>('.tree-inline-input')!;
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    await vi.waitFor(() => expect(el('file-tree').querySelector('.tree-inline-input')).toBeNull());
    el('file-tree').focus();
    el('file-tree').dispatchEvent(new KeyboardEvent('keydown', { key: 'Delete', bubbles: true, cancelable: true }));
    await vi.waitFor(() => expect(el<HTMLDialogElement>('confirm-dialog').open).toBe(true));
    el<HTMLButtonElement>('confirm-btn-cancel').click();
    await settle(10);
    expect(el<HTMLDialogElement>('confirm-dialog').open).toBe(false);
    expect(tree.getSelectedTree().path).toBe('/ws/a.md');
  });

  it('焦点停在右栏容器自身（tabindex="-1"）时 Delete 与 F2 不操作左侧文件树，焦点回到文件树后照常可用', async () => {
    const booted = await boot({
      tauri: true,
      settings: { outlineDock: 'right', sidebar: true, sidebarPane: 'files', sidebarWidth: 248 },
      contents: { '/ws/a.md': '# A 文档\n\n## 小节' },
      layout: wide,
    });
    booted.pickFolder.mockResolvedValue('/ws');
    booted.listDir.mockImplementation(async dir => ({
      path: dir, dirs: [], files: dir === '/ws' ? [{ name: 'a.md', path: '/ws/a.md' }] : [],
    }));
    el('btn-open-folder').click();
    await vi.waitFor(() => expect(el('file-tree').textContent).toContain('a.md'));
    el('file-tree').querySelector<HTMLElement>('li[data-path="/ws/a.md"]')!.click();
    await vi.waitFor(() => expect(document.querySelector('.tab-item.active .tab-title')?.textContent).toBe('a.md'));
    const tree = await import('../fileTree');
    expect(tree.getSelectedTree().path).toBe('/ws/a.md');
    expect(tree.getSelectedTree().kind).toBe('file');
    // 右栏容器本身带 tabindex="-1"，用来接住鼠标点栏头、列表空白或空态提示后的焦点
    const dock = el('outline-dock');
    expect(dock.classList.contains('hidden')).toBe(false);
    expect(dock.hasAttribute('inert')).toBe(false);
    expect(dock.getAttribute('tabindex')).toBe('-1');
    expect(outlineParentId()).toBe('outline-dock');
    dock.focus();
    expect(document.activeElement).toBe(dock);
    // 焦点停在右栏容器本身：Delete 与 F2 都不应碰左侧文件树的旧选择
    dock.dispatchEvent(new KeyboardEvent('keydown', { key: 'Delete', bubbles: true, cancelable: true }));
    await settle(10);
    expect(el<HTMLDialogElement>('confirm-dialog').open).toBe(false);
    expect(tree.getSelectedTree().path).toBe('/ws/a.md');
    dock.dispatchEvent(new KeyboardEvent('keydown', { key: 'F2', bubbles: true, cancelable: true }));
    await settle(10);
    expect(el('file-tree').querySelector('.tree-inline-input')).toBeNull();
    // 焦点回到左侧文件树：F2 内联重命名与 Delete 删除确认仍照常触发
    el('file-tree').focus();
    el('file-tree').dispatchEvent(new KeyboardEvent('keydown', { key: 'F2', bubbles: true, cancelable: true }));
    await vi.waitFor(() => expect(el('file-tree').querySelector('.tree-inline-input')).toBeTruthy());
    const input = el('file-tree').querySelector<HTMLInputElement>('.tree-inline-input')!;
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    await vi.waitFor(() => expect(el('file-tree').querySelector('.tree-inline-input')).toBeNull());
    el('file-tree').focus();
    el('file-tree').dispatchEvent(new KeyboardEvent('keydown', { key: 'Delete', bubbles: true, cancelable: true }));
    await vi.waitFor(() => expect(el<HTMLDialogElement>('confirm-dialog').open).toBe(true));
    el<HTMLButtonElement>('confirm-btn-cancel').click();
    await settle(10);
    expect(el<HTMLDialogElement>('confirm-dialog').open).toBe(false);
    expect(tree.getSelectedTree().path).toBe('/ws/a.md');
  });

  it('Ctrl/⌘+B 在富文本正文内保持加粗，正文外只切换左栏且右栏大纲不受影响', async () => {
    const booted = await boot({
      tauri: true,
      settings: { outlineDock: 'right', sidebar: true, sidebarPane: 'outline', sidebarWidth: 248 },
      layout: wide,
    });
    expect(el('outline-dock').classList.contains('hidden')).toBe(false);
    // 正文外（焦点在右侧收回按钮/顶栏侧栏按钮）：切换左栏，右栏保留
    el('btn-outline-left').focus();
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'b', ctrlKey: true, bubbles: true, cancelable: true }));
    expect(el('sidebar').classList.contains('hidden')).toBe(true);
    expect(el('outline-dock').classList.contains('hidden')).toBe(false);
    expect(outlineParentId()).toBe('outline-dock');
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'b', ctrlKey: true, bubbles: true, cancelable: true }));
    expect(el('sidebar').classList.contains('hidden')).toBe(false);
    expect(el('outline-dock').classList.contains('hidden')).toBe(false);
    // 富文本正文内：Ctrl+B 不切换侧栏
    const editorEl = document.querySelector<HTMLElement>('.ProseMirror')!;
    editorEl.focus();
    editorEl.dispatchEvent(new KeyboardEvent('keydown', { key: 'b', ctrlKey: true, bubbles: true, cancelable: true }));
    expect(el('sidebar').classList.contains('hidden')).toBe(false);
    // 手动开关左栏仍按原规则保存偏好
    expect(booted.prefs.sidebar).toBe(true);
    expect(el('outline-dock').classList.contains('hidden')).toBe(false);
  });
});

describe('ResizeObserver 布局刷新脱离微任务防循环', () => {
  it('同一轮多次通知不在微任务里刷新，只合并执行一次宏任务刷新；被后续同步刷新消化后自动取消', async () => {
    await boot({
      tauri: true,
      settings: { outlineDock: 'right', sidebar: true, sidebarPane: 'files', sidebarWidth: 248 },
      layout: { workspaceWidth: 1366, sidebarWidth: 248 },
    });
    expect(el('outline-dock').classList.contains('hidden')).toBe(false);
    expect(resizeObserved).toEqual(expect.arrayContaining([el('panes'), el('editor-stage'), el('primary-pane')]));
    expect(resizeCallbacks.length).toBeGreaterThan(0);
    const notify = () => resizeCallbacks.forEach(cb => cb());
    // 统计工作区量宽次数即 refreshLayout 执行次数（每次刷新 syncOutlineDock 恰好量一次）
    let wsReads = 0;

    // 工作区宽 1215（舞台 967 < 968）放不下右栏
    el('workspace').getBoundingClientRect = () => { wsReads += 1; return layoutRect(1215); };
    notify();
    notify();
    await settleMicrotasks();
    // 微任务里绝不刷新：否则会在浏览器同一帧的 ResizeObserver 投递轮次内改写被观察容器尺寸，触发循环报错
    expect(wsReads).toBe(0);
    expect(el('outline-dock').classList.contains('hidden')).toBe(false);
    expect(outlineParentId()).toBe('outline-dock');

    // 下一个宏任务才刷新，且同一轮多次通知只刷一次
    await settle(10);
    expect(wsReads).toBe(1);
    expect(el('outline-dock').classList.contains('hidden')).toBe(true);
    expect(outlineParentId()).toBe('pane-outline');

    // 恢复 1366：观察通知刚排上宏任务，随后 applySidebarWidth 触发的同步刷新先消化掉
    wsReads = 0;
    el('workspace').getBoundingClientRect = () => { wsReads += 1; return layoutRect(1366); };
    notify();
    const api = (window as unknown as { __blueV1: { applySidebarWidth: (px: number, persist?: boolean) => void } }).__blueV1;
    api.applySidebarWidth(248, false);
    await settleMicrotasks();
    expect(wsReads).toBe(1);
    expect(el('outline-dock').classList.contains('hidden')).toBe(false);
    expect(outlineParentId()).toBe('outline-dock');

    // 已排队的观察者定时器已被合并取消，宏任务过后不白刷第二次
    await settle(10);
    expect(wsReads).toBe(1);
  });
});

describe('v1.12.0 目录树静默刷新与目录监听', () => {
  it('保存成功只静默刷新父目录，不冲掉正在输入的新建框；取消后补刷一次', async () => {
    const booted = await boot({ tauri: true, settings: { sidebarPane: 'files' } });
    const rootFiles = [{ name: 'a.md', path: '/ws/a.md' }];
    booted.listDir.mockImplementation(async dir => ({
      path: dir, dirs: [], files: dir === '/ws' ? rootFiles.map(item => ({ ...item })) : [],
    }));
    booted.pickFolder.mockResolvedValue('/ws');
    el('btn-open-folder').click();
    await vi.waitFor(() => expect(el('file-tree').textContent).toContain('a.md'));

    // 打开 a.md 并做修改
    el('file-tree').querySelector<HTMLElement>('li[data-path="/ws/a.md"]')!.click();
    await vi.waitFor(() => expect(document.querySelector('.tab-item.active .tab-title')?.textContent).toBe('a.md'));
    el('btn-source').click();
    const src = el<HTMLTextAreaElement>('source-editor');
    src.value = '# 改过的新内容';
    src.dispatchEvent(new Event('input'));

    // 在根目录打开新建输入框并输入未提交的名字
    el('btn-new-file').click();
    await vi.waitFor(() => expect(el('file-tree').querySelector('.tree-inline-input')).toBeTruthy());
    const input = el('file-tree').querySelector<HTMLInputElement>('.tree-inline-input')!;
    input.value = '还没提交.md';
    input.setSelectionRange(2, 4);
    booted.listDir.mockClear();

    // 保存成功：只请求静默刷新父目录，不替换整棵树，输入框对象、值、光标、焦点都在
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 's', ctrlKey: true }));
    await settle(40);
    expect(booted.writeTextFile).toHaveBeenCalledTimes(1);
    expect(booted.listDir).not.toHaveBeenCalled();
    expect(el('file-tree').querySelector('.tree-inline-input')).toBe(input);
    expect(input.isConnected).toBe(true);
    expect(input.value).toBe('还没提交.md');
    expect(input.selectionStart).toBe(2);
    expect(input.selectionEnd).toBe(4);
    expect(document.activeElement).toBe(input);

    // 外部在同一目录新增文件后取消新建：结束保护后只补刷一次
    rootFiles.push({ name: '外部新增.md', path: '/ws/外部新增.md' });
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await vi.waitFor(() => expect(el('file-tree').textContent).toContain('外部新增.md'));
    await settle(20);
    expect(booted.listDir.mock.calls.filter(call => call[0] === '/ws')).toHaveLength(1);
    expect(el('file-tree').querySelector('.tree-inline-input')).toBeNull();
  });

  it('关闭文件夹立即排入空目录集合，慢注册仍在等待也最终发送且不并发', async () => {
    const booted = await boot({ tauri: true, settings: { sidebarPane: 'files' } });
    const runtime = await import('../../services/bridge');
    const syncDirs = vi.spyOn(runtime.bridge, 'syncWatchedDirs').mockResolvedValue({ watched: [], failed: [] });
    let releaseFirst!: (value: { watched: string[]; failed: string[] }) => void;
    syncDirs.mockImplementationOnce(() => new Promise(resolve => { releaseFirst = resolve; }));
    booted.listDir.mockImplementation(async dir => ({
      path: dir, dirs: dir === '/ws' ? [{ name: 'sub', path: '/ws/sub' }] : [],
      files: dir === '/ws' ? [{ name: 'a.md', path: '/ws/a.md' }] : [],
    }));
    booted.pickFolder.mockResolvedValue('/ws');
    el('btn-open-folder').click();
    await vi.waitFor(() => expect(el('file-tree').textContent).toContain('a.md'));
    // 首次同步只含根目录，且这次注册一直没返回
    await vi.waitFor(() => expect(syncDirs).toHaveBeenCalled());
    expect(syncDirs.mock.calls[0]).toEqual(['/ws', ['/ws']]);
    // 注册仍在等待时展开子目录：新目标只留在手里，不并发发出
    el('file-tree').querySelector<HTMLElement>('[data-kind="dir"]')!.click();
    await vi.waitFor(() => expect(el('file-tree').textContent).toContain('sub'));
    await settle(150);
    expect(syncDirs).toHaveBeenCalledTimes(1);
    // 还没发出去就关闭文件夹：只保留最新目标（空集合），等前一个返回后再发送，不能并发也不能丢
    el('btn-close-folder').click();
    await settle(20);
    expect(syncDirs).toHaveBeenCalledTimes(1);
    releaseFirst({ watched: ['/ws'], failed: [] });
    await vi.waitFor(() => expect(syncDirs).toHaveBeenCalledTimes(2));
    expect(syncDirs.mock.calls[1]).toEqual([null, []]);
    expect(el('workspace-dir').textContent).toBe('未打开文件夹');
  });
});

describe('v1.12.0 修复回归：文件操作结束后的外部核对', () => {
  it('H5 改名失败解除 fileBusy 后按原路径消费待核对通知，核实一致后恢复自动保存', async () => {
    const booted = await boot({ tauri: true, settings: { sidebarPane: 'files', autoSave: true } });
    const rootFiles = [{ name: 'a.md', path: '/ws/a.md' }];
    booted.listDir.mockImplementation(async dir => ({
      path: dir, dirs: [], files: dir === '/ws' ? rootFiles.map(item => ({ ...item })) : [],
    }));
    booted.pickFolder.mockResolvedValue('/ws');
    el('btn-open-folder').click();
    await vi.waitFor(() => expect(el('file-tree').textContent).toContain('a.md'));
    el('file-tree').querySelector<HTMLElement>('li[data-path="/ws/a.md"]')!.click();
    await vi.waitFor(() => expect(document.querySelector('.tab-item.active .tab-title')?.textContent).toBe('a.md'));
    el('btn-source').click();
    const src = el<HTMLTextAreaElement>('source-editor');
    src.value = '本地新稿';
    src.dispatchEvent(new Event('input'));
    // 右键菜单开始重命名
    el('file-tree').querySelector<HTMLElement>('li[data-path="/ws/a.md"]')!
      .dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 10, clientY: 10 }));
    el('tree-context-menu').querySelector<HTMLButtonElement>('[data-tree-act="rename"]')!.click();
    const input = el('file-tree').querySelector<HTMLInputElement>('.tree-inline-input')!;
    expect(input).toBeTruthy();
    input.value = 'b.md';
    // 改名请求挂起，期间收到原路径的外部通知
    let rejectRename!: (err: unknown) => void;
    const renameSpy = vi.spyOn(booted.bridge, 'renameItem').mockImplementationOnce(
      () => new Promise((_resolve, reject) => { rejectRename = reject; }),
    );
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await vi.waitFor(() => expect(renameSpy).toHaveBeenCalledTimes(1));
    const stat = vi.spyOn(booted.bridge, 'statFileFingerprint').mockResolvedValue(null);
    booted.externalFile({ path: '/ws/a.md', kind: 'modified', timestamp: 1 });
    await settle(40);
    expect(stat).not.toHaveBeenCalled();
    // 改名失败恢复原路径并解除 fileBusy：立刻消费待核对通知，指纹一致后恢复自动保存
    stat.mockResolvedValue({ exists: true, fingerprint: 'fp:/ws/a.md', diskBytes: 20, tooLarge: false });
    rejectRename(new Error('磁盘只读'));
    await vi.waitFor(() => expect(stat).toHaveBeenCalledWith('/ws/a.md'));
    await settle(40);
    expect(el('toast').textContent).toContain('重命名失败');
    expect(el('external-change-banner').classList.contains('hidden')).toBe(true);
    expect(booted.writeTextFile).not.toHaveBeenCalled();
    window.dispatchEvent(new Event('blur'));
    await vi.waitFor(() => expect(booted.writeTextFile).toHaveBeenCalledTimes(1));
    const [, content, , opts] = booted.writeTextFile.mock.calls[0];
    expect(content).toBe('本地新稿');
    expect(opts?.saveMode).toBe('auto');
    // 等字数统计的延迟刷新跑完，避免测试结束拆 DOM 后定时器报错
    await settle(260);
  });

  it('H5 取消重命名后统一唤醒入口补弹被输入框挡住的外部对比，正文不被覆盖', async () => {
    const booted = await boot({ tauri: true, settings: { sidebarPane: 'files' } });
    vi.spyOn(document, 'hasFocus').mockReturnValue(true);
    booted.listDir.mockImplementation(async dir => ({
      path: dir, dirs: [], files: dir === '/ws' ? [{ name: 'a.md', path: '/ws/a.md' }] : [],
    }));
    booted.pickFolder.mockResolvedValue('/ws');
    el('btn-open-folder').click();
    await vi.waitFor(() => expect(el('file-tree').textContent).toContain('a.md'));
    el('file-tree').querySelector<HTMLElement>('li[data-path="/ws/a.md"]')!.click();
    await vi.waitFor(() => expect(document.querySelector('.tab-item.active .tab-title')?.textContent).toBe('a.md'));
    el('btn-source').click();
    const src = el<HTMLTextAreaElement>('source-editor');
    src.value = '本地新稿';
    src.dispatchEvent(new Event('input'));
    el('file-tree').querySelector<HTMLElement>('li[data-path="/ws/a.md"]')!
      .dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 10, clientY: 10 }));
    el('tree-context-menu').querySelector<HTMLButtonElement>('[data-tree-act="rename"]')!.click();
    const input = el('file-tree').querySelector<HTMLInputElement>('.tree-inline-input')!;
    expect(input).toBeTruthy();
    const stat = vi.spyOn(booted.bridge, 'statFileFingerprint').mockResolvedValue({
      exists: true, fingerprint: 'b', diskBytes: 20, tooLarge: false,
    });
    booted.readTextFile.mockResolvedValue(readFile('/ws/a.md', '磁盘 B\n', { fingerprint: 'b' }));
    booted.externalFile({ path: '/ws/a.md', kind: 'modified', timestamp: 1 });
    await settle(60);
    expect(stat).toHaveBeenCalledWith('/ws/a.md');
    // 内联输入框占用目录树交互时先不自动弹
    expect((el('conflict-dialog') as HTMLDialogElement).open).toBe(false);
    // Esc 取消重命名：统一唤醒入口补弹对比
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await vi.waitFor(() => expect((el('conflict-dialog') as HTMLDialogElement).open).toBe(true));
    expect(el('conflict-diff').textContent).toContain('磁盘 B');
    expect(src.value).toBe('本地新稿');
    expect(booted.writeTextFile).not.toHaveBeenCalled();
    await settle(260);
  });
});
