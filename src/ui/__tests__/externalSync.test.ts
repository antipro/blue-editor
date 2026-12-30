// 外部文件先删后建状态机：干净标签不能被 removed 误标成未保存

import { afterEach, describe, expect, it, vi } from 'vitest';
import { bridge, type ReadFileResp } from '../../services/bridge';
import { decideExternalChangeAction, handleExternalFileChange, initExternalSync, invalidateExternalReload, loadDiskVersion } from '../externalSync';
import type { DocTab } from '../types';

const makeTab = (patch: Partial<DocTab> = {}): DocTab => ({
  id: 'tab-1',
  title: 'note.md',
  path: 'C:/notes/note.md',
  content: '原文',
  dirty: false,
  eol: 'LF',
  externalChange: null,
  missingOnDisk: false,
  ...patch,
});

/** 模拟主流程按决策落地状态，不含渲染与磁盘读取 */
function step(tab: DocTab, kind: 'modified' | 'removed') {
  const action = decideExternalChangeAction(tab, kind);
  if (action === 'mark-removed') {
    tab.externalChange = 'removed';
    tab.missingOnDisk = true;
  }
  if (action === 'conflict') {
    tab.missingOnDisk = false;
    tab.externalChange = 'modified';
  }
  if (action === 'reload') {
    tab.dirty = false;
    tab.externalChange = null;
    tab.missingOnDisk = false;
  }
  return action;
}

/** 模拟横幅「忽略」：只收起横幅，不清磁盘缺失标记 */
function ignoreBanner(tab: DocTab) {
  tab.externalChange = null;
}

describe('decideExternalChangeAction', () => {
  it('干净标签收到 modified 时自动刷新', () => {
    expect(step(makeTab(), 'modified')).toBe('reload');
  });

  it('脏标签收到 modified 时进入冲突态，绝不覆盖', () => {
    const tab = makeTab({ dirty: true, content: '用户新写的内容' });
    expect(step(tab, 'modified')).toBe('conflict');
    expect(tab.dirty).toBe(true);
    expect(tab.externalChange).toBe('modified');
    expect(tab.content).toBe('用户新写的内容');
  });

  it('干净标签收到 removed 时只标 externalChange，保持 dirty=false', () => {
    const tab = makeTab();
    expect(step(tab, 'removed')).toBe('mark-removed');
    expect(tab.externalChange).toBe('removed');
    expect(tab.missingOnDisk).toBe(true);
    expect(tab.dirty).toBe(false);
  });

  it('忽略横幅后仍保留 missingOnDisk，磁盘恢复后自动刷新并清标记', () => {
    const tab = makeTab();
    step(tab, 'removed');
    ignoreBanner(tab);
    expect(tab.externalChange).toBeNull();
    expect(tab.missingOnDisk).toBe(true);
    expect(tab.dirty).toBe(false);

    expect(step(tab, 'modified')).toBe('reload');
    expect(tab.missingOnDisk).toBe(false);
    expect(tab.externalChange).toBeNull();
    expect(tab.dirty).toBe(false);
  });

  it('git checkout 先删后建：干净标签 removed 后紧接 modified 会恢复自动刷新并清横幅', () => {
    const tab = makeTab();
    step(tab, 'removed');
    expect(tab.externalChange).toBe('removed');
    expect(tab.dirty).toBe(false);

    expect(step(tab, 'modified')).toBe('reload');
    expect(tab.externalChange).toBeNull();
    expect(tab.missingOnDisk).toBe(false);
    expect(tab.dirty).toBe(false);
  });

  it('脏标签 removed 后紧接 modified 仍进入冲突态，不丢用户输入', () => {
    const tab = makeTab({ dirty: true, content: '未保存的草稿' });
    step(tab, 'removed');
    expect(tab.dirty).toBe(true);

    expect(step(tab, 'modified')).toBe('conflict');
    expect(tab.externalChange).toBe('modified');
    expect(tab.dirty).toBe(true);
    expect(tab.content).toBe('未保存的草稿');
  });
});

function disk(content: string): ReadFileResp {
  return { path: 'C:/notes/note.md', name: 'note.md', content, encoding: 'utf8', eol: 'LF' };
}

function setup(dirty = false) {
  document.body.innerHTML = '<textarea id="source-editor"></textarea><div id="wysiwyg-scroll"></div><span id="stat-perf"></span>';
  const tab = { ...makeTab({ dirty }), editRevision: 0 };
  const showToast = vi.fn();
  const apply = vi.fn((_tab: unknown, file: ReadFileResp) => { tab.content = file.content; tab.editRevision++; });
  const invalidate = vi.fn();
  const read = vi.spyOn(bridge, 'readTextFile').mockResolvedValue(disk('磁盘稿'));
  const snap = vi.spyOn(bridge, 'historySnap').mockResolvedValue('saved');
  initExternalSync({
    getTabs: () => [tab], getActiveTab: () => tab, getActiveTabId: () => tab.id,
    renderTabBar: vi.fn(), getCurrentMarkdown: () => tab.content,
    applyDiskVersion: apply, onExternalInvalidated: invalidate, showToast,
    saveActiveTab: async () => true,
  });
  const change = () => handleExternalFileChange({ kind: 'modified', path: tab.path!, timestamp: 1 });
  return { tab, apply, read, snap, showToast, change, invalidate };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  document.body.replaceChildren();
});

describe('加载磁盘稿', () => {
  it('同文变大也通知主控，超限不改稿且立即清缓存', async () => {
    const { tab, read, apply, change, invalidate, snap, showToast } = setup();
    const file = { ...disk(tab.content), diskBytes: 2_000_000, encoding: 'gbk' };
    read.mockResolvedValueOnce(file).mockRejectedValueOnce('[TOO_LARGE] 文件超过 10 MB');
    await change();
    expect(apply).toHaveBeenCalledWith(tab, file, false, '原文', undefined);
    await change();
    expect(invalidate).toHaveBeenCalledTimes(2);
    expect(snap).not.toHaveBeenCalled();
    expect(apply).toHaveBeenCalledTimes(1);
    expect(showToast).toHaveBeenCalledWith(expect.stringMatching(/超过 10 MB/));
    expect(showToast.mock.calls.flat().join('')).not.toContain('TOO_LARGE');
  });
  it.each([true, false])('备份失败不覆盖当前稿（手动加载：%s）', async manual => {
    const { tab, apply, snap, showToast, change } = setup(manual);
    snap.mockRejectedValue('磁盘空间不足');
    await (manual ? loadDiskVersion() : change());
    expect(snap).toHaveBeenCalledWith(tab.path, '原文', 'backup');
    expect(showToast).toHaveBeenCalledWith(expect.stringContaining('备份当前稿失败'));
    expect(apply).not.toHaveBeenCalled();
    expect(tab.content).toBe('原文');
    expect(tab.dirty).toBe(manual);
  });

  it('连续刷新时，旧读盘结果不得覆盖新响应', async () => {
    const { tab, apply, read, change } = setup();
    let finish!: (file: ReadFileResp) => void;
    read.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const older = change();
    await change();
    finish(disk('更早的磁盘稿'));
    await older;
    expect(tab.content).toBe('磁盘稿');
    expect(apply).toHaveBeenCalledTimes(1);
  });

  it.each(['输入', '切页后返回', '文件被删除'])('备份期间发生%s，不再加载', async kind => {
    const { tab, apply, snap } = setup(true);
    let finish!: () => void;
    snap.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve('unchanged'); }));
    const loading = loadDiskVersion();
    await vi.waitFor(() => expect(snap).toHaveBeenCalled());
    if (kind === '输入') tab.editRevision++;
    if (kind === '切页后返回') invalidateExternalReload(tab);
    if (kind === '文件被删除') await handleExternalFileChange({ kind: 'removed', path: tab.path!, timestamp: 2 });
    finish();
    await loading;
    expect(apply).not.toHaveBeenCalled();
    expect(tab.dirty).toBe(true);
  });
});


// ---------- 桌面指纹核对与自动冲突对比 ----------

import type { FileFingerprintResp } from '../../services/bridge';
import { bindExternalChangeBanner, isExternalProbePending, noteSaveConflictPending, notifySaveSettled, onDesktopFileEvent, probeTabOnActivate, checkActiveOnFocus, refreshReferencedWatches, releaseWatch, resetExternalSyncState, retainWatch, requestVerifyAfterSave, wakeExternalSyncActions } from '../externalSync';
import type { SyncTab } from '../externalSync';

const PAGE = `
  <div id="external-change-banner" class="hidden">
    <span id="external-change-text"></span>
    <button id="ext-btn-primary"></button><button id="ext-btn-diff"></button><button id="ext-btn-ignore"></button>
  </div>
  <dialog id="conflict-dialog">
    <h1 id="conflict-title"></h1>
    <div id="conflict-diff"></div>
    <button id="conflict-btn-keep"></button>
    <button id="conflict-btn-load"></button>
  </dialog>
`;

const fp = (fingerprint: string): FileFingerprintResp => ({ exists: true, fingerprint, diskBytes: 12, tooLarge: false });
const gone: FileFingerprintResp = { exists: false, fingerprint: null, diskBytes: 0, tooLarge: false };
const huge: FileFingerprintResp = { exists: true, fingerprint: null, diskBytes: 10000001, tooLarge: true };

interface DesktopOptions {
  dirty?: boolean;
  content?: string;
  baseline?: string | null;
  active?: boolean;
  foreground?: boolean;
  focused?: boolean;
  blocked?: boolean;
  mounted?: boolean;
  html?: boolean;
  recovered?: boolean;
  large?: boolean;
  readImpl?: (path: string, smallOnly?: boolean) => Promise<ReadFileResp>;
}

