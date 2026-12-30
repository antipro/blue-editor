import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { createBlueEditor } from '../../editor/createEditor';
import type { AppSettings, ListDirResp, ReadFileResp } from '../../services/bridge';
import { inspectDocumentComplexity, utf8Bytes } from '../largeFile';
import { isSamePath, isSameWindowsExternalPath } from '../paths';
import { SESSION_RESTORE_TIMEOUT_MS } from '../session';

const rawIndex = readFileSync('index.html', 'utf8');
const page = new DOMParser().parseFromString(rawIndex, 'text/html');
const cleanup: (() => void)[] = [];
let rafCallbacks: FrameRequestCallback[] = [];

const el = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const dialog = () => el<HTMLDialogElement>('confirm-dialog');
const flushMicrotasks = async (times = 20) => { for (let i = 0; i < times; i++) await Promise.resolve(); };
const settle = (ms = 30) => new Promise(resolve => setTimeout(resolve, ms));

function readFile(path: string, content: string, extra: Partial<ReadFileResp> = {}): ReadFileResp {
  return {
    path, name: path.split('/').pop() || path, content, eol: 'LF', encoding: 'utf8',
    fingerprint: `fp:${path}`, diskBytes: utf8Bytes(content), ...extra,
  };
}

// 510,000 字符折叠块：命中「折叠内容约 51 万字」，同时字节数也超过 400 KB
function complexDetails(title = '复杂文档标题') {
  return `# ${title}\n\n<details>\n<summary>附录</summary>\n${'a'.repeat(510_000)}\n</details>\n\n结尾段落。\n`;
}

// 约 1,200 处行内公式：体积不大，但结构复杂
function complexMath(title = '复杂历史文档') {
  return `# ${title}\n\n${'行 $x$ 结束\n'.repeat(1_200)}`;
}

interface BootOptions {
  settings?: AppSettings;
  startupFiles?: string[];
  contents?: Record<string, string>;
  readImpl?: (path: string, smallOnly?: boolean) => Promise<ReadFileResp>;
  listDir?: (dir: string) => Promise<ListDirResp>;
  desktop?: boolean;
  tauri?: boolean;
  windows?: boolean;
  takeOpenFiles?: () => Promise<string[]>;
  rafQueue?: boolean;
  /** 启动流程可能停在弹窗/等帧/读盘上：为 false 时先返回，由测试在合适时机再等待 appReady */
  waitForApp?: boolean;
}

type AppHandle = {
  editor: ReturnType<typeof createBlueEditor>;
  openFileByPath: (path: string, canOpen?: () => boolean) => Promise<unknown>;
  getMarkdown: () => string;
  openSettingsDialog: (tab?: string) => Promise<void>;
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
  let closeRequestHandler: ((ev: { preventDefault: () => void }) => void | Promise<void>) | undefined;
  vi.spyOn(bridge, 'onWindowCloseRequested').mockImplementation(async (handler) => {
    closeRequestHandler = handler;
    return () => {};
  });
  vi.spyOn(bridge, 'onExternalFileChanged').mockResolvedValue(() => {});
  let openFilesHandler: ((paths: string[]) => void) | undefined;
  vi.spyOn(bridge, 'onOpenFiles').mockImplementation(async (handler) => {
    openFilesHandler = handler;
    return () => {};
  });
  const saveSession = vi.spyOn(bridge, 'sessionSave').mockResolvedValue(true);
  const windowsTake = vi.spyOn(bridge, 'windowsTakeOpenFiles').mockResolvedValue([]);
  if (opts.takeOpenFiles) windowsTake.mockImplementation(opts.takeOpenFiles);
  const windowsClosing = vi.spyOn(bridge, 'windowsSetClosing').mockResolvedValue(true);
  if (opts.desktop) vi.spyOn(bridge, 'isDesktop').mockReturnValue(true);
  if (opts.tauri !== undefined) vi.spyOn(bridge, 'isTauri').mockReturnValue(opts.tauri);
  if (opts.windows !== undefined) vi.spyOn(bridge, 'isWindows').mockReturnValue(opts.windows);
  const readTextFile = vi.spyOn(bridge, 'readTextFile').mockImplementation(opts.readImpl ?? (async (path: string) => {
    return readFile(path, opts.contents?.[path] ?? '');
  }));
  const listDir = vi.spyOn(bridge, 'listDir').mockImplementation(opts.listDir ?? (async dir => ({ path: dir, dirs: [], files: [] })));
  const writeTextFile = vi.spyOn(bridge, 'writeTextFile').mockResolvedValue({ fingerprint: 'b', snapshotStatus: 'saved' });
  const historySnap = vi.spyOn(bridge, 'historySnap').mockResolvedValue('saved');
  const windowDestroy = vi.spyOn(bridge, 'windowDestroy').mockResolvedValue(undefined);
  const win = window as unknown as { __blueV1?: AppHandle };
  delete win.__blueV1;
  await import('../../main');
  const appReady = vi.waitFor(() => expect(win.__blueV1).toBeTruthy()).then(() => {
    const app = win.__blueV1!;
    app.editor.editor.view.setProps({ handleScrollToSelection: () => true });
    return app;
  });
  const emitOpenFiles = (paths: string[]) => openFilesHandler?.(paths);
  const requestClose = () => closeRequestHandler?.({ preventDefault() {} });
  const common = { runtime, bridge, prefs, saveSettings, saveSession, draftList, draftSave, readTextFile, listDir, writeTextFile, historySnap, windowDestroy, emitOpenFiles, requestClose, appReady, windowsTake, windowsClosing };
  if (opts.waitForApp === false) {
    cleanup.push(() => { const current = win.__blueV1; if (current && !current.editor.editor.isDestroyed) current.editor.destroy(); });
    return { ...common, app: undefined as unknown as AppHandle };
  }
  const app = await appReady;
  cleanup.push(() => app.editor.destroy());
  return { ...common, app };
}

afterEach(resetBoot);
function resetBoot() {
  cleanup.splice(0).reverse().forEach(fn => fn());
  document.body.replaceChildren();
  document.body.className = '';
  document.documentElement.className = '';
  delete document.documentElement.dataset.skin;
  delete document.documentElement.dataset.immersiveWing;
  delete document.documentElement.dataset.immersiveWing;
  localStorage.clear();
  rafCallbacks = [];
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.resetModules();
}

describe('inspectDocumentComplexity 纯文本结构估算', () => {
  it('普通文档返回 false，公式/表格/折叠均远低于门槛', () => {
    const plain = '# 标题\n\n普通段落，含 $x$ 一个公式。\n\n| A | B |\n| --- | --- |\n| 1 | 2 |\n';
    const result = inspectDocumentComplexity(plain);
    expect(result).toEqual({ isComplex: false, reasons: [], mathCount: 1, tableCells: 4, detailsChars: 0 });
    expect(inspectDocumentComplexity('').isComplex).toBe(false);
  });

  it('准确统计块级与行内公式，超过 1,000 才判定复杂，并跳过围栏代码块', () => {
    const under = inspectDocumentComplexity('段落 $x$ 结尾\n'.repeat(1_000));
    expect(under.mathCount).toBe(1_000);
    expect(under.isComplex).toBe(false);

    const over = inspectDocumentComplexity('段落 $x$ 结尾\n'.repeat(1_001));
    expect(over.mathCount).toBe(1_001);
    expect(over.isComplex).toBe(true);
    expect(over.reasons[0]).toBe('包含约 1,001 处数学公式');

    const mixed = inspectDocumentComplexity('$$\na^2+b^2=c^2\n$$\n\n\\[\nE=mc^2\n\\]\n\n行内 \\(y\\) 与 $z$\n');
    expect(mixed.mathCount).toBe(4);

    const fences = inspectDocumentComplexity([
      '```md', '假公式 $a$ 与 $$b$$', '\\[c\\]', '```', '~~~', '$d$ \\(e\\)', '~~~', '行内代码 `$fake$ 与 \\(fake\\)` 与真公式 $real$', '',
    ].join('\n'));
    expect(fences.mathCount).toBe(1);
    expect(fences.isComplex).toBe(false);
  });

  it('按分隔行列数累加连续表格行单元格，超过 20,000 才判定复杂，并跳过围栏代码块', () => {
    const makeTable = (rows: number, cols = 10) => {
      const row = (label: string) => `| ${Array.from({ length: cols }, (_, i) => `${label}${i}`).join(' | ')} |`;
      const sep = `| ${Array.from({ length: cols }, () => '---').join(' | ')} |`;
      return [row('列'), sep, ...Array.from({ length: rows }, () => row('值'))].join('\n');
    };
    const exact = inspectDocumentComplexity(makeTable(1_999));
    expect(exact.tableCells).toBe(20_000);
    expect(exact.isComplex).toBe(false);

    const over = inspectDocumentComplexity(makeTable(2_000));
    expect(over.tableCells).toBe(20_010);
    expect(over.isComplex).toBe(true);
    expect(over.reasons).toContain('表格约 20,010 个单元格');

    const fenced = inspectDocumentComplexity(['```', makeTable(2_000), '```'].join('\n'));
    expect(fenced.tableCells).toBe(0);
    expect(fenced.isComplex).toBe(false);
  });

  it('累计 <details> 折叠块内字符，超过 500,000 才判定复杂，并跳过围栏代码块', () => {
    const details = `<details>\n<summary>标题</summary>\n${'甲'.repeat(600_000)}\n</details>`;
    const result = inspectDocumentComplexity(details);
    expect(result.detailsChars).toBeGreaterThan(500_000);
    expect(result.isComplex).toBe(true);
    expect(result.reasons[0]).toBe('折叠内容约 60 万字');

    const fenced = inspectDocumentComplexity(['```html', '<details>', '甲'.repeat(600_000), '</details>', '```'].join('\n'));
    expect(fenced.detailsChars).toBe(0);
    expect(fenced.isComplex).toBe(false);

    const small = inspectDocumentComplexity('<details><summary>小</summary>一点点</details>');
    expect(small.detailsChars).toBeGreaterThan(0);
    expect(small.isComplex).toBe(false);
  });

  it('大段普通文本估算保持轻量', () => {
    const big = '普通中文段落，没有公式、表格与折叠内容。包含一些 **粗体** 与 `code`。\n'.repeat(8_000);
    const start = performance.now();
    const result = inspectDocumentComplexity(big);
    const cost = performance.now() - start;
    expect(result.isComplex).toBe(false);
    expect(cost).toBeLessThan(50);
  });
});

