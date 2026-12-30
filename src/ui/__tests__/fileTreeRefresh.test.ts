// 左侧目录树静默刷新：只在真有差异时改 DOM，保护输入、焦点、滚动位置与目录监听集合

import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ListDirResp } from '../../services/bridge';
import type { FileTreeDeps } from '../fileTree';
import type { DocTab } from '../types';

const FIXTURE = `
  <aside id="sidebar">
    <div class="workspace-head"><span id="workspace-dir"></span><button id="btn-close-folder" class="hidden"></button></div>
    <input id="ws-search-input"><div id="ws-search-meta"></div><ul id="ws-search-results"></ul>
    <section id="pane-files">
      <button id="btn-new-file" type="button">新建</button>
      <button id="btn-new-folder" type="button">新建文件夹</button>
      <ul id="file-tree"></ul>
    </section>
  </aside>
  <div id="tree-context-menu" class="hidden">
    <button type="button" data-tree-act="new-file">新建文档</button>
    <button type="button" data-tree-act="new-dir">新建文件夹</button>
    <div class="ctx-sep"></div>
    <button type="button" data-tree-act="rename">重命名</button>
    <button type="button" data-tree-act="reveal">打开位置</button>
    <div class="ctx-sep"></div>
    <button type="button" data-tree-act="delete">删除</button>
  </div>
  <textarea id="editor"></textarea>
  <input id="search-input">
  <ul id="outline-list"></ul>
  <div id="toast"></div>
`;

const el = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const flush = async (ms = 0) => {
  await new Promise(resolve => setTimeout(resolve, ms));
  await Promise.resolve();
  await Promise.resolve();
};
const treeEl = () => el('file-tree');
const rows = () => [...treeEl().querySelectorAll<HTMLElement>('li[data-path]')];
const rowBy = (path: string, kind?: 'file' | 'dir') => rows().find(li => li.dataset.path === path && (!kind || li.dataset.kind === kind)) ?? null;

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function listing(path: string, dirs: string[] = [], files: string[] = []): ListDirResp {
  return {
    path,
    dirs: dirs.map(name => ({ name, path: `${path}/${name}` })),
    files: files.map(name => ({ name, path: `${path}/${name}` })),
  };
}

interface DiskSpec {
  dirs?: Record<string, string[]>;
  files?: Record<string, string[]>;
}

function diskReader(disk: DiskSpec) {
  return async (dir: string): Promise<ListDirResp> => {
    const normalized = dir.replace(/\\/g, '/');
    const dirs = disk.dirs?.[normalized];
    const files = disk.files?.[normalized];
    if (!dirs && !files) throw new Error(`ENOENT ${dir}`);
    return listing(normalized, dirs ?? [], files ?? []);
  };
}

function makeTab(patch: Partial<DocTab> = {}): DocTab {
  return {
    id: 'tab-1', title: 'a.md', path: null, content: '', dirty: false, eol: 'LF',
    externalChange: null, missingOnDisk: false, ...patch,
  };
}

interface SetupOptions extends Partial<FileTreeDeps> {
  disk?: DiskSpec;
  tauri?: boolean;
}