function setupDesktop(opts: DesktopOptions = {}) {
  document.body.innerHTML = PAGE;
  bindExternalChangeBanner();
  const dlg = document.getElementById('conflict-dialog') as HTMLDialogElement;
  dlg.showModal = () => { dlg.open = true; };
  dlg.close = () => { dlg.open = false; dlg.dispatchEvent(new Event('close')); };
  const content = opts.content ?? '本地稿';
  const tab: SyncTab = {
    id: 'tab-1', title: 'note.md', path: 'C:/notes/note.md', content, dirty: opts.dirty ?? false, eol: 'LF',
    externalChange: null, missingOnDisk: false, diskFingerprint: opts.baseline === undefined ? 'fp-a' : opts.baseline,
    editRevision: 0, externalEventSeq: 0,
    ...(opts.recovered ? { recoveredFromDraft: true } : {}),
  };
  const other: SyncTab = {
    id: 'tab-2', title: 'other.md', path: 'C:/notes/other.md', content: '另一篇', dirty: false, eol: 'LF',
    externalChange: null, missingOnDisk: false, diskFingerprint: 'fp-o', editRevision: 0, externalEventSeq: 0,
  };
  const tabs = [tab, other];
  let active: SyncTab = opts.active === false ? other : tab;
  let foreground = opts.foreground ?? true;
  let focused = opts.focused ?? true;
  let blocked = opts.blocked ?? false;
  let mounted = opts.mounted ?? true;
  let activationSeq = 0;
  // 与正式入口一致：真实检查所有打开的 <dialog>，传入 ignoreDialogId 时只豁免该对话框本身
  const dialogBlocked = (ignoreDialogId?: string) =>
    [...document.querySelectorAll<HTMLDialogElement>('dialog[open]')].some(dlg => !ignoreDialogId || dlg.id !== ignoreDialogId);
  const showToast = vi.fn();
  const renderTabBar = vi.fn();
  const invalidate = vi.fn();
  const apply = vi.fn((target: SyncTab, file: ReadFileResp) => {
    target.content = file.content;
    target.savedContent = file.content;
    target.diskFingerprint = file.fingerprint ?? null;
    target.dirty = false;
    target.externalChange = null;
    target.externalBlocked = false;
    target.missingOnDisk = false;
    target.editRevision = (target.editRevision ?? 0) + 1;
  });
  const stat = vi.spyOn(bridge, 'statFileFingerprint').mockResolvedValue(fp('fp-a'));
  const read = vi.spyOn(bridge, 'readTextFile').mockImplementation(opts.readImpl ?? (async (path) => ({
    path, name: 'note.md', content: '磁盘内容', encoding: 'utf8', eol: 'LF' as const, fingerprint: 'fp-b',
  })));
  const snap = vi.spyOn(bridge, 'historySnap').mockResolvedValue('saved');
  const confirmDiscard = vi.fn(async () => true);
  initExternalSync({
    getTabs: () => tabs,
    getActiveTab: () => active,
    getActiveTabId: () => active.id,
    renderTabBar,
    getCurrentMarkdown: () => active.content,
    getScrollTop: () => 0,
    applyDiskVersion: apply,
    onExternalInvalidated: invalidate,
    isLargeFile: t => opts.large === true && t === tab,
    canReload: () => true,
    confirmDiscard,
    showToast,
    saveActiveTab: async () => true,
    isDesktop: () => true,
    hasPendingHtml: t => opts.html === true && t === tab,
    isInteractionBlocked: (ignoreDialogId?: string) => blocked || dialogBlocked(ignoreDialogId),
    isForegroundFocused: () => foreground && focused,
    isTabMounted: t => mounted && t === active,
    getActivationSeq: () => activationSeq,
    onAutoSaveUnblocked: (t) => { unblocked.push(t); },
  });
  const unblocked: SyncTab[] = [];
  const fire = (kind: 'modified' | 'removed' = 'modified', path = tab.path!) => onDesktopFileEvent({ path, kind, timestamp: 1 });
  const banner = () => document.getElementById('external-change-banner')!;
  const activate = () => { active = tab; };
  return {
    tab, other, tabs, stat, read, snap, apply, invalidate, showToast, renderTabBar, confirmDiscard, dlg, banner, fire, activate,
    unblocked,
    setActive: (t: SyncTab) => { active = t; },
    setForeground: (v: boolean) => { foreground = v; },
    setFocused: (v: boolean) => { focused = v; },
    setBlocked: (v: boolean) => { blocked = v; },
    setMounted: (v: boolean) => { mounted = v; },
    bumpActivation: () => { activationSeq++; },
    editTo: (text: string) => { tab.content = text; tab.dirty = true; tab.editRevision = (tab.editRevision ?? 0) + 1; },
  };
}

describe('桌面 watcher 通知先核实指纹', () => {
  it('指纹与保存基准完全一致：零正文读取、零备份、零缓存失效、零重绘，并撤销临时探测锁', async () => {
    const s = setupDesktop({ baseline: 'fp-a' });
    s.stat.mockResolvedValueOnce(fp('fp-a'));
    await s.fire();
    expect(s.read).not.toHaveBeenCalled();
    expect(s.snap).not.toHaveBeenCalled();
    expect(s.apply).not.toHaveBeenCalled();
    expect(s.invalidate).not.toHaveBeenCalled();
    expect(s.renderTabBar).not.toHaveBeenCalled();
    expect(s.dlg.open).toBe(false);
    expect(s.tab.externalBlocked).toBeFalsy();
    expect(s.tab.externalChange).toBeNull();
    expect(isExternalProbePending(s.tab)).toBe(false);
    expect(s.banner().classList.contains('hidden')).toBe(true);
    expect(s.tab.externalEventSeq).toBe(1);
  });

  it('通知到达立即推进外部代号并锁住自动保存与关页确认，确认前不清缓存不弹横幅', async () => {
    const s = setupDesktop({ baseline: 'fp-a' });
    let finish!: (value: FileFingerprintResp) => void;
    s.stat.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const pending = s.fire();
    expect(isExternalProbePending(s.tab)).toBe(true);
    expect(s.tab.externalEventSeq).toBe(1);
    expect(s.invalidate).not.toHaveBeenCalled();
    expect(s.tab.externalChange).toBeNull();
    expect(s.tab.externalBlocked).toBeFalsy();
    expect(s.read).not.toHaveBeenCalled();
    finish(fp('fp-a'));
    await pending;
    expect(isExternalProbePending(s.tab)).toBe(false);
    expect(s.invalidate).not.toHaveBeenCalled();
    expect(s.read).not.toHaveBeenCalled();
  });

  it('干净文档外部修改：先备份旧正文再静默加载，成功不弹 toast 不闪横幅', async () => {
    const s = setupDesktop({ baseline: 'fp-a', content: '旧正文' });
    const file = { path: s.tab.path!, name: 'note.md', content: '新正文', encoding: 'utf8', eol: 'LF' as const, fingerprint: 'fp-b' };
    s.stat.mockResolvedValue(fp('fp-b'));
    s.read.mockResolvedValue(file);
    await s.fire();
    expect(s.snap).toHaveBeenCalledWith(s.tab.path, '旧正文', 'backup');
    expect(s.apply).toHaveBeenCalledWith(s.tab, file, false, '旧正文', 0, true);
    expect(s.showToast).not.toHaveBeenCalled();
    expect(s.banner().classList.contains('hidden')).toBe(true);
    expect(s.renderTabBar).not.toHaveBeenCalled();
    expect(s.tab.content).toBe('新正文');
    expect(s.tab.diskFingerprint).toBe('fp-b');
    // 备份后复核指纹一次，加上探测本身共两次
    expect(s.stat.mock.calls.length).toBeGreaterThanOrEqual(2);
  });

  it('外部只换编码或换行：正文相同时不备份，仍更新元数据', async () => {
    const s = setupDesktop({ baseline: 'fp-a', content: '同一篇' });
    const file = { path: s.tab.path!, name: 'note.md', content: '同一篇', encoding: 'utf8-bom', eol: 'CRLF' as const, fingerprint: 'fp-bom' };
    s.stat.mockResolvedValue(fp('fp-bom'));
    s.read.mockResolvedValue(file);
    await s.fire();
    expect(s.snap).not.toHaveBeenCalled();
    expect(s.apply).toHaveBeenCalledWith(s.tab, file, false, '同一篇', 0, true);
  });

  it('备份等待期间磁盘又出现新版本：停止加载并提示重新对比，正文不动', async () => {
    const s = setupDesktop({ baseline: 'fp-a', content: '旧正文' });
    s.stat.mockResolvedValueOnce(fp('fp-b')).mockResolvedValueOnce(fp('fp-c'));
    s.read.mockResolvedValue({ path: s.tab.path!, name: 'note.md', content: 'B 版本', encoding: 'utf8', eol: 'LF' as const, fingerprint: 'fp-b' });
    let finishSnap!: () => void;
    s.snap.mockImplementationOnce(() => new Promise(resolve => { finishSnap = () => resolve('saved'); }));
    const run = s.fire();
    await vi.waitFor(() => expect(s.snap).toHaveBeenCalled());
    finishSnap();
    await run;
    expect(s.apply).not.toHaveBeenCalled();
    expect(s.showToast).toHaveBeenCalledWith('磁盘版本又有更新，请重新对比后再决定');
    expect(s.tab.content).toBe('旧正文');
    expect(s.banner().classList.contains('hidden')).toBe(false);
    expect(s.banner().dataset.kind).toBe('modified');
  });

  it('自动加载途中用户继续输入：改为冲突处理，绝不覆盖本地新内容', async () => {
    const s = setupDesktop({ baseline: 'fp-a', content: '旧正文' });
    s.stat.mockResolvedValue(fp('fp-b'));
    let finishRead!: (file: ReadFileResp) => void;
    s.read.mockImplementationOnce(() => new Promise(resolve => { finishRead = resolve; }));
    const run = s.fire();
    await vi.waitFor(() => expect(s.read).toHaveBeenCalledTimes(1));
    s.editTo('用户刚打的字');
    s.read.mockResolvedValue({ path: s.tab.path!, name: 'note.md', content: '磁盘 B', encoding: 'utf8', eol: 'LF' as const, fingerprint: 'fp-b' });
    finishRead({ path: s.tab.path!, name: 'note.md', content: '磁盘 B', encoding: 'utf8', eol: 'LF' as const, fingerprint: 'fp-b' });
    await run;
    expect(s.apply).not.toHaveBeenCalled();
    expect(s.tab.content).toBe('用户刚打的字');
    expect(s.tab.dirty).toBe(true);
    expect(s.banner().classList.contains('hidden')).toBe(false);
    await vi.waitFor(() => expect(s.dlg.open).toBe(true));
  });

  it.each(['exists=false', 'tooLarge=true', '字段缺失', '读取异常'] as const)('异常核对结果 %s 不会被当作删除或覆盖正文', async (mode) => {
    const s = setupDesktop({ baseline: 'fp-a', content: '本地稿', dirty: true });
    if (mode === '读取异常') s.stat.mockRejectedValueOnce('[READ_FAILED] 无法核对磁盘文件');
    s.stat.mockResolvedValueOnce(mode === 'exists=false' ? gone : mode === 'tooLarge=true' ? huge : null);
    await s.fire();
    expect(s.read).not.toHaveBeenCalled();
    expect(s.apply).not.toHaveBeenCalled();
    expect(s.tab.content).toBe('本地稿');
    expect(s.tab.dirty).toBe(true);
    if (mode === 'exists=false') {
      expect(s.tab.missingOnDisk).toBe(true);
      expect(s.tab.externalChange).toBe('removed');
      expect(s.tab.externalBlocked).toBe(true);
    } else if (mode === 'tooLarge=true') {
      expect(s.tab.missingOnDisk).toBe(false);
      expect(s.tab.externalChange).toBe('modified');
      expect(s.tab.externalBlocked).toBe(true);
      expect(s.showToast).toHaveBeenCalledWith(expect.stringMatching(/10 MB/));
    } else {
      expect(s.tab.missingOnDisk).toBeFalsy();
      expect(s.tab.externalBlocked).toBe(true);
      expect(isExternalProbePending(s.tab)).toBe(true);
      expect(s.showToast).toHaveBeenCalledTimes(1);
    }
  });

  it('无通知的聚焦探测失败不污染原状态', async () => {
    const s = setupDesktop({ baseline: 'fp-a', content: '本地稿', dirty: true });
    s.stat.mockRejectedValueOnce(new Error('网络错误'));
    await checkActiveOnFocus();
    expect(s.tab.externalBlocked).toBeFalsy();
    expect(s.tab.externalChange).toBeNull();
    expect(s.tab.missingOnDisk).toBe(false);
    expect(s.showToast).not.toHaveBeenCalled();
    expect(isExternalProbePending(s.tab)).toBe(false);
  });

  it('同指纹的自身保存回声不永久挡住后续保存；保存失败不误解锁', async () => {
    const s = setupDesktop({ baseline: 'fp-a', content: '已保存稿', dirty: true });
    s.tab.saveQueue = new Promise(resolve => { setTimeout(() => resolve(true), 0); });
    s.tab.writing = true;
    const pendingFire = s.fire();
    await pendingFire;
    // 保存中不读旧基准，只记待办并保留探测锁
    expect(s.stat).not.toHaveBeenCalled();
    expect(isExternalProbePending(s.tab)).toBe(true);
    // 写入成功返回新指纹
    s.tab.diskFingerprint = 'fp-self';
    s.tab.content = '新写入';
    s.tab.dirty = false;
    s.tab.writing = false;
    s.tab.saveQueue = undefined;
    s.stat.mockResolvedValueOnce(fp('fp-self'));
    notifySaveSettled(s.tab);
    await vi.waitFor(() => expect(s.stat).toHaveBeenCalledWith(s.tab.path));
    expect(s.read).not.toHaveBeenCalled();
    expect(s.tab.externalBlocked).toBeFalsy();
    expect(s.tab.externalChange).toBeNull();
    expect(isExternalProbePending(s.tab)).toBe(false);
    expect(s.unblocked).toContain(s.tab);
  });

  it('超限提示同一次只显示一次，恢复为正常小稿后清除保护并允许下次再提示', async () => {
    const s = setupDesktop({ baseline: 'fp-a', dirty: true });
    s.stat.mockResolvedValue(huge);
    await s.fire();
    await s.fire();
    expect(s.showToast).toHaveBeenCalledTimes(1);
    expect(s.read).not.toHaveBeenCalled();
    expect(s.invalidate).toHaveBeenCalledTimes(1);
    // 恢复为与基准一致的小文件
    s.stat.mockResolvedValue(fp('fp-a'));
    await s.fire();
    expect(s.tab.externalBlocked).toBe(false);
    expect(s.tab.externalChange).toBeNull();
    expect(s.banner().classList.contains('hidden')).toBe(true);
    // 再次超限会重新提示一次
    s.stat.mockResolvedValue(huge);
    await s.fire();
    expect(s.showToast).toHaveBeenCalledTimes(2);
  });

  it('删除只提示不改脏；忽略横幅后保留缺失标记；原样重建清除缺失并保留未保存输入', async () => {
    const s = setupDesktop({ baseline: 'fp-a', content: '未保存的草稿', dirty: true });
    s.stat.mockResolvedValue(gone);
    await s.fire();
    expect(s.tab.missingOnDisk).toBe(true);
    expect(s.tab.externalChange).toBe('removed');
    expect(s.tab.dirty).toBe(true);
    expect(s.tab.content).toBe('未保存的草稿');
    expect(s.read).not.toHaveBeenCalled();
    expect(s.dlg.open).toBe(false);
    // 忽略横幅
    document.getElementById('ext-btn-ignore')!.click();
    expect(s.tab.externalChange).toBeNull();
    expect(s.banner().classList.contains('hidden')).toBe(true);
    expect(s.tab.missingOnDisk).toBe(true);
    expect(s.tab.externalBlocked).toBe(true);
    // 同一删除再次到达不重新闪现横幅
    s.renderTabBar.mockClear();
    await s.fire();
    expect(s.banner().classList.contains('hidden')).toBe(true);
    expect(s.renderTabBar).not.toHaveBeenCalled();
    // 原样重建：清掉缺失状态，保留草稿与占位说明
    s.stat.mockResolvedValue(fp('fp-a'));
    await s.fire();
    expect(s.tab.missingOnDisk).toBe(false);
    expect(s.tab.externalChange).toBeNull();
    expect(s.tab.dirty).toBe(true);
    expect(s.tab.content).toBe('未保存的草稿');
    expect(s.read).not.toHaveBeenCalled();
  });

  it('脏稿先删后以不同内容重建：走冲突判断并保留本地稿', async () => {
    const s = setupDesktop({ baseline: 'fp-a', content: '本地稿', dirty: true });
    s.stat.mockResolvedValueOnce(gone);
    await s.fire();
    expect(s.tab.externalChange).toBe('removed');
    s.stat.mockResolvedValue(fp('fp-b'));
    s.read.mockResolvedValue({ path: s.tab.path!, name: 'note.md', content: '重建 B', encoding: 'utf8', eol: 'LF' as const, fingerprint: 'fp-b' });
    await s.fire();
    expect(s.tab.content).toBe('本地稿');
    expect(s.tab.dirty).toBe(true);
    expect(s.tab.missingOnDisk).toBe(false);
    expect(s.tab.externalChange).toBe('modified');
    expect(s.apply).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(s.dlg.open).toBe(true));
  });
});