describe('带外部文件冷启动：目标文件优先秒开，旧会话后台恢复', () => {
  it('目标文件立刻激活可见；旧工作区慢盘与历史标签后台恢复，按原顺序插在前面、去重且不抢焦点', async () => {
    let releaseDir!: (value: ListDirResp) => void;
    const oldDir = new Promise<ListDirResp>(resolve => { releaseDir = resolve; });
    let releaseHistory!: () => void;
    const historyGate = new Promise<void>(resolve => { releaseHistory = resolve; });
    const contents: Record<string, string> = {
      '/notes/target.md': '# 目标正文\n\n立刻可读。',
      '/old/h1.md': '# 旧一',
      '/old/h2.md': '# 旧二',
    };
    const booted = await boot({
      rafQueue: true,
      startupFiles: ['/notes/target.md'],
      settings: {
        restoreSession: true,
        lastSession: { workspaceDir: '/old', files: ['/old/h1.md', '/old/h2.md', '/notes/target.md', '/old/h1.md'], activePath: '/old/h2.md' },
      },
      readImpl: async path => {
        if (path.startsWith('/old/')) await historyGate;
        return readFile(path, contents[path] ?? '');
      },
      listDir: async dir => dir === '/old' ? oldDir : { path: dir, dirs: [], files: [] },
    });

    // 目标文档已经可见可读；旧会话目录与历史标签一个都还没读
    expect(document.querySelectorAll('.tab-item')).toHaveLength(1);
    expect(document.querySelector('.tab-item.active .tab-title')?.textContent).toBe('target.md');
    expect(document.querySelector('.ProseMirror')?.textContent).toContain('目标正文');
    expect(el('workspace-dir').textContent).toBe('未打开文件夹');
    expect(booted.listDir).not.toHaveBeenCalledWith('/old');
    expect(booted.draftList).not.toHaveBeenCalled();
    expect(booted.saveSession).not.toHaveBeenCalled();

    // 首帧之后后台开始恢复旧工作区（慢盘挂起）
    rafCallbacks.splice(0).forEach(cb => cb(0));
    await vi.waitFor(() => expect(booted.listDir).toHaveBeenCalledWith('/old'));
    expect(booted.readTextFile.mock.calls.some(call => call[0] === '/old/h1.md')).toBe(false);
    expect(document.querySelectorAll('.tab-item')).toHaveLength(1);
    expect(document.querySelector('.tab-item.active .tab-title')?.textContent).toBe('target.md');

    releaseDir({ path: '/old', dirs: [], files: [{ name: 'h1.md', path: '/old/h1.md' }, { name: 'h2.md', path: '/old/h2.md' }] });
    await vi.waitFor(() => expect(booted.readTextFile.mock.calls.some(call => call[0] === '/old/h1.md')).toBe(true));
    releaseHistory();
    await vi.waitFor(() => expect(document.querySelectorAll('.tab-item')).toHaveLength(3));

    expect([...document.querySelectorAll('.tab-title')].map(node => node.textContent)).toEqual(['h1.md', 'h2.md', 'target.md']);
    expect(document.querySelector('.tab-item.active .tab-title')?.textContent).toBe('target.md');
    expect(document.querySelector('.ProseMirror')?.textContent).toContain('目标正文');
    expect(el('workspace-dir').textContent).toBe('old');
    // 历史标签按原顺序逐个读取：仅原活动稿整篇读取，其余限小文件
    expect(booted.readTextFile.mock.calls.filter(call => String(call[0]).startsWith('/old/'))).toEqual([
      ['/old/h1.md', true],
      ['/old/h2.md'],
    ]);

    await vi.waitFor(() => expect(booted.draftList).toHaveBeenCalledTimes(1));
    // 后台恢复全部结束后才合并写回会话，包含旧历史 + 目标文件且无重复
    await vi.waitFor(() => expect(booted.saveSession).toHaveBeenCalledWith({
      workspaceDir: '/old',
      files: ['/old/h1.md', '/old/h2.md', '/notes/target.md'],
      activePath: '/notes/target.md',
    }));
  });

  it('后台恢复完成前提前退出：绝不把残缺标签覆盖写进原有完整会话，迟到结果也丢弃', async () => {
    let releaseDir!: (value: ListDirResp) => void;
    const oldDir = new Promise<ListDirResp>(resolve => { releaseDir = resolve; });
    const booted = await boot({
      rafQueue: true,
      desktop: true,
      startupFiles: ['/notes/target.md'],
      settings: {
        closeLastTabExits: true,
        restoreSession: true,
        lastSession: { workspaceDir: '/old', files: ['/old/h1.md', '/old/h2.md'], activePath: '/old/h1.md' },
      },
      contents: { '/notes/target.md': '目标正文', '/old/h1.md': '旧一', '/old/h2.md': '旧二' },
      listDir: async dir => dir === '/old' ? oldDir : { path: dir, dirs: [], files: [] },
    });

    rafCallbacks.splice(0).forEach(cb => cb(0));
    await vi.waitFor(() => expect(booted.listDir).toHaveBeenCalledWith('/old'));
    // 后台仍卡在旧工作区目录时关闭最后一个标签页并退出
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'w', ctrlKey: true }));
    await vi.waitFor(() => expect(booted.windowDestroy).toHaveBeenCalledTimes(1));
    expect(booted.saveSession).not.toHaveBeenCalled();
    expect(booted.draftList).not.toHaveBeenCalled();

    // 迟到的旧工作区与历史读取返回，也不能再偷偷打开标签或写会话
    releaseDir({ path: '/old', dirs: [], files: [{ name: 'h1.md', path: '/old/h1.md' }, { name: 'h2.md', path: '/old/h2.md' }] });
    await settle(40);
    expect(document.querySelectorAll('.tab-item')).toHaveLength(0);
    expect(booted.saveSession).not.toHaveBeenCalled();
    expect(booted.draftList).not.toHaveBeenCalled();
  });

  it('后台恢复中途关闭「恢复上次会话」设置：迟到的历史读取结果丢弃，草稿恢复照常继续', async () => {
    let releaseRead!: () => void;
    const gate = new Promise<void>(resolve => { releaseRead = resolve; });
    const booted = await boot({
      rafQueue: true,
      startupFiles: ['/notes/target.md'],
      settings: {
        restoreSession: true,
        lastSession: { workspaceDir: null, files: ['/old/h1.md'], activePath: '/old/h1.md' },
      },
      readImpl: async path => {
        if (path === '/old/h1.md') await gate;
        return readFile(path, path === '/notes/target.md' ? '# 目标正文' : '# 旧历史一');
      },
    });
    rafCallbacks.splice(0).forEach(cb => cb(0));
    await vi.waitFor(() => expect(booted.readTextFile.mock.calls.some(call => call[0] === '/old/h1.md')).toBe(true));

    await booted.app.openSettingsDialog('writing');
    const checkbox = el<HTMLInputElement>('set-restore-session');
    checkbox.checked = false;
    checkbox.dispatchEvent(new Event('change'));
    await vi.waitFor(() => expect(booted.saveSettings).toHaveBeenCalledWith({ restoreSession: false, lastSession: null }));

    releaseRead();
    await vi.waitFor(() => expect(booted.draftList).toHaveBeenCalledTimes(1));
    await settle(30);
    expect(document.querySelectorAll('.tab-item')).toHaveLength(1);
    expect(document.querySelector('.tab-item.active .tab-title')?.textContent).toBe('target.md');
    expect(document.querySelector('.ProseMirror')?.textContent).toContain('目标正文');
    expect(booted.prefs.restoreSession).toBe(false);
    expect(booted.prefs.lastSession).toBeNull();
    expect(booted.saveSession).not.toHaveBeenCalled();
  });

  it('后台恢复旧工作区期间用户手动换了目录：迟到的旧工作区结果被丢弃', async () => {
    let releaseOld!: (value: ListDirResp) => void;
    const oldDir = new Promise<ListDirResp>(resolve => { releaseOld = resolve; });
    const booted = await boot({
      rafQueue: true,
      startupFiles: ['/notes/target.md'],
      settings: { restoreSession: true, lastSession: { workspaceDir: '/old', files: [], activePath: null } },
      contents: { '/notes/target.md': '# 目标正文' },
      listDir: async dir => dir === '/old' ? oldDir : { path: dir, dirs: [], files: [] },
    });
    rafCallbacks.splice(0).forEach(cb => cb(0));
    await vi.waitFor(() => expect(booted.listDir).toHaveBeenCalledWith('/old'));

    vi.spyOn(booted.bridge, 'pickFolder').mockResolvedValue('/new');
    el('btn-open-folder').click();
    await vi.waitFor(() => expect(el('workspace-dir').textContent).toBe('new'));

    releaseOld({ path: '/old', dirs: [], files: [{ name: 'old.md', path: '/old/old.md' }] });
    await vi.waitFor(() => expect(booted.draftList).toHaveBeenCalledTimes(1));
    await settle(20);
    expect(el('workspace-dir').textContent).toBe('new');
    expect(document.querySelector('.tab-item.active .tab-title')?.textContent).toBe('target.md');
    expect(document.querySelector('.ProseMirror')?.textContent).toContain('目标正文');
  });

  it('后台历史文件缺失或读取失败：自动跳过不打断当前阅读并给出提示', async () => {
    const booted = await boot({
      rafQueue: true,
      startupFiles: ['/notes/target.md'],
      settings: {
        restoreSession: true,
        lastSession: { workspaceDir: null, files: ['/old/gone.md', '/old/bad.md', '/old/ok.md'], activePath: null },
      },
      readImpl: async path => {
        if (path === '/old/gone.md') throw new Error('[MISSING] 原文件已不存在');
        if (path === '/old/bad.md') throw new Error('读取文件失败: (os error 32)');
        return readFile(path, path === '/notes/target.md' ? '# 目标正文' : '# 正常历史');
      },
    });
    rafCallbacks.splice(0).forEach(cb => cb(0));
    await vi.waitFor(() => expect(booted.draftList).toHaveBeenCalledTimes(1));
    expect([...document.querySelectorAll('.tab-title')].map(node => node.textContent)).toEqual(['ok.md', 'target.md']);
    expect(document.querySelector('.tab-item.active .tab-title')?.textContent).toBe('target.md');
    expect(document.querySelector('.ProseMirror')?.textContent).toContain('目标正文');
    expect(el('toast').textContent).toContain('有 2 个文件或文件夹已移动或无法访问，已自动跳过');
  });

  it('后台恢复中途手动关闭过同一路径的标签，迟到的历史读取结果不会偷偷重新打开', async () => {
    let resolveBackgroundRead!: (value: ReadFileResp) => void;
    let readCount = 0;
    const booted = await boot({
      rafQueue: true,
      startupFiles: ['/notes/target.md'],
      settings: { restoreSession: true, lastSession: { workspaceDir: null, files: ['/old/late.md'], activePath: null } },
      readImpl: async path => {
        if (path === '/old/late.md') {
          readCount++;
          if (readCount === 1) return new Promise<ReadFileResp>(resolve => { resolveBackgroundRead = resolve; });
          return readFile(path, '# 手动打开的迟到文档');
        }
        return readFile(path, '# 目标正文');
      },
    });
    rafCallbacks.splice(0).forEach(cb => cb(0));
    await vi.waitFor(() => expect(booted.readTextFile.mock.calls.some(call => call[0] === '/old/late.md')).toBe(true));

    const opened = await booted.app.openFileByPath('/old/late.md');
    expect(opened).toBeTruthy();
    const lateTab = document.querySelector<HTMLElement>('.tab-item.active');
    expect(lateTab?.textContent).toContain('late.md');
    lateTab!.querySelector<HTMLButtonElement>('.tab-close')!.click();
    await vi.waitFor(() => expect(document.querySelectorAll('.tab-item')).toHaveLength(1));

    resolveBackgroundRead(readFile('/old/late.md', '# 后台迟到的旧内容'));
    await vi.waitFor(() => expect(booted.draftList).toHaveBeenCalledTimes(1));
    await settle(30);
    expect([...document.querySelectorAll('.tab-title')].map(node => node.textContent)).toEqual(['target.md']);
    expect(document.querySelector('.ProseMirror')?.textContent).toContain('目标正文');
  });

  it('没有传入外部文件时保持原冷启动流程：先恢复旧工作区、历史标签和原激活标签', async () => {
    const booted = await boot({
      startupFiles: [],
      settings: {
        restoreSession: true,
        lastSession: { workspaceDir: '/old', files: ['/old/h1.md', '/old/h2.md'], activePath: '/old/h2.md' },
      },
      contents: { '/old/h1.md': '# 旧一', '/old/h2.md': '# 旧二' },
      listDir: async dir => ({ path: dir, dirs: [], files: [{ name: 'h1.md', path: '/old/h1.md' }, { name: 'h2.md', path: '/old/h2.md' }] }),
    });
    expect([...document.querySelectorAll('.tab-title')].map(node => node.textContent)).toEqual(['h1.md', 'h2.md']);
    expect(document.querySelector('.tab-item.active .tab-title')?.textContent).toBe('h2.md');
    expect(document.querySelector('.ProseMirror')?.textContent).toContain('旧二');
    expect(el('workspace-dir').textContent).toBe('old');
    expect(booted.readTextFile.mock.calls).toEqual([['/old/h1.md', true], ['/old/h2.md']]);
    expect(booted.draftList).toHaveBeenCalledTimes(1);
  });
});

