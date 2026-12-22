import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { bridge } from '../../services/bridge';
import {
  chooseActiveTab, createSessionSaver, normalizeSession, readSessionFiles, restoreSetting,
  sameSession, SESSION_RESTORE_TIMEOUT_MS, shouldSaveAfterRestore,
} from '../session';

const snapshot = (file: string) => normalizeSession({ files: [file], activePath: file });
const a = snapshot('/a.md');
const b = snapshot('/b.md');
const c = snapshot('/c.md');

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('会话快照', () => {
  it('保留原路径和顺序，清理旧盘符、重复项、相对路径和不支持的文件', () => {
    const files = ['C:\\Note.MD', '\\\\Server\\Share\\笔记.markdown', '/Users/me/a.mdown', 'D:/a.txt'];
    expect(normalizeSession({
      workspaceDir: 'E:', activePath: 'c:/note.md',
      files: [null, false, 1, {}, 'a.md', 'C:a.md', '\\a.md', '/a.png', ...files, 'c:/note.md'],
    })).toEqual({ workspaceDir: 'E:\\', activePath: files[0], files });
    expect(normalizeSession({ workspaceDir: 'relative', files: 'bad', activePath: 1 }))
      .toEqual({ workspaceDir: null, files: [], activePath: null });
  });

  it('最多保留 20 个文件，丢弃不在标签里的激活路径', () => {
    const files = Array.from({ length: 24 }, (_, i) => `/文档/${i}.md`);
    const session = normalizeSession({ files, activePath: files[21] });
    expect(session.files).toEqual(files.slice(0, 20));
    expect(session.activePath).toBeNull();
    expect(sameSession(session, { ...session, files: [...session.files].reverse() })).toBe(false);
    expect(sameSession(session, { ...session, workspaceDir: '/' })).toBe(false);
    expect(sameSession(session, { ...session, activePath: files[0] })).toBe(false);
  });

  it('按最后成功打开的外部文件、上次激活、首个标签的顺序选择', () => {
    const tabs = [a, b, c].map(item => ({ path: item.activePath }));
    expect(chooseActiveTab(tabs, tabs[2], b.activePath)).toBe(tabs[2]);
    expect(chooseActiveTab(tabs, null, b.activePath)).toBe(tabs[1]);
    expect(chooseActiveTab(tabs, null, '/missing.md')).toBe(tabs[0]);
    expect(chooseActiveTab([], null)).toBeUndefined();
  });
});

describe('自动保存', () => {
  it('恢复时暂停，连续变更只写最后一次，重复快照不写', async () => {
    vi.useFakeTimers();
    const save = vi.fn(async () => true);
    const saver = createSessionSaver(save);
    saver.pause();
    saver.schedule(a);
    await saver.flush();
    saver.resume();
    saver.schedule(a);
    saver.schedule(b);
    await vi.advanceTimersByTimeAsync(299);
    expect(save).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(save).toHaveBeenCalledWith(b);
    saver.schedule({ ...b });
    await saver.flush();
    expect(save).toHaveBeenCalledTimes(1);
  });

  it('写入途中合并新变化，多次刷新也不能乱序', async () => {
    let finish!: (ok: boolean) => void;
    const save = vi.fn(async () => true).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const saver = createSessionSaver(save);
    saver.schedule(a);
    const first = saver.flush();
    saver.schedule(b);
    const second = saver.flush();
    saver.schedule(c);
    expect(save).toHaveBeenCalledTimes(1);
    finish(true);
    await Promise.all([first, second]);
    expect(save.mock.calls).toEqual([[a], [c]]);
  });

  it('取消时清空待写任务，旧回执不能阻止重新开启后保存', async () => {
    let finish!: (ok: boolean) => void;
    const save = vi.fn(async () => true).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const saver = createSessionSaver(save);
    saver.schedule(a);
    const first = saver.flush();
    saver.schedule(b);
    saver.cancel();
    finish(true);
    await first;
    saver.schedule(a);
    await saver.flush();
    expect(save.mock.calls).toEqual([[a], [a]]);
  });

  it('浏览器默认不写，关闭开关清空记录并拒绝迟到的写入', async () => {
    let raw = '{}';
    vi.stubGlobal('localStorage', {
      getItem: () => raw,
      setItem: (_key: string, value: string) => { raw = value; },
    });
    expect(await bridge.sessionIsOwner()).toBe(true);
    expect(await bridge.sessionSave(a)).toBe(false);
    await bridge.settingsSet(restoreSetting(true));
    expect(await bridge.sessionSave(a)).toBe(true);
    expect((await bridge.settingsGet()).lastSession).toEqual(a);
    await bridge.settingsSet(restoreSetting(false));
    expect(await bridge.sessionSave(b)).toBe(false);
    expect(await bridge.settingsGet()).toEqual({ restoreSession: false, lastSession: null });
  });
});