describe('脏稿自动对比：同一外部指纹只自动弹一次', () => {
  it('当前脏稿 B 自动弹一次；保留关框后同版再通知、B 回来都不再弹；手动可看；C 才再弹', async () => {
    const s = setupDesktop({ dirty: true, content: '本地稿', baseline: 'fp-a' });
    const readB = { path: s.tab.path!, name: 'note.md', content: '磁盘 B', encoding: 'utf8', eol: 'LF' as const, fingerprint: 'fp-b' };
    const readC = { path: s.tab.path!, name: 'note.md', content: '磁盘 C', encoding: 'utf8', eol: 'LF' as const, fingerprint: 'fp-c' };
    s.stat.mockResolvedValue(fp('fp-b'));
    s.read.mockResolvedValue(readB);
    await s.fire();
    expect(s.dlg.open).toBe(true);
    expect(s.read).toHaveBeenCalledWith(s.tab.path, true);
    expect(s.tab.content).toBe('本地稿');
    expect(s.tab.dirty).toBe(true);
    expect(s.tab.externalBlocked).toBe(true);
    expect(s.banner().classList.contains('hidden')).toBe(false);
    expect(document.getElementById('conflict-diff')!.textContent).toContain('磁盘 B');
    expect(document.getElementById('conflict-title')!.textContent).toContain('note.md');
    // 点「保留当前修改」关闭（等价 Esc / 点外面）：只关框，保留横幅与保护
    s.dlg.close();
    expect(s.dlg.open).toBe(false);
    expect(s.tab.content).toBe('本地稿');
    expect(s.tab.externalBlocked).toBe(true);
    expect(s.banner().classList.contains('hidden')).toBe(false);
    // 同一指纹重复通知：不再自动弹，也不再读正文
    s.read.mockClear();
    await s.fire();
    await s.fire();
    expect(s.dlg.open).toBe(false);
    expect(s.read).not.toHaveBeenCalled();
    // 手动查看同一版本不受去重限制
    const { showExternalConflictDiff } = await import('../externalSync');
    await showExternalConflictDiff({ manual: true });
    expect(s.dlg.open).toBe(true);
    s.dlg.close();
    // 磁盘出现新版本 C：自动再弹一次
    s.stat.mockResolvedValue(fp('fp-c'));
    s.read.mockResolvedValue(readC);
    await s.fire();
    expect(s.dlg.open).toBe(true);
    expect(document.getElementById('conflict-diff')!.textContent).toContain('磁盘 C');
    s.dlg.close();
    // B 又回来：不第二次自动展示 B
    s.stat.mockResolvedValue(fp('fp-b'));
    s.read.mockResolvedValue(readB);
    await s.fire();
    expect(s.dlg.open).toBe(false);
  });

  it('手动加载 B 时复核发现 C，恢复基准 A 后可自动加载 D', async () => {
    const s = setupDesktop({ content: 'A', blocked: true });
    s.stat.mockResolvedValue(fp('fp-b'));
    await s.fire();
    s.setBlocked(false);
    s.stat.mockResolvedValue(fp('fp-c'));
    await loadDiskVersion();
    expect(s.showToast).toHaveBeenCalledWith('磁盘版本又有更新，请重新对比后再决定');
    expect(s.tab.content).toBe('A');
    expect(s.tab.externalBlocked).toBe(true);
    s.stat.mockResolvedValue(fp('fp-a'));
    await s.fire();
    expect(s.tab.externalBlocked).toBe(false);
    expect(s.banner().classList.contains('hidden')).toBe(true);
    s.stat.mockResolvedValue(fp('fp-d'));
    s.read.mockResolvedValue({ path: s.tab.path!, name: 'note.md', content: 'D', encoding: 'utf8', eol: 'LF', fingerprint: 'fp-d' });
    await s.fire();
    expect(s.apply).toHaveBeenCalledOnce();
    expect(s.tab).toMatchObject({ content: 'D', diskFingerprint: 'fp-d', externalBlocked: false });
  });

  it('脏稿忽略 B 后关闭 C 对比框，再次收到 B 时收起 C 的横幅并保持自动保存暂停', async () => {
    const s = setupDesktop({ dirty: true });
    s.stat.mockResolvedValue(fp('fp-b'));
    await s.fire();
    expect(s.dlg.open).toBe(true);
    s.dlg.close();
    document.getElementById('ext-btn-ignore')!.click();
    s.stat.mockResolvedValue(fp('fp-c'));
    s.read.mockResolvedValue({ path: s.tab.path!, name: 'note.md', content: 'C', encoding: 'utf8', eol: 'LF', fingerprint: 'fp-c' });
    await s.fire();
    expect(s.dlg.open).toBe(true);
    s.dlg.close();
    expect(s.banner().classList.contains('hidden')).toBe(false);
    s.stat.mockResolvedValue(fp('fp-b'));
    s.read.mockClear();
    await s.fire();
    expect(s.tab).toMatchObject({ content: '本地稿', dirty: true, externalChange: null, externalBlocked: true });
    expect(s.banner().classList.contains('hidden')).toBe(true);
    expect(s.dlg.open).toBe(false);
    expect(s.read).not.toHaveBeenCalled();
    expect(s.apply).not.toHaveBeenCalled();
    expect(s.unblocked).toHaveLength(0);
  });

  it('忽略横幅后同版本不再显示也不再弹，出现新版本 C 才重新显示横幅', async () => {
    const s = setupDesktop({ dirty: true, content: '本地稿', baseline: 'fp-a' });
    s.stat.mockResolvedValue(fp('fp-b'));
    s.read.mockResolvedValue({ path: s.tab.path!, name: 'note.md', content: '磁盘 B', encoding: 'utf8', eol: 'LF' as const, fingerprint: 'fp-b' });
    await s.fire();
    expect(s.dlg.open).toBe(true);
    s.dlg.close();
    document.getElementById('ext-btn-ignore')!.click();
    expect(s.banner().classList.contains('hidden')).toBe(true);
    expect(s.tab.externalBlocked).toBe(true);
    s.showToast.mockClear();
    await s.fire();
    expect(s.banner().classList.contains('hidden')).toBe(true);
    expect(s.dlg.open).toBe(false);
    // 新版本 C 重新显示横幅并弹一次
    s.stat.mockResolvedValue(fp('fp-c'));
    s.read.mockResolvedValue({ path: s.tab.path!, name: 'note.md', content: '磁盘 C', encoding: 'utf8', eol: 'LF' as const, fingerprint: 'fp-c' });
    await s.fire();
    expect(s.banner().classList.contains('hidden')).toBe(false);
    expect(s.banner().dataset.kind).toBe('modified');
    expect(s.dlg.open).toBe(true);
  });

  it('后台脏页只记录版本并挡住保存，不读正文不抢焦点；激活并复核后才自动弹一次', async () => {
    const s = setupDesktop({ dirty: true, content: '本地稿', baseline: 'fp-a', active: false });
    s.stat.mockResolvedValue(fp('fp-b'));
    s.read.mockResolvedValue({ path: s.tab.path!, name: 'note.md', content: '磁盘 B', encoding: 'utf8', eol: 'LF' as const, fingerprint: 'fp-b' });
    await s.fire();
    expect(s.read).not.toHaveBeenCalled();
    expect(s.dlg.open).toBe(false);
    expect(s.banner().classList.contains('hidden')).toBe(true);
    expect(s.tab.externalChange).toBe('modified');
    expect(s.tab.externalBlocked).toBe(true);
    // 切到该标签并完成挂载后复核
    s.activate();
    probeTabOnActivate(s.tab);
    await vi.waitFor(() => expect(s.read).toHaveBeenCalledWith(s.tab.path, true));
    await vi.waitFor(() => expect(s.dlg.open).toBe(true));
    expect(s.tab.content).toBe('本地稿');
  });

  it('应用不在前台、有弹窗或用输入法组字时不自动弹；恢复后唤醒补弹一次', async () => {
    const s = setupDesktop({ dirty: true, content: '本地稿', baseline: 'fp-a', focused: false });
    s.stat.mockResolvedValue(fp('fp-b'));
    s.read.mockResolvedValue({ path: s.tab.path!, name: 'note.md', content: '磁盘 B', encoding: 'utf8', eol: 'LF' as const, fingerprint: 'fp-b' });
    await s.fire();
    expect(s.dlg.open).toBe(false);
    expect(s.banner().classList.contains('hidden')).toBe(false);
    // 仍不在前台：唤醒不弹
    wakeExternalSyncActions();
    await Promise.resolve();
    expect(s.dlg.open).toBe(false);
    // 回到前台：唤醒后补弹一次
    s.setFocused(true);
    wakeExternalSyncActions();
    await vi.waitFor(() => expect(s.dlg.open).toBe(true));
  });

  it('大稿和未提交 HTML 的脏稿只显示横幅，不做整篇对比也不自动弹窗', async () => {
    for (const mode of ['large', 'html'] as const) {
      const s = setupDesktop({ dirty: true, content: '本地稿', baseline: 'fp-a', large: mode === 'large', html: mode === 'html' });
      s.stat.mockResolvedValue(fp('fp-b'));
      s.read.mockResolvedValue({ path: s.tab.path!, name: 'note.md', content: '磁盘 B', encoding: 'utf8', eol: 'LF' as const, fingerprint: 'fp-b' });
      await s.fire();
      expect(s.dlg.open).toBe(false);
      expect(s.read).not.toHaveBeenCalled();
      expect(s.apply).not.toHaveBeenCalled();
      expect(s.banner().classList.contains('hidden')).toBe(false);
      expect(s.tab.content).toBe('本地稿');
    }
  });

  it('showModal 失败不记已展示，同一指纹下一次仍能自动打开', async () => {
    const s = setupDesktop({ dirty: true, content: '本地稿', baseline: 'fp-a' });
    s.stat.mockResolvedValue(fp('fp-b'));
    s.read.mockResolvedValue({ path: s.tab.path!, name: 'note.md', content: '磁盘 B', encoding: 'utf8', eol: 'LF' as const, fingerprint: 'fp-b' });
    s.dlg.showModal = () => { throw new Error('挂载失败'); };
    await s.fire();
    expect(s.dlg.open).toBe(false);
    // 再次同指纹到达：还能自动弹
    s.dlg.showModal = () => { s.dlg.open = true; };
    await s.fire();
    expect(s.dlg.open).toBe(true);
  });

  it('读取中切换标签或关闭标签则放弃弹窗', async () => {
    const s = setupDesktop({ dirty: true, content: '本地稿', baseline: 'fp-a' });
    s.stat.mockResolvedValue(fp('fp-b'));
    let finishRead!: (file: ReadFileResp) => void;
    s.read.mockImplementationOnce(() => new Promise(resolve => { finishRead = resolve; }));
    const run = s.fire();
    await vi.waitFor(() => expect(s.read).toHaveBeenCalled());
    s.setActive(s.other);
    finishRead({ path: s.tab.path!, name: 'note.md', content: '磁盘 B', encoding: 'utf8', eol: 'LF' as const, fingerprint: 'fp-b' });
    await run;
    expect(s.dlg.open).toBe(false);
  });

  it('对比 B 时磁盘变 C：旧对比内容不被替换也不叠框，点加载失效；关框后才处理最新未看版本', async () => {
    const s = setupDesktop({ dirty: true, content: '本地稿', baseline: 'fp-a' });
    s.stat.mockResolvedValue(fp('fp-b'));
    const readB = { path: s.tab.path!, name: 'note.md', content: '磁盘 B', encoding: 'utf8', eol: 'LF' as const, fingerprint: 'fp-b' };
    const readC = { path: s.tab.path!, name: 'note.md', content: '磁盘 C', encoding: 'utf8', eol: 'LF' as const, fingerprint: 'fp-c' };
    s.read.mockResolvedValue(readB);
    await s.fire();
    expect(s.dlg.open).toBe(true);
    const diffBefore = document.getElementById('conflict-diff')!.textContent;
    expect(diffBefore).toContain('磁盘 B');
    // 对比框还开着时磁盘变成 C
    s.stat.mockResolvedValue(fp('fp-c'));
    s.read.mockResolvedValue(readC);
    await s.fire();
    expect(s.dlg.open).toBe(true);
    expect(document.getElementById('conflict-diff')!.textContent).toBe(diffBefore);
    // 点旧对比框里的加载：失效并提示重新对比，不加载 C
    s.apply.mockClear();
    s.read.mockClear();
    document.getElementById('conflict-btn-load')!.click();
    expect(s.showToast).toHaveBeenCalledWith('文档已变化，请重新对比');
    expect(s.apply).not.toHaveBeenCalled();
    expect(s.tab.content).toBe('本地稿');
    expect(s.dlg.open).toBe(true);
    // 关框后处理最新未看版本 C
    s.dlg.close();
    await vi.waitFor(() => expect(s.dlg.open).toBe(true));
    expect(document.getElementById('conflict-diff')!.textContent).toContain('磁盘 C');
  });

  it('对比 B 后点加载：读到的已是 C 或备份后指纹变化时停止加载并提示重新对比', async () => {
    const s = setupDesktop({ dirty: true, content: '本地稿', baseline: 'fp-a' });
    s.stat.mockResolvedValue(fp('fp-b'));
    s.read.mockResolvedValue({ path: s.tab.path!, name: 'note.md', content: '磁盘 B', encoding: 'utf8', eol: 'LF' as const, fingerprint: 'fp-b' });
    await s.fire();
    expect(s.dlg.open).toBe(true);
    // 磁盘悄悄变成 C（没有 watcher 事件）：重新读取结果与所见指纹不同
    s.read.mockResolvedValueOnce({ path: s.tab.path!, name: 'note.md', content: '磁盘 C', encoding: 'utf8', eol: 'LF' as const, fingerprint: 'fp-c' });
    document.getElementById('conflict-btn-load')!.click();
    await vi.waitFor(() => expect(s.showToast).toHaveBeenCalledWith('磁盘版本又有更新，请重新对比后再决定'));
    expect(s.apply).not.toHaveBeenCalled();
    expect(s.tab.content).toBe('本地稿');
  });

  it('对比框内点加载成功：先备份旧正文再应用所见版本，写入新基准', async () => {
    const s = setupDesktop({ dirty: true, content: '本地稿', baseline: 'fp-a' });
    const readB = { path: s.tab.path!, name: 'note.md', content: '磁盘 B', encoding: 'utf8', eol: 'LF' as const, fingerprint: 'fp-b' };
    s.stat.mockResolvedValue(fp('fp-b'));
    s.read.mockResolvedValue(readB);
    await s.fire();
    expect(s.dlg.open).toBe(true);
    document.getElementById('conflict-btn-load')!.click();
    await vi.waitFor(() => expect(s.apply).toHaveBeenCalled());
    expect(s.snap).toHaveBeenCalledWith(s.tab.path, '本地稿', 'backup');
    expect(s.apply).toHaveBeenCalledWith(s.tab, readB, true, '本地稿', 0);
    expect(s.tab.content).toBe('磁盘 B');
    expect(s.tab.diskFingerprint).toBe('fp-b');
    // 成功解决后重置同轮记录：之后同指纹不再弹
    s.dlg.close();
    const { showExternalConflictDiff } = await import('../externalSync');
    await showExternalConflictDiff({ manual: false, fingerprint: 'fp-b' });
    expect(s.dlg.open).toBe(false);
  });
});