describe('极端重结构文档：温和提示与轻加载反馈', () => {
  it('命中复杂文档弹窗文案准确；选「源码模式打开」不开启大文件模式、自动保存仍生效，点顶栏按钮切回富文本不再弹窗', async () => {
    const content = complexDetails();
    const booted = await boot({ contents: { '/complex.md': content }, settings: { autoSave: true } });
    const opening = booted.app.openFileByPath('/complex.md');
    await vi.waitFor(() => expect(dialog().open).toBe(true));
    expect(el('confirm-title').textContent).toBe('这篇文档内容较复杂');
    expect(el('confirm-message').textContent).toContain('折叠内容约 51 万字');
    expect(el('confirm-message').textContent).toContain('直接以富文本打开可能略慢，建议先用纯源码模式打开，之后也可随时切回富文本。');
    expect(el('confirm-btn-primary').textContent).toBe('源码模式打开');
    expect(el('confirm-btn-secondary').textContent).toBe('继续富文本打开');

    el('confirm-btn-primary').click();
    const tab = await opening;
    expect(tab).toBeTruthy();
    const src = el<HTMLTextAreaElement>('source-editor');
    expect(src.classList.contains('hidden')).toBe(false);
    expect(src.value).toBe(content);
    expect(el('split-pane').classList.contains('hidden')).toBe(true);
    expect(el('btn-source').classList.contains('active')).toBe(true);
    expect(el('stat-words').textContent).not.toContain('大文件');
    expect(el('stat-words').textContent).toContain('字');
    expect(dialog().open).toBe(false);

    // 核心底线：普通源码视图，largeFileMode 仍为 false，自动保存照常落盘
    vi.useFakeTimers();
    src.value = '改过的正文\n';
    src.dispatchEvent(new Event('input'));
    await vi.advanceTimersByTimeAsync(2_200);
    const saveCall = booted.writeTextFile.mock.calls.find(call => call[0] === '/complex.md');
    expect(saveCall?.[1]).toBe('改过的正文\n');
    expect(saveCall?.[3]).toMatchObject({ saveMode: 'auto' });
    expect(el('stat-words').textContent).not.toContain('大文件');
    vi.useRealTimers();

    // 点顶栏源码切换按钮切回富文本：不再重复弹窗
    const showModal = vi.spyOn(dialog(), 'showModal');
    el('btn-source').click();
    await vi.waitFor(() => expect(document.querySelector('.ProseMirror')?.textContent).toContain('改过的正文'));
    expect(el('source-editor').classList.contains('hidden')).toBe(true);
    expect(showModal).not.toHaveBeenCalled();
    expect(dialog().open).toBe(false);
    expect(el('stat-words').textContent).not.toContain('大文件');
  });

  it('复杂文档提示点取消按保守策略用普通源码打开，流程不卡死', async () => {
    const content = complexMath();
    const booted = await boot({ contents: { '/complex.md': content } });
    const opening = booted.app.openFileByPath('/complex.md');
    await vi.waitFor(() => expect(dialog().open).toBe(true));
    expect(el('confirm-message').textContent).toContain('包含约 1,200 处数学公式');
    el('confirm-btn-cancel').click();
    const tab = await opening;
    expect(tab).toBeTruthy();
    expect(el('source-editor').classList.contains('hidden')).toBe(false);
    expect(el<HTMLTextAreaElement>('source-editor').value).toBe(content);
    expect(el('stat-words').textContent).not.toContain('大文件');
    expect(dialog().open).toBe(false);
  });

  it('选「继续富文本打开」先亮轻加载提示并让出一帧，正常富文本挂载且不再重复弹窗', async () => {
    const content = complexDetails('复杂富文本标题');
    const booted = await boot({ rafQueue: true, contents: { '/complex.md': content } });
    const showModal = vi.spyOn(dialog(), 'showModal');
    const opening = booted.app.openFileByPath('/complex.md');
    await vi.waitFor(() => expect(dialog().open).toBe(true));
    el('confirm-btn-secondary').click();
    await flushMicrotasks();
    expect(el('doc-loading-bar').classList.contains('hidden')).toBe(false);
    expect(document.querySelector('.ProseMirror')?.textContent ?? '').not.toContain('复杂富文本标题');
    expect(rafCallbacks.length).toBeGreaterThan(0);

    rafCallbacks.splice(0).forEach(cb => cb(0));
    const tab = await opening;
    expect(tab).toBeTruthy();
    expect(el('doc-loading-bar').classList.contains('hidden')).toBe(true);
    expect(el('source-editor').classList.contains('hidden')).toBe(true);
    expect(document.querySelector('.ProseMirror')?.textContent).toContain('复杂富文本标题');
    expect(el('stat-words').textContent).not.toContain('大文件');
    expect(dialog().open).toBe(false);
    expect(showModal).toHaveBeenCalledTimes(1); // 只在第一次打开时询问过一次
    showModal.mockClear();

    // 切走再切回：不再弹出询问弹窗
    const items = [...document.querySelectorAll<HTMLElement>('.tab-item')];
    const complexItem = items.find(item => item.textContent?.includes('complex.md'))!;
    const welcomeItem = items.find(item => !item.textContent?.includes('complex.md'))!;
    welcomeItem.click();
    await flushMicrotasks();
    complexItem.click();
    await flushMicrotasks();
    expect(showModal).not.toHaveBeenCalled();
    expect(dialog().open).toBe(false);
    rafCallbacks.splice(0).forEach(cb => cb(0));
    await vi.waitFor(() => expect(document.querySelector('.ProseMirror')?.textContent).toContain('复杂富文本标题'));
    expect(el('doc-loading-bar').classList.contains('hidden')).toBe(true);
    expect(showModal).not.toHaveBeenCalled();
  });

  it('后台静默恢复的极复杂历史标签不弹窗打断，安静以普通源码视图挂在后台', async () => {
    const complex = complexMath('后台复杂历史');
    const booted = await boot({
      rafQueue: true,
      startupFiles: ['/notes/target.md'],
      settings: { restoreSession: true, lastSession: { workspaceDir: null, files: ['/old/complex.md', '/old/simple.md'], activePath: null } },
      contents: { '/notes/target.md': '# 目标正文', '/old/complex.md': complex, '/old/simple.md': '# 简单历史' },
    });
    const showModal = vi.spyOn(dialog(), 'showModal');
    expect(document.querySelector('.ProseMirror')?.textContent).toContain('目标正文');
    rafCallbacks.splice(0).forEach(cb => cb(0));
    await vi.waitFor(() => expect(booted.draftList).toHaveBeenCalledTimes(1));
    expect(showModal).not.toHaveBeenCalled();
    expect(dialog().open).toBe(false);
    expect([...document.querySelectorAll('.tab-title')].map(node => node.textContent)).toEqual(['complex.md', 'simple.md', 'target.md']);
    expect(document.querySelector('.tab-item.active .tab-title')?.textContent).toBe('target.md');
    expect(document.querySelector('.ProseMirror')?.textContent).toContain('目标正文');

    // 用户点到这篇后台复杂文档时也安静用普通源码视图，不突然弹窗
    const complexItem = [...document.querySelectorAll<HTMLElement>('.tab-item')].find(item => item.textContent?.includes('complex.md'))!;
    complexItem.click();
    await flushMicrotasks();
    expect(showModal).not.toHaveBeenCalled();
    expect(dialog().open).toBe(false);
    expect(el('source-editor').classList.contains('hidden')).toBe(false);
    expect(el<HTMLTextAreaElement>('source-editor').value).toBe(complex);
    expect(el('stat-words').textContent).not.toContain('大文件');
  });

  it('读盘超过 300 ms 自动亮出轻加载提示，读完立即隐藏；普通小文档不额外等帧不闪加载条', async () => {
    let resolveRead!: (value: ReadFileResp) => void;
    const booted = await boot({
      rafQueue: true,
      readImpl: async path => {
        if (path === '/slow.md') return new Promise<ReadFileResp>(resolve => { resolveRead = resolve; });
        return readFile(path, '# 快文档\n\n小正文');
      },
    });
    vi.useFakeTimers();
    const opening = booted.app.openFileByPath('/slow.md');
    expect(el('doc-loading-bar').classList.contains('hidden')).toBe(true);
    await vi.advanceTimersByTimeAsync(299);
    expect(el('doc-loading-bar').classList.contains('hidden')).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    expect(el('doc-loading-bar').classList.contains('hidden')).toBe(false);
    resolveRead(readFile('/slow.md', '# 慢文档\n\n小正文'));
    await vi.advanceTimersByTimeAsync(0);
    // 没有触发任何 rAF 回调也已挂载完成，说明小文档没有额外等帧
    expect(await opening).toBeTruthy();
    expect(el('doc-loading-bar').classList.contains('hidden')).toBe(true);
    expect(document.querySelector('.ProseMirror')?.textContent).toContain('慢文档');

    const beforeRaf = rafCallbacks.length;
    const fast = await booted.app.openFileByPath('/fast.md');
    expect(fast).toBeTruthy();
    expect(el('doc-loading-bar').classList.contains('hidden')).toBe(true);
    expect(rafCallbacks.length).toBeGreaterThanOrEqual(beforeRaf);
    vi.useRealTimers();
  });

  it('文件达到 400 KB 的重文档在富文本挂载前先亮出提示并等一帧，完成后立刻隐藏', async () => {
    const booted = await boot({
      rafQueue: true,
      readImpl: async path => readFile(path, '# 重文档\n\n小正文', { diskBytes: 400_000 }),
    });
    const opening = booted.app.openFileByPath('/heavy.md');
    await flushMicrotasks();
    expect(el('doc-loading-bar').classList.contains('hidden')).toBe(false);
    expect(document.querySelector('.ProseMirror')?.textContent ?? '').not.toContain('重文档');
    expect(rafCallbacks.length).toBeGreaterThan(0);
    rafCallbacks.splice(0).forEach(cb => cb(0));
    expect(await opening).toBeTruthy();
    expect(el('doc-loading-bar').classList.contains('hidden')).toBe(true);
    expect(document.querySelector('.ProseMirror')?.textContent).toContain('重文档');
  });

  it('重文档同步渲染抛错时 finally 仍立刻隐藏加载提示并保留原稿', async () => {
    const booted = await boot({
      rafQueue: true,
      readImpl: async path => readFile(path, '# 重文档\n\n小正文', { diskBytes: 400_000 }),
    });
    const before = document.querySelector('.ProseMirror')?.textContent;
    const opening = booted.app.openFileByPath('/heavy.md');
    await flushMicrotasks();
    expect(el('doc-loading-bar').classList.contains('hidden')).toBe(false);
    vi.spyOn(booted.app.editor, 'setMarkdown').mockImplementationOnce(() => { throw new Error('模拟渲染失败'); });
    rafCallbacks.splice(0).forEach(cb => cb(0));
    expect(await opening).toBeNull();
    expect(el('doc-loading-bar').classList.contains('hidden')).toBe(true);
    expect(el('toast').textContent).toBe('文档加载失败，已保留原稿');
    expect(document.querySelector('.ProseMirror')?.textContent).toBe(before);
    expect(document.querySelectorAll('.tab-item')).toHaveLength(1);
  });
});

const activeTitle = () => document.querySelector('.tab-item.active .tab-title')?.textContent;
const tabTitles = () => [...document.querySelectorAll('.tab-title')].map(node => node.textContent);
const clickTab = (title: string) => {
  const item = [...document.querySelectorAll<HTMLElement>('.tab-item')].find(node => node.textContent?.includes(title));
  expect(item, `找不到标签 ${title}`).toBeTruthy();
  item!.click();
};