describe('启动读取', () => {
  it('逐个读取，结果按原顺序返回，区分缺失与临时错误', async () => {
    vi.useFakeTimers();
    let busy = 0;
    let peak = 0;
    const read = readSessionFiles(['1', '2', '3', '4', '5', '6', '7'], async path => {
      peak = Math.max(peak, ++busy);
      await new Promise(resolve => setTimeout(resolve, 10 - Number(path)));
      busy--;
      if (path === '3') throw '读取文件失败: (os error 2)';
      if (path === '6') throw '读取文件失败: (os error 32)';
      if (path === '7') throw '[MISSING] 原文件已不存在';
      return path;
    });
    await vi.runAllTimersAsync();
    const results = await read;
    expect(peak).toBe(1);
    expect(results.map(r => r.status === 'ok' ? r.value : r.status))
      .toEqual(['1', '2', 'not_found', '4', '5', 'timeout_or_error', 'not_found']);
    expect(shouldSaveAfterRestore(results.slice(0, 5), false)).toBe(true);
    expect(shouldSaveAfterRestore(results, false)).toBe(false);
  });

  it('仅原活动稿正常读取，超限与临时跳过不会误判为丢失', async () => {
    const read = vi.fn(async (path: string, small?: boolean) => {
      if (small) throw path === '/a' ? '[LARGE_FILE] 暂时跳过' : '[TOO_LARGE] ENOENT';
      return path;
    });
    const result = await readSessionFiles(['/a', '/b', '/c'], read, '/b');
    expect(read.mock.calls).toEqual([['/a', true], ['/b'], ['/c', true]]);
    expect(result.map(r => r.status)).toEqual(['large_skipped', 'ok', 'too_large']);
    expect(shouldSaveAfterRestore(result, true)).toBe(false);
  });
  it('全部超时不覆盖原记录，成功打开外部文件后可以写入', async () => {
    vi.useFakeTimers();
    const request = vi.fn(() => new Promise<never>(() => {}));
    const read = readSessionFiles(['/a.md', '/b.md', '/c.md'], request);
    await vi.advanceTimersByTimeAsync(SESSION_RESTORE_TIMEOUT_MS * 2);
    const results = await read;
    expect(request).toHaveBeenCalledTimes(2);
    expect(results.map(r => r.status)).toEqual(['timeout_or_error', 'timeout_or_error', 'timeout_or_error']);
    expect(shouldSaveAfterRestore(results, false)).toBe(false);
    expect(shouldSaveAfterRestore(results, true)).toBe(true);
  });
});