describe('保存与聚焦核对配合', () => {
  it('保存途中真实新冲突到达：迟到的写入成功不能抹掉横幅，等用户手动加载', async () => {
    const s = setupDesktop({ dirty: true, content: '已写入', baseline: 'fp-a' });
    s.tab.saveQueue = new Promise(resolve => { setTimeout(() => resolve(true), 0); });
    s.tab.writing = true;
    const notification = s.fire();
    await notification;
    expect(isExternalProbePending(s.tab)).toBe(true);
    // 写入成功，基准变成新指纹，但通知代号已经变了
    s.tab.diskFingerprint = 'fp-written';
    s.tab.savedContent = '已写入';
    s.tab.dirty = false;
    s.tab.writing = false;
    s.tab.saveQueue = undefined;
    noteSaveConflictPending(s.tab);
    s.stat.mockResolvedValueOnce(fp('fp-foreign'));
    notifySaveSettled(s.tab);
    await vi.waitFor(() => expect(s.stat).toHaveBeenCalled());
    expect(s.read).not.toHaveBeenCalled();
    expect(s.tab.externalChange).toBe('modified');
    expect(s.tab.externalBlocked).toBe(true);
    expect(s.banner().classList.contains('hidden')).toBe(false);
    expect(s.tab.content).toBe('已写入');
    // 下一次聚焦核对同指纹也不自动加载
    s.stat.mockResolvedValue(fp('fp-foreign'));
    await checkActiveOnFocus();
    expect(s.read).not.toHaveBeenCalled();
    expect(s.tab.externalChange).toBe('modified');
  });

  it('保存中收到通知：聚焦核对记到队列末尾，清空后才真去查指纹', async () => {
    const s = setupDesktop({ dirty: true, content: '本地稿', baseline: 'fp-a' });
    s.tab.saveQueue = new Promise(resolve => { setTimeout(() => resolve(true), 0); });
    s.tab.writing = true;
    await checkActiveOnFocus();
    expect(s.stat).not.toHaveBeenCalled();
    s.tab.dirty = false;
    s.tab.writing = false;
    s.tab.saveQueue = undefined;
    s.stat.mockResolvedValue(fp('fp-a'));
    notifySaveSettled(s.tab);
    await vi.waitFor(() => expect(s.stat).toHaveBeenCalledWith(s.tab.path));
    expect(s.read).not.toHaveBeenCalled();
  });

  it('普通聚焦只读：相同指纹零动作，不同指纹先确认保护再处理', async () => {
    const s = setupDesktop({ baseline: 'fp-a', content: '旧正文' });
    s.stat.mockResolvedValueOnce(fp('fp-a'));
    await checkActiveOnFocus();
    expect(s.invalidate).not.toHaveBeenCalled();
    expect(s.read).not.toHaveBeenCalled();
    expect(s.tab.externalEventSeq).toBe(0);
    expect(s.tab.externalBlocked).toBeFalsy();
    // 发现外部新版本：保护并静默加载
    const file = { path: s.tab.path!, name: 'note.md', content: '新正文', encoding: 'utf8', eol: 'LF' as const, fingerprint: 'fp-b' };
    s.stat.mockResolvedValue(fp('fp-b'));
    s.read.mockResolvedValue(file);
    await checkActiveOnFocus();
    expect(s.invalidate).toHaveBeenCalled();
    expect(s.tab.externalEventSeq).toBe(1);
    expect(s.snap).toHaveBeenCalledWith(s.tab.path, '旧正文', 'backup');
    expect(s.apply).toHaveBeenCalledWith(s.tab, file, false, '旧正文', 0, true);
  });

  it('旧版本回退到保存基准：清掉横幅和保护，作废对比；用户曾忽略的阻塞仍保留', async () => {
    const s = setupDesktop({ dirty: true, content: '本地稿', baseline: 'fp-a' });
    s.stat.mockResolvedValue(fp('fp-b'));
    s.read.mockResolvedValue({ path: s.tab.path!, name: 'note.md', content: '磁盘 B', encoding: 'utf8', eol: 'LF' as const, fingerprint: 'fp-b' });
    await s.fire();
    s.dlg.close();
    expect(s.tab.externalChange).toBe('modified');
    // 磁盘又回退为基准版本
    s.stat.mockResolvedValue(fp('fp-a'));
    await s.fire();
    expect(s.tab.externalChange).toBeNull();
    expect(s.tab.externalBlocked).toBe(false);
    expect(s.banner().classList.contains('hidden')).toBe(true);
    expect(s.tab.content).toBe('本地稿');
    // 用户忽略过的场景：回退只清横幅，阻塞保留
    const t = setupDesktop({ dirty: true, content: '本地稿', baseline: 'fp-a' });
    t.stat.mockResolvedValue(fp('fp-b'));
    t.read.mockResolvedValue({ path: t.tab.path!, name: 'note.md', content: '磁盘 B', encoding: 'utf8', eol: 'LF' as const, fingerprint: 'fp-b' });
    await t.fire();
    t.dlg.close();
    document.getElementById('ext-btn-ignore')!.click();
    t.stat.mockResolvedValue(fp('fp-a'));
    await t.fire();
    expect(t.tab.externalChange).toBeNull();
    expect(t.tab.externalBlocked).toBe(true);
    expect(t.banner().classList.contains('hidden')).toBe(true);
  });

  it('无基准的恢复草稿始终保守保护，不把第一次探测结果写成保存基准', async () => {
    const s = setupDesktop({ dirty: true, content: '草稿内容', baseline: null, recovered: true });
    s.stat.mockResolvedValue(fp('fp-x'));
    s.read.mockResolvedValue({ path: s.tab.path!, name: 'note.md', content: '磁盘同文', encoding: 'utf8', eol: 'LF' as const, fingerprint: 'fp-x' });
    await s.fire();
    expect(s.apply).not.toHaveBeenCalled();
    expect(s.tab.diskFingerprint).toBeNull();
    expect(s.tab.externalBlocked).toBe(true);
    expect(s.tab.externalChange).toBe('modified');
    expect(s.banner().classList.contains('hidden')).toBe(false);
  });

  it('resetExternalSyncState 后同一指纹可重新记录，换路径状态自动隔离', async () => {
    const s = setupDesktop({ dirty: true, content: '本地稿', baseline: 'fp-a' });
    s.stat.mockResolvedValue(fp('fp-b'));
    s.read.mockResolvedValue({ path: s.tab.path!, name: 'note.md', content: '磁盘 B', encoding: 'utf8', eol: 'LF' as const, fingerprint: 'fp-b' });
    await s.fire();
    expect(s.dlg.open).toBe(true);
    s.dlg.close();
    resetExternalSyncState(s.tab);
    expect(isExternalProbePending(s.tab)).toBe(false);
    await s.fire();
    expect(s.dlg.open).toBe(true);
  });
});