describe('OCR 必改项回归：C1 关闭标签后的延迟激活不丢新活动页输入', () => {
  const bigContent = '# big.md\n\n大稿正文。';

  it('复现 A：关闭 last.md 后等帧回调前新建标签并输入，过期回调不切回且文本/草稿/切回内容全部保留', async () => {
    const booted = await boot({
      rafQueue: true,
      readImpl: async path => readFile(
        path,
        path === '/big.md' ? bigContent : '# last.md\n\n最后一篇',
        path === '/big.md' ? { diskBytes: 410_000 } : {},
      ),
    });
    const openingBig = booted.app.openFileByPath('/big.md');
    await flushMicrotasks();
    rafCallbacks.splice(0).forEach(cb => cb(0));
    expect(await openingBig).toBeTruthy();
    expect(await booted.app.openFileByPath('/last.md')).toBeTruthy();
    expect(activeTitle()).toBe('last.md');

    vi.useFakeTimers();
    document.querySelector<HTMLButtonElement>('.tab-item.active .tab-close')!.click();
    await flushMicrotasks(80);
    expect(rafCallbacks.length).toBeGreaterThan(0);
    expect(tabTitles()).toEqual(['欢迎体验.md', 'big.md']);

    // 在等帧回调执行前新建未命名页并输入
    el('btn-new-tab').click();
    expect(activeTitle()).toBe('未命名.md');
    booted.app.editor.editor.commands.insertContent('保留这段输入');
    expect(document.querySelector('.ProseMirror')?.textContent).toContain('保留这段输入');

    // 过期的 big.md 等帧回调此时才执行：不得切回 big.md，也不得跳过同步丢掉新输入
    rafCallbacks.splice(0).forEach(cb => cb(0));
    await vi.advanceTimersByTimeAsync(0);
    expect(activeTitle()).toBe('未命名.md');
    expect(document.querySelector('.ProseMirror')?.textContent).toContain('保留这段输入');

    // 草稿保存保留新输入
    await vi.advanceTimersByTimeAsync(1_600);
    expect(booted.draftSave.mock.calls.some(call => String(call[2]).includes('保留这段输入'))).toBe(true);

    // 切去 big.md 再切回：内容完整保留
    vi.useRealTimers();
    clickTab('big.md');
    await flushMicrotasks(40);
    expect(rafCallbacks.length).toBeGreaterThan(0);
    rafCallbacks.splice(0).forEach(cb => cb(0));
    await vi.waitFor(() => expect(activeTitle()).toBe('big.md'));
    clickTab('未命名.md');
    await flushMicrotasks();
    expect(document.querySelector('.ProseMirror')?.textContent).toContain('保留这段输入');
  });

  it('复现 B：关闭 last.md 后 16ms 内切回 writer.md 输入，自动保存与草稿都写入含最新输入的新正文', async () => {
    const writer = '# 原稿\n\n开头。';
    const booted = await boot({
      rafQueue: true,
      settings: { autoSave: true },
      readImpl: async path => path === '/writer.md'
        ? readFile(path, writer)
        : path === '/big.md'
          ? readFile(path, '# big.md\n\n大稿正文。', { diskBytes: 410_000 })
          : readFile(path, '# last.md\n\n最后一篇'),
    });
    expect(await booted.app.openFileByPath('/writer.md')).toBeTruthy();
    const openingBig = booted.app.openFileByPath('/big.md');
    await flushMicrotasks();
    rafCallbacks.splice(0).forEach(cb => cb(0));
    expect(await openingBig).toBeTruthy();
    expect(await booted.app.openFileByPath('/last.md')).toBeTruthy();
    expect(activeTitle()).toBe('last.md');

    vi.useFakeTimers();
    document.querySelector<HTMLButtonElement>('.tab-item.active .tab-close')!.click();
    await flushMicrotasks(80);
    expect(rafCallbacks.length).toBeGreaterThan(0);

    // 16ms 帧内切到 writer.md 并输入最新内容
    clickTab('writer.md');
    await vi.advanceTimersByTimeAsync(16);
    expect(activeTitle()).toBe('writer.md');
    booted.app.editor.editor.commands.insertContent('最新输入');
    expect(document.querySelector('.ProseMirror')?.textContent).toContain('最新输入');

    // 推进过期帧回调与 2,050ms 自动保存
    rafCallbacks.splice(0).forEach(cb => cb(0));
    await vi.advanceTimersByTimeAsync(2_050);

    expect(activeTitle()).toBe('writer.md');
    const savedWrite = booted.writeTextFile.mock.calls.find(call => call[0] === '/writer.md');
    expect(savedWrite).toBeTruthy();
    expect(savedWrite![1]).toContain('最新输入');
    expect(savedWrite![1]).toContain('原稿');
    expect(savedWrite![1]).not.toBe(writer);
    expect(savedWrite![3]).toMatchObject({ saveMode: 'auto' });
    const savedDraft = booted.draftSave.mock.calls.find(call => call[1] === '/writer.md');
    expect(savedDraft).toBeTruthy();
    expect(savedDraft![2]).toContain('最新输入');
    expect(savedDraft![2]).toContain('原稿');
  });
});

describe('第二轮复审：重稿视图切换和关闭后的活动页', () => {
  it('重复切回富文本只挂载一次，首次挂载后的新输入能写入草稿和自动保存', async () => {
    const { app, draftSave, writeTextFile } = await boot({
      settings: { autoSave: true }, startupFiles: ['/big.md'], contents: { '/big.md': 'a'.repeat(410_000) },
    });
    el('btn-source').click();
    const source = el<HTMLTextAreaElement>('source-editor');
    expect(source.value).toHaveLength(410_000);
    vi.useFakeTimers();
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => rafCallbacks.push(cb));
    el('btn-source').click();
    el('btn-source').click();
    while (!source.classList.contains('hidden') && rafCallbacks.length) {
      rafCallbacks.shift()!(0);
      await vi.advanceTimersByTimeAsync(0);
    }
    expect(source.classList.contains('hidden')).toBe(true);
    app.editor.editor.commands.insertContent('重要新输入');
    rafCallbacks.splice(0).forEach(cb => cb(16));
    await vi.advanceTimersByTimeAsync(2_300);
    expect(app.getMarkdown()).toContain('重要新输入');
    expect(draftSave.mock.calls.filter(call => call[1] === '/big.md').at(-1)?.[2]).toContain('重要新输入');
    expect(writeTextFile.mock.calls.filter(call => call[0] === '/big.md').at(-1)?.[1]).toContain('重要新输入');
    el('btn-source').click();
    expect(source.value).toContain('重要新输入');
    el('btn-source').click();
    await vi.advanceTimersByTimeAsync(60);
    expect(app.editor.editor.getText()).toContain('重要新输入');
  });

  it.each([true, false])('关闭活动页后，连续关重稿或另开失败都能继续编辑（连关 %s）', async closeBig => {
    const { app } = await boot({
      startupFiles: ['/writer.md', '/big.md', '/last.md'], rafQueue: true,
      readImpl: async path => {
        if (path === '/bad.md') throw new Error('[MISSING] 文件不存在');
        return readFile(path, path === '/big.md' ? 'a'.repeat(410_000) : path);
      },
    });
    vi.useFakeTimers();
    document.querySelector<HTMLButtonElement>('.tab-item.active .tab-close')!.click();
    await flushMicrotasks(80);
    expect(activeTitle()).toBeUndefined();
    expect(app.editor.editor.isEditable).toBe(false);
    if (closeBig) {
      document.querySelectorAll<HTMLButtonElement>('.tab-item .tab-close')[1].click();
      await flushMicrotasks(80);
    } else expect(await app.openFileByPath('/bad.md')).toBeNull();
    rafCallbacks.splice(0).forEach(cb => cb(0));
    await vi.advanceTimersByTimeAsync(500);
    expect(activeTitle()).toBe(closeBig ? 'writer.md' : 'big.md');
    expect(app.editor.editor.isEditable).toBe(true);
    app.editor.editor.commands.insertContent('继续编辑');
    expect(app.getMarkdown()).toContain('继续编辑');
  });
});

describe('OCR 必改项回归：H1 启动等待窗口到达的外部打开事件零丢失', () => {
  it('复杂文档弹窗期间到达的外部文件在启动放行后按顺序全部打开', async () => {
    const complex = complexMath('启动复杂');
    const booted = await boot({
      rafQueue: true,
      waitForApp: false,
      startupFiles: ['/complex.md'],
      contents: { '/complex.md': complex, '/lost.md': '# 迟到一\n\n内容', '/later.md': '# 迟到二\n\n内容' },
    });
    await vi.waitFor(() => expect(dialog().open).toBe(true));
    expect(el('confirm-message').textContent).toContain('数学公式');
    booted.emitOpenFiles(['/lost.md', '/later.md']);
    el('confirm-btn-primary').click();
    await booted.appReady;
    await vi.waitFor(() => expect(tabTitles()).toEqual(['complex.md', 'lost.md', 'later.md']));
    expect(activeTitle()).toBe('later.md');
    expect(document.querySelector('.ProseMirror')?.textContent).toContain('迟到二');
  });

  it('重文档等帧期间到达的外部文件在启动放行后正常打开', async () => {
    const booted = await boot({
      rafQueue: true,
      waitForApp: false,
      startupFiles: ['/heavy.md'],
      readImpl: async path => path === '/heavy.md'
        ? readFile(path, '# 重文档\n\n正文', { diskBytes: 400_000 })
        : readFile(path, '# 等帧迟到\n\n内容'),
    });
    await flushMicrotasks();
    expect(el('doc-loading-bar').classList.contains('hidden')).toBe(false);
    expect(rafCallbacks.length).toBeGreaterThan(0);
    booted.emitOpenFiles(['/lost.md']);
    rafCallbacks.splice(0).forEach(cb => cb(0));
    await new Promise(resolve => setTimeout(resolve, 0));
    await booted.appReady;
    await vi.waitFor(() => expect(tabTitles()).toEqual(['heavy.md', 'lost.md']));
    expect(activeTitle()).toBe('lost.md');
    expect(document.querySelector('.ProseMirror')?.textContent).toContain('等帧迟到');
  });

  it('首个启动文件读取失败期间到达的外部文件仍正常打开', async () => {
    let rejectBroken!: (err: Error) => void;
    const booted = await boot({
      rafQueue: true,
      waitForApp: false,
      startupFiles: ['/broken.md'],
      readImpl: async path => {
        if (path === '/broken.md') return new Promise<ReadFileResp>((_, reject) => { rejectBroken = reject; });
        return readFile(path, '# 失败期间到达\n\n内容');
      },
    });
    await vi.waitFor(() => expect(booted.readTextFile.mock.calls.some(call => call[0] === '/broken.md')).toBe(true));
    booted.emitOpenFiles(['/lost.md']);
    rejectBroken(new Error('[MISSING] 原文件已不存在'));
    await booted.appReady;
    await vi.waitFor(() => expect(tabTitles()).toEqual(['lost.md']));
    expect(activeTitle()).toBe('lost.md');
    expect(document.querySelector('.ProseMirror')?.textContent).toContain('失败期间到达');
  });
});

describe('OCR 必改项回归：H2 取消退出重启后台恢复保留已手动关闭清单', () => {
  it('后台恢复中手动关掉 a.md 后触发退出再取消，a.md 不复活且最终会话不含 a.md', async () => {
    let resolveA!: (v: ReadFileResp) => void;
    const bResolvers: Array<(v: ReadFileResp) => void> = [];
    const booted = await boot({
      rafQueue: true,
      desktop: true,
      startupFiles: ['/notes/target.md'],
      settings: { restoreSession: true, lastSession: { workspaceDir: null, files: ['/old/a.md', '/old/b.md'], activePath: '/old/b.md' } },
      readImpl: async path => {
        if (path === '/old/a.md') return new Promise<ReadFileResp>(resolve => { resolveA = resolve; });
        if (path === '/old/b.md') return new Promise<ReadFileResp>(resolve => { bResolvers.push(resolve); });
        return readFile(path, '# 目标正文');
      },
    });
    rafCallbacks.splice(0).forEach(cb => cb(0));
    await vi.waitFor(() => expect(booted.readTextFile.mock.calls.some(call => call[0] === '/old/a.md')).toBe(true));
    resolveA(readFile('/old/a.md', '# 旧一'));
    await vi.waitFor(() => expect(tabTitles()).toEqual(['a.md', 'target.md']));

    // 手动关闭后台恢复出的 a.md（此时 b.md 仍在读取中，后台恢复尚未结束）
    const aItem = [...document.querySelectorAll<HTMLElement>('.tab-item')].find(item => item.textContent?.includes('a.md'))!;
    aItem.querySelector<HTMLButtonElement>('.tab-close')!.click();
    await vi.waitFor(() => expect(tabTitles()).toEqual(['target.md']));
    await vi.waitFor(() => expect(booted.readTextFile.mock.calls.filter(call => call[0] === '/old/b.md')).toHaveLength(1));

    // 编辑目标页后触发窗口关闭，走退出流程再点取消
    booted.app.editor.editor.commands.insertContent('取消退出前输入');
    const closing = booted.requestClose();
    await vi.waitFor(() => expect(dialog().open).toBe(true));
    el('confirm-btn-cancel').click();
    await closing;
    await flushMicrotasks(50);
    expect(booted.windowDestroy).not.toHaveBeenCalled();

    // 恢复按原计划接回，已手动关闭的 a.md 不会复活
    expect(rafCallbacks.length).toBeGreaterThan(0);
    rafCallbacks.splice(0).forEach(cb => cb(0));
    await vi.waitFor(() => expect(booted.readTextFile.mock.calls.filter(call => call[0] === '/old/b.md').length).toBeGreaterThanOrEqual(2));
    bResolvers.forEach((resolve, index) => {
      if (index < bResolvers.length - 1) resolve(readFile('/old/b.md', '# 旧二'));
    });
    bResolvers[bResolvers.length - 1](readFile('/old/b.md', '# 旧二'));
    await vi.waitFor(() => expect(booted.draftList).toHaveBeenCalled());
    await vi.waitFor(() => expect(tabTitles()).toEqual(['b.md', 'target.md']));
    await vi.waitFor(() => expect(booted.saveSession).toHaveBeenCalled(), { timeout: 1500 });
    const saved = booted.saveSession.mock.calls.at(-1)![0] as { files: string[]; activePath: string | null };
    expect(saved.files).not.toContain('/old/a.md');
    expect(saved.files).toEqual(['/old/b.md', '/notes/target.md']);
    expect(saved.activePath).toBe('/notes/target.md');
  });
});