async function setup(opts: SetupOptions = {}) {
  document.body.innerHTML = FIXTURE;
  vi.resetModules();
  const bridgeModule = await import('../../services/bridge');
  const { bridge } = bridgeModule;
  const fileTree = await import('../fileTree');
  const disk: DiskSpec = opts.disk ?? {
    dirs: { '/ws': ['sub'] },
    files: { '/ws': ['a.md', 'b.md'], '/ws/sub': ['c.md'] },
  };
  const listDir = vi.spyOn(bridge, 'listDir').mockImplementation(diskReader(disk));
  const syncWatchedDirs = vi.spyOn(bridge, 'syncWatchedDirs').mockResolvedValue({ watched: [], failed: [] });
  const createFile = vi.spyOn(bridge, 'createFile').mockImplementation(async (dir, name) => `${dir}/${name}`);
  const createDir = vi.spyOn(bridge, 'createDir').mockImplementation(async (dir, name) => `${dir}/${name}`);
  const renameItem = vi.spyOn(bridge, 'renameItem').mockImplementation(async (from, name) => `${from.slice(0, from.lastIndexOf('/'))}/${name}`);
  const deleteItem = vi.spyOn(bridge, 'deleteItem').mockResolvedValue(undefined);
  if (opts.tauri) vi.spyOn(bridge, 'isTauri').mockReturnValue(true);
  let activeTab: DocTab = makeTab();
  const deps: FileTreeDeps = {
    onSessionChange: vi.fn(),
    pauseFileChanges: vi.fn(async () => () => {}),
    clearTabDraft: vi.fn(),
    getTabs: () => [activeTab],
    getActiveTab: () => activeTab,
    getActiveTabId: () => activeTab.id,
    activateTabFresh: vi.fn(),
    createTab: vi.fn(),
    renderTabBar: vi.fn(),
    refreshExternalBanner: vi.fn(),
    openFileByPath: vi.fn(async (path: string) => {
      activeTab = makeTab({ path, title: path.split('/').pop() || path });
      return activeTab;
    }),
    toggleSidebar: vi.fn(),
    switchSidebarPane: vi.fn(),
    showToast: vi.fn(),
    showConfirmDialog: vi.fn(async (): Promise<'primary' | 'secondary' | 'cancel'> => 'cancel'),
    retainWatch: vi.fn(),
    releaseWatch: vi.fn(async () => {}),
    revealSearchHit: vi.fn(),
    ...opts,
  };
  fileTree.initFileTree(deps);
  fileTree.bindFileTreeEvents();
  const openWorkspace = async (dir: string) => {
    await fileTree.setWorkspaceDir(dir);
    for (let i = 0; i < 8; i++) await Promise.resolve();
  };
  const setActiveTab = (tab: DocTab) => { activeTab = tab; };
  return { fileTree, bridge, deps, disk, listDir, syncWatchedDirs, createFile, createDir, renameItem, deleteItem, openWorkspace, setActiveTab };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

describe('静默刷新：无差异零改动', () => {
  it('结果与当前展示一致时，同一个 li 对象还在，replaceChildren 零次，扁平列表引用不变', async () => {
    const { fileTree, listDir, openWorkspace } = await setup();
    await openWorkspace('/ws');
    const beforeLi = rowBy('/ws/a.md');
    expect(beforeLi).toBeTruthy();
    const beforeFlat = fileTree.getWorkspaceFilesFlat();
    const replaceSpy = vi.spyOn(treeEl(), 'replaceChildren');
    const highlightSpy = vi.spyOn(fileTree, 'highlightCurrentInTree');
    listDir.mockClear();
    fileTree.requestSilentTreeRefresh();
    await vi.waitFor(() => expect(listDir).toHaveBeenCalledWith('/ws'));
    await flush();
    expect(replaceSpy).not.toHaveBeenCalled();
    expect(highlightSpy).not.toHaveBeenCalled();
    expect(rowBy('/ws/a.md')).toBe(beforeLi);
    expect(fileTree.getWorkspaceFilesFlat()).toBe(beforeFlat);
    // 展开的子目录本来就不在展开集合里，不读它
    expect(listDir.mock.calls.map(call => call[0])).toEqual(['/ws']);
  });

  it('编辑器、搜索框和右侧大纲持有焦点时，有差异的重绘也完全不调用 focus', async () => {
    const { fileTree, openWorkspace, disk } = await setup();
    await openWorkspace('/ws');
    for (const id of ['editor', 'search-input']) {
      el(id).focus();
      disk.files!['/ws'].push(`new-${id}.md`);
      fileTree.requestSilentTreeRefresh(['/ws']);
      await vi.waitFor(() => expect(treeEl().textContent).toContain(`new-${id}.md`));
      expect(document.activeElement).toBe(el(id));
    }
    el('outline-list').tabIndex = -1;
    el('outline-list').focus();
    disk.files!['/ws'].push('new-outline.md');
    fileTree.requestSilentTreeRefresh(['/ws']);
    await vi.waitFor(() => expect(treeEl().textContent).toContain('new-outline.md'));
    expect(document.activeElement).toBe(el('outline-list'));
  });
});

describe('静默刷新：读取范围与并发', () => {
  it('只改一个展开目录时只重读它，不碰根目录', async () => {
    const { fileTree, listDir, openWorkspace, disk } = await setup();
    await openWorkspace('/ws');
    rowBy('/ws/sub', 'dir')!.click();
    await vi.waitFor(() => expect(treeEl().textContent).toContain('c.md'));
    listDir.mockClear();
    disk.files!['/ws/sub']!.push('d.md');
    fileTree.requestSilentTreeRefresh(['/ws/sub']);
    await vi.waitFor(() => expect(treeEl().textContent).toContain('d.md'));
    expect(listDir.mock.calls.map(call => call[0])).toEqual(['/ws/sub']);
  });

  it('不传参数时读取根和沿展开分支可达的全部目录（包括深度 3），且新条目按位置渲染', async () => {
    const disk: DiskSpec = {
      dirs: { '/ws': ['sub'], '/ws/sub': ['deep'], '/ws/sub/deep': ['deeper'] },
      files: { '/ws': ['a.md'], '/ws/sub': ['c.md'], '/ws/sub/deep': ['e.md'], '/ws/sub/deep/deeper': ['f.md'] },
    };
    const { fileTree, listDir, openWorkspace } = await setup({ disk });
    await openWorkspace('/ws');
    rowBy('/ws/sub', 'dir')!.click();
    await vi.waitFor(() => expect(rowBy('/ws/sub/deep', 'dir')).toBeTruthy());
    rowBy('/ws/sub/deep', 'dir')!.click();
    await vi.waitFor(() => expect(rowBy('/ws/sub/deep/deeper', 'dir')).toBeTruthy());
    rowBy('/ws/sub/deep/deeper', 'dir')!.click();
    await vi.waitFor(() => expect(treeEl().textContent).toContain('f.md'));
    listDir.mockClear();
    disk.files!['/ws/sub/deep/deeper']!.push('g.md');
    fileTree.requestSilentTreeRefresh();
    await vi.waitFor(() => expect(treeEl().textContent).toContain('g.md'));
    expect(new Set(listDir.mock.calls.map(call => call[0]))).toEqual(new Set(['/ws', '/ws/sub', '/ws/sub/deep', '/ws/sub/deep/deeper']));
  });

  it('同时最多 4 个 listDir，且父目录先读完后才读子目录', async () => {
    const disk: DiskSpec = {
      dirs: { '/ws': ['d1', 'd2', 'd3', 'd4', 'd5', 'd6'] },
      files: { '/ws': [] },
    };
    for (let i = 1; i <= 6; i++) disk.files![`/ws/d${i}`] = [];
    const { fileTree, listDir, openWorkspace } = await setup({ disk });
    await openWorkspace('/ws');
    for (let i = 1; i <= 6; i++) {
      rowBy(`/ws/d${i}`, 'dir')!.click();
      await flush(10);
    }
    await vi.waitFor(() => expect(rows().filter(li => li.dataset.kind === 'dir')).toHaveLength(6));
    await flush(30);
    listDir.mockClear();
    let active = 0;
    let maxActive = 0;
    let rootFinishedBeforeChildren = true;
    let rootDone = false;
    const gates = new Map<string, ReturnType<typeof deferred<ListDirResp>>>();
    for (const dir of ['/ws/d1', '/ws/d2', '/ws/d3', '/ws/d4', '/ws/d5', '/ws/d6']) gates.set(dir, deferred<ListDirResp>());
    listDir.mockImplementation(async (dir: string) => {
      if (dir !== '/ws' && !rootDone) rootFinishedBeforeChildren = false;
      active++;
      maxActive = Math.max(maxActive, active);
      try {
        if (dir === '/ws') {
          await Promise.resolve();
          return listing('/ws', ['d1', 'd2', 'd3', 'd4', 'd5', 'd6'], []);
        }
        return await gates.get(dir)!.promise;
      } finally {
        active--;
        if (dir === '/ws') rootDone = true;
      }
    });
    fileTree.requestSilentTreeRefresh();
    // 根目录先读完，随后子目录最多同时 4 个
    await vi.waitFor(() => expect(maxActive).toBe(4));
    expect(rootFinishedBeforeChildren).toBe(true);
    const started = () => listDir.mock.calls.map(call => call[0]).filter(dir => dir !== '/ws');
    expect(started()).toHaveLength(4);
    gates.get(started()[0])!.resolve(listing(started()[0], [], []));
    await flush();
    expect(started()).toHaveLength(5);
    for (const dir of started()) gates.get(dir)?.resolve(listing(dir, [], []));
    await vi.waitFor(() => expect(started()).toHaveLength(6));
    for (const gate of gates.values()) gate.resolve(listing('/ws/x', [], []));
    await flush(20);
    expect(maxActive).toBe(4);
  });

  it('折叠后重新展开会重读磁盘新数据，不拿折叠前的旧缓存', async () => {
    const { fileTree, listDir, openWorkspace, disk } = await setup();
    await openWorkspace('/ws');
    rowBy('/ws/sub', 'dir')!.click();
    await vi.waitFor(() => expect(treeEl().textContent).toContain('c.md'));
    // 折叠后，该子树的监听与静默读取都不再处理它
    rowBy('/ws/sub', 'dir')!.click();
    await flush();
    expect(treeEl().textContent).not.toContain('c.md');
    listDir.mockClear();
    fileTree.requestSilentTreeRefresh();
    await vi.waitFor(() => expect(listDir).toHaveBeenCalledWith('/ws'));
    await flush();
    expect(listDir.mock.calls.map(c => c[0])).toEqual(['/ws']);
    // 磁盘换了内容再展开，必须显示新内容而不是旧缓存
    disk.files!['/ws/sub'] = ['fresh.md'];
    listDir.mockClear();
    rowBy('/ws/sub', 'dir')!.click();
    await vi.waitFor(() => expect(treeEl().textContent).toContain('fresh.md'));
    expect(treeEl().textContent).not.toContain('c.md');
    expect(listDir.mock.calls.some(c => c[0] === '/ws/sub')).toBe(true);
  });

  it('父目录成功证明子目录被删时，真正进入挂起的后代读取也不会让幽灵条目复活', async () => {
    const disk: DiskSpec = {
      dirs: { '/ws': ['sub'], '/ws/sub': ['deep'] },
      files: { '/ws': ['a.md', 'b.md'], '/ws/sub': ['c.md'], '/ws/sub/deep': ['e.md'] },
    };
    const { fileTree, listDir, openWorkspace } = await setup({ disk });
    await openWorkspace('/ws');
    rowBy('/ws/sub', 'dir')!.click();
    await vi.waitFor(() => expect(rowBy('/ws/sub/deep', 'dir')).toBeTruthy());
    rowBy('/ws/sub/deep', 'dir')!.click();
    await vi.waitFor(() => expect(treeEl().textContent).toContain('e.md'));
    await flush(20);
    // 清掉展开时的旧调用记录，确保下面等到的是本轮真正新发起的读取
    listDir.mockClear();
    const deepGate = deferred<ListDirResp>();
    let deepPending = false;
    listDir.mockImplementation(async (dir: string) => {
      if (dir === '/ws') return listing('/ws', [], ['a.md', 'b.md']);
      if (dir === '/ws/sub/deep') {
        deepPending = true;
        return deepGate.promise;
      }
      throw new Error('not found');
    });
    fileTree.requestSilentTreeRefresh();
    // 明确进入挂起的后代目录读取（父级列表已证明 sub 被删，本轮不会再启动 /ws/sub 读取）
    await vi.waitFor(() => expect(deepPending).toBe(true));
    expect(listDir.mock.calls.map(call => call[0])).toEqual(['/ws', '/ws/sub/deep']);
    expect(listDir.mock.calls.map(call => call[0])).not.toContain('/ws/sub');
    // 挂起的子读迟到返回带幽灵条目的旧结果：父级已证明整棵 sub 被删，迟到结果必须丢弃
    deepGate.resolve(listing('/ws/sub/deep', [], ['e.md', 'ghost.md']));
    await vi.waitFor(() => expect(rowBy('/ws/a.md')).toBeTruthy());
    await flush(30);
    expect(treeEl().textContent).not.toContain('sub');
    expect(treeEl().textContent).not.toContain('ghost.md');
    expect(fileTree.getWorkspaceFilesFlat().map(item => item.path)).toEqual(['/ws/a.md', '/ws/b.md']);
    // 被删子树的展开项已清掉：后续全量刷新不再读它
    listDir.mockClear();
    listDir.mockImplementation(diskReader({ dirs: { '/ws': [] }, files: { '/ws': ['a.md', 'b.md'] } }));
    fileTree.requestSilentTreeRefresh();
    await vi.waitFor(() => expect(listDir).toHaveBeenCalled());
    await flush(20);
    expect(listDir.mock.calls.map(c => c[0])).toEqual(['/ws']);
  });

  it('枚举失败保留旧行与旧快照，不把读错当作删除', async () => {
    const { fileTree, listDir, openWorkspace } = await setup();
    await openWorkspace('/ws');
    rowBy('/ws/sub', 'dir')!.click();
    await vi.waitFor(() => expect(rowBy('/ws/sub/c.md')).toBeTruthy());
    const before = rowBy('/ws/sub/c.md');
    const flat = fileTree.getWorkspaceFilesFlat();
    listDir.mockRejectedValueOnce(new Error('EACCES'));
    fileTree.requestSilentTreeRefresh(['/ws/sub']);
    await vi.waitFor(() => expect(listDir).toHaveBeenCalledWith('/ws/sub'));
    await flush(30);
    expect(rowBy('/ws/sub/c.md')).toBe(before);
    expect(treeEl().textContent).not.toContain('暂时打不开');
    expect(fileTree.getWorkspaceFilesFlat()).toBe(flat);
  });

  it('旧工作区的迟到结果不会改动新工作区', async () => {
    const { fileTree, listDir, openWorkspace } = await setup();
    await openWorkspace('/ws');
    rowBy('/ws/sub', 'dir')!.click();
    await vi.waitFor(() => expect(rowBy('/ws/sub/c.md')).toBeTruthy());
    await flush(20);
    const slow = deferred<ListDirResp>();
    listDir.mockImplementationOnce(() => slow.promise);
    fileTree.requestSilentTreeRefresh();
    await vi.waitFor(() => expect(listDir).toHaveBeenCalledWith('/ws'));
    listDir.mockImplementation(async (dir: string) => listing(dir, [], dir === '/other' ? ['other.md'] : []));
    await openWorkspace('/other');
    expect(treeEl().textContent).toContain('other.md');
    slow.resolve(listing('/ws', ['intruder'], ['late.md']));
    await flush(30);
    expect(treeEl().textContent).toContain('other.md');
    expect(treeEl().textContent).not.toContain('late.md');
    expect(treeEl().textContent).not.toContain('intruder');
  });
});

describe('静默刷新：滚动、选中与焦点恢复', () => {
  it('重绘保留 #pane-files.scrollTop、选中态、当前文件高亮和树行焦点', async () => {
    const { fileTree, openWorkspace, disk } = await setup();
    await openWorkspace('/ws');
    const pane = el('pane-files');
    pane.scrollTop = 137;
    rowBy('/ws/a.md', 'file')!.click();
    await vi.waitFor(() => expect(document.activeElement).toBe(rowBy('/ws/a.md', 'file')));
    disk.files!['/ws'].push('z.md');
    fileTree.requestSilentTreeRefresh(['/ws']);
    await vi.waitFor(() => expect(rowBy('/ws/z.md', 'file')).toBeTruthy());
    expect(rowBy('/ws/a.md', 'file')!.classList.contains('current')).toBe(true);
    expect(rowBy('/ws/a.md', 'file')!.getAttribute('aria-selected')).toBe('true');
    expect(rowBy('/ws/z.md', 'file')!.getAttribute('aria-selected')).toBe('false');
    expect(pane.scrollTop).toBe(137);
    expect(document.activeElement).toBe(rowBy('/ws/a.md', 'file'));
    expect(fileTree.getSelectedTree()).toEqual({ path: '/ws/a.md', kind: 'file' });
  });

  it('选中项消失时取消选择；同一路径换了类型不继承原操作目标，焦点退到父行', async () => {
    const { fileTree, openWorkspace, disk } = await setup();
    await openWorkspace('/ws');
    rowBy('/ws/sub', 'dir')!.click();
    await vi.waitFor(() => expect(rowBy('/ws/sub/c.md', 'file')).toBeTruthy());
    rowBy('/ws/sub/c.md', 'file')!.click();
    await vi.waitFor(() => expect(document.activeElement).toBe(rowBy('/ws/sub/c.md', 'file')));
    // 文件被删，只剩同名目录或什么都不剩
    disk.files!['/ws/sub'] = [];
    disk.dirs!['/ws/sub'] = ['c.md'];
    fileTree.requestSilentTreeRefresh(['/ws/sub']);
    await vi.waitFor(() => expect(rowBy('/ws/sub/c.md', 'dir')).toBeTruthy());
    expect(fileTree.getSelectedTree()).toEqual({ path: null, kind: null });
    expect(rowBy('/ws/sub/c.md', 'dir')!.getAttribute('aria-selected')).toBe('false');
    // 原焦点行不存在，退到仍可见的父目录行
    expect(document.activeElement).toBe(rowBy('/ws/sub', 'dir'));

    // 再删掉整个 sub：焦点退到 #pane-files，选中态清空
    rowBy('/ws/sub/c.md', 'dir')!.click();
    await flush();
    rowBy('/ws/sub', 'dir')!.click();
    await flush();
    rowBy('/ws/sub', 'dir')!.focus();
    disk.dirs!['/ws'] = [];
    fileTree.requestSilentTreeRefresh(['/ws']);
    await vi.waitFor(() => expect(rowBy('/ws/sub')).toBeNull());
    expect(document.activeElement).toBe(el('pane-files'));
    expect(fileTree.getSelectedTree()).toEqual({ path: null, kind: null });
  });
});

describe('输入保护与补刷', () => {
  it('新建框出现前就占用交互：迟到刷新不抢跑，按 Esc 取消后只补刷一次', async () => {
    const { fileTree, openWorkspace, disk, listDir } = await setup();
    await openWorkspace('/ws');
    const creating = fileTree.startInlineTreeCreate('file', '/ws');
    // 在第一次 await 之后、输入框出现之前插入外部变化
    disk.files!['/ws'].push('external.md');
    fileTree.requestSilentTreeRefresh(['/ws']);
    await creating;
    const input = treeEl().querySelector<HTMLInputElement>('.tree-inline-input')!;
    expect(input).toBeTruthy();
    expect(input.value).toBe('新笔记.md');
    expect(document.activeElement).toBe(input);
    listDir.mockClear();
    await flush(40);
    expect(listDir).not.toHaveBeenCalled();
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(treeEl().querySelector('.tree-inline-input')).toBeNull();
    await vi.waitFor(() => expect(treeEl().textContent).toContain('external.md'));
    expect(listDir.mock.calls.filter(c => c[0] === '/ws')).toHaveLength(1);
  });

  it('输入框出现后外部增删文件：输入框对象、值、光标和焦点不变，取消后补刷一次', async () => {
    const { fileTree, openWorkspace, disk, listDir } = await setup();
    await openWorkspace('/ws');
    const creating = fileTree.startInlineTreeCreate('file', '/ws');
    await creating;
    const input = treeEl().querySelector<HTMLInputElement>('.tree-inline-input')!;
    input.value = '我的笔记.md';
    input.setSelectionRange(2, 4);
    listDir.mockClear();
    disk.files!['/ws'].push('external-1.md');
    fileTree.requestSilentTreeRefresh(['/ws']);
    disk.files!['/ws'].push('external-2.md');
    fileTree.requestSilentTreeRefresh(['/ws']);
    await flush(40);
    expect(listDir).not.toHaveBeenCalled();
    expect(treeEl().querySelector('.tree-inline-input')).toBe(input);
    expect(input.isConnected).toBe(true);
    expect(input.value).toBe('我的笔记.md');
    expect(input.selectionStart).toBe(2);
    expect(input.selectionEnd).toBe(4);
    expect(document.activeElement).toBe(input);
    expect(treeEl().textContent).not.toContain('external-1.md');
    // 失焦取消
    input.blur();
    await vi.waitFor(() => expect(treeEl().textContent).toContain('external-2.md'));
    expect(listDir.mock.calls.filter(c => c[0] === '/ws')).toHaveLength(1);
  });

  it('重命名只有 .tree-inline-input 时也挡住刷新；回车提交成功后放行', async () => {
    const { fileTree, openWorkspace, disk, listDir, renameItem } = await setup();
    await openWorkspace('/ws');
    rowBy('/ws/a.md', 'file')!.click();
    await flush();
    fileTree.startInlineTreeRename('/ws/a.md', 'file');
    const input = treeEl().querySelector<HTMLInputElement>('.tree-inline-input')!;
    expect(treeEl().querySelector('.tree-inline-row')).toBeNull();
    input.value = 'renamed.md';
    input.setSelectionRange(1, 3);
    listDir.mockClear();
    disk.files!['/ws'].push('other.md');
    fileTree.requestSilentTreeRefresh(['/ws']);
    await flush(40);
    expect(listDir).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(input);
    expect(input.value).toBe('renamed.md');
    expect(input.selectionStart).toBe(1);
    disk.files!['/ws'] = ['renamed.md', 'b.md', 'other.md'];
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await vi.waitFor(() => expect(renameItem).toHaveBeenCalledWith('/ws/a.md', 'renamed.md'));
    await vi.waitFor(() => expect(rowBy('/ws/other.md', 'file')).toBeTruthy());
    expect(treeEl().querySelector('.tree-inline-input')).toBeNull();
  });

  it('校验失败和新建接口报错后移除输入框、提示原因并补刷一次', async () => {
    const { fileTree, openWorkspace, disk, listDir, createFile, deps } = await setup();
    await openWorkspace('/ws');
    const creating = fileTree.startInlineTreeCreate('file', '/ws');
    await creating;
    let input = treeEl().querySelector<HTMLInputElement>('.tree-inline-input')!;
    disk.files!['/ws'].push('from-outside.md');
    fileTree.requestSilentTreeRefresh(['/ws']);
    input.value = 'bad/name.md';
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await vi.waitFor(() => expect(deps.showToast).toHaveBeenCalledWith(expect.stringContaining('名称不能包含')));
    await vi.waitFor(() => expect(rowBy('/ws/from-outside.md', 'file')).toBeTruthy());
    expect(input.isConnected).toBe(false);

    // 后端报错
    await fileTree.startInlineTreeCreate('file', '/ws');
    input = treeEl().querySelector<HTMLInputElement>('.tree-inline-input')!;
    listDir.mockClear();
    disk.files!['/ws'].push('while-creating.md');
    fileTree.requestSilentTreeRefresh(['/ws']);
    createFile.mockRejectedValueOnce('磁盘只读');
    input.value = 'new.md';
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await vi.waitFor(() => expect(deps.showToast).toHaveBeenCalledWith('新建失败: 磁盘只读'));
    await vi.waitFor(() => expect(rowBy('/ws/while-creating.md', 'file')).toBeTruthy());
    expect(treeEl().querySelector('.tree-inline-input')).toBeNull();
  });

  it('右键菜单开着时挡住刷新；点「重命名」从菜单切到内联输入框也不被抢先刷新', async () => {
    const { fileTree, openWorkspace, disk, listDir } = await setup();
    await openWorkspace('/ws');
    const li = rowBy('/ws/a.md', 'file')!;
    li.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 10, clientY: 10 }));
    expect(el('tree-context-menu').classList.contains('hidden')).toBe(false);
    listDir.mockClear();
    disk.files!['/ws'].push('menu-external.md');
    fileTree.requestSilentTreeRefresh(['/ws']);
    await flush(40);
    expect(listDir).not.toHaveBeenCalled();
    expect(el('tree-context-menu').classList.contains('hidden')).toBe(false);

    // 点重命名：菜单关闭与输入框创建在同一个同步任务里
    el('tree-context-menu').querySelector<HTMLButtonElement>('[data-tree-act="rename"]')!.click();
    const input = treeEl().querySelector<HTMLInputElement>('.tree-inline-input');
    expect(input).toBeTruthy();
    await flush(40);
    expect(listDir).not.toHaveBeenCalled();
    expect(input!.isConnected).toBe(true);
    expect(treeEl().textContent).not.toContain('menu-external.md');
    input!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await vi.waitFor(() => expect(rowBy('/ws/menu-external.md', 'file')).toBeTruthy());
  });

  it('全局阻塞（保存途中/组字/弹窗等）期间只记待办，结束后补刷一次', async () => {
    let blocked = true;
    const { fileTree, openWorkspace, disk, listDir } = await setup({ isInteractionBlocked: () => blocked });
    await openWorkspace('/ws');
    listDir.mockClear();
    disk.files!['/ws'].push('after-save.md');
    fileTree.requestSilentTreeRefresh(['/ws']);
    fileTree.requestSilentTreeRefresh(['/ws']);
    fileTree.requestSilentTreeRefresh();
    await flush(40);
    expect(listDir).not.toHaveBeenCalled();
    expect(fileTree.isTreeInteractionBusy()).toBe(true);
    blocked = false;
    fileTree.notifyTreeInteractionEnd();
    await vi.waitFor(() => expect(rowBy('/ws/after-save.md', 'file')).toBeTruthy());
    await flush(20);
    expect(listDir.mock.calls.filter(c => c[0] === '/ws')).toHaveLength(1);
  });
});