describe('H1 对比框内点加载：只豁免当前对比框本身', () => {
  it('对比框打开时加载成功：先清掉本轮差异节点与按钮回调，再关框并应用所见版本', async () => {
    const s = setupDesktop({ dirty: true, content: '本地稿', baseline: 'fp-a' });
    const readB = { path: s.tab.path!, name: 'note.md', content: '磁盘 B', encoding: 'utf8', eol: 'LF' as const, fingerprint: 'fp-b' };
    s.stat.mockResolvedValue(fp('fp-b'));
    s.read.mockResolvedValue(readB);
    await s.fire();
    expect(s.dlg.open).toBe(true);
    expect(document.getElementById('conflict-diff')!.childNodes.length).toBeGreaterThan(0);
    const btn = document.getElementById('conflict-btn-load') as HTMLButtonElement;
    btn.click();
    await vi.waitFor(() => expect(s.apply).toHaveBeenCalled());
    expect(s.dlg.open).toBe(false);
    expect(document.getElementById('conflict-diff')!.childNodes.length).toBe(0);
    expect(btn.onclick).toBeNull();
    expect(s.apply).toHaveBeenCalledWith(s.tab, readB, true, '本地稿', 0);
    expect(s.snap).toHaveBeenCalledWith(s.tab.path, '本地稿', 'backup');
    expect(s.tab.content).toBe('磁盘 B');
    expect(s.tab.diskFingerprint).toBe('fp-b');
    expect(s.tab.externalBlocked).toBe(false);
  });

  it('其他弹窗同时打开时点加载被拒绝，正文、对比框与所见版本都保持原样', async () => {
    const s = setupDesktop({ dirty: true, content: '本地稿', baseline: 'fp-a' });
    s.stat.mockResolvedValue(fp('fp-b'));
    s.read.mockResolvedValue({ path: s.tab.path!, name: 'note.md', content: '磁盘 B', encoding: 'utf8', eol: 'LF' as const, fingerprint: 'fp-b' });
    await s.fire();
    expect(s.dlg.open).toBe(true);
    const other = document.createElement('dialog');
    other.id = 'settings-dialog';
    other.setAttribute('open', '');
    document.body.appendChild(other);
    const readsBefore = s.read.mock.calls.length;
    document.getElementById('conflict-btn-load')!.click();
    expect(s.showToast).toHaveBeenCalledWith('文档已变化，请重新对比');
    expect(s.apply).not.toHaveBeenCalled();
    expect(s.read.mock.calls.length).toBe(readsBefore);
    expect(s.tab.content).toBe('本地稿');
    expect(s.dlg.open).toBe(true);
    expect(s.dlg.getAttribute('open')).not.toBeNull();
  });

  it.each(['writing', 'saveQueue', 'fileBusy'] as const)('保存在写入或文件操作中（%s）点加载被拒绝', async field => {
    const s = setupDesktop({ dirty: true, content: '本地稿', baseline: 'fp-a' });
    s.stat.mockResolvedValue(fp('fp-b'));
    s.read.mockResolvedValue({ path: s.tab.path!, name: 'note.md', content: '磁盘 B', encoding: 'utf8', eol: 'LF' as const, fingerprint: 'fp-b' });
    await s.fire();
    if (field === 'writing') s.tab.writing = true;
    else if (field === 'saveQueue') s.tab.saveQueue = new Promise(resolve => { setTimeout(() => resolve(true), 0); });
    else s.tab.fileBusy = true;
    document.getElementById('conflict-btn-load')!.click();
    expect(s.showToast).toHaveBeenCalledWith('文档已变化，请重新对比');
    expect(s.apply).not.toHaveBeenCalled();
    expect(s.tab.content).toBe('本地稿');
    expect(s.dlg.open).toBe(true);
  });

  it('展示 B 期间文件被外部删除：对比框立即关闭作废，旧加载按钮不再生效', async () => {
    const s = setupDesktop({ dirty: true, content: '本地稿', baseline: 'fp-a' });
    s.stat.mockResolvedValue(fp('fp-b'));
    s.read.mockResolvedValue({ path: s.tab.path!, name: 'note.md', content: '磁盘 B', encoding: 'utf8', eol: 'LF' as const, fingerprint: 'fp-b' });
    await s.fire();
    expect(s.dlg.open).toBe(true);
    s.stat.mockResolvedValue(gone);
    await s.fire('removed');
    expect(s.dlg.open).toBe(false);
    expect(s.tab.missingOnDisk).toBe(true);
    expect(s.tab.externalChange).toBe('removed');
    expect(s.banner().classList.contains('hidden')).toBe(false);
    expect(s.banner().dataset.kind).toBe('removed');
    const readsBefore = s.read.mock.calls.length;
    document.getElementById('conflict-btn-load')!.click();
    await Promise.resolve();
    expect(s.apply).not.toHaveBeenCalled();
    expect(s.read.mock.calls.length).toBe(readsBefore);
    expect(s.tab.content).toBe('本地稿');
  });
});

describe('H2 备份后指纹复核失败立即中止', () => {
  const B = (s: ReturnType<typeof setupDesktop>) => ({
    path: s.tab.path!, name: 'note.md', content: '磁盘 B', encoding: 'utf8', eol: 'LF' as const, fingerprint: 'fp-b',
  });
  it.each(['拒绝', 'null', '缺字段', '删除', '超限', '指纹变化'] as const)('横幅手动加载：备份后复核%s时停止，不替换正文也不清草稿与横幅', async mode => {
    const s = setupDesktop({ dirty: true, content: '本地稿', baseline: 'fp-a' });
    s.stat.mockResolvedValueOnce(fp('fp-b'));
    s.read.mockResolvedValue(B(s));
    await s.fire();
    expect(s.dlg.open).toBe(true);
    s.dlg.close();
    expect(s.banner().classList.contains('hidden')).toBe(false);
    s.stat.mockReset();
    if (mode === '拒绝') s.stat.mockRejectedValueOnce('[READ_FAILED] 网络断开');
    else if (mode === 'null') s.stat.mockResolvedValueOnce(null);
    else if (mode === '缺字段') s.stat.mockResolvedValueOnce({ exists: true, fingerprint: 'fp-b', diskBytes: 12 } as unknown as FileFingerprintResp);
    else if (mode === '删除') s.stat.mockResolvedValueOnce(gone);
    else if (mode === '超限') s.stat.mockResolvedValueOnce(huge);
    else s.stat.mockResolvedValueOnce(fp('fp-c'));
    document.getElementById('ext-btn-primary')!.click();
    await vi.waitFor(() => expect(s.showToast).toHaveBeenCalled());
    expect(s.snap).toHaveBeenCalledWith(s.tab.path, '本地稿', 'backup');
    expect(s.apply).not.toHaveBeenCalled();
    expect(s.tab.content).toBe('本地稿');
    expect(s.tab.dirty).toBe(true);
    expect(s.tab.diskFingerprint).toBe('fp-a');
    expect(s.tab.externalBlocked).toBe(true);
    expect(s.banner().classList.contains('hidden')).toBe(false);
    expect(s.banner().dataset.kind).toBe('modified');
    const toasts = s.showToast.mock.calls.flat().join('\n');
    if (mode === '拒绝' || mode === 'null' || mode === '缺字段') {
      expect(toasts).toContain('无法核对');
      expect(toasts).not.toContain('删除');
    } else if (mode === '删除') {
      expect(toasts).toContain('删除');
    } else if (mode === '超限') {
      expect(toasts).toContain('10 MB');
    } else {
      expect(toasts).toContain('磁盘版本又有更新');
    }
  });

  it('对比框内点加载：备份后复核拒绝时停止加载，提示无法核对而不是删除', async () => {
    const s = setupDesktop({ dirty: true, content: '本地稿', baseline: 'fp-a' });
    s.stat.mockResolvedValueOnce(fp('fp-b'));
    s.read.mockResolvedValue(B(s));
    await s.fire();
    expect(s.dlg.open).toBe(true);
    s.stat.mockReset();
    s.stat.mockRejectedValueOnce('[READ_FAILED] 网络断开');
    document.getElementById('conflict-btn-load')!.click();
    await vi.waitFor(() => expect(s.stat).toHaveBeenCalledTimes(1));
    expect(s.apply).not.toHaveBeenCalled();
    expect(s.tab.content).toBe('本地稿');
    expect(s.tab.dirty).toBe(true);
    expect(s.banner().classList.contains('hidden')).toBe(false);
    const toasts = s.showToast.mock.calls.flat().join('\n');
    expect(toasts).toContain('无法核对');
    expect(toasts).not.toContain('删除');
  });

  it('干净文档自动加载：备份后复核拒绝时保留原文与横幅，之后可重新核对加载', async () => {
    const s = setupDesktop({ baseline: 'fp-a', content: '旧正文' });
    const fileB = { path: s.tab.path!, name: 'note.md', content: '新正文', encoding: 'utf8', eol: 'LF' as const, fingerprint: 'fp-b' };
    s.stat.mockResolvedValueOnce(fp('fp-b')).mockRejectedValueOnce('[READ_FAILED] 网络断开');
    s.read.mockResolvedValue(fileB);
    await s.fire();
    expect(s.snap).toHaveBeenCalledWith(s.tab.path, '旧正文', 'backup');
    expect(s.apply).not.toHaveBeenCalled();
    expect(s.tab.content).toBe('旧正文');
    expect(s.tab.diskFingerprint).toBe('fp-a');
    expect(s.tab.externalBlocked).toBe(true);
    expect(s.banner().classList.contains('hidden')).toBe(false);
    expect(s.banner().dataset.kind).toBe('modified');
    const toasts = s.showToast.mock.calls.flat().join('\n');
    expect(toasts).toContain('无法核对');
    expect(toasts).not.toContain('删除');
    // 下一次核对指纹一致时仍可正常静默加载
    s.stat.mockResolvedValue(fp('fp-b'));
    await s.fire();
    expect(s.apply).toHaveBeenCalledWith(s.tab, fileB, false, '旧正文', 0, true);
    expect(s.tab.content).toBe('新正文');
  });
});