describe('OCR 必改项回归：H3 浏览器多文件拖放与原生拖放复核', () => {
  const textFile = (name: string, content: string) => {
    const file = new window.File([content], name, { type: 'text/markdown' });
    if (typeof file.text !== 'function') Object.defineProperty(file, 'text', { value: async () => content });
    return file;
  };
  const dropFiles = (files: File[]) => {
    const event = new Event('drop', { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'dataTransfer', { value: { files, types: ['Files'] } });
    window.dispatchEvent(event);
  };

  it('拖入 1,200 公式 one.md + 普通 two.md：点源码后两篇都按顺序打开，最后一篇保持激活', async () => {
    const one = complexMath('拖入复杂');
    await boot({});
    dropFiles([textFile('one.md', one), textFile('two.md', '# 第二篇\n\n正文')]);
    await vi.waitFor(() => expect(dialog().open).toBe(true));
    el('confirm-btn-primary').click();
    await vi.waitFor(() => expect(tabTitles()).toEqual(['欢迎体验.md', 'one.md', 'two.md']));
    expect(activeTitle()).toBe('two.md');
    expect(document.querySelector('.ProseMirror')?.textContent).toContain('第二篇');
    clickTab('one.md');
    expect(el('source-editor').classList.contains('hidden')).toBe(false);
    expect(el<HTMLTextAreaElement>('source-editor').value).toBe(one);
    expect(el('stat-words').textContent).not.toContain('大文件');
  });

  it('先拖 410 KB 重稿再拖短稿：过期重稿等帧回调不会抢回焦点', async () => {
    await boot({ rafQueue: true });
    const heavy = '# 重稿\n\n' + '重'.repeat(410_000);
    dropFiles([textFile('heavy.md', heavy)]);
    await flushMicrotasks(80);
    await vi.waitFor(() => expect(rafCallbacks.length).toBeGreaterThan(0));
    dropFiles([textFile('short.md', '# 短稿\n\n正文')]);
    await vi.waitFor(() => expect(tabTitles()).toEqual(['欢迎体验.md', 'heavy.md', 'short.md']));
    expect(activeTitle()).toBe('short.md');
    rafCallbacks.splice(0).forEach(cb => cb(0));
    await new Promise(resolve => setTimeout(resolve, 0));
    await flushMicrotasks(40);
    expect(activeTitle()).toBe('short.md');
    expect(document.querySelector('.ProseMirror')?.textContent).toContain('短稿');
  });

  it('同一次拖入重稿和短稿：两篇都按顺序打开且短稿保持激活', async () => {
    await boot({ rafQueue: true });
    const heavy = '# 重稿\n\n' + '重'.repeat(410_000);
    dropFiles([textFile('heavy.md', heavy), textFile('short.md', '# 短稿\n\n正文')]);
    await vi.waitFor(() => expect(tabTitles()).toEqual(['欢迎体验.md', 'heavy.md', 'short.md']));
    expect(activeTitle()).toBe('short.md');
    expect(document.querySelector('.ProseMirror')?.textContent).toContain('短稿');
  });

  it('原生拖放等帧结束时复核 canOpen：等待期间不可打开则放弃该文件', async () => {
    const booted = await boot({
      rafQueue: true,
      readImpl: async path => readFile(path, '# 重文档', { diskBytes: 400_000 }),
    });
    let canOpen = true;
    const opening = booted.app.openFileByPath('/heavy.md', () => canOpen);
    await flushMicrotasks();
    expect(rafCallbacks.length).toBeGreaterThan(0);
    canOpen = false;
    rafCallbacks.splice(0).forEach(cb => cb(0));
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(await opening).toBeNull();
    expect(tabTitles()).toEqual(['欢迎体验.md']);
    expect(el('doc-loading-bar').classList.contains('hidden')).toBe(true);
  });
});

describe('OCR 必改项回归：H6 分屏开启时复杂文档源码打开不渲染整篇分屏预览', () => {
  it('分屏已开时选源码不渲染右侧预览，其他标签保持分屏，点分屏或切回富文本恢复且自动保存照常', async () => {
    const complex = complexMath('分屏复杂');
    const booted = await boot({
      contents: { '/complex.md': complex, '/plain.md': '# 普通文档\n\n正文' },
      settings: { autoSave: true },
    });
    el('btn-split').click();
    await flushMicrotasks();
    expect(el('split-pane').classList.contains('hidden')).toBe(false);

    const opening = booted.app.openFileByPath('/complex.md');
    await vi.waitFor(() => expect(dialog().open).toBe(true));
    el('confirm-btn-primary').click();
    expect(await opening).toBeTruthy();
    expect(el('source-editor').classList.contains('hidden')).toBe(false);
    expect(el<HTMLTextAreaElement>('source-editor').value).toBe(complex);
    expect(el('split-pane').classList.contains('hidden')).toBe(true);
    expect(el('split-preview').querySelectorAll('.katex')).toHaveLength(0);
    expect(el('stat-words').textContent).not.toContain('大文件');

    // 自动保存仍照常生效
    const src = el<HTMLTextAreaElement>('source-editor');
    vi.useFakeTimers();
    src.value = `${complex}\n补充改动\n`;
    src.dispatchEvent(new Event('input'));
    await vi.advanceTimersByTimeAsync(2_200);
    const write = booted.writeTextFile.mock.calls.find(call => call[0] === '/complex.md');
    expect(write?.[1]).toBe(`${complex}\n补充改动\n`);
    expect(write?.[3]).toMatchObject({ saveMode: 'auto' });
    vi.useRealTimers();

    // 普通文档保持分屏；切回复杂标签仍不渲染分屏预览
    expect(await booted.app.openFileByPath('/plain.md')).toBeTruthy();
    expect(el('split-pane').classList.contains('hidden')).toBe(false);
    clickTab('complex.md');
    await flushMicrotasks();
    expect(el('split-pane').classList.contains('hidden')).toBe(true);
    expect(el('split-preview').querySelectorAll('.katex')).toHaveLength(0);

    // 主动点击顶栏分屏按钮：清除延迟标记并正常恢复右侧预览
    el('btn-split').click();
    expect(el('split-pane').classList.contains('hidden')).toBe(false);
    expect(el('split-preview').querySelectorAll('.katex').length).toBeGreaterThan(0);
    expect(el<HTMLTextAreaElement>('split-source').classList.contains('hidden')).toBe(true);

    // 主动切回富文本：不再弹窗，分屏照常保留（右侧源码栏）
    const showModal = vi.spyOn(dialog(), 'showModal');
    el('btn-source').click();
    await vi.waitFor(() => expect(el('source-editor').classList.contains('hidden')).toBe(true));
    expect(showModal).not.toHaveBeenCalled();
    expect(el('split-pane').classList.contains('hidden')).toBe(false);
    expect(document.querySelector('.ProseMirror')?.textContent).toContain('补充改动');
  }, 15_000);
});

describe('OCR 必改项回归：H7 后台恢复单文件超时不丢后续健康历史', () => {
  it.each([true, false])('慢盘历史保留到下次启动并完整重放（启动参数含慢盘 %s）', async withArgs => {
    vi.useFakeTimers();
    const files = withArgs ? ['/slow.md', '/valid.md'] : ['/slow.md', '/valid.md', '/target.md'];
    const booted = await boot({
      waitForApp: false,
      startupFiles: withArgs ? ['/target.md', '/slow.md'] : [],
      settings: { restoreSession: true, lastSession: { workspaceDir: null, files, activePath: '/valid.md' } },
      readImpl: async path => path === '/slow.md' ? new Promise<ReadFileResp>(() => {}) : readFile(path, path),
    });
    await flushMicrotasks(100);
    await vi.advanceTimersByTimeAsync(SESSION_RESTORE_TIMEOUT_MS + 150);
    await booted.appReady;
    expect(tabTitles()).toEqual(['valid.md', 'target.md']);
    expect(booted.readTextFile.mock.calls.filter(([path]) => path === '/slow.md')).toHaveLength(1);
    if (!withArgs) booted.emitOpenFiles(['/new.md']);
    await vi.advanceTimersByTimeAsync(500);
    const saved = booted.saveSession.mock.calls.at(-1)![0];
    const expected = ['/slow.md', '/valid.md', '/target.md'];
    if (!withArgs) expected.push('/new.md');
    expect(saved.files).toEqual(expected);
    expect(saved.activePath).toBe(withArgs ? '/target.md' : '/new.md');
    resetBoot();
    await boot({ settings: { restoreSession: true, lastSession: saved }, readImpl: async path => readFile(path, path) });
    expect(tabTitles()).toEqual(expected.map(path => path.slice(1)));
    expect(activeTitle()).toBe(saved.activePath?.slice(1));
  });

  it('slow.md 超时后继续恢复 valid.md，会话保存保留历史路径且顺序完整', async () => {
    const never = new Promise<ReadFileResp>(() => {});
    const booted = await boot({
      rafQueue: true,
      startupFiles: ['/notes/target.md'],
      settings: { restoreSession: true, lastSession: { workspaceDir: null, files: ['/slow.md', '/valid.md'], activePath: '/valid.md' } },
      readImpl: async path => {
        if (path === '/slow.md') return never;
        return readFile(path, path === '/valid.md' ? '# 健康历史\n\n完整' : '# 目标正文');
      },
    });
    expect(activeTitle()).toBe('target.md');
    vi.useFakeTimers();
    rafCallbacks.splice(0).forEach(cb => cb(0));
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(0);
    expect(booted.readTextFile.mock.calls.some(call => call[0] === '/slow.md')).toBe(true);

    // 单文件超时后继续尝试后面的健康文件
    await vi.advanceTimersByTimeAsync(SESSION_RESTORE_TIMEOUT_MS);
    expect(booted.readTextFile.mock.calls.some(call => call[0] === '/valid.md')).toBe(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(tabTitles()).toEqual(['valid.md', 'target.md']);
    expect(activeTitle()).toBe('target.md');
    expect(document.querySelector('.ProseMirror')?.textContent).toContain('目标正文');

    // 会话保存不因一次慢盘超时丢掉历史路径（下次启动可完整重放）
    await vi.advanceTimersByTimeAsync(400);
    await vi.advanceTimersByTimeAsync(0);
    expect(booted.saveSession).toHaveBeenCalled();
    const saved = booted.saveSession.mock.calls.at(-1)![0] as { files: string[]; activePath: string | null };
    expect(saved.files).toEqual(['/slow.md', '/valid.md', '/notes/target.md']);
    expect(saved.activePath).toBe('/notes/target.md');
  });

  it('后台恢复未尝试的健康文件同样保留在会话清单里', async () => {
    const booted = await boot({
      rafQueue: true,
      startupFiles: ['/notes/target.md'],
      settings: { restoreSession: true, lastSession: { workspaceDir: null, files: ['/gone.md', '/slow.md', '/valid.md'], activePath: '/valid.md' } },
      readImpl: async path => {
        if (path === '/gone.md') throw new Error('[MISSING] 原文件已不存在');
        if (path === '/slow.md') return new Promise<ReadFileResp>(() => {});
        return readFile(path, path === '/valid.md' ? '# 健康历史' : '# 目标正文');
      },
    });
    vi.useFakeTimers();
    rafCallbacks.splice(0).forEach(cb => cb(0));
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(SESSION_RESTORE_TIMEOUT_MS);
    await vi.advanceTimersByTimeAsync(0);
    expect(tabTitles()).toEqual(['valid.md', 'target.md']);
    await vi.advanceTimersByTimeAsync(400);
    await vi.advanceTimersByTimeAsync(0);
    expect(booted.saveSession).toHaveBeenCalled();
    const saved = booted.saveSession.mock.calls.at(-1)![0] as { files: string[] };
    // 明确不存在的 gone.md 被剔除；超时的 slow.md 与恢复成功的 valid.md、目标页一起保留
    expect(saved.files).toEqual(['/slow.md', '/valid.md', '/notes/target.md']);
  });

  it('下次启动带着保留的完整会话能重放全部历史与目标页', async () => {
    const booted = await boot({
      rafQueue: true,
      startupFiles: ['/notes/target.md'],
      settings: {
        restoreSession: true,
        lastSession: { workspaceDir: null, files: ['/slow.md', '/valid.md', '/notes/target.md'], activePath: '/notes/target.md' },
      },
      contents: { '/slow.md': '# 慢盘恢复\n\n完整', '/valid.md': '# 健康历史\n\n完整', '/notes/target.md': '# 目标正文' },
    });
    rafCallbacks.splice(0).forEach(cb => cb(0));
    await vi.waitFor(() => expect(tabTitles()).toEqual(['slow.md', 'valid.md', 'target.md']));
    expect(activeTitle()).toBe('target.md');
    expect(booted.readTextFile.mock.calls.map(call => call[0])).toEqual(
      expect.arrayContaining(['/slow.md', '/valid.md', '/notes/target.md']),
    );
  });
});

describe('OCR 收起项回归：M1/M3 欢迎页替换与后台恢复后备启动', () => {
  it('M1 外部启动目标全部失败时，后台历史恢复成功后撤掉未操作的欢迎页并激活旧活动稿', async () => {
    const booted = await boot({
      rafQueue: true,
      startupFiles: ['/missing.md'],
      settings: { restoreSession: true, lastSession: { workspaceDir: null, files: ['/old/a.md', '/old/b.md'], activePath: '/old/b.md' } },
      readImpl: async path => {
        if (path === '/missing.md') throw new Error('[MISSING] 原文件已不存在');
        return readFile(path, path === '/old/b.md' ? '# 旧活动稿\n\n正文' : '# 旧一');
      },
    });
    expect(activeTitle()).toBe('欢迎体验.md');
    rafCallbacks.splice(0).forEach(cb => cb(0));
    await vi.waitFor(() => expect(tabTitles()).toEqual(['a.md', 'b.md']));
    expect(activeTitle()).toBe('b.md');
    expect(document.querySelector('.ProseMirror')?.textContent).toContain('旧活动稿');
    await vi.waitFor(() => expect(booted.draftList).toHaveBeenCalled());
  });

  it('M1 用户已经编辑过的欢迎页不会被自动撤掉或切走', async () => {
    const booted = await boot({
      rafQueue: true,
      startupFiles: ['/missing.md'],
      settings: { restoreSession: true, lastSession: { workspaceDir: null, files: ['/old/b.md'], activePath: '/old/b.md' } },
      readImpl: async path => {
        if (path === '/missing.md') throw new Error('[MISSING] 原文件已不存在');
        return readFile(path, '# 旧活动稿\n\n正文');
      },
    });
    expect(activeTitle()).toBe('欢迎体验.md');
    booted.app.editor.editor.commands.insertContent('用户输入');
    rafCallbacks.splice(0).forEach(cb => cb(0));
    await vi.waitFor(() => expect(booted.draftList).toHaveBeenCalled());
    await settle(20);
    expect(activeTitle()).toBe('欢迎体验.md');
    expect(tabTitles()).toEqual(['b.md', '欢迎体验.md']);
    expect(document.querySelector('.ProseMirror')?.textContent).toContain('用户输入');
  });

  it('M3 窗口在后台 rAF 暂停时，120ms 后备定时器仍能启动后台恢复', async () => {
    let releaseDir!: (value: ListDirResp) => void;
    const oldDir = new Promise<ListDirResp>(resolve => { releaseDir = resolve; });
    const booted = await boot({
      rafQueue: true,
      startupFiles: ['/notes/target.md'],
      settings: { restoreSession: true, lastSession: { workspaceDir: '/old', files: [], activePath: null } },
      contents: { '/notes/target.md': '# 目标正文' },
      listDir: async dir => dir === '/old' ? oldDir : { path: dir, dirs: [], files: [] },
    });
    // 不执行任何 rAF 回调，仅靠后备定时器推进
    await settle(180);
    expect(rafCallbacks.length).toBeGreaterThan(0);
    await vi.waitFor(() => expect(booted.listDir).toHaveBeenCalledWith('/old'));
    releaseDir({ path: '/old', dirs: [], files: [] });
  });

  it('M3 重文档挂载前先亮加载条并等 rAF + 宏任务两拍，确保先画出一帧', async () => {
    const booted = await boot({
      rafQueue: true,
      contents: { '/heavy.md': '# 重文档\n\n正文' },
      readImpl: async path => readFile(path, '# 重文档\n\n正文', { diskBytes: 400_000 }),
    });
    const opening = booted.app.openFileByPath('/heavy.md');
    await flushMicrotasks();
    expect(el('doc-loading-bar').classList.contains('hidden')).toBe(false);
    expect(document.querySelector('.ProseMirror')?.textContent ?? '').not.toContain('重文档');
    expect(rafCallbacks.length).toBeGreaterThan(0);
    rafCallbacks.splice(0).forEach(cb => cb(0));
    await flushMicrotasks();
    // rAF 后还要等一个宏任务：这一帧先画出加载条，再执行同步解析挂载
    expect(el('doc-loading-bar').classList.contains('hidden')).toBe(false);
    expect(document.querySelector('.ProseMirror')?.textContent ?? '').not.toContain('重文档');
    expect(await opening).toBeTruthy();
    expect(el('doc-loading-bar').classList.contains('hidden')).toBe(true);
    expect(document.querySelector('.ProseMirror')?.textContent).toContain('重文档');
  });
});

describe('Windows 双击热打开：取件合并、队列恢复与关窗握手', () => {
  const winOpts = { desktop: true, tauri: true, windows: true };

  it('事件只作取件提醒：taking/takeAgain 合并并发提醒，不追加事件 payload 也不重复入队', async () => {
    const booted = await boot({
      ...winOpts,
      contents: { '/win/a.md': '# A\n\n正文', '/win/b.md': '# B\n\n正文' },
    });
    booted.windowsTake.mockClear();
    let resolveFirst!: (paths: string[]) => void;
    let resolveSecond!: (paths: string[]) => void;
    booted.windowsTake
      .mockImplementationOnce(() => new Promise<string[]>(resolve => { resolveFirst = resolve; }))
      .mockImplementationOnce(() => new Promise<string[]>(resolve => { resolveSecond = resolve; }))
      .mockResolvedValue([]);
    booted.emitOpenFiles(['/ignored/payload.md']);
    await flushMicrotasks();
    booted.emitOpenFiles(['/ignored/payload-2.md']);
    await flushMicrotasks();
    // 第一次取件尚未返回，后续提醒只记 takeAgain，不并发再调命令
    expect(booted.windowsTake).toHaveBeenCalledTimes(1);
    resolveFirst(['/win/a.md']);
    await vi.waitFor(() => expect(booted.windowsTake).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(tabTitles()).toEqual(['欢迎体验.md', 'a.md']));
    // 取件途中再次到达提醒，同样合并到下一轮补取
    booted.emitOpenFiles(['/ignored/payload-3.md']);
    resolveSecond(['/win/a.md', '/win/b.md']);
    await vi.waitFor(() => expect(tabTitles()).toEqual(['欢迎体验.md', 'a.md', 'b.md']));
    expect(activeTitle()).toBe('b.md');
    expect(booted.readTextFile.mock.calls.filter(call => call[0] === '/win/a.md')).toHaveLength(1);
    expect(tabTitles().filter(title => title === 'a.md')).toHaveLength(1);
    expect(booted.readTextFile.mock.calls.some(call => String(call[0]).includes('ignored'))).toBe(false);
  });

  it('启动取件完成与窗口重新获得焦点都会主动补取 Windows 待打开文件', async () => {
    let pending = ['/win/start-extra.md'];
    const booted = await boot({
      ...winOpts,
      startupFiles: ['/win/a.md'],
      readImpl: async path => readFile(path, `# ${path}`),
      takeOpenFiles: async () => { const out = pending; pending = []; return out; },
    });
    await vi.waitFor(() => expect(tabTitles()).toEqual(['a.md', 'start-extra.md']));
    expect(activeTitle()).toBe('start-extra.md');
    expect(booted.windowsTake).toHaveBeenCalledTimes(1);
    pending = ['/win/focus.md'];
    window.dispatchEvent(new Event('focus'));
    await vi.waitFor(() => expect(tabTitles()).toEqual(['a.md', 'start-extra.md', 'focus.md']));
    expect(activeTitle()).toBe('focus.md');
    expect(booted.windowsTake).toHaveBeenCalledTimes(2);
  });

  it('弹窗打开时保留队首暂停打开，关闭弹窗后自动接力', async () => {
    let pending: string[] = [];
    const booted = await boot({
      ...winOpts,
      contents: { '/win/after-dialog.md': '# 弹窗后\n\n正文' },
      takeOpenFiles: async () => { const out = pending; pending = []; return out; },
    });
    booted.windowsTake.mockClear();
    await booted.app.openSettingsDialog('writing');
    expect(el<HTMLDialogElement>('settings-dialog').open).toBe(true);
    pending = ['/win/after-dialog.md'];
    booted.emitOpenFiles(['/reminder']);
    await flushMicrotasks();
    expect(booted.windowsTake).toHaveBeenCalledTimes(1);
    expect(booted.readTextFile.mock.calls.some(call => call[0] === '/win/after-dialog.md')).toBe(false);
    expect(tabTitles()).toEqual(['欢迎体验.md']);
    el<HTMLDialogElement>('settings-dialog').close();
    await vi.waitFor(() => expect(tabTitles()).toEqual(['欢迎体验.md', 'after-dialog.md']));
    expect(activeTitle()).toBe('after-dialog.md');
    expect(document.querySelector('.ProseMirror')?.textContent).toContain('弹窗后');
    expect(booted.readTextFile.mock.calls.filter(call => call[0] === '/win/after-dialog.md')).toHaveLength(1);
  });

  it('输入法组字期间暂缓并保留队首，组字结束后自动打开', async () => {
    let pending: string[] = [];
    const booted = await boot({
      ...winOpts,
      contents: { '/win/after-compose.md': '# 组字后\n\n正文' },
      takeOpenFiles: async () => { const out = pending; pending = []; return out; },
    });
    booted.windowsTake.mockClear();
    const source = el<HTMLTextAreaElement>('source-editor');
    source.dispatchEvent(new Event('compositionstart'));
    pending = ['/win/after-compose.md'];
    booted.emitOpenFiles(['/reminder']);
    await flushMicrotasks();
    expect(booted.windowsTake).toHaveBeenCalledTimes(1);
    expect(booted.readTextFile.mock.calls.some(call => call[0] === '/win/after-compose.md')).toBe(false);
    expect(tabTitles()).toEqual(['欢迎体验.md']);
    source.dispatchEvent(new Event('compositionend'));
    await vi.waitFor(() => expect(tabTitles()).toEqual(['欢迎体验.md', 'after-compose.md']));
    expect(activeTitle()).toBe('after-compose.md');
    expect(document.querySelector('.ProseMirror')?.textContent).toContain('组字后');
  });

  it('原生文件选择器打开期间暂缓并保留队首，关闭后自动接力打开', async () => {
    let pending: string[] = [];
    const booted = await boot({
      ...winOpts,
      contents: { '/win/after-picker.md': '# 选择器后\n\n正文' },
      takeOpenFiles: async () => { const out = pending; pending = []; return out; },
    });
    booted.windowsTake.mockClear();
    let resolvePick!: (value: string | null) => void;
    vi.spyOn(booted.bridge, 'pickOpenFile').mockImplementation(() => new Promise<string | null>(resolve => { resolvePick = resolve; }));
    el('btn-open-file').click();
    await flushMicrotasks();
    pending = ['/win/after-picker.md'];
    booted.emitOpenFiles(['/reminder']);
    await flushMicrotasks();
    expect(booted.windowsTake).toHaveBeenCalledTimes(1);
    expect(booted.readTextFile.mock.calls.some(call => call[0] === '/win/after-picker.md')).toBe(false);
    expect(tabTitles()).toEqual(['欢迎体验.md']);
    resolvePick(null);
    await vi.waitFor(() => expect(tabTitles()).toEqual(['欢迎体验.md', 'after-picker.md']));
    expect(activeTitle()).toBe('after-picker.md');
    expect(document.querySelector('.ProseMirror')?.textContent).toContain('选择器后');
  });

  it('外部队列仍在排空时 prepareExit 提示稍后再关并继续处理，不执行关窗握手', async () => {
    let releaseRead!: (value: ReadFileResp) => void;
    let pending: string[] = [];
    const booted = await boot({
      ...winOpts,
      readImpl: async path => path === '/win/slow.md'
        ? new Promise<ReadFileResp>(resolve => { releaseRead = resolve; })
        : readFile(path, '# 快\n\n正文'),
      takeOpenFiles: async () => { const out = pending; pending = []; return out; },
    });
    booted.windowsTake.mockClear();
    booted.windowsClosing.mockClear();
    pending = ['/win/slow.md'];
    booted.emitOpenFiles(['/reminder']);
    await vi.waitFor(() => expect(booted.readTextFile.mock.calls.some(call => call[0] === '/win/slow.md')).toBe(true));
    await booted.requestClose();
    expect(el('toast').textContent).toBe('正在打开文件，请稍后再关闭');
    expect(booted.windowDestroy).not.toHaveBeenCalled();
    expect(booted.windowsClosing).not.toHaveBeenCalled();
    releaseRead(readFile('/win/slow.md', '# 慢\n\n正文'));
    await vi.waitFor(() => expect(tabTitles()).toEqual(['欢迎体验.md', 'slow.md']));
    expect(activeTitle()).toBe('slow.md');
    expect(document.querySelector('.ProseMirror')?.textContent).toContain('慢');
  });

  it('prepareExit 调 windowsSetClosing(true) 返回 false 时中止关窗、恢复状态并主动取件', async () => {
    let pending: string[] = [];
    const booted = await boot({
      ...winOpts,
      startupFiles: ['/win/a.md'],
      contents: { '/win/a.md': '# A', '/win/b.md': '# B\n\n正文' },
      takeOpenFiles: async () => { const out = pending; pending = []; return out; },
    });
    booted.windowsTake.mockClear();
    booted.windowsClosing.mockClear();
    booted.windowsClosing.mockImplementation(async closing => closing ? false : true);
    pending = ['/win/b.md'];
    await booted.requestClose();
    await vi.waitFor(() => expect(tabTitles()).toEqual(['a.md', 'b.md']));
    expect(activeTitle()).toBe('b.md');
    expect(booted.windowDestroy).not.toHaveBeenCalled();
    expect(booted.windowsClosing.mock.calls).toEqual([[true], [false]]);
    expect(booted.windowsTake).toHaveBeenCalledTimes(1);
    expect(el('toast').textContent).toBe('正在打开文件，请稍后再关闭');
    expect(el('shell').inert).toBe(false);
  });

  it('取消关窗后调用 windowsSetClosing(false) 恢复并取件', async () => {
    let pending: string[] = [];
    const booted = await boot({
      ...winOpts,
      startupFiles: ['/win/a.md'],
      contents: { '/win/a.md': '# A', '/win/c.md': '# C\n\n正文' },
      takeOpenFiles: async () => { const out = pending; pending = []; return out; },
    });
    booted.windowsTake.mockClear();
    booted.windowsClosing.mockClear();
    booted.app.editor.editor.commands.insertContent('未保存修改');
    expect(document.querySelector('.tab-dirty')).not.toBeNull();
    pending = ['/win/c.md'];
    const closing = booted.requestClose();
    await vi.waitFor(() => expect(dialog().open).toBe(true));
    expect(booted.windowsClosing.mock.calls).toEqual([[true]]);
    el('confirm-btn-cancel').click();
    await closing;
    await vi.waitFor(() => expect(tabTitles()).toEqual(['a.md', 'c.md']));
    expect(activeTitle()).toBe('c.md');
    expect(booted.windowDestroy).not.toHaveBeenCalled();
    expect(booted.windowsClosing.mock.calls).toEqual([[true], [false]]);
    expect(booted.windowsTake).toHaveBeenCalledTimes(1);
    expect(el('shell').inert).toBe(false);
  });

  it('关闭最后一页时遇外部待开文件：取消自动退出、优先打开新文件且不误建空白', async () => {
    let pending: string[] = [];
    const booted = await boot({
      ...winOpts,
      settings: { closeLastTabExits: true },
      startupFiles: ['/win/a.md'],
      contents: { '/win/a.md': '# A', '/win/b.md': '# B\n\n正文' },
      takeOpenFiles: async () => { const out = pending; pending = []; return out; },
    });
    booted.windowsTake.mockClear();
    booted.windowsClosing.mockClear();
    pending = ['/win/b.md'];
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'w', ctrlKey: true }));
    await vi.waitFor(() => expect(tabTitles()).toEqual(['b.md']));
    expect(activeTitle()).toBe('b.md');
    expect(document.querySelector('.ProseMirror')?.textContent).toContain('正文');
    expect(tabTitles()).not.toContain('未命名.md');
    expect(booted.windowDestroy).not.toHaveBeenCalled();
    expect(booted.windowsClosing).not.toHaveBeenCalled();
  });

  it('Windows 外部打开折叠扩展前缀判等：复用已打开标签并保留未保存正文', async () => {
    let pending: string[] = [];
    const booted = await boot({
      ...winOpts,
      startupFiles: ['C:\\notes\\a.md'],
      readImpl: async path => {
        if (path !== 'C:\\notes\\a.md') throw new Error(`不应重新读取 ${path}`);
        return { ...readFile(path, '# 原正文\n\n第一段'), name: 'a.md' };
      },
      takeOpenFiles: async () => { const out = pending; pending = []; return out; },
    });
    await vi.waitFor(() => expect(tabTitles()).toEqual(['a.md']));
    booted.readTextFile.mockClear();
    booted.windowsTake.mockClear();
    booted.app.editor.editor.commands.insertContent('未保存的修改');
    expect(document.querySelector('.tab-dirty')).not.toBeNull();
    pending = ['\\\\?\\C:\\notes\\a.md'];
    booted.emitOpenFiles(['/reminder']);
    await vi.waitFor(() => expect(booted.windowsTake).toHaveBeenCalledTimes(1));
    await flushMicrotasks(50);
    expect(tabTitles()).toEqual(['a.md']);
    expect(activeTitle()).toBe('a.md');
    expect(booted.readTextFile).not.toHaveBeenCalled();
    expect(document.querySelector('.ProseMirror')?.textContent).toContain('未保存的修改');
    expect(document.querySelector('.ProseMirror')?.textContent).toContain('原正文');
    expect(document.querySelector('.tab-dirty')).not.toBeNull();
  });

  it('Windows 路径判等只折叠合法扩展前缀，卷 GUID 与特殊语义路径不折叠，原 normPath 语义不变', () => {
    expect(isSameWindowsExternalPath('\\\\?\\C:\\notes\\a.md', 'C:\\notes\\a.md')).toBe(true);
    expect(isSameWindowsExternalPath('\\\\?\\c:\\notes\\a.md', 'c:/notes/a.md')).toBe(true);
    expect(isSameWindowsExternalPath('\\\\?\\UNC\\server\\share\\dir\\a.md', '\\\\server\\share\\dir\\a.md')).toBe(true);
    expect(isSameWindowsExternalPath('\\\\?\\Volume{12345678-1234-1234-1234-1234567890ab}\\a.md', 'C:\\a.md')).toBe(false);
    expect(isSameWindowsExternalPath('\\\\?\\C:\\a.md.', 'C:\\a.md')).toBe(false);
    expect(isSameWindowsExternalPath('\\\\?\\C:\\CON', 'C:\\CON')).toBe(false);
    expect(isSameWindowsExternalPath('\\\\?\\C:\\a.md:stream', 'C:\\a.md')).toBe(false);
    expect(isSameWindowsExternalPath('\\\\?\\C:\\a\\..\\b.md', 'C:\\a\\..\\b.md')).toBe(false);
    expect(isSamePath('\\\\?\\C:\\notes\\a.md', 'C:\\notes\\a.md')).toBe(false);
  });

  it('外部打开超过 10 MB 的文件显式提示并继续下一份，不传 smallOnly', async () => {
    let pending: string[] = [];
    const booted = await boot({
      ...winOpts,
      readImpl: async path => path === '/win/huge.md'
        ? readFile(path, '很小的占位', { diskBytes: 10_000_001 })
        : readFile(path, '# 正常\n\n正文'),
      takeOpenFiles: async () => { const out = pending; pending = []; return out; },
    });
    booted.windowsTake.mockClear();
    booted.readTextFile.mockClear();
    pending = ['/win/huge.md', '/win/ok.md'];
    booted.emitOpenFiles(['/reminder']);
    await vi.waitFor(() => expect(tabTitles()).toEqual(['欢迎体验.md', 'ok.md']));
    expect(activeTitle()).toBe('ok.md');
    const hugeCall = booted.readTextFile.mock.calls.find(call => call[0] === '/win/huge.md');
    expect(hugeCall).toEqual(['/win/huge.md']);
    expect(el('toast').textContent).toBe('打开失败：文件超过 10 MB，请先拆分再打开');
    expect(document.querySelector('.ProseMirror')?.textContent).toContain('正常');
  });
});