describe('工作区切换与目录监听集合', () => {
  it('切换或关闭工作区会清空展开集合、挂起标记与旧缓存', async () => {
    const { fileTree, openWorkspace, listDir } = await setup();
    await openWorkspace('/ws');
    rowBy('/ws/sub', 'dir')!.click();
    await vi.waitFor(() => expect(rowBy('/ws/sub/c.md')).toBeTruthy());
    await flush(20);
    listDir.mockClear();
    listDir.mockImplementation(async (dir: string) => listing(dir, [], dir === '/ws2' ? ['two.md'] : []));
    await openWorkspace('/ws2');
    expect(treeEl().textContent).toContain('two.md');
    expect(treeEl().textContent).not.toContain('sub');
    listDir.mockClear();
    fileTree.requestSilentTreeRefresh();
    await vi.waitFor(() => expect(listDir).toHaveBeenCalledWith('/ws2'));
    await flush(20);
    expect(listDir.mock.calls.map(c => c[0])).toEqual(['/ws2']);

    fileTree.closeWorkspaceDir();
    expect(treeEl().querySelectorAll('li[data-path]')).toHaveLength(0);
    expect(fileTree.getWorkspaceDir()).toBeNull();
    expect(fileTree.getWorkspaceFilesFlat()).toEqual([]);
  });

  it('监听目录按深度、UTF-8 字节序取前 32 个，根第一，不含深度 3', async () => {
    vi.useFakeTimers();
    const names = ['b', 'A', 'a', '中', '10', '2', 'B', 'c', 'd', 'C', '9', 'z'];
    const disk: DiskSpec = { dirs: { '/ws': names }, files: { '/ws': [] } };
    for (const name of names) {
      disk.dirs![`/ws/${name}`] = ['g2', 'g1'];
      disk.files![`/ws/${name}`] = [];
      disk.dirs![`/ws/${name}/g1`] = ['deep3'];
      disk.files![`/ws/${name}/g1`] = [];
      disk.files![`/ws/${name}/g2`] = [];
      disk.files![`/ws/${name}/g1/deep3`] = [];
    }
    const { fileTree, syncWatchedDirs, openWorkspace } = await setup({ disk });
    await openWorkspace('/ws');
    for (const name of names) {
      rowBy(`/ws/${name}`, 'dir')!.click();
      await vi.advanceTimersByTimeAsync(0);
    }
    for (const name of names) {
      rowBy(`/ws/${name}/g1`, 'dir')!.click();
      rowBy(`/ws/${name}/g2`, 'dir')!.click();
      await vi.advanceTimersByTimeAsync(0);
      rowBy(`/ws/${name}/g1/deep3`, 'dir')!.click();
      await vi.advanceTimersByTimeAsync(0);
    }
    syncWatchedDirs.mockClear();
    await vi.advanceTimersByTimeAsync(130);
    expect(syncWatchedDirs).toHaveBeenCalled();
    const [root, dirs] = syncWatchedDirs.mock.calls.at(-1)!;
    expect(root).toBe('/ws');
    expect(dirs).toHaveLength(32);
    expect(dirs[0]).toBe('/ws');
    const depth1 = names.map(n => `/ws/${n}`).sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
    for (let i = 0; i < depth1.length; i++) expect(dirs[i + 1]).toBe(depth1[i]);
    // 深度 2 只取 UTF-8 序最靠前的，且总数不超过 32 个名额
    const allDepth2 = names.flatMap(n => [`/ws/${n}/g1`, `/ws/${n}/g2`])
      .sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
    expect(dirs.slice(depth1.length + 1)).toEqual(allDepth2.slice(0, 32 - 1 - depth1.length));
    expect(dirs.some(d => d.includes('deep3'))).toBe(false);
  });

  it('连续操作合并 120ms；同目标成功不重发；关闭立即排队空集合且串行单飞行', async () => {
    vi.useFakeTimers();
    const { fileTree, syncWatchedDirs, openWorkspace } = await setup();
    const first = deferred<{ watched: string[]; failed: string[] }>();
    syncWatchedDirs.mockImplementationOnce(() => first.promise);
    await openWorkspace('/ws');
    // selectWorkspace 排入 120ms 合并
    expect(syncWatchedDirs).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(119);
    expect(syncWatchedDirs).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(syncWatchedDirs).toHaveBeenCalledTimes(1);
    expect(syncWatchedDirs.mock.calls[0]).toEqual(['/ws', ['/ws']]);
    // 第一次仍在等待时关闭文件夹：空集合必须最终发送，且不与飞行中的请求并发
    fileTree.closeWorkspaceDir();
    expect(syncWatchedDirs).toHaveBeenCalledTimes(1);
    first.resolve({ watched: ['/ws'], failed: [] });
    await vi.advanceTimersByTimeAsync(0);
    expect(syncWatchedDirs).toHaveBeenCalledTimes(2);
    expect(syncWatchedDirs.mock.calls[1]).toEqual([null, []]);
  });

  it('失败项保留到下次聚焦重试；同目标成功后不再重发，展开子目录后同步新集合', async () => {
    vi.useFakeTimers();
    const { syncWatchedDirs, openWorkspace } = await setup();
    syncWatchedDirs.mockResolvedValueOnce({ watched: ['/ws'], failed: ['/ws/extra'] });
    await openWorkspace('/ws');
    await vi.advanceTimersByTimeAsync(130);
    expect(syncWatchedDirs).toHaveBeenCalledTimes(1);
    // 同目标但上次有失败项：聚焦重试
    vi.useRealTimers();
    const fileTree = (await import('../fileTree'));
    fileTree.retryWatchedDirsSync();
    await flush();
    expect(syncWatchedDirs).toHaveBeenCalledTimes(2);
    // 成功后同目标不重发
    vi.useFakeTimers();
    fileTree.retryWatchedDirsSync();
    await vi.advanceTimersByTimeAsync(0);
    expect(syncWatchedDirs).toHaveBeenCalledTimes(2);
    // 展开子目录：120ms 后发送根 + 子目录
    rowBy('/ws/sub', 'dir')!.click();
    await vi.advanceTimersByTimeAsync(130);
    expect(syncWatchedDirs).toHaveBeenCalledTimes(3);
    expect(syncWatchedDirs.mock.calls[2]).toEqual(['/ws', ['/ws', '/ws/sub']]);
  });
});