describe('H3 缺失状态与用户忽略分开记录', () => {
  it('未忽略的删除在原样重建后解除阻塞并通知恢复自动保存', async () => {
    const s = setupDesktop({ dirty: true, content: '本地稿', baseline: 'fp-a' });
    s.stat.mockResolvedValue(gone);
    await s.fire();
    expect(s.tab.missingOnDisk).toBe(true);
    expect(s.tab.externalBlocked).toBe(true);
    s.stat.mockResolvedValue(fp('fp-a'));
    await s.fire();
    expect(s.tab.missingOnDisk).toBe(false);
    expect(s.tab.externalChange).toBeNull();
    expect(s.tab.externalBlocked).toBe(false);
    expect(s.banner().classList.contains('hidden')).toBe(true);
    expect(s.unblocked).toContain(s.tab);
  });

  it('用户明确忽略删除后原样重建：只清缺失提示，阻塞保留且绝不通知恢复自动保存', async () => {
    const s = setupDesktop({ dirty: true, content: '本地稿', baseline: 'fp-a' });
    s.stat.mockResolvedValue(gone);
    await s.fire();
    document.getElementById('ext-btn-ignore')!.click();
    expect(s.banner().classList.contains('hidden')).toBe(true);
    expect(s.tab.missingOnDisk).toBe(true);
    s.stat.mockResolvedValue(fp('fp-a'));
    await s.fire();
    expect(s.tab.missingOnDisk).toBe(false);
    expect(s.tab.externalChange).toBeNull();
    expect(s.tab.dirty).toBe(true);
    expect(s.tab.content).toBe('本地稿');
    expect(s.tab.externalBlocked).toBe(true);
    expect(s.banner().classList.contains('hidden')).toBe(true);
    expect(s.unblocked).not.toContain(s.tab);
    // 再次聚焦同指纹仍保持阻塞，不会偷偷解除
    await checkActiveOnFocus();
    expect(s.tab.externalBlocked).toBe(true);
    expect(s.unblocked).not.toContain(s.tab);
  });

  it('忽略过的版本即使文档变干净也不自动加载', async () => {
    const s = setupDesktop({ dirty: true, content: '本地稿', baseline: 'fp-a' });
    s.stat.mockResolvedValue(fp('fp-b'));
    s.read.mockResolvedValue({ path: s.tab.path!, name: 'note.md', content: '磁盘 B', encoding: 'utf8', eol: 'LF' as const, fingerprint: 'fp-b' });
    await s.fire();
    s.dlg.close();
    document.getElementById('ext-btn-ignore')!.click();
    // 用户把本地改动撤销回已保存内容
    s.tab.content = '原稿';
    s.tab.savedContent = '原稿';
    s.tab.dirty = false;
    s.tab.editRevision = (s.tab.editRevision ?? 0) + 1;
    s.read.mockClear();
    await checkActiveOnFocus();
    expect(s.read).not.toHaveBeenCalled();
    expect(s.apply).not.toHaveBeenCalled();
    expect(s.tab.content).toBe('原稿');
    expect(s.tab.externalBlocked).toBe(true);
    expect(s.banner().classList.contains('hidden')).toBe(true);
  });

  it('用户明确加载磁盘版本后解除忽略阻塞并恢复正常处理', async () => {
    const s = setupDesktop({ dirty: true, content: '本地稿', baseline: 'fp-a' });
    const readB = { path: s.tab.path!, name: 'note.md', content: '磁盘 B', encoding: 'utf8', eol: 'LF' as const, fingerprint: 'fp-b' };
    const readC = { path: s.tab.path!, name: 'note.md', content: '磁盘 C', encoding: 'utf8', eol: 'LF' as const, fingerprint: 'fp-c' };
    s.stat.mockResolvedValue(fp('fp-b'));
    s.read.mockResolvedValue(readB);
    await s.fire();
    s.dlg.close();
    document.getElementById('ext-btn-ignore')!.click();
    expect(s.tab.externalBlocked).toBe(true);
    // 磁盘出现更新的 C：横幅重新出现，用户点横幅「加载磁盘版本」明确确认
    s.stat.mockResolvedValue(fp('fp-c'));
    s.read.mockResolvedValue(readC);
    await s.fire();
    expect(s.dlg.open).toBe(true);
    s.dlg.close();
    expect(s.banner().classList.contains('hidden')).toBe(false);
    s.unblocked.length = 0;
    document.getElementById('ext-btn-primary')!.click();
    await vi.waitFor(() => expect(s.apply).toHaveBeenCalledWith(s.tab, readC, true, '本地稿', 0));
    expect(s.tab.content).toBe('磁盘 C');
    expect(s.tab.externalBlocked).toBe(false);
    expect(s.tab.externalChange).toBeNull();
  });
});

describe('H4 换路径与探测归属', () => {
  it('探测期间换路径后迟到的成功结果直接丢弃，不污染新路径', async () => {
    const s = setupDesktop({ dirty: true, content: '本地稿', baseline: 'fp-a' });
    let finishStat!: (value: FileFingerprintResp) => void;
    s.stat.mockImplementationOnce(() => new Promise(resolve => { finishStat = resolve; }));
    const pending = s.fire();
    await vi.waitFor(() => expect(s.stat).toHaveBeenCalled());
    // 另存为换到新路径并重置本轮状态
    s.tab.path = 'C:/notes/new.md';
    s.tab.diskFingerprint = 'fp-new';
    resetExternalSyncState(s.tab);
    finishStat(fp('fp-b'));
    await pending;
    expect(s.read).not.toHaveBeenCalled();
    expect(s.apply).not.toHaveBeenCalled();
    expect(s.tab.externalBlocked).toBeFalsy();
    expect(s.tab.externalChange).toBeNull();
    expect(s.tab.missingOnDisk).toBe(false);
    expect(s.showToast).not.toHaveBeenCalled();
    expect(isExternalProbePending(s.tab)).toBe(false);
  });

  it('旧路径探测迟到拒绝在换路径后丢弃，绝不把新路径标成被阻塞或待核对', async () => {
    const s = setupDesktop({ dirty: true, content: '本地稿', baseline: 'fp-a' });
    let rejectStat!: (err: unknown) => void;
    s.stat.mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectStat = reject; }));
    const pending = s.fire();
    await vi.waitFor(() => expect(s.stat).toHaveBeenCalled());
    s.tab.path = 'C:/notes/new.md';
    s.tab.diskFingerprint = 'fp-new';
    resetExternalSyncState(s.tab);
    rejectStat('[READ_FAILED] 网络断开');
    await pending;
    expect(s.tab.externalBlocked).toBeFalsy();
    expect(isExternalProbePending(s.tab)).toBe(false);
    expect(s.tab.missingOnDisk).toBe(false);
    expect(s.tab.externalChange).toBeNull();
    expect(s.showToast).not.toHaveBeenCalled();
    expect(s.renderTabBar).not.toHaveBeenCalled();
  });

  it('保存途中旧路径的通知在新路径保存完成后按新路径核对，不把旧冲突带过去', async () => {
    const s = setupDesktop({ dirty: true, content: '本地稿', baseline: 'fp-a' });
    s.tab.saveQueue = new Promise(resolve => { setTimeout(() => resolve(true), 0); });
    s.tab.writing = true;
    await s.fire();
    expect(s.stat).not.toHaveBeenCalled();
    // 另存为写入成功：换路径、重置旧状态、登记按新路径核对
    s.tab.path = 'C:/notes/new.md';
    s.tab.diskFingerprint = 'fp-new';
    s.tab.content = '本地稿';
    s.tab.dirty = false;
    s.tab.writing = false;
    s.tab.saveQueue = undefined;
    resetExternalSyncState(s.tab);
    requestVerifyAfterSave(s.tab);
    s.stat.mockResolvedValueOnce({ exists: true, fingerprint: 'fp-new', diskBytes: 12, tooLarge: false });
    notifySaveSettled(s.tab);
    await vi.waitFor(() => expect(s.stat).toHaveBeenCalledWith('C:/notes/new.md'));
    expect(s.read).not.toHaveBeenCalled();
    expect(s.tab.externalBlocked).toBeFalsy();
    expect(s.tab.externalChange).toBeNull();
    expect(isExternalProbePending(s.tab)).toBe(false);
  });
});

describe('H5 待核对通知在保存或文件操作结束后可靠消费', () => {
  it('保存队列清空前的聚焦核对不会被重置本轮冲突记录抹掉', async () => {
    const s = setupDesktop({ dirty: true, content: '已保存稿', baseline: 'fp-a' });
    s.tab.saveQueue = new Promise(resolve => { setTimeout(() => resolve(true), 0); });
    s.tab.writing = true;
    await checkActiveOnFocus();
    expect(s.stat).not.toHaveBeenCalled();
    // 保存成功：先重置本轮冲突记录，再等队列真正清空
    s.tab.diskFingerprint = 'fp-written';
    s.tab.content = '新写入';
    s.tab.dirty = false;
    resetExternalSyncState(s.tab);
    expect(s.stat).not.toHaveBeenCalled();
    s.tab.writing = false;
    s.tab.saveQueue = undefined;
    s.stat.mockResolvedValueOnce(fp('fp-written'));
    notifySaveSettled(s.tab);
    await vi.waitFor(() => expect(s.stat).toHaveBeenCalledWith(s.tab.path));
    expect(s.read).not.toHaveBeenCalled();
    expect(isExternalProbePending(s.tab)).toBe(false);
  });

  it('文件操作解除 fileBusy 后消费待核对通知，核实一致才恢复自动保存', async () => {
    const s = setupDesktop({ dirty: true, content: '本地稿', baseline: 'fp-a' });
    s.tab.fileBusy = true;
    await s.fire();
    expect(s.stat).not.toHaveBeenCalled();
    expect(isExternalProbePending(s.tab)).toBe(true);
    s.tab.fileBusy = false;
    s.stat.mockResolvedValueOnce(fp('fp-a'));
    notifySaveSettled(s.tab);
    await vi.waitFor(() => expect(s.stat).toHaveBeenCalledTimes(1));
    expect(isExternalProbePending(s.tab)).toBe(false);
    expect(s.tab.externalBlocked).toBeFalsy();
    expect(s.unblocked).toContain(s.tab);
  });

  it('改名失败恢复原路径后：待核对通知在解除 fileBusy 后按归属核实并解除临时锁', async () => {
    const s = setupDesktop({ dirty: true, content: '本地稿', baseline: 'fp-a' });
    s.tab.fileBusy = true;
    await s.fire();
    expect(s.stat).not.toHaveBeenCalled();
    // 改名失败：路径未变，fileBusy 解除后补查
    s.tab.fileBusy = false;
    s.stat.mockResolvedValueOnce(fp('fp-b'));
    s.read.mockResolvedValue({ path: s.tab.path!, name: 'note.md', content: '磁盘 B', encoding: 'utf8', eol: 'LF' as const, fingerprint: 'fp-b' });
    notifySaveSettled(s.tab);
    await vi.waitFor(() => expect(s.stat).toHaveBeenCalledWith(s.tab.path));
    await vi.waitFor(() => expect(s.dlg.open).toBe(true));
    expect(s.tab.externalBlocked).toBe(true);
    expect(s.tab.content).toBe('本地稿');
  });
});