describe('OCR 必改项回归：H3/H4/H5/M2 外部打开、退出收尾、路径判等与取件重试', () => {
  const winOpts = { desktop: true, tauri: true, windows: true };

  it('H3 选择器打开期间到达的 external.md 不因随后选择 picked.md 被取消，三篇都在且 external 只出现一份', async () => {
    let pending: string[] = [];
    const booted = await boot({
      ...winOpts,
      startupFiles: ['/notes/old.md'],
      contents: {
        '/notes/old.md': '# 旧文档\n\n旧正文',
        '/notes/picked.md': '# 选中\n\n选中文档',
        '/notes/external.md': '# 外部\n\n外部正文',
      },
      takeOpenFiles: async () => { const out = pending; pending = []; return out; },
    });
    expect(tabTitles()).toEqual(['old.md']);
    booted.windowsTake.mockClear();
    let resolvePick!: (value: string | null) => void;
    vi.spyOn(booted.bridge, 'pickOpenFile').mockImplementation(() => new Promise<string | null>(resolve => { resolvePick = resolve; }));
    el('btn-open-file').click();
    await flushMicrotasks();
    pending = ['/notes/external.md'];
    booted.emitOpenFiles(['/reminder']);
    await flushMicrotasks();
    expect(booted.windowsTake).toHaveBeenCalledTimes(1);
    expect(booted.readTextFile.mock.calls.some(call => call[0] === '/notes/external.md')).toBe(false);

    resolvePick('/notes/picked.md');
    await vi.waitFor(() => expect(tabTitles()).toEqual(['old.md', 'picked.md', 'external.md']));
    expect(tabTitles().filter(title => title === 'external.md')).toHaveLength(1);
    expect(activeTitle()).toBe('external.md');
    expect(booted.readTextFile.mock.calls.filter(call => call[0] === '/notes/external.md')).toHaveLength(1);
    expect(document.querySelector('.ProseMirror')?.textContent).toContain('外部正文');
  });

  it.each([String.raw`C:\notes\a.md`, String.raw`\\?\C:\notes\a.md`])('R2-1 选择器重开 %s 等帧时新建页，保留原稿和草稿', async picked => {
    const original = String.raw`\\?\C:\notes\a.md`;
    const booted = await boot({
      ...winOpts, rafQueue: true, settings: { autoSave: false }, startupFiles: [String.raw`C:\notes\b.md`],
      readImpl: async path => readFile(path, path.endsWith('a.md') ? 'a'.repeat(410_000) : '短稿', { name: path.split('\\').pop()! }),
    });
    const opening = booted.app.openFileByPath(original);
    await flushMicrotasks();
    rafCallbacks.splice(0).forEach(cb => cb(0));
    expect(await opening).toBeTruthy();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    booted.app.editor.editor.commands.insertContent('未保存的新输入');
    const edited = booted.app.getMarkdown();
    expect(edited).toContain('未保存的新输入');
    clickTab('b.md');
    vi.spyOn(booted.bridge, 'pickOpenFile').mockResolvedValue(picked);
    el('btn-open-file').click();
    await flushMicrotasks(60);
    expect(activeTitle()).toBe('b.md');
    expect(el('doc-loading-bar').classList.contains('hidden')).toBe(false);
    el('btn-new-tab').click();
    rafCallbacks.splice(0).forEach(cb => cb(16));
    await vi.advanceTimersByTimeAsync(1_850);
    expect(activeTitle()).toBe('未命名.md');
    expect(tabTitles()).toEqual(['b.md', 'a.md', '未命名.md']);
    expect(document.querySelector('.tab-dirty')?.closest('.tab-item')?.querySelector('.tab-title')?.textContent).toBe('a.md');
    expect(booted.readTextFile.mock.calls.filter(([path]) => path.endsWith('a.md'))).toHaveLength(1);
    expect(booted.draftSave.mock.calls.find(call => call[1] === original)?.[2]).toBe(edited);
    expect(booted.writeTextFile).not.toHaveBeenCalled();
    clickTab('a.md');
    rafCallbacks.splice(0).forEach(cb => cb(32));
    await vi.advanceTimersByTimeAsync(0);
    expect(activeTitle()).toBe('a.md');
    expect(booted.app.getMarkdown()).toBe(edited);
  });

  it.each([1, 2])('R2-2 从 %i 页启动，外部重稿等帧时关闭活动页，仍有可编辑的活动页', async count => {
    const external = '/notes/external.md';
    const booted = await boot({
      ...winOpts, rafQueue: true, settings: { closeLastTabExits: true },
      startupFiles: ['/notes/old1.md', '/notes/old2.md'].slice(0, count),
      contents: { [external]: 'x'.repeat(410_000), '/notes/old1.md': '旧稿一', '/notes/old2.md': '旧稿二' },
    });
    expect(activeTitle()).toBe(`old${count}.md`);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    booted.windowsTake.mockResolvedValueOnce([external]);
    booted.emitOpenFiles(['/reminder']);
    await flushMicrotasks(60);
    expect(el('doc-loading-bar').classList.contains('hidden')).toBe(false);
    expect(activeTitle()).toBe(`old${count}.md`);
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'w', ctrlKey: true }));
    await flushMicrotasks(80);
    rafCallbacks.splice(0).forEach(cb => cb(16));
    await vi.advanceTimersByTimeAsync(500);
    expect(tabTitles()).toEqual(count === 1 ? ['external.md'] : ['old1.md', 'external.md']);
    expect(activeTitle()).toBe(count === 1 ? 'external.md' : 'old1.md');
    expect(el('doc-loading-bar').classList.contains('hidden')).toBe(true);
    expect(booted.app.editor.editor.isEditable).toBe(true);
    expect(booted.app.getMarkdown()).toContain(count === 1 ? 'xxxxx' : '旧稿一');
    booted.app.editor.editor.commands.insertContent('继续输入');
    expect(document.querySelector('.ProseMirror')?.textContent).toContain('继续输入');
    expect(booted.windowDestroy).not.toHaveBeenCalled();
    expect(booted.readTextFile.mock.calls.filter(([path]) => path === external)).toHaveLength(1);
  });

  it('R2-2 外部重稿等帧时主动新建页，外部稿留在后台且不抢走新输入', async () => {
    const external = '/notes/external.md';
    const booted = await boot({
      ...winOpts, rafQueue: true, startupFiles: ['/notes/old.md'], contents: { [external]: 'x'.repeat(410_000) },
    });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    booted.windowsTake.mockResolvedValueOnce([external]);
    booted.emitOpenFiles(['/reminder']);
    await flushMicrotasks(60);
    expect(el('doc-loading-bar').classList.contains('hidden')).toBe(false);
    el('btn-new-tab').click();
    booted.app.editor.editor.commands.insertContent('新页内容');
    rafCallbacks.splice(0).forEach(cb => cb(16));
    await vi.advanceTimersByTimeAsync(500);
    expect(tabTitles()).toEqual(['old.md', 'external.md', '未命名.md']);
    expect(activeTitle()).toBe('未命名.md');
    expect(booted.app.getMarkdown()).toContain('新页内容');
  });

  it('H3 外部读盘期间关闭活动页切到邻页，external.md 读完后仍正常打开并激活', async () => {
    let pending: string[] = [];
    let releaseExternal!: (value: ReadFileResp) => void;
    const booted = await boot({
      ...winOpts,
      startupFiles: ['/notes/a.md', '/notes/b.md'],
      readImpl: async path => {
        if (path === '/notes/external.md') return new Promise<ReadFileResp>(resolve => { releaseExternal = resolve; });
        return readFile(path, path === '/notes/a.md' ? '# A\n\n正文' : '# B\n\n正文');
      },
      takeOpenFiles: async () => { const out = pending; pending = []; return out; },
    });
    expect(tabTitles()).toEqual(['a.md', 'b.md']);
    expect(activeTitle()).toBe('b.md');
    booted.windowsTake.mockClear();
    pending = ['/notes/external.md'];
    booted.emitOpenFiles(['/reminder']);
    await vi.waitFor(() => expect(booted.readTextFile.mock.calls.some(call => call[0] === '/notes/external.md')).toBe(true));

    document.querySelector<HTMLButtonElement>('.tab-item.active .tab-close')!.click();
    await vi.waitFor(() => expect(tabTitles()).toEqual(['a.md']));
    expect(activeTitle()).toBe('a.md');

    releaseExternal(readFile('/notes/external.md', '# 外部\n\n读盘完成'));
    await vi.waitFor(() => expect(tabTitles()).toEqual(['a.md', 'external.md']));
    expect(activeTitle()).toBe('external.md');
    expect(document.querySelector('.ProseMirror')?.textContent).toContain('读盘完成');
  });

  it('H3 开启关闭最后标签退出时，外部读取中关闭唯一标签，读完后打开 external 且不退出不补空白', async () => {
    let pending: string[] = [];
    let releaseExternal!: (value: ReadFileResp) => void;
    const booted = await boot({
      ...winOpts,
      settings: { closeLastTabExits: true },
      startupFiles: ['/notes/a.md'],
      readImpl: async path => {
        if (path === '/notes/external.md') return new Promise<ReadFileResp>(resolve => { releaseExternal = resolve; });
        return readFile(path, '# A\n\n正文');
      },
      takeOpenFiles: async () => { const out = pending; pending = []; return out; },
    });
    booted.windowsTake.mockClear();
    booted.windowsClosing.mockClear();
    pending = ['/notes/external.md'];
    booted.emitOpenFiles(['/reminder']);
    await vi.waitFor(() => expect(booted.readTextFile.mock.calls.some(call => call[0] === '/notes/external.md')).toBe(true));

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'w', ctrlKey: true }));
    await vi.waitFor(() => expect(tabTitles()).toEqual([]));
    expect(document.querySelectorAll('.tab-item')).toHaveLength(0);
    expect(booted.windowDestroy).not.toHaveBeenCalled();

    releaseExternal(readFile('/notes/external.md', '# 外部\n\n读完打开'));
    await vi.waitFor(() => expect(tabTitles()).toEqual(['external.md']));
    expect(activeTitle()).toBe('external.md');
    expect(document.querySelector('.ProseMirror')?.textContent).toContain('读完打开');
    expect(tabTitles()).not.toContain('未命名.md');
    expect(booted.windowDestroy).not.toHaveBeenCalled();
  });

  it('H4 最后一页退出被 windows_set_closing 拒绝后，等二次取件文件读盘完成，不提前补空白页', async () => {
    let takeCalls = 0;
    let releaseExternal!: (value: ReadFileResp) => void;
    const booted = await boot({
      ...winOpts,
      settings: { closeLastTabExits: true },
      startupFiles: ['/win/a.md'],
      readImpl: async path => {
        if (path === '/win/external.md') return new Promise<ReadFileResp>(resolve => { releaseExternal = resolve; });
        return readFile(path, '# A\n\n正文');
      },
      takeOpenFiles: async () => {
        takeCalls++;
        if (takeCalls === 1) return []; // 启动后补取
        if (takeCalls === 2) return []; // 关最后一页前第一次取件为空
        if (takeCalls === 3) return ['/win/external.md']; // 退出被拒恢复接收后的补取
        return [];
      },
    });
    booted.windowsClosing.mockClear();
    booted.windowsClosing.mockImplementation(async closing => closing ? false : true);
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'w', ctrlKey: true }));
    await vi.waitFor(() => expect(booted.readTextFile.mock.calls.some(call => call[0] === '/win/external.md')).toBe(true));
    expect(booted.windowsClosing.mock.calls).toEqual([[true], [false]]);
    expect(tabTitles()).toEqual([]);
    expect(tabTitles()).not.toContain('未命名.md');
    expect(booted.windowDestroy).not.toHaveBeenCalled();

    releaseExternal(readFile('/win/external.md', '# 外部\n\n正文'));
    await vi.waitFor(() => expect(tabTitles()).toEqual(['external.md']));
    expect(activeTitle()).toBe('external.md');
    expect(document.querySelector('.ProseMirror')?.textContent).toContain('外部');
    expect(tabTitles()).not.toContain('未命名.md');
    expect(booted.windowDestroy).not.toHaveBeenCalled();
  });

  it('H5 Windows 会话 C:\\notes\\a.md 与启动参数 \\\\?\\C:\\notes\\a.md 统一判等，后台恢复只读一次且保留新输入', async () => {
    const startupPath = '\\\\?\\C:\\notes\\a.md';
    const sessionPath = 'C:\\notes\\a.md';
    const booted = await boot({
      ...winOpts,
      rafQueue: true,
      startupFiles: [startupPath],
      settings: {
        restoreSession: true,
        lastSession: { workspaceDir: null, files: [sessionPath], activePath: sessionPath },
      },
      readImpl: async path => readFile(path, 'old', { name: 'a.md' }),
    });
    expect(tabTitles()).toEqual(['a.md']);
    expect(activeTitle()).toBe('a.md');
    booted.app.editor.editor.commands.setTextSelection(1);
    booted.app.editor.editor.commands.insertContent('新输入');
    expect(document.querySelector('.ProseMirror')?.textContent).toContain('新输入old');

    rafCallbacks.splice(0).forEach(cb => cb(0));
    await vi.waitFor(() => expect(booted.draftList).toHaveBeenCalledTimes(1));
    await settle(20);
    expect(booted.readTextFile.mock.calls.map(call => call[0])).toEqual([startupPath]);
    expect(tabTitles()).toEqual(['a.md']);
    expect(tabTitles().filter(title => title === 'a.md')).toHaveLength(1);
    expect(document.querySelector('.ProseMirror')?.textContent).toContain('新输入old');
    const saved = booted.saveSession.mock.calls.at(-1)?.[0] as { files: string[] } | undefined;
    if (saved) expect(saved.files).toEqual([startupPath]);
  });

  it('M2 取件期间再次收到提醒后首次取件失败，保留合并提醒并有限重试成功', async () => {
    const booted = await boot({
      ...winOpts,
      contents: { '/win/late.md': '# 迟到\n\n正文' },
    });
    booted.windowsTake.mockClear();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    let rejectFirst!: (err: Error) => void;
    booted.windowsTake
      .mockImplementationOnce(() => new Promise<string[]>((_, reject) => { rejectFirst = reject; }))
      .mockResolvedValueOnce(['/win/late.md']);
    booted.emitOpenFiles(['/first-reminder']);
    await flushMicrotasks();
    booted.emitOpenFiles(['/second-reminder']);
    await flushMicrotasks();
    expect(booted.windowsTake).toHaveBeenCalledTimes(1);
    rejectFirst(new Error('模拟取件暂时失败'));
    await vi.waitFor(() => expect(booted.windowsTake).toHaveBeenCalledTimes(2), { timeout: 1200 });
    await vi.waitFor(() => expect(tabTitles()).toEqual(['欢迎体验.md', 'late.md']));
    expect(activeTitle()).toBe('late.md');
    expect(document.querySelector('.ProseMirror')?.textContent).toContain('迟到');
    expect(warn).toHaveBeenCalled();
  });
});
