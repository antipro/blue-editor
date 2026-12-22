import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { createBlueEditor } from '../../editor/createEditor';
import type { AppSettings, ListDirResp, ReadFileResp, SearchHit } from '../../services/bridge';
import { utf8Bytes } from '../largeFile';

const rawIndex = readFileSync('index.html', 'utf8');
const page = new DOMParser().parseFromString(rawIndex, 'text/html');
const cleanup: (() => void)[] = [];
let rafCallbacks: FrameRequestCallback[] = [];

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
}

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
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  rafCallbacks = [];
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
  vi.spyOn(bridge, 'onExternalFileChanged').mockResolvedValue(() => {});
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
    createFile, createDir, requestClose,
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