describe('H6 保存中收到真实外部冲突', () => {
  const finishSaveWithConflict = async (s: ReturnType<typeof setupDesktop>, content: string) => {
    s.tab.saveQueue = new Promise(resolve => { setTimeout(() => resolve(true), 0); });
    s.tab.writing = true;
    await s.fire();
    expect(s.stat).not.toHaveBeenCalled();
    s.tab.diskFingerprint = 'fp-written';
    s.tab.savedContent = content;
    s.tab.content = content;
    s.tab.dirty = false;
    s.tab.writing = false;
    s.tab.saveQueue = undefined;
    noteSaveConflictPending(s.tab);
    s.stat.mockResolvedValueOnce(fp('fp-foreign'));
    notifySaveSettled(s.tab);
    await vi.waitFor(() => expect(s.stat).toHaveBeenCalled());
  };

  it('无新输入时保留手动入口；忽略后切回窗口遇到相同指纹保持横幅隐藏且自动保存仍锁定', async () => {
    const s = setupDesktop({ dirty: true, content: '已写入', baseline: 'fp-a' });
    await finishSaveWithConflict(s, '已写入');
    expect(s.tab.externalChange).toBe('modified');
    expect(s.tab.externalBlocked).toBe(true);
    expect(s.banner().classList.contains('hidden')).toBe(false);
    expect(s.read).not.toHaveBeenCalled();
    // 用户忽略当前外部指纹
    document.getElementById('ext-btn-ignore')!.click();
    expect(s.banner().classList.contains('hidden')).toBe(true);
    expect(s.tab.externalBlocked).toBe(true);
    // 切回窗口遇到同一指纹：不重弹横幅，不读正文
    s.stat.mockResolvedValue(fp('fp-foreign'));
    await checkActiveOnFocus();
    expect(s.banner().classList.contains('hidden')).toBe(true);
    expect(s.dlg.open).toBe(false);
    expect(s.read).not.toHaveBeenCalled();
    expect(s.tab.externalBlocked).toBe(true);
    // 忽略后继续输入再切回：同一指纹仍不弹横幅也不弹对比
    s.editTo('忽略后又写');
    s.stat.mockResolvedValue(fp('fp-foreign'));
    await checkActiveOnFocus();
    expect(s.banner().classList.contains('hidden')).toBe(true);
    expect(s.dlg.open).toBe(false);
    expect(s.read).not.toHaveBeenCalled();
    expect(s.tab.content).toBe('忽略后又写');
    expect(s.tab.externalBlocked).toBe(true);
  });

  it('保存期间已继续输入：写入成功后按新脏稿走正常对比并自动弹出差异', async () => {
    const s = setupDesktop({ dirty: true, content: '已写入', baseline: 'fp-a' });
    const readC = { path: s.tab.path!, name: 'note.md', content: '磁盘 C', encoding: 'utf8', eol: 'LF' as const, fingerprint: 'fp-foreign' };
    s.tab.saveQueue = new Promise(resolve => { setTimeout(() => resolve(true), 0); });
    s.tab.writing = true;
    await s.fire();
    s.tab.diskFingerprint = 'fp-written';
    s.tab.savedContent = '已写入';
    s.tab.content = '保存期间继续写的新稿';
    s.tab.dirty = true;
    s.tab.editRevision = (s.tab.editRevision ?? 0) + 1;
    s.tab.writing = false;
    s.tab.saveQueue = undefined;
    noteSaveConflictPending(s.tab);
    s.stat.mockResolvedValueOnce(fp('fp-foreign'));
    s.read.mockResolvedValue(readC);
    notifySaveSettled(s.tab);
    await vi.waitFor(() => expect(s.dlg.open).toBe(true));
    expect(s.read).toHaveBeenCalledWith(s.tab.path, true);
    expect(document.getElementById('conflict-diff')!.textContent).toContain('磁盘 C');
    expect(s.tab.content).toBe('保存期间继续写的新稿');
    expect(s.tab.dirty).toBe(true);
    expect(s.tab.externalBlocked).toBe(true);
    expect(s.banner().classList.contains('hidden')).toBe(false);
    expect(s.banner().dataset.kind).toBe('modified');
    // 关闭并忽略同一指纹：继续输入后切回窗口不重弹横幅也不弹对比
    s.dlg.close();
    document.getElementById('ext-btn-ignore')!.click();
    expect(s.banner().classList.contains('hidden')).toBe(true);
    s.editTo('又写了一版');
    s.stat.mockResolvedValue(fp('fp-foreign'));
    await checkActiveOnFocus();
    expect(s.banner().classList.contains('hidden')).toBe(true);
    expect(s.dlg.open).toBe(false);
    expect(s.tab.externalBlocked).toBe(true);
  });
});

describe('H7 阻塞解除后按当时最新状态补查', () => {
  it('干净文档受阻期间收到外改：保留待复核，解除后重新核对并静默重载', async () => {
    const s = setupDesktop({ baseline: 'fp-a', content: '旧正文', blocked: true });
    const fileB = { path: s.tab.path!, name: 'note.md', content: '磁盘新正文', encoding: 'utf8', eol: 'LF' as const, fingerprint: 'fp-b' };
    s.stat.mockResolvedValue(fp('fp-b'));
    s.read.mockResolvedValue(fileB);
    await s.fire();
    expect(s.read).not.toHaveBeenCalled();
    expect(s.apply).not.toHaveBeenCalled();
    expect(s.tab.content).toBe('旧正文');
    expect(s.banner().classList.contains('hidden')).toBe(false);
    expect(s.banner().dataset.kind).toBe('modified');
    // 仍受阻时唤醒不动作
    wakeExternalSyncActions();
    await Promise.resolve();
    expect(s.apply).not.toHaveBeenCalled();
    // 解除阻塞：按最新状态重新核实，依然干净所以静默重载
    s.setBlocked(false);
    wakeExternalSyncActions();
    await vi.waitFor(() => expect(s.apply).toHaveBeenCalledWith(s.tab, fileB, false, '旧正文', 0, true));
    expect(s.tab.content).toBe('磁盘新正文');
    expect(s.tab.externalBlocked).toBe(false);
    expect(s.snap).toHaveBeenCalledWith(s.tab.path, '旧正文', 'backup');
  });

  it('干净文档受阻后用户已输入变成脏稿：解除后改走脏稿冲突对比，不自动覆盖', async () => {
    const s = setupDesktop({ baseline: 'fp-a', content: '旧正文', blocked: true });
    s.stat.mockResolvedValue(fp('fp-b'));
    s.read.mockResolvedValue({ path: s.tab.path!, name: 'note.md', content: '磁盘新正文', encoding: 'utf8', eol: 'LF' as const, fingerprint: 'fp-b' });
    await s.fire();
    expect(s.read).not.toHaveBeenCalled();
    s.editTo('用户刚打的字');
    s.setBlocked(false);
    wakeExternalSyncActions();
    await vi.waitFor(() => expect(s.dlg.open).toBe(true));
    expect(s.read).toHaveBeenCalledWith(s.tab.path, true);
    expect(s.apply).not.toHaveBeenCalled();
    expect(s.snap).not.toHaveBeenCalled();
    expect(s.tab.content).toBe('用户刚打的字');
    expect(s.tab.dirty).toBe(true);
    expect(s.banner().classList.contains('hidden')).toBe(false);
  });

  it('未提交 HTML 的文档遇到外改只保留横幅，待办留到表单结束后再判断', async () => {
    const s = setupDesktop({ baseline: 'fp-a', content: '<div>旧稿</div>', blocked: true, html: true });
    s.stat.mockResolvedValue(fp('fp-b'));
    s.read.mockResolvedValue({ path: s.tab.path!, name: 'note.md', content: '磁盘新正文', encoding: 'utf8', eol: 'LF' as const, fingerprint: 'fp-b' });
    await s.fire();
    expect(s.read).not.toHaveBeenCalled();
    expect(s.apply).not.toHaveBeenCalled();
    expect(s.dlg.open).toBe(false);
    expect(s.banner().classList.contains('hidden')).toBe(false);
    expect(s.banner().dataset.kind).toBe('modified');
  });

  it('干净文档读盘途中新开弹窗：中止应用并挂起，弹窗关闭后再核实应用', async () => {
    const s = setupDesktop({ baseline: 'fp-a', content: '旧正文' });
    const fileB = { path: s.tab.path!, name: 'note.md', content: '磁盘新正文', encoding: 'utf8', eol: 'LF' as const, fingerprint: 'fp-b' };
    s.stat.mockResolvedValue(fp('fp-b'));
    let finishRead!: (file: ReadFileResp) => void;
    s.read.mockImplementationOnce(() => new Promise(resolve => { finishRead = resolve; }));
    s.read.mockResolvedValue(fileB);
    const run = s.fire();
    await vi.waitFor(() => expect(s.read).toHaveBeenCalledTimes(1));
    // 读盘等待期间打开了别的模态框
    s.setBlocked(true);
    finishRead(fileB);
    await run;
    expect(s.apply).not.toHaveBeenCalled();
    expect(s.tab.content).toBe('旧正文');
    expect(s.banner().classList.contains('hidden')).toBe(false);
    expect(s.banner().dataset.kind).toBe('modified');
    // 弹窗关闭后重新核对并应用
    s.setBlocked(false);
    wakeExternalSyncActions();
    await vi.waitFor(() => expect(s.apply).toHaveBeenCalledWith(s.tab, fileB, false, '旧正文', 0, true));
    expect(s.tab.content).toBe('磁盘新正文');
  });
});

describe('M3 聚焦/激活首次读到缺失的 100ms 短复核', () => {
  it('首次缺失、100ms 后恢复可读：不误报删除', async () => {
    vi.useFakeTimers();
    const s = setupDesktop({ baseline: 'fp-a', content: '本地稿', dirty: true });
    s.stat.mockResolvedValueOnce(gone).mockResolvedValueOnce(fp('fp-a'));
    const run = checkActiveOnFocus();
    await vi.advanceTimersByTimeAsync(0);
    expect(s.stat).toHaveBeenCalledTimes(1);
    expect(s.tab.missingOnDisk).toBe(false);
    await vi.advanceTimersByTimeAsync(50);
    expect(s.tab.missingOnDisk).toBe(false);
    await vi.advanceTimersByTimeAsync(50);
    await run;
    expect(s.stat).toHaveBeenCalledTimes(2);
    expect(s.tab.missingOnDisk).toBe(false);
    expect(s.tab.externalBlocked).toBeFalsy();
    expect(s.tab.externalChange).toBeNull();
    expect(s.banner().classList.contains('hidden')).toBe(true);
  });

  it('100ms 后再次核对仍缺失才进入 removed 状态', async () => {
    vi.useFakeTimers();
    const s = setupDesktop({ baseline: 'fp-a', content: '本地稿', dirty: true });
    s.stat.mockResolvedValue(gone);
    const run = checkActiveOnFocus();
    await vi.advanceTimersByTimeAsync(99);
    expect(s.tab.missingOnDisk).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await run;
    expect(s.stat).toHaveBeenCalledTimes(2);
    expect(s.tab.missingOnDisk).toBe(true);
    expect(s.tab.externalChange).toBe('removed');
    expect(s.tab.externalBlocked).toBe(true);
    expect(s.banner().dataset.kind).toBe('removed');
  });

  it('短复核等待期间切去别的标签：取消复核且不标记旧页删除', async () => {
    vi.useFakeTimers();
    const s = setupDesktop({ baseline: 'fp-a', content: '本地稿', dirty: true });
    s.stat.mockResolvedValue(gone);
    const run = checkActiveOnFocus();
    await vi.advanceTimersByTimeAsync(50);
    s.setActive(s.other);
    s.bumpActivation();
    await vi.advanceTimersByTimeAsync(100);
    await run;
    expect(s.stat).toHaveBeenCalledTimes(1);
    expect(s.tab.missingOnDisk).toBe(false);
    expect(s.tab.externalChange).toBeNull();
    expect(s.tab.externalBlocked).toBeFalsy();
  });

  it('短复核等待期间收到新的系统通知：取消旧复核，由新通知结果接管', async () => {
    vi.useFakeTimers();
    const s = setupDesktop({ baseline: 'fp-a', content: '本地稿', dirty: true });
    s.stat.mockResolvedValueOnce(gone).mockResolvedValue(fp('fp-a'));
    const run = checkActiveOnFocus();
    await vi.advanceTimersByTimeAsync(50);
    const notified = s.fire();
    await vi.advanceTimersByTimeAsync(100);
    await Promise.all([run, notified]);
    expect(s.tab.missingOnDisk).toBe(false);
    expect(s.tab.externalChange).toBeNull();
    expect(s.tab.externalBlocked).toBeFalsy();
    expect(isExternalProbePending(s.tab)).toBe(false);
  });

  it('激活标签的探测同样先短复核，恢复可读时不标记删除', async () => {
    vi.useFakeTimers();
    const s = setupDesktop({ baseline: 'fp-a', content: '本地稿', dirty: true });
    s.stat.mockResolvedValueOnce(gone).mockResolvedValueOnce(fp('fp-a'));
    probeTabOnActivate(s.tab);
    await vi.advanceTimersByTimeAsync(0);
    expect(s.stat).toHaveBeenCalledTimes(1);
    expect(s.tab.missingOnDisk).toBe(false);
    await vi.advanceTimersByTimeAsync(100);
    expect(s.stat).toHaveBeenCalledTimes(2);
    expect(s.tab.missingOnDisk).toBe(false);
    expect(s.tab.externalChange).toBeNull();
  });
});