describe('H9 保存与子目录交错刷新不清空有效目录树', () => {
  it('父目录缓存被清后子目录先提交：回退上次展示快照，不把有效树清成打不开', async () => {
    const { fileTree, listDir, openWorkspace, disk } = await setup();
    await openWorkspace('/ws');
    rowBy('/ws/sub', 'dir')!.click();
    await vi.waitFor(() => expect(treeEl().textContent).toContain('c.md'));
    await flush(20);
    // 模拟旧的“保存成功提前删掉父目录缓存”
    fileTree.invalidateAssetParent('/ws/a.md');
    listDir.mockClear();
    disk.files!['/ws/sub']!.push('new-in-sub.md');
    listDir.mockImplementation(async (dir: string) => {
      if (dir === '/ws/sub') return listing('/ws/sub', [], ['c.md', 'new-in-sub.md']);
      throw new Error(`unexpected ${dir}`);
    });
    fileTree.requestSilentTreeRefresh(['/ws/sub']);
    await vi.waitFor(() => expect(rowBy('/ws/sub/new-in-sub.md', 'file')).toBeTruthy());
    expect(rowBy('/ws/a.md')).toBeTruthy();
    expect(rowBy('/ws/b.md')).toBeTruthy();
    expect(treeEl().textContent).not.toContain('暂时打不开');
    expect(fileTree.getWorkspaceFilesFlat().map(item => item.path)).toEqual(['/ws/sub/c.md', '/ws/sub/new-in-sub.md', '/ws/a.md', '/ws/b.md']);
    expect(listDir.mock.calls.map(c => c[0])).toEqual(['/ws/sub']);
  });

  it('子目录带新条目先返回、随后父目录读盘报 EACCES 或读回内容不变：树与扁平列表都保持有效', async () => {
    const { fileTree, listDir, openWorkspace } = await setup();
    await openWorkspace('/ws');
    rowBy('/ws/sub', 'dir')!.click();
    await vi.waitFor(() => expect(treeEl().textContent).toContain('c.md'));
    await flush(20);
    listDir.mockClear();
    const subGate = deferred<ListDirResp>();
    // 第一批：子目录局部刷新挂起
    listDir.mockImplementation(async (dir: string) => {
      if (dir === '/ws/sub') return subGate.promise;
      throw new Error(`unexpected ${dir}`);
    });
    fileTree.requestSilentTreeRefresh(['/ws/sub']);
    await vi.waitFor(() => expect(listDir).toHaveBeenCalledWith('/ws/sub'));
    // 保存成功后父目录刷新排在后面，等待子批次先结束
    listDir.mockImplementation(async (dir: string) => {
      if (dir === '/ws/sub') return subGate.promise;
      if (dir === '/ws') throw new Error('EACCES');
      throw new Error(`unexpected ${dir}`);
    });
    fileTree.requestSilentTreeRefresh(['/ws']);
    // 子目录带着新条目先返回并提交
    subGate.resolve(listing('/ws/sub', [], ['c.md', 'new-in-sub.md']));
    await vi.waitFor(() => expect(rowBy('/ws/sub/new-in-sub.md', 'file')).toBeTruthy());
    await flush(40);
    // 随后父目录读取报 EACCES：仍保留有效树，绝不变成“暂时打不开”或清空扁平列表
    expect(listDir.mock.calls.map(c => c[0])).toEqual(['/ws/sub', '/ws']);
    expect(rowBy('/ws/a.md')).toBeTruthy();
    expect(rowBy('/ws/b.md')).toBeTruthy();
    expect(rowBy('/ws/sub/new-in-sub.md')).toBeTruthy();
    expect(treeEl().textContent).not.toContain('暂时打不开');
    const flatAfter = fileTree.getWorkspaceFilesFlat();
    expect(flatAfter.map(item => item.path)).toEqual(expect.arrayContaining(['/ws/a.md', '/ws/b.md', '/ws/sub/new-in-sub.md']));
    // 父目录再读成功但内容与上次展示一致：依然不改 DOM、不清空扁平列表
    listDir.mockClear();
    listDir.mockImplementation(async (dir: string) => {
      if (dir === '/ws') return listing('/ws', ['sub'], ['a.md', 'b.md']);
      if (dir === '/ws/sub') return listing('/ws/sub', [], ['c.md', 'new-in-sub.md']);
      throw new Error(`unexpected ${dir}`);
    });
    const replaceSpy = vi.spyOn(treeEl(), 'replaceChildren');
    fileTree.requestSilentTreeRefresh(['/ws']);
    await vi.waitFor(() => expect(listDir).toHaveBeenCalledWith('/ws'));
    await flush(30);
    expect(replaceSpy).not.toHaveBeenCalled();
    expect(treeEl().textContent).toContain('new-in-sub.md');
    expect(treeEl().textContent).not.toContain('暂时打不开');
    expect(fileTree.getWorkspaceFilesFlat()).toBe(flatAfter);
  });
});

describe('H7 全局恢复入口只消费待办目录刷新', () => {
  it('主控唤醒只补跑被挡下的静默刷新，不反向调用 onInteractionEnd', async () => {
    let blocked = true;
    const onInteractionEnd = vi.fn();
    const { fileTree, openWorkspace, disk, listDir } = await setup({ isInteractionBlocked: () => blocked, onInteractionEnd });
    await openWorkspace('/ws');
    onInteractionEnd.mockClear();
    listDir.mockClear();
    disk.files!['/ws'].push('after-dialog.md');
    fileTree.requestSilentTreeRefresh(['/ws']);
    await flush(40);
    expect(listDir).not.toHaveBeenCalled();
    // 仍受阻时唤醒不动作，待办保留
    fileTree.flushDeferredTreeRefresh();
    await flush(20);
    expect(listDir).not.toHaveBeenCalled();
    blocked = false;
    fileTree.flushDeferredTreeRefresh();
    await vi.waitFor(() => expect(rowBy('/ws/after-dialog.md', 'file')).toBeTruthy());
    expect(onInteractionEnd).not.toHaveBeenCalled();
    expect(listDir.mock.calls.filter(c => c[0] === '/ws')).toHaveLength(1);
  });
});