it('真实入口：找回两类草稿，保存时继续输入不关标签，排队保存最新正文后才清原草稿', async () => {
  const html = new DOMParser().parseFromString(readFileSync('index.html', 'utf8'), 'text/html');
  document.body.replaceChildren(...html.body.childNodes);
  document.querySelectorAll('dialog').forEach(dlg => {
    dlg.showModal = () => { dlg.open = true; };
    dlg.close = () => { dlg.open = false; dlg.dispatchEvent(new Event('close')); };
  });
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {} }));
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  vi.stubGlobal('requestAnimationFrame', () => 0);
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
  const path = '/notes/a.md';
  vi.spyOn(bridge, 'settingsGet').mockResolvedValue({ autoCheckUpdate: false });
  vi.spyOn(bridge, 'consumeStartupFiles').mockResolvedValue([path]);
  vi.spyOn(bridge, 'readTextFile').mockResolvedValue({ path, name: 'a.md', content: '磁盘稿', eol: 'CRLF', encoding: 'utf8' });
  vi.spyOn(bridge, 'draftList').mockResolvedValue([
    { id: 'blank', path: null, savedAt: 4, content: '  ' },
    { id: 'same', path, savedAt: 3, content: '磁盘稿' },
    { id: 'untitled', path: null, savedAt: 2, content: '未命名正文' },
    { id: 'original', path, savedAt: 1, content: '_原稿_\n\n\n保留空行' },
  ]);
  const clear = vi.spyOn(bridge, 'draftClear').mockResolvedValue(undefined);
  const result = { fingerprint: 'saved', snapshotStatus: 'saved' as const };
  const write = vi.spyOn(bridge, 'writeTextFile').mockResolvedValue(result);
  const el = (id: string) => document.getElementById(id)!;
  const save = () => window.dispatchEvent(new KeyboardEvent('keydown', { key: 's', ctrlKey: true }));
  const src = el('source-editor') as HTMLTextAreaElement;
  const edit = (text: string) => {
    src.value = text;
    src.dispatchEvent(new Event('input'));
  };
  try {
    await import('../../main');
    await vi.waitFor(() => expect(el('confirm-title').textContent).toContain('2 份'));
    el('confirm-btn-primary').click();
    await vi.waitFor(() => expect(document.querySelectorAll('.tab-dirty')).toHaveLength(2));
    expect(clear).not.toHaveBeenCalled();
    vi.spyOn(bridge, 'historyList').mockResolvedValue([{ ts: 1, size: 10 }]);
    vi.spyOn(bridge, 'historyRead').mockResolvedValue('_旧版_\n\n\n正文');
    el('btn-history').click();
    const restore = el('btn-hist-restore') as HTMLButtonElement;
    await vi.waitFor(() => expect(restore.disabled).toBe(false));
    restore.click();
    await vi.waitFor(() => expect(document.querySelector('.ProseMirror')?.textContent).toContain('旧版'));
    el('btn-split').click();
    const split = el('split-source') as HTMLTextAreaElement;
    expect(split.value).toBe('_旧版_\n\n\n正文');
    const app = (window as unknown as { __blueV1: { editor: ReturnType<typeof import('../../editor/createEditor').createBlueEditor> } }).__blueV1;
    // jsdom 不计算文本范围的屏幕坐标，撤销时跳过自动滚动。
    app.editor.editor.view.setProps({ handleScrollToSelection: () => true });
    app.editor.editor.commands.undo();
    split.dispatchEvent(new Event('pointerdown'));
    expect(split.value).toBe('_原稿_\n\n\n保留空行');
    el('btn-split').click();
    el('btn-source').click();
    let finish!: () => void;
    write.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve(result); }));
    document.querySelector<HTMLButtonElement>('.tab-item.active .tab-close')!.click();
    await vi.waitFor(() => expect(el('confirm-btn-primary').textContent).toBe('保存并关闭'));
    el('confirm-btn-primary').click();
    await vi.waitFor(() => expect(el('confirm-btn-primary').textContent).toBe('覆盖保存'));
    expect(write).not.toHaveBeenCalled();
    expect(el('confirm-btn-compare').classList.contains('hidden')).toBe(false);
    el('confirm-btn-primary').click();
    await vi.waitFor(() => expect(write).toHaveBeenCalledTimes(1));
    edit('保存期间的新输入');
    finish();
    await vi.waitFor(() => expect(el('toast').textContent).toContain('新改动尚未保存'));
    expect(document.querySelectorAll('.tab-dirty')).toHaveLength(2);
    expect(clear).not.toHaveBeenCalled();
    write.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve(result); }));
    save();
    edit('最新正文');
    save();
    expect(write).toHaveBeenCalledTimes(2);
    finish();
    await vi.waitFor(() => expect(clear).toHaveBeenCalledWith('original'));
    expect(write.mock.calls.at(-1)).toEqual([path, '最新正文', 'CRLF', {
      saveMode: 'manual', expectedFingerprint: 'saved', allowCreate: false,
    }]);
    expect(clear).toHaveBeenCalledTimes(1);
    expect(document.querySelectorAll('.tab-dirty')).toHaveLength(1);
    document.querySelector<HTMLElement>('.tab-item:not(.active)')!.click();
    expect(src.value).toBe('未命名正文');
  } finally {
    vi.restoreAllMocks();
  }
});