describe('M4 聚焦/激活探测等待期间切页则丢弃，系统通知照常保护', () => {
  it.each(['聚焦', '激活', '切回原页', '同时收到通知'])('R2-8 保存中登记%s，切页后只处理真实通知', async mode => {
    const s = setupDesktop({ dirty: mode === '同时收到通知' });
    s.tab.writing = true;
    s.stat.mockResolvedValue(fp('fp-b'));
    if (mode === '激活') probeTabOnActivate(s.tab);
    else await checkActiveOnFocus();
    if (mode === '同时收到通知') await s.fire();
    s.setActive(s.other);
    s.bumpActivation();
    if (mode === '切回原页') { s.activate(); s.bumpActivation(); }
    s.tab.writing = false;
    notifySaveSettled(s.tab);
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(s.stat).toHaveBeenCalledTimes(mode === '同时收到通知' ? 1 : 0);
    expect(s.tab.externalChange).toBe(mode === '同时收到通知' ? 'modified' : null);
    expect(s.read).not.toHaveBeenCalled();
    expect(s.apply).not.toHaveBeenCalled();
  });

  it('聚焦探测等待期间切去别的标签：旧结果丢弃，不再操作旧页', async () => {
    const s = setupDesktop({ baseline: 'fp-a', content: '旧正文' });
    let finishStat!: (value: FileFingerprintResp) => void;
    s.stat.mockImplementationOnce(() => new Promise(resolve => { finishStat = resolve; }));
    const run = checkActiveOnFocus();
    await vi.waitFor(() => expect(s.stat).toHaveBeenCalled());
    s.setActive(s.other);
    s.bumpActivation();
    finishStat(fp('fp-b'));
    await run;
    expect(s.read).not.toHaveBeenCalled();
    expect(s.apply).not.toHaveBeenCalled();
    expect(s.tab.externalChange).toBeNull();
    expect(s.tab.externalBlocked).toBeFalsy();
    expect(s.tab.externalEventSeq).toBe(0);
    expect(s.banner().classList.contains('hidden')).toBe(true);
  });

  it('激活探测等待期间切去别的标签：旧结果丢弃', async () => {
    const s = setupDesktop({ baseline: 'fp-a', content: '旧正文' });
    let finishStat!: (value: FileFingerprintResp) => void;
    s.stat.mockImplementationOnce(() => new Promise(resolve => { finishStat = resolve; }));
    probeTabOnActivate(s.tab);
    await vi.waitFor(() => expect(s.stat).toHaveBeenCalled());
    s.setActive(s.other);
    s.setActive(s.tab);
    s.setActive(s.other);
    s.bumpActivation();
    finishStat(fp('fp-b'));
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(s.read).not.toHaveBeenCalled();
    expect(s.apply).not.toHaveBeenCalled();
    expect(s.tab.externalChange).toBeNull();
    expect(s.tab.externalBlocked).toBeFalsy();
  });

  it('系统 watcher 推送的探测在等待期间切页：仍照常保护后台脏标签并记录版本', async () => {
    const s = setupDesktop({ dirty: true, content: '本地稿', baseline: 'fp-a' });
    let finishStat!: (value: FileFingerprintResp) => void;
    s.stat.mockImplementationOnce(() => new Promise(resolve => { finishStat = resolve; }));
    const run = s.fire();
    await vi.waitFor(() => expect(s.stat).toHaveBeenCalled());
    s.setActive(s.other);
    s.bumpActivation();
    finishStat(fp('fp-b'));
    await run;
    expect(s.read).not.toHaveBeenCalled();
    expect(s.apply).not.toHaveBeenCalled();
    expect(s.tab.externalBlocked).toBe(true);
    expect(s.tab.externalChange).toBe('modified');
    expect(s.tab.content).toBe('本地稿');
  });
});

describe('M5 探测已知磁盘达到大文件门槛时跳过全文读取', () => {
  it('恰好 2,000,000 字节：脏稿不读正文，直接保留横幅', async () => {
    const s = setupDesktop({ dirty: true, content: '本地稿', baseline: 'fp-a' });
    s.stat.mockResolvedValue({ exists: true, fingerprint: 'fp-b', diskBytes: 2_000_000, tooLarge: false });
    await s.fire();
    expect(s.read).not.toHaveBeenCalled();
    expect(s.dlg.open).toBe(false);
    expect(s.tab.externalBlocked).toBe(true);
    expect(s.tab.externalChange).toBe('modified');
    expect(s.banner().classList.contains('hidden')).toBe(false);
    expect(s.banner().dataset.kind).toBe('modified');
    expect(s.tab.content).toBe('本地稿');
  });

  it('磁盘小于 2MB 但解码后越线：仍尝试 smallOnly 读取并被拒绝，保留横幅', async () => {
    const s = setupDesktop({ dirty: true, content: '本地稿', baseline: 'fp-a' });
    s.stat.mockResolvedValue({ exists: true, fingerprint: 'fp-b', diskBytes: 1_500_000, tooLarge: false });
    // 真实 bridge 的 readTextFile(smallOnly=true) 会在解码后超过大文件门槛时拒绝
    s.read.mockRejectedValueOnce('[LARGE_FILE] 请手动打开这篇大文件');
    await s.fire();
    expect(s.read).toHaveBeenCalledWith(s.tab.path, true);
    expect(s.dlg.open).toBe(false);
    expect(s.tab.externalBlocked).toBe(true);
    expect(s.banner().classList.contains('hidden')).toBe(false);
    expect(s.showToast).toHaveBeenCalledWith(expect.stringContaining('读取磁盘版本失败'));
    expect(s.tab.content).toBe('本地稿');
  });

  it('磁盘小于 2MB 且解码后未超限：正常读取并自动弹出对比', async () => {
    const s = setupDesktop({ dirty: true, content: '本地稿', baseline: 'fp-a' });
    s.stat.mockResolvedValue({ exists: true, fingerprint: 'fp-b', diskBytes: 1_999_999, tooLarge: false });
    s.read.mockResolvedValue({ path: s.tab.path!, name: 'note.md', content: '磁盘 B', encoding: 'utf8', eol: 'LF' as const, fingerprint: 'fp-b', diskBytes: 12 });
    await s.fire();
    expect(s.read).toHaveBeenCalledWith(s.tab.path, true);
    expect(s.dlg.open).toBe(true);
  });
});

describe('M1 单文件监听按路径串行登记与释放', () => {
  it('慢注册期间释放监听不会抢跑：先完成 watch 再 unwatch', async () => {
    let releaseWatchCall!: () => void;
    const watchFile = vi.spyOn(bridge, 'watchFile').mockImplementationOnce(() => new Promise<void>(resolve => { releaseWatchCall = resolve; }));
    const unwatchFile = vi.spyOn(bridge, 'unwatchFile').mockResolvedValue(undefined);
    retainWatch('/watch/slow.md');
    const releasing = releaseWatch('/watch/slow.md');
    await Promise.resolve();
    await Promise.resolve();
    expect(watchFile).toHaveBeenCalledTimes(1);
    expect(unwatchFile).not.toHaveBeenCalled();
    releaseWatchCall();
    await releasing;
    expect(unwatchFile).toHaveBeenCalledTimes(1);
    expect(unwatchFile).toHaveBeenCalledWith('/watch/slow.md');
    expect(watchFile.mock.invocationCallOrder[0]).toBeLessThan(unwatchFile.mock.invocationCallOrder[0]);
  });

  it('同一路径多个标签共用只注册一次，全部释放才取消', async () => {
    const watchFile = vi.spyOn(bridge, 'watchFile').mockResolvedValue(undefined);
    const unwatchFile = vi.spyOn(bridge, 'unwatchFile').mockResolvedValue(undefined);
    retainWatch('/watch/shared.md');
    retainWatch('/watch/shared.md');
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(watchFile).toHaveBeenCalledTimes(1);
    await releaseWatch('/watch/shared.md');
    expect(unwatchFile).not.toHaveBeenCalled();
    await releaseWatch('/watch/shared.md');
    expect(unwatchFile).toHaveBeenCalledTimes(1);
    expect(unwatchFile).toHaveBeenCalledWith('/watch/shared.md');
  });

  it('慢注册期间先释放再重新引用：watch → unwatch → watch 严格串行', async () => {
    let releaseFirst!: () => void;
    const watchFile = vi.spyOn(bridge, 'watchFile')
      .mockImplementationOnce(() => new Promise<void>(resolve => { releaseFirst = resolve; }))
      .mockResolvedValue(undefined);
    const unwatchFile = vi.spyOn(bridge, 'unwatchFile').mockResolvedValue(undefined);
    retainWatch('/watch/reopen.md');
    const releasing = releaseWatch('/watch/reopen.md');
    retainWatch('/watch/reopen.md');
    await Promise.resolve();
    await Promise.resolve();
    expect(watchFile).toHaveBeenCalledTimes(1);
    expect(unwatchFile).not.toHaveBeenCalled();
    releaseFirst();
    await releasing;
    await vi.waitFor(() => expect(watchFile).toHaveBeenCalledTimes(2));
    expect(unwatchFile).toHaveBeenCalledTimes(1);
    expect(unwatchFile.mock.invocationCallOrder[0]).toBeLessThan(watchFile.mock.invocationCallOrder[1]);
    await releaseWatch('/watch/reopen.md');
    expect(unwatchFile).toHaveBeenCalledTimes(2);
  });

  it('窗口聚焦与激活标签只为仍有引用的路径补发幂等 watchFile，不增加引用计数', async () => {
    const watchFile = vi.spyOn(bridge, 'watchFile').mockResolvedValue(undefined);
    const unwatchFile = vi.spyOn(bridge, 'unwatchFile').mockResolvedValue(undefined);
    retainWatch('/watch/keep.md');
    retainWatch('/watch/closed.md');
    await releaseWatch('/watch/closed.md');
    watchFile.mockClear();
    unwatchFile.mockClear();
    // 窗口聚焦
    const s = setupDesktop({ baseline: 'fp-a', content: '原文' });
    await checkActiveOnFocus();
    expect(watchFile).toHaveBeenCalledWith('/watch/keep.md');
    expect(watchFile.mock.calls.flat()).not.toContain('/watch/closed.md');
    expect(unwatchFile).not.toHaveBeenCalled();
    // 激活标签
    watchFile.mockClear();
    probeTabOnActivate(s.tab);
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(watchFile).toHaveBeenCalledWith('/watch/keep.md');
    expect(watchFile.mock.calls.flat()).not.toContain('/watch/closed.md');
    // 直接刷新也只处理仍有引用的路径，且引用计数不变：一次释放即可取消
    watchFile.mockClear();
    refreshReferencedWatches();
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(watchFile.mock.calls.flat()).toEqual(['/watch/keep.md']);
    await releaseWatch('/watch/keep.md');
    expect(unwatchFile).toHaveBeenCalledWith('/watch/keep.md');
  });
});
