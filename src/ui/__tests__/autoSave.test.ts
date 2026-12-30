import { readFileSync } from 'node:fs';
import { afterEach, expect, it, vi } from 'vitest';
import type { AppSettings, DraftRecord, DraftSummary, ReadFileResp, WriteFileResp } from '../../services/bridge';
import type { createBlueEditor } from '../../editor/createEditor';

const el = (id: string) => document.getElementById(id)!;
const field = (id: string) => el(id) as HTMLTextAreaElement;
const click = (id: string) => el(id).click();
const edit = (value: string, id = 'source-editor') => {
  field(id).value = value;
  field(id).dispatchEvent(new Event('input'));
};
const save = () => window.dispatchEvent(new KeyboardEvent('keydown', { key: 's', ctrlKey: true }));
const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms);
const path = '/notes/a.md';
const disk: ReadFileResp = { path, name: 'a.md', content: '_原稿_\n\n\n保留空行', eol: 'LF', encoding: 'utf8', fingerprint: 'a' };
const saved: WriteFileResp = { fingerprint: 'b', snapshotStatus: 'saved' };
const cleanup: (() => void)[] = [];

afterEach(() => {
  cleanup.splice(0).forEach(fn => fn());
  document.body.replaceChildren();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.resetModules();
});

async function boot(settings: AppSettings = {}, drafts: DraftSummary[] = [], encoding = 'utf8', content = disk.content,
  options: {
    records?: DraftRecord[]; hadErrors?: boolean; draftChoice?: 'primary' | 'secondary' | 'cancel'; desktop?: boolean; windows?: boolean;
    lateSubscribe?: { file: Promise<() => void>; dir: Promise<() => void>; onFile: () => void; onDir: () => void };
    skipReady?: boolean;
  } = {}) {
  const { bridge } = await import('../../services/bridge');
  const html = new DOMParser().parseFromString(readFileSync('index.html', 'utf8'), 'text/html');
  document.body.replaceChildren(...html.body.childNodes);
  document.querySelectorAll('dialog').forEach(dlg => {
    dlg.showModal = () => { dlg.open = true; };
    dlg.close = () => { dlg.open = false; window.setTimeout(() => dlg.dispatchEvent(new Event('close')), 1); };
  });
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }));
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  vi.stubGlobal('requestAnimationFrame', () => 0);
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
  for (const target of [window as EventTarget, document as EventTarget]) {
    const add = target.addEventListener.bind(target);
    vi.spyOn(target, 'addEventListener').mockImplementation((event, fn, opts) => {
      cleanup.push(() => target.removeEventListener(event, fn, opts));
      add(event, fn, opts);
    });
  }
  vi.spyOn(bridge, 'settingsGet').mockResolvedValue({ autoCheckUpdate: false, ...settings });
  vi.spyOn(bridge, 'settingsSet').mockResolvedValue(undefined);
  vi.spyOn(bridge, 'consumeStartupFiles').mockResolvedValue([path]);
  const read = vi.spyOn(bridge, 'readTextFile').mockResolvedValue({ ...disk, encoding, content, hadErrors: options.hadErrors });
  const draftRead = vi.spyOn(bridge, 'draftRead').mockImplementation(async (id, savedAt) => options.records!.find(r => r.id === id && r.savedAt === savedAt)!);
  vi.spyOn(bridge, 'draftList').mockResolvedValue(drafts);
  const draft = vi.spyOn(bridge, 'draftSave').mockResolvedValue(undefined);
  const clear = vi.spyOn(bridge, 'draftClear').mockResolvedValue(undefined);
  const write = vi.spyOn(bridge, 'writeTextFile').mockResolvedValue(saved);
  const destroy = vi.spyOn(bridge, 'windowDestroy').mockResolvedValue(undefined);
  const close = vi.spyOn(bridge, 'onWindowCloseRequested').mockResolvedValue(() => {});
  const watcher = vi.spyOn(bridge, 'onExternalFileChanged').mockResolvedValue(() => {});
  const snap = vi.spyOn(bridge, 'historySnap').mockResolvedValue('saved');
  let stat: ReturnType<typeof vi.spyOn> | null = null;
  let syncDirs: ReturnType<typeof vi.spyOn> | null = null;
  let dirsChanged: ((ev: { root: string; dirs: string[]; timestamp: number }) => void) | null = null;
  if (options.desktop) {
    // 用可被 spy 的 bridge.isTauri 模拟桌面能力，rest 模块级 isTauri 仍为 false，避免真实 IPC
    vi.spyOn(bridge, 'isTauri').mockReturnValue(true);
    if (options.windows) vi.spyOn(bridge, 'isWindows').mockReturnValue(true);
    stat = vi.spyOn(bridge, 'statFileFingerprint').mockResolvedValue({ exists: true, fingerprint: disk.fingerprint!, diskBytes: 100, tooLarge: false });
    syncDirs = vi.spyOn(bridge, 'syncWatchedDirs').mockResolvedValue({ watched: [], failed: [] });
    vi.spyOn(bridge, 'onWorkspaceDirsChanged').mockImplementation(async cb => { dirsChanged = cb; return () => {}; });
    vi.spyOn(document, 'hasFocus').mockReturnValue(true);
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => false });
    cleanup.push(() => {
      delete (document as unknown as { visibilityState?: unknown }).visibilityState;
      delete (document as unknown as { hidden?: unknown }).hidden;
    });
  }
  if (options.lateSubscribe) {
    const late = options.lateSubscribe;
    watcher.mockImplementation(() => { late.onFile(); return late.file; });
    vi.spyOn(bridge, 'onWorkspaceDirsChanged').mockImplementation(() => { late.onDir(); return late.dir; });
  }
  const preventDefault = vi.fn();
  const exit = () => close.mock.calls[0][0]({ preventDefault });
  const external = (kind: 'modified' | 'removed' = 'modified') => watcher.mock.calls[0][0]({ path, kind, timestamp: 1 });
  const win = window as unknown as { __blueV1?: { editor: ReturnType<typeof createBlueEditor>; getMarkdown(): string } };
  delete win.__blueV1;
  const triggerDirsChanged = (root: string, dirs: string[]) => dirsChanged?.({ root, dirs, timestamp: 1 });
  await import('../../main');
  if (options.skipReady) {
    return { app: undefined as never, bridge, write, read, draft, draftRead, clear, snap, destroy, exit, preventDefault, external, stat, syncDirs, triggerDirsChanged, watcher };
  }
  if (drafts.length) {
    await vi.waitFor(() => expect(el('confirm-title').textContent).toContain('份'));
    click(`confirm-btn-${options.draftChoice ?? 'primary'}`);
  }
  await vi.waitFor(() => expect(win.__blueV1).toBeTruthy());
  const app = win.__blueV1!;
  app.editor.editor.view.setProps({ handleScrollToSelection: () => true });
  cleanup.push(() => app.editor.destroy());
  vi.useFakeTimers();
  return { app, bridge, write, read, draft, draftRead, clear, snap, destroy, exit, preventDefault, external, stat, syncDirs, triggerDirsChanged, watcher };
}

it.each(['保存', '切页', '退出'])('OCR192 H1 迟到保存后删除再%s仍使用当前正文', async action => {
  const { app, write, draft, clear, exit, destroy } = await boot({ autoSave: false }, [], 'utf8', '甲\n');
  click('btn-split');
  const ed = app.editor.editor;
  ed.commands.insertContent('乙');
  let done!: () => void;
  write.mockImplementationOnce(() => new Promise(resolve => { done = () => resolve(saved); }));
  save();
  edit('甲丙\n', 'split-source');
  await tick(100);
  done();
  await tick();
  ed.view.dispatch(ed.state.tr.delete(2, 3));
  await tick(100);
  expect(write.mock.calls[0][1]).toBe('乙甲\n');
  expect(ed.getText()).toBe('甲');
  expect(app.getMarkdown()).toBe('甲\n');
  expect(field('split-source').value).toBe('甲\n');
  expect(document.querySelector('.tab-dirty')).not.toBeNull();
  if (action === '切页') {
    click('btn-new-tab');
    await tick();
    document.querySelector<HTMLElement>('.tab-item')!.click();
  } else if (action === '退出') {
    const closing = exit();
    await tick();
    expect(destroy).not.toHaveBeenCalled();
    expect((el('confirm-dialog') as HTMLDialogElement).open).toBe(true);
    click('confirm-btn-cancel');
    await tick(5);
    await closing;
  }
  await tick(1700);
  expect(app.getMarkdown()).toBe('甲\n');
  expect(document.querySelector('.tab-dirty')).not.toBeNull();
  expect(clear).not.toHaveBeenCalled();
  expect(draft.mock.calls.at(-1)?.[2]).toBe('甲\n');
  if (action === '保存') {
    save(); await tick();
    expect(write.mock.calls[1][1]).toBe('甲\n');
    expect(document.querySelector('.tab-dirty')).toBeNull();
  }
});

it.each(['正文', 'HTML', '重建'])('OCR192 H2 外部解析失败保留%s和草稿', async kind => {
  const html = kind === 'HTML';
  const { app, read, external, draft, snap, clear } = await boot({ autoSave: false }, [], 'utf8', html ? '<div>旧稿</div>' : '旧稿\n');
  const input = html ? editHtml() : undefined;
  if (!html) app.editor.editor.commands.insertContent('未保存');
  const before = input ? input.value : app.getMarkdown();
  el('wysiwyg-scroll').scrollTop = 77;
  read.mockResolvedValueOnce({ ...disk, content: '另一个版本' });
  external(); await tick();
  const load = app.editor.setMarkdown.bind(app.editor);
  const spy = vi.spyOn(app.editor, 'setMarkdown').mockImplementationOnce(() => {
    if (kind === '重建') load('已换视图');
    throw Error('解析失败');
  });
  click('ext-btn-primary'); await tick(1700);
  expect(spy).toHaveBeenCalledTimes(kind === '重建' ? 2 : 1);
  expect(snap.mock.calls[0][1].trim()).toBe(before.trim());
  if (input) {
    expect(input.isConnected).toBe(true);
    expect(input.value).toBe(before);
  } else expect(app.getMarkdown()).toBe(before);
  expect(el('wysiwyg-scroll').scrollTop).toBe(77);
  expect(document.querySelector('.tab-dirty')).not.toBeNull();
  expect(el('external-change-banner').classList.contains('hidden')).toBe(false);
  expect(draft.mock.calls.at(-1)?.[2]).toBe(snap.mock.calls[0][1]);
  expect(clear).not.toHaveBeenCalled();
});

it.each(['前', '后'])('OCR192 H3 微任务%s到达的末次输入只切换一次', async when => {
  const { app, write } = await boot({ autoSave: false });
  click('btn-split');
  const right = field('split-source');
  const suspend = vi.spyOn(app.editor, 'suspendDocument');
  const prefix = 'a'.repeat(1_999_997);
  right.dispatchEvent(new Event('compositionstart'));
  edit(prefix + '中', 'split-source');
  right.dispatchEvent(new Event('compositionend'));
  if (when === '后') await Promise.resolve();
  expect(right.value.endsWith('中')).toBe(true);
  expect(write).not.toHaveBeenCalled();
  edit(prefix + '中国', 'split-source');
  await tick(100);
  save(); await tick();
  expect(suspend).toHaveBeenCalledOnce();
  expect(write).toHaveBeenCalledOnce();
  expect(app.getMarkdown() === prefix + '中国').toBe(true);
  expect(write.mock.calls[0][1] === prefix + '中国').toBe(true);
});

it('OCR192 M1 无标记的大段插入在进入富文本前切换保护', async () => {
  const { app } = await boot({ autoSave: false }, [], 'utf8', '甲\n');
  const ed = app.editor.editor, old = ed.state.doc;
  ed.commands.insertContent('a'.repeat(2_000_000));
  expect(ed.state.doc === old).toBe(true);
  await tick();
  expect(field('source-editor').value === 'a'.repeat(2_000_000) + '甲\n').toBe(true);
});

it.each([['aa', 'xxx', 1_999_996, true], ['中中', '中国', 1_999_988, true], ['中中', '中国', 1_999_987, false]] as const)(
  'OCR192 M2 源码替换 %s 为 %s，保留 %i 字节', async (start, rep, size, blocked) => {
    await boot({ autoSave: false });
    click('btn-source');
    edit(start + 'b'.repeat(size));
    field('find-input').value = start[0];
    field('replace-input').value = rep;
    const write = vi.spyOn(field('source-editor'), 'setRangeText');
    click('replace-all');
    expect(write).toHaveBeenCalledTimes(blocked ? 0 : 2);
    if (blocked) expect(el('toast').textContent).toContain('分次替换');
  });

it('OCR192 M2 富文本保留的普通段落文字已足以确认超限时不派发事务', async () => {
  const { app } = await boot({ autoSave: false }, [], 'utf8', 'aabb\n');
  field('find-input').value = 'a';
  field('replace-input').value = 'x'.repeat(999_999);
  const dispatch = vi.spyOn(app.editor.editor.view, 'dispatch');
  click('replace-all');
  expect(dispatch).not.toHaveBeenCalled();
  expect(el('toast').textContent).toContain('分次替换');
  expect(app.getMarkdown()).toBe('aabb\n');
});

it('OCR192 L1 历史索引过大时保留正文并显示中文原因', async () => {
  const { app, write } = await boot();
  const reason = '历史索引过大，自动保存已暂停，原文件未改动';
  write.mockRejectedValueOnce(reason);
  app.editor.editor.commands.insertContent('新稿');
  await tick(2100);
  expect(el('toast').textContent).toBe(`自动保存失败：${reason}`);
  expect(el('toast').textContent).not.toMatch(/TOO_LARGE|拆分/);
  expect(document.querySelector('.tab-dirty')).not.toBeNull();
});

function editHtml(text = '<div>未完成</div>') {
  document.querySelector<HTMLButtonElement>('.raw-html-edit-btn')!.click();
  const input = document.querySelector<HTMLTextAreaElement>('.raw-html-source')!;
  input.value = text;
  input.dispatchEvent(new Event('input', { bubbles: true }));
  return input;
}

it('输入框内保存、停笔自动保存都写入当前 HTML，写入期间的新输入继续保留', async () => {
  const { app, write } = await boot({}, [], 'utf8', '<div>旧稿</div>');
  let finish!: () => void;
  write.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve(saved); }));
  const input = editHtml();
  expect(document.querySelector('.tab-dirty')).not.toBeNull();
  input.dispatchEvent(new KeyboardEvent('keydown', { key: 's', ctrlKey: true, bubbles: true, cancelable: true }));
  expect(write.mock.calls[0][1]).toBe('<div>未完成</div>\n');
  expect(app.editor.hasPendingRawHtmlEdit()).toBe(false);
  editHtml('<div>第二次</div>');
  finish();
  await tick(1999);
  expect(document.querySelector('.tab-dirty')).not.toBeNull();
  expect(write).toHaveBeenCalledOnce();
  await tick(1);
  expect(write).toHaveBeenLastCalledWith(path, '<div>第二次</div>\n', 'LF', expect.objectContaining({ saveMode: 'auto' }));
  expect(document.querySelector('.tab-dirty')).toBeNull();
});

it('打开外部文件前提交 HTML，切回后源码、分屏与发布读取同一篇新正文', async () => {
  const { app, bridge, read } = await boot({ autoSave: false }, [], 'utf8', '<div>旧稿</div>');
  const next = '/notes/b.md';
  vi.spyOn(bridge, 'pickOpenFile').mockResolvedValue(next);
  read.mockResolvedValue({ ...disk, path: next, name: 'b.md', content: '<div>另一篇</div>' });
  const old = editHtml();
  click('btn-open-file');
  await tick();
  expect(old.isConnected).toBe(false);
  expect(app.getMarkdown()).toBe('<div>另一篇</div>');
  editHtml('<div>另一篇改动</div>');
  document.querySelector<HTMLElement>('.tab-item')!.click();
  expect(app.getMarkdown()).toBe('<div>未完成</div>\n');
  editHtml('<div>切源码</div>');
  click('btn-source');
  expect(field('source-editor').value).toBe('<div>切源码</div>\n');
  click('btn-source');
  click('btn-split');
  editHtml('<div>切分屏</div>');
  field('split-source').focus();
  expect(field('split-source').value).toBe('<div>切分屏</div>\n');
  editHtml('<div>待发布</div>');
  click('btn-publish');
  expect(app.getMarkdown()).toBe('<div>待发布</div>\n');
  expect(app.editor.hasPendingRawHtmlEdit()).toBe(false);
});

it.each(['单标签', '窗口'])('HTML 未点完成就关闭%s，取消保留输入，再选保存只写一次', async mode => {
  const { app, exit, destroy, write } = await boot({}, [], 'utf8', '<div>旧稿</div>');
  const input = editHtml();
  const close = () => mode === '窗口' ? exit() : input.dispatchEvent(new KeyboardEvent('keydown', {
    key: 'w', ctrlKey: true, bubbles: true, cancelable: true,
  }));
  const first = close();
  await tick();
  expect(el('confirm-btn-primary').textContent).toBe('保存并关闭');
  expect(write).not.toHaveBeenCalled();
  click('confirm-btn-cancel');
  await first;
  await tick(2);
  expect(app.editor.hasPendingRawHtmlEdit()).toBe(true);
  expect(input.value).toBe('<div>未完成</div>');
  const again = close();
  await tick();
  click('confirm-btn-primary');
  await tick(2);
  await again;
  expect(write).toHaveBeenCalledOnce();
  expect(write.mock.calls[0][1]).toBe('<div>未完成</div>\n');
  if (mode === '窗口') expect(destroy).toHaveBeenCalledOnce();
  else expect(el('tabbar').textContent).not.toContain('a.md');
});

it.each(['单标签', '窗口'])('关闭%s明确放弃 HTML 时清理输入框，不写磁盘', async mode => {
  const { app, exit, write, destroy } = await boot({}, [], 'utf8', '<div>旧稿</div>');
  const input = editHtml();
  const closing = mode === '窗口' ? exit() : document.querySelector<HTMLButtonElement>('.tab-close')!.click();
  await tick();
  click('confirm-btn-secondary');
  await tick(2);
  await closing;
  expect(input.value).toBe('');
  expect(app.editor.hasPendingRawHtmlEdit()).toBe(false);
  expect(write).not.toHaveBeenCalled();
  if (mode === '窗口') expect(destroy).toHaveBeenCalledOnce();
  else expect(el('tabbar').textContent).not.toContain('a.md');
});

it('HTML 未提交时拒绝静默重载，主动加载磁盘版本才清除表单', async () => {
  const { app, external, read, write, draft, snap } = await boot({}, [], 'utf8', '<div>旧稿</div>');
  const input = editHtml();
  read.mockResolvedValue({ ...disk, content: '<div>新稿</div>', fingerprint: 'new' });
  external();
  await tick(2100);
  expect(app.editor.hasPendingRawHtmlEdit()).toBe(true);
  expect(draft).toHaveBeenCalledWith(expect.any(String), path, '<div>未完成</div>\n', 'a');
  expect(app.getMarkdown()).toBe('<div>旧稿</div>');
  expect(write).not.toHaveBeenCalled();
  click('ext-btn-primary');
  await tick();
  expect(snap).toHaveBeenCalledWith(path, '<div>未完成</div>\n', 'backup');
  expect(input.value).toBe('');
  expect(app.getMarkdown()).toBe('<div>新稿</div>');
  expect(document.querySelector('.tab-dirty')).toBeNull();
});

it('HTML 提交失败时保留当前编辑器，不切页、不写入、不关闭', async () => {
  const { app, exit, destroy, write } = await boot({}, [], 'utf8', '<div>旧稿</div>');
  click('btn-new-tab');
  document.querySelector<HTMLElement>('.tab-item')!.click();
  const input = editHtml();
  vi.spyOn(app.editor, 'commitPendingRawHtmlEdits').mockReturnValue(false);
  document.querySelectorAll<HTMLElement>('.tab-item')[1].click();
  click('btn-source');
  save();
  await tick();
  const closing = exit();
  await tick();
  click('confirm-btn-primary');
  await closing;
  expect(input.isConnected).toBe(true);
  expect(input.value).toBe('<div>未完成</div>');
  expect(document.querySelector('.tab-item.active')!.textContent).toContain('a.md');
  expect(write).not.toHaveBeenCalled();
  expect(destroy).not.toHaveBeenCalled();
});

it('原文件有无法识别的字节，打开和手动覆盖都提示，取消不写入', async () => {
  const { write } = await boot({}, [], 'gbk', '原稿�', { hadErrors: true });
  expect(el('toast').textContent).toContain('无法完整识别的字节');
  click('btn-source');
  edit('修改后');
  await tick(3000);
  save();
  await tick();
  expect(el('confirm-message').textContent).toMatch(/无法完整识别的字节.*UTF-8.*备份.*另存为新文件/);
  expect(document.activeElement).toBe(el('confirm-btn-cancel'));
  click('confirm-btn-cancel');
  await tick(2);
  expect(write).not.toHaveBeenCalled();
  save();
  await tick();
  click('confirm-btn-primary');
  await tick(2);
  expect(write).toHaveBeenCalledOnce();
  edit('转换后继续编辑');
  await tick(2000);
  expect(write).toHaveBeenCalledTimes(2);
});

it.each(['另存为', '外部刷新'])('%s时以实际目标的解码结果提示覆盖风险', async mode => {
  const { read, bridge, external, write } = await boot();
  const target = mode === '另存为' ? '/notes/b.md' : path;
  read.mockResolvedValue({ ...disk, path: target, fingerprint: 'new', hadErrors: true, encoding: 'utf-16le' });
  vi.spyOn(bridge, 'pickSaveFile').mockResolvedValue(target);
  if (mode === '外部刷新') external();
  await tick();
  window.dispatchEvent(new KeyboardEvent('keydown', { key: 's', ctrlKey: true, shiftKey: mode === '另存为' }));
  await tick();
  expect(el('confirm-message').textContent).toContain('无法完整识别的字节');
  expect(write).not.toHaveBeenCalled();
  click('confirm-btn-cancel');
});

it.each(['primary', 'secondary', 'cancel'] as const)('处理旧实例的同名草稿选 %s，仅处理最新副本', async draftChoice => {
  const old = { path, id: 'old-id', content: '旧稿', savedAt: 1, baseFingerprint: 'base' };
  const { app, draft, clear, write } = await boot({}, [old, { ...old, content: '最新内容', savedAt: 2 }], 'utf8', disk.content, { draftChoice });
  expect(app.getMarkdown()).toBe(draftChoice === 'primary' ? '最新内容' : disk.content);
  expect(draft.mock.calls).toEqual(draftChoice === 'primary' ? [['old-id', path, '最新内容', 'base']] : []);
  expect(clear.mock.calls).toEqual(draftChoice === 'secondary' ? [['old-id']] : []);
  await tick(3000);
  expect(write).not.toHaveBeenCalled();
});

it.each(['无直装包', '验证失败'])('%s时更新弹窗只提供 GitHub 发布页，不显示内部报错', async mode => {
  const { bridge } = await boot();
  const updater = await import('../../services/updater');
  const htmlUrl = 'https://github.com/betterblueblue/blue-editor/releases/tag/v2.0.0';
  const url = mode === '无直装包' ? null : `${htmlUrl}/setup.exe`;
  vi.spyOn(updater, 'checkForUpdates').mockResolvedValue({
    mode: 'manual', hasUpdate: true, currentVersion: '1', latestVersion: '2.0.0', releaseName: '',
    releaseNotes: 'v2.0.0', publishedAt: '', htmlUrl, downloadUrl: url, assetName: url ? 'setup.exe' : null,
  });
  const download = vi.spyOn(bridge, 'downloadAndLaunchInstaller').mockRejectedValue('安装包签名校验失败，已停止安装 minisign .sig pubkey');
  const open = vi.spyOn(bridge, 'openExternal').mockResolvedValue(undefined);
  click('btn-version');
  await tick();
  if (url) {
    expect(el('upd-primary').textContent).toBe('下载并安装');
    click('upd-primary');
    await tick();
    expect(el('upd-reason').textContent).toMatch(/安装已中止.*GitHub 发布页.*核对/);
  } else expect(el('upd-reason').textContent).toContain('手动下载安装');
  expect(el('upd-primary').textContent).toBe('前往 GitHub 发布页');
  expect(el('upd-primary').classList.contains('hidden')).toBe(false);
  expect(el('upd-site').classList.contains('hidden')).toBe(true);
  expect(el('update-dialog').textContent + el('toast').textContent).not.toMatch(/minisign|\.sig|pubkey|直接更新|下载并安装/);
  click('upd-primary');
  expect(open).toHaveBeenCalledWith(htmlUrl);
  expect(download).toHaveBeenCalledTimes(url ? 1 : 0);
});

it('撤销回磁盘原稿保留原始 Markdown，分屏源码停笔两秒才保存', async () => {
  const { app, write, draft } = await boot();
  app.editor.editor.commands.insertContent('改');
  expect(document.querySelector('.tab-dirty')).not.toBeNull();
  app.editor.editor.commands.undo();
  expect(app.getMarkdown()).toBe(disk.content);
  expect(document.querySelector('.tab-dirty')).toBeNull();
  await tick(2100);
  expect(write).not.toHaveBeenCalled();
  click('btn-split');
  edit('第一次', 'split-source');
  await tick(1000);
  edit('第二次', 'split-source');
  await tick(1999);
  expect(draft).toHaveBeenCalledWith(expect.any(String), path, '第二次', 'a');
  expect(write).not.toHaveBeenCalled();
  await tick(1);
  expect(write).toHaveBeenCalledWith(path, '第二次', 'LF', { expectedFingerprint: 'a', allowCreate: false, saveMode: 'auto' });
  expect(document.querySelector('.tab-dirty')).toBeNull();
});

it('写入 B 途中撤回 A，后续以 B 为基准再写 A', async () => {
  const { write } = await boot();
  let finish!: () => void;
  write.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve(saved); }));
  click('btn-source');
  edit('B');
  await tick(2000);
  edit(disk.content);
  finish();
  await tick();
  expect(document.querySelector('.tab-dirty')).not.toBeNull();
  await tick(2000);
  expect(write.mock.calls.map(([_, text, , opts]) => [text, opts?.expectedFingerprint])).toEqual([['B', 'a'], [disk.content, 'b']]);
  expect(document.querySelector('.tab-dirty')).toBeNull();
});

it.each(['primary', 'cancel'] as const)('大草稿确认后才按保存时间取回，选择 %s', async draftChoice => {
  const summary = { id: 'large', path, savedAt: 3, contentBytes: 2000000, preview: '草稿' };
  const content = ' '.repeat(2000000);
  const { draftRead, app, draft, clear } = await boot({}, [summary], 'utf8', disk.content, { draftChoice, records: [{ ...summary, content }] });
  expect(draftRead.mock.calls).toEqual(draftChoice === 'primary' ? [['large', 3]] : []);
  expect(clear).not.toHaveBeenCalled();
  if (draftChoice === 'primary') {
    expect(app.getMarkdown().length).toBe(2000000);
    expect(draft.mock.calls[0][1]).toBeNull();
    document.querySelector<HTMLElement>('.tab-item')!.click();
  }
  expect(app.getMarkdown()).toBe(disk.content);
});

it('右栏越线直接保留最新选区，取消退出不写盘', async () => {
  const { app, write, exit, destroy } = await boot();
  click('btn-split');
  const load = vi.spyOn(app.editor, 'setMarkdown');
  const right = field('split-source');
  right.value = '蓝'.repeat(666667);
  right.setSelectionRange(14, 39, 'backward');
  right.scrollTop = 123;
  right.dispatchEvent(new Event('input'));
  const src = field('source-editor');
  expect([src.textLength, src.selectionStart, src.selectionEnd, src.selectionDirection, src.scrollTop]).toEqual([666667, 14, 39, 'backward', 123]);
  expect(load).not.toHaveBeenCalled();
  expect(right.value).toBe('');
  const closing = exit();
  await tick();
  click('confirm-btn-cancel');
  await closing;
  expect(write).not.toHaveBeenCalled();
  expect(destroy).not.toHaveBeenCalled();
});

it('大粘贴按段落位置插入，保留原文和尾部光标', async () => {
  const { app } = await boot({}, [], 'utf8', '甲乙');
  const editor = app.editor.editor;
  editor.commands.setTextSelection(2);
  const event = new Event('paste', { bubbles: true, cancelable: true });
  const text = 'a'.repeat(2000000);
  Object.defineProperty(event, 'clipboardData', { value: { files: [], getData: (type: string) => type === 'text/plain' ? text : '' } });
  editor.view.dom.dispatchEvent(event);
  expect(event.defaultPrevented).toBe(true);
  expect(app.getMarkdown() === `甲${text}乙`).toBe(true);
  expect(field('source-editor').selectionEnd).toBe(2000001);
  expect(document.querySelector('.tab-dirty')).not.toBeNull();
});

it.each([false, true])('候选事务延迟切源码并复核当前版本（有新输入 %s）', async changed => {
  const { app } = await boot({}, [], 'utf8', '甲');
  const { editor } = app.editor;
  const before = editor.state.doc;
  editor.view.dispatch(editor.state.tr.insertText('a'.repeat(1999998), 1).setMeta('paste', true));
  expect(editor.state.doc === before).toBe(true);
  if (changed) editor.commands.insertContent('乙');
  await tick();
  expect(el('stat-words').textContent.includes('手动保存')).toBe(!changed);
  if (changed) expect(app.getMarkdown()).toContain('乙');
  else expect(app.getMarkdown().length).toBe(2000000);
});

it('保存期间切页，旧响应不能清新稿的红点或改变显示模式', async () => {
  const { app, write } = await boot({ autoSave: false });
  let finish!: () => void;
  write.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve(saved); }));
  app.editor.editor.commands.insertContent('甲');
  save();
  click('btn-new-tab');
  app.editor.editor.commands.insertContent('乙');
  finish(); await tick();
  expect(app.getMarkdown()).toContain('乙');
  expect(document.querySelectorAll('.tab-dirty')).toHaveLength(1);
  expect(document.querySelector('.tab-item.active .tab-dirty')).not.toBeNull();
});

it('换行扩张到两兆时只手动保存，沿用原路径补存上一次小稿', async () => {
  const { read, external, write, snap, exit } = await boot();
  read.mockResolvedValueOnce({ ...disk, eol: 'CRLF' });
  external(); await tick();
  click('btn-source');
  write.mockResolvedValueOnce({ fingerprint: 'small', snapshotStatus: 'throttled' });
  edit('上次的小稿');
  await tick(2000);
  expect(write).toHaveBeenCalledOnce();
  edit('中'.repeat(666666) + '\n');
  await tick(2000);
  expect(write).toHaveBeenCalledOnce();
  expect(el('stat-words').textContent).toContain('手动保存');
  write.mockResolvedValueOnce({ fingerprint: 'large', snapshotStatus: 'skipped', diskBytes: 2000000 });
  save(); await tick();
  expect(write.mock.calls[1][3]).toMatchObject({ largeFileMode: true, expectedFingerprint: 'small' });
  expect(snap.mock.calls).toEqual([[path, '上次的小稿', 'doc']]);
  await exit();
  expect(snap).toHaveBeenCalledOnce();
});

it('大快照先提示再读，备份小稿后恢复到源码', async () => {
  const { bridge, snap, write } = await boot();
  vi.spyOn(bridge, 'historyList').mockResolvedValue([{ ts: 9, size: 2000000 }]);
  const history = vi.spyOn(bridge, 'historyRead').mockResolvedValue('a'.repeat(2000000));
  click('btn-history'); await tick();
  expect(history).not.toHaveBeenCalled();
  expect(el('hist-diff').textContent).toContain('不显示对比');
  click('btn-hist-restore'); await tick();
  expect(history).not.toHaveBeenCalled();
  click('confirm-btn-primary'); await tick(5);
  expect(snap).toHaveBeenCalledWith(path, disk.content, 'backup');
  expect(field('source-editor').textLength).toBe(2000000);
  expect(document.querySelector('.tab-dirty')).not.toBeNull();
  await tick(2500);
  expect(write).not.toHaveBeenCalled();
});

it('另存目标超过上限不会误标原稿冲突，原件超限则停止自动保存', async () => {
  const { bridge, write, read } = await boot();
  click('btn-source');
  edit('保留本地');
  vi.spyOn(bridge, 'pickSaveFile').mockResolvedValue('/notes/other.md');
  read.mockRejectedValueOnce(new Error('[TOO_LARGE] 文件超过 10 MB'));
  window.dispatchEvent(new KeyboardEvent('keydown', { key: 's', ctrlKey: true, shiftKey: true }));
  await tick();
  expect(write).not.toHaveBeenCalled();
  expect(el('external-change-banner').classList.contains('hidden')).toBe(true);
  write.mockRejectedValueOnce('[TOO_LARGE] 文件超过 10 MB');
  save(); await tick(3000);
  expect(write).toHaveBeenCalledOnce();
  expect(el('external-change-banner').classList.contains('hidden')).toBe(false);
  expect(field('source-editor').value).toBe('保留本地');
  expect(el('toast').textContent).not.toContain('TOO_LARGE');
});

it('大稿只写草稿，保存途中输入仍脏，超限不写盘', async () => {
  const { write, draft, snap } = await boot({}, [], 'utf8', '字'.repeat(666667));
  edit('删到不足两兆');
  await tick(3000);
  expect(write).not.toHaveBeenCalled();
  expect(draft).toHaveBeenCalledOnce();
  let finish!: () => void;
  write.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve({ fingerprint: 'b', snapshotStatus: 'skipped' }); }));
  save();
  expect(write.mock.calls[0][3]).toMatchObject({ largeFileMode: true, saveMode: 'manual' });
  edit('保存期间');
  finish();
  await tick(3000);
  expect(document.querySelector('.tab-dirty')).not.toBeNull();
  expect(draft).toHaveBeenLastCalledWith(expect.any(String), path, '保存期间', 'b');
  edit('x'.repeat(10000001));
  save();
  await tick();
  expect(write).toHaveBeenCalledOnce();
  expect(el('toast').textContent).toContain('超过 10 MB');
  expect(draft.mock.calls.at(-1)?.[2].length).toBe(10000001);
  click('btn-new-tab');
  await tick(3000);
  expect(write).toHaveBeenCalledOnce();
  expect(snap).not.toHaveBeenCalled();
});

it('接受外部同文大稿后变回小稿，恢复原分屏偏好', async () => {
  const { read, external, snap } = await boot();
  click('btn-split');
  read.mockResolvedValueOnce({ ...disk, diskBytes: 2000000 });
  external(); await tick();
  expect(el('stat-words').textContent).toContain('手动保存');
  expect(field('source-editor').value).toBe(disk.content);
  read.mockResolvedValueOnce({ ...disk, content: '新稿', diskBytes: 6 });
  external(); await tick();
  expect(field('split-source').value).toBe('新稿');
  expect(snap).not.toHaveBeenCalled();
});

it('输入法结束后重新计时，失焦失败只提示一次，有新输入再试', async () => {
  const { write } = await boot();
  write.mockRejectedValueOnce('[READONLY] 文件只读');
  click('btn-source');
  field('source-editor').dispatchEvent(new Event('compositionstart'));
  edit('拼');
  await tick(3000);
  field('source-editor').dispatchEvent(new Event('compositionend'));
  await tick(1999);
  expect(write).not.toHaveBeenCalled();
  window.dispatchEvent(new Event('blur'));
  await tick();
  window.dispatchEvent(new Event('blur'));
  await tick(3000);
  expect(write).toHaveBeenCalledTimes(1);
  edit('拼音');
  click('btn-new-tab');
  await tick();
  expect(write).toHaveBeenCalledTimes(2);
  edit('无标题');
  await tick(3000);
  expect(write).toHaveBeenCalledTimes(2);
});

it.each(['utf8-bom', 'gbk', 'utf-16le', 'utf-16be'])('不自动改写 %s，手动确认才转换', async encoding => {
  const { write } = await boot({}, [], encoding);
  click('btn-source');
  edit('新文字');
  await tick(3000);
  save();
  await tick();
  expect(write).not.toHaveBeenCalled();
  expect(el('confirm-btn-primary').textContent).toBe('转换并保存');
  click('confirm-btn-primary');
  await tick();
  expect(write).toHaveBeenCalledTimes(1);
});

it('保存途中到达新冲突，忽略横幅仍不自动写；关闭只补存上次写入的正文', async () => {
  const { write, snap, external } = await boot();
  let finish!: () => void;
  write.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve({ ...saved, snapshotStatus: 'throttled' }); }));
  click('btn-source');
  edit('已写入');
  await tick(2000);
  external();
  finish();
  await tick();
  expect(el('external-change-banner').classList.contains('hidden')).toBe(false);
  click('ext-btn-ignore');
  edit('即将放弃');
  await tick(3000);
  document.querySelector<HTMLButtonElement>('.tab-close')!.click();
  await tick();
  click('confirm-btn-secondary');
  await tick();
  expect(write).toHaveBeenCalledTimes(1);
  expect(snap.mock.calls).toEqual([[path, '已写入', 'doc']]);
});

it.each([true, false])('恢复草稿不自动覆盖，原文件缺失：%s', async missing => {
  const { read, write } = await boot({}, [{ path, content: '草稿', id: 'draft', savedAt: 1, baseFingerprint: 'old' }]);
  if (missing) read.mockRejectedValue('[MISSING] 原文件已移除');
  click('btn-source');
  edit('改过的草稿');
  await tick(3000);
  save();
  await tick();
  expect(write).not.toHaveBeenCalled();
  expect(el('confirm-btn-primary').textContent).toBe(missing ? '重新创建' : '覆盖保存');
  expect(el('confirm-btn-secondary').textContent).toBe('另存为');
  click('confirm-btn-primary');
  await tick();
  expect(write).toHaveBeenCalledWith(path, '改过的草稿', 'LF', {
    saveMode: 'manual', allowCreate: missing, expectedFingerprint: missing ? null : 'a', ...(missing ? { createOnly: true } : {}),
  });
});

it('外部只换编码也刷新基准，手动保存沿用新换行符和版本', async () => {
  const { read, external, write } = await boot();
  read.mockResolvedValue({ ...disk, fingerprint: '外部', encoding: 'utf8-bom', eol: 'CRLF' });
  external();
  await tick();
  click('btn-source');
  edit('新内容');
  await tick(2200);
  expect(write).not.toHaveBeenCalled();
  save();
  await tick();
  expect(el('confirm-btn-primary').textContent).toBe('转换并保存');
  click('confirm-btn-primary');
  await tick();
  expect(write).toHaveBeenCalledWith(path, '新内容', 'CRLF', { saveMode: 'manual', expectedFingerprint: '外部', allowCreate: false });
});

it('重建确认期间原文件重新出现时停止覆盖', async () => {
  const { read, write } = await boot({}, [{ path, content: '旧草稿', id: 'draft', savedAt: 1 }]);
  read.mockRejectedValueOnce('[MISSING] 原文件已移除');
  save();
  await tick();
  expect(el('confirm-btn-primary').textContent).toBe('重新创建');
  click('confirm-btn-primary');
  await tick();
  expect(write).not.toHaveBeenCalled();
  expect(el('toast').textContent).toContain('重新出现');
});

it.each([false, true])('确认重建后写入时原文件重新出现，显示修改冲突，保留草稿且不自动重试（另存原路径：%s）', async saveAs => {
  const { bridge, read, write, external, draft } = await boot();
  vi.spyOn(bridge, 'pickSaveFile').mockResolvedValue(path);
  external('removed');
  read.mockRejectedValue('[MISSING] 原文件已不存在');
  write.mockRejectedValueOnce(new Error('[CONFLICT] 原文件已重新出现'));
  click('btn-source');
  edit('本地稿');
  window.dispatchEvent(new KeyboardEvent('keydown', { key: 's', ctrlKey: true, shiftKey: saveAs }));
  await tick();
  click('confirm-btn-primary');
  await tick(3000);
  expect(write).toHaveBeenCalledWith(path, '本地稿', 'LF', {
    saveMode: 'manual', allowCreate: true, createOnly: true, expectedFingerprint: null,
  });
  expect(write).toHaveBeenCalledTimes(1);
  expect(el('external-change-banner').dataset.kind).toBe('modified');
  expect(el('external-change-banner').classList.contains('hidden')).toBe(false);
  expect(draft).toHaveBeenCalledWith(expect.any(String), path, '本地稿', 'a');
  expect(document.querySelector('.tab-dirty')).not.toBeNull();
});

it.each(['单标签', '退出'])('时光机持续失败，%s可取消、重试或跳过留档，不重写正文', async mode => {
  const { write, exit, snap, destroy } = await boot();
  write.mockResolvedValue({ ...saved, snapshotStatus: 'failed' });
  snap.mockRejectedValue('时光机目录不可写');
  click('btn-source');
  edit('最新稿');
  const close = () => mode === '退出' ? exit() : document.querySelector<HTMLButtonElement>('.tab-close')!.click();
  const first = close();
  await tick();
  expect(el('confirm-btn-primary').textContent).toBe('重试留档');
  expect(el('confirm-btn-secondary').textContent).toBe('不留档继续关闭');
  expect(el('confirm-btn-cancel').textContent).toBe('取消');
  click('confirm-btn-cancel');
  await tick(2);
  await first;
  expect(destroy).not.toHaveBeenCalled();
  expect(el('tabbar').textContent).toContain('a.md');
  const second = close();
  await tick();
  click('confirm-btn-primary');
  await tick(2);
  expect((el('confirm-dialog') as HTMLDialogElement).open).toBe(true);
  expect(snap).toHaveBeenCalledTimes(3);
  expect(snap).toHaveBeenLastCalledWith(path, '最新稿', 'doc');
  click('confirm-btn-secondary');
  await tick(2);
  await second;
  expect(write).toHaveBeenCalledTimes(1);
  if (mode === '退出') expect(destroy).toHaveBeenCalledOnce();
  else expect(el('tabbar').textContent).not.toContain('a.md');
});

it('另存为时原文件和新文件都无法留档，仍保存并切换到新路径', async () => {
  const { write, read, bridge, snap, exit, destroy } = await boot();
  const target = '/notes/new.md';
  vi.spyOn(bridge, 'pickSaveFile').mockResolvedValue(target);
  write.mockResolvedValue({ ...saved, snapshotStatus: 'failed' });
  snap.mockRejectedValue('无法留档');
  click('btn-source');
  edit('原文件终稿');
  await tick(2000);
  edit('新文件正文');
  read.mockRejectedValueOnce('读取文件失败: (os error 2)');
  window.dispatchEvent(new KeyboardEvent('keydown', { key: 's', ctrlKey: true, shiftKey: true }));
  await tick();
  expect(write.mock.calls[1].slice(0, 2)).toEqual([target, '新文件正文']);
  expect(snap).toHaveBeenCalledWith(path, '原文件终稿', 'doc');
  expect(el('tabbar').textContent).toContain('new.md');
  expect(document.querySelector('.tab-dirty')).toBeNull();
  expect(el('toast').textContent).toContain('留档');
  const closing = exit();
  await tick();
  expect(snap).toHaveBeenLastCalledWith(target, '新文件正文', 'doc');
  click('confirm-btn-secondary');
  await closing;
  expect(destroy).toHaveBeenCalledOnce();
});

it.each(['恢复历史', '外部刷新'])('%s的同文备份不能抵消待补的正文快照', async mode => {
  const { write, read, bridge, snap, external, app } = await boot({ autoSave: false });
  write.mockResolvedValue({ ...saved, snapshotStatus: 'throttled' });
  snap.mockResolvedValue('unchanged');
  click('btn-source');
  edit('待留档');
  save();
  await tick();
  click('btn-source');
  if (mode === '恢复历史') {
    vi.spyOn(bridge, 'historyList').mockResolvedValue([{ ts: 1, size: 10 }]);
    vi.spyOn(bridge, 'historyRead').mockResolvedValue('替换稿');
    click('btn-history');
    await tick();
    click('btn-hist-restore');
  } else {
    read.mockResolvedValue({ ...disk, content: '替换稿', fingerprint: 'c' });
    external();
  }
  await tick();
  expect(app.getMarkdown()).toBe('替换稿');
  document.querySelector<HTMLButtonElement>('.tab-close')!.click();
  await tick();
  if (mode === '恢复历史') click('confirm-btn-secondary');
  await tick();
  expect(snap.mock.calls).toEqual([[path, '待留档', 'backup'], [path, '待留档', 'doc']]);
});

it.each(['源码', '分屏'])('%s只改强调符号，富文本撤销不丢源码和草稿', async mode => {
  const { app, write, draft, clear } = await boot({}, [], 'utf8', '*文字*');
  if (mode === '源码') {
    click('btn-source');
    edit('_文字_');
    click('btn-source');
  } else {
    click('btn-split');
    edit('_文字_', 'split-source');
  }
  app.editor.editor.commands.insertContent('改');
  expect(app.editor.editor.commands.undo()).toBe(true);
  expect(app.getMarkdown()).toBe('_文字_');
  expect(document.querySelector('.tab-dirty')).not.toBeNull();
  await tick(1500);
  expect(draft).toHaveBeenCalledWith(expect.any(String), path, '_文字_', 'a');
  expect(clear).not.toHaveBeenCalled();
  await tick(500);
  expect(write).toHaveBeenCalledWith(path, '_文字_', 'LF', expect.objectContaining({ expectedFingerprint: 'a' }));
});

it.each(['primary', 'secondary'])('单标签确认期间原文件被删，选 %s 也保留标签和草稿', async choice => {
  const { app, external, draft, clear, write } = await boot({ autoSave: false });
  click('btn-source');
  edit('本地稿');
  await tick(1500);
  expect(draft).toHaveBeenCalledWith(expect.any(String), path, '本地稿', 'a');
  document.querySelector<HTMLButtonElement>('.tab-close')!.click();
  await tick();
  expect(el('confirm-btn-secondary').textContent).toBe('不保存直接关闭');
  external('removed');
  click(`confirm-btn-${choice}`);
  await tick(2);
  expect((el('confirm-dialog') as HTMLDialogElement).open).toBe(false);
  expect(el('tabbar').textContent).toContain('a.md');
  expect(app.getMarkdown()).toBe('本地稿');
  expect(write).not.toHaveBeenCalled();
  expect(clear).not.toHaveBeenCalled();
});

it.each(['primary', 'secondary'])('单标签选 %s 后补存快照时原文件被删，保留标签和草稿', async choice => {
  const { app, external, write, snap, clear, draft } = await boot({ autoSave: false });
  write.mockResolvedValue({ ...saved, snapshotStatus: 'failed' });
  let finish!: () => void;
  snap.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve('saved'); }));
  click('btn-source');
  if (choice === 'secondary') {
    edit('已保存稿');
    save();
    await tick();
    clear.mockClear();
  }
  edit('本地稿');
  await tick(1500);
  expect(draft).toHaveBeenCalledOnce();
  document.querySelector<HTMLButtonElement>('.tab-close')!.click();
  await tick();
  click(`confirm-btn-${choice}`);
  await tick();
  expect(snap).toHaveBeenCalledWith(path, choice === 'primary' ? '本地稿' : '已保存稿', 'doc');
  external('removed');
  finish();
  await tick(2);
  expect(el('tabbar').textContent).toContain('a.md');
  expect(app.getMarkdown()).toBe('本地稿');
  expect(document.querySelector('.tab-dirty')).not.toBeNull();
  expect(clear).not.toHaveBeenCalled();
});

it('单标签保存后等留档时继续输入，留下标签和新草稿', async () => {
  const { app, write, snap, draft, clear } = await boot({ autoSave: false });
  write.mockResolvedValue({ ...saved, snapshotStatus: 'failed' });
  let finish!: () => void;
  snap.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve('saved'); }));
  click('btn-source');
  edit('关闭前');
  document.querySelector<HTMLButtonElement>('.tab-close')!.click();
  await tick();
  click('confirm-btn-primary');
  await tick();
  expect(snap).toHaveBeenCalledWith(path, '关闭前', 'doc');
  clear.mockClear();
  edit('等待时的新输入');
  finish();
  await tick(1500);
  expect(el('tabbar').textContent).toContain('a.md');
  expect(app.getMarkdown()).toBe('等待时的新输入');
  expect(document.querySelector('.tab-dirty')).not.toBeNull();
  expect(draft).toHaveBeenCalledWith(expect.any(String), path, '等待时的新输入', 'b');
  expect(clear).not.toHaveBeenCalled();
});

it('设置读取失败时命令面板说明自动保存已暂停', async () => {
  await boot({ autoSave: false });
  vi.spyOn(await import('../../services/bridge'), 'wasSettingsLoadFailed').mockReturnValue(true);
  click('btn-cmd');
  edit('自动保存', 'cmd-input');
  expect(el('cmd-list').textContent).toContain('设置读取失败，本次暂停');
  expect(el('cmd-list').textContent).not.toContain('点击开启');
});

it('原文件读不到时不当作已删除，也不直接重建', async () => {
  const { read, write } = await boot({}, [{ path, content: '旧草稿', id: 'draft', savedAt: 1 }]);
  read.mockRejectedValue(new Error('权限不足'));
  save();
  await tick();
  expect(write).not.toHaveBeenCalled();
  expect(el('toast').textContent).toContain('权限不足');
});

it('插图失败时中止退出，恢复编辑，不会永久等待读取', async () => {
  const { app, exit, destroy } = await boot();
  click('btn-new-tab');
  let fail!: () => void;
  vi.stubGlobal('FileReader', class {
    onerror!: () => void;
    readAsDataURL() { fail = this.onerror; }
  });
  const view = app.editor.editor.view;
  const file = { name: 'a.png', type: 'image/png', arrayBuffer: async () => new ArrayBuffer(4) };
  view.props.handlePaste!.call(view, view, { clipboardData: { files: [file] }, preventDefault() {} } as unknown as ClipboardEvent, undefined!);
  const exiting = exit();
  await tick();
  expect(el('shell').inert).toBe(true);
  fail();
  await exiting;
  expect(destroy).not.toHaveBeenCalled();
  expect(el('shell').inert).toBe(false);
});

it.each(['auto', 'manual'] as const)('更新前取消保存，不启动 %s 安装', async mode => {
  const { bridge, write, destroy } = await boot({ autoSave: false });
  const updater = await import('../../services/updater');
  const install = vi.spyOn(updater, 'installAutoUpdate').mockResolvedValue(undefined);
  const download = vi.spyOn(bridge, 'downloadAndLaunchInstaller').mockResolvedValue('安装包');
  vi.spyOn(updater, 'checkForUpdates').mockResolvedValue({
    mode, hasUpdate: true, currentVersion: '1', latestVersion: '2', releaseName: '', releaseNotes: '新版本',
    publishedAt: '', htmlUrl: '', autoUpdate: {} as never, downloadUrl: 'https://example.org', assetName: 'test.exe',
  });
  click('btn-source');
  edit('正在编辑');
  click('btn-version');
  await tick();
  click('upd-primary');
  await tick();
  expect((el('confirm-dialog') as HTMLDialogElement).open).toBe(true);
  click('confirm-btn-cancel');
  await tick();
  expect(install).not.toHaveBeenCalled();
  expect(download).not.toHaveBeenCalled();
  expect(write).not.toHaveBeenCalled();
  expect(destroy).not.toHaveBeenCalled();
  expect(el('shell').inert).toBe(false);
});

it('退出防重入，逐篇询问时迟到的 close 不串关，末篇取消保留全部草稿', async () => {
  const { exit, destroy, preventDefault, clear, draft } = await boot();
  click('btn-source');
  for (const text of ['前一篇', '后一篇']) { click('btn-new-tab'); edit(text); }
  await tick(1600);
  expect(draft).toHaveBeenCalledTimes(2);
  const first = exit();
  await exit();
  await tick();
  expect(preventDefault).toHaveBeenCalledTimes(2);
  expect(el('confirm-message').textContent).toContain('前一篇');
  click('confirm-btn-secondary');
  await tick(2);
  expect(el('confirm-message').textContent).toContain('后一篇');
  expect((el('confirm-dialog') as HTMLDialogElement).open).toBe(true);
  click('confirm-btn-cancel');
  await first;
  expect(el('shell').inert).toBe(false);
  expect(clear).not.toHaveBeenCalled();
  expect(destroy).not.toHaveBeenCalled();
  const again = exit();
  await tick();
  click('confirm-btn-secondary');
  await tick(2);
  click('confirm-btn-secondary');
  await again;
  expect(clear).toHaveBeenCalledTimes(2);
  expect(destroy).toHaveBeenCalledTimes(1);
  expect(document.querySelectorAll('.tab-item')).toHaveLength(3);
});

it('关闭用退出保存，销毁窗口失败后恢复编辑和计时', async () => {
  const { write, destroy, exit } = await boot({ showReadingTime: false });
  expect(['stat-read', 'stat-read-sep'].every(id => el(id).classList.contains('hidden'))).toBe(true);
  const box = el('set-show-reading-time') as HTMLInputElement;
  box.checked = true;
  box.dispatchEvent(new Event('change'));
  expect(['stat-read', 'stat-read-sep'].some(id => el(id).classList.contains('hidden'))).toBe(false);
  destroy.mockRejectedValueOnce('失败');
  click('btn-source');
  edit('关闭');
  await exit();
  expect(write.mock.calls[0][3]?.saveMode).toBe('auto-close');
  expect(el('shell').inert).toBe(false);
  edit('继续');
  await tick(2000);
  expect(write.mock.calls[1][3]?.saveMode).toBe('auto');
});

it.each(['未输入', '已输入'])('R2HTML 外部解析失败后，%s的原表单仍可继续编辑', async state => {
  const { app, read, external, draft, exit, destroy } =
    await boot({ autoSave: false }, [], 'utf8', '<div>旧稿</div>\n');
  document.querySelector<HTMLButtonElement>('.raw-html-edit-btn')!.click();
  const input = document.querySelector<HTMLTextAreaElement>('.raw-html-source')!;
  if (state === '已输入') {
    input.value = '<div>未完成</div>';
    input.dispatchEvent(new Event('input', { bubbles: true }));
  }
  const before = input.value;
  const md = await import('../../services/markdown');
  const parse = vi.spyOn(md, 'markdownToEditorHtml').mockImplementationOnce(() => {
    throw Error('解析器报错');
  });
  read.mockResolvedValueOnce({ ...disk, content: '外部' });
  external(); await tick();
  if (state === '已输入') {
    click('ext-btn-primary'); await tick();
  }
  expect(parse).toHaveBeenCalled();
  expect(input.isConnected).toBe(true);
  expect(input.value).toBe(before);
  input.value = '<div>刚输入新稿</div>';
  input.dispatchEvent(new Event('input', { bubbles: true }));
  await tick(1800);
  expect(app.editor.hasPendingRawHtmlEdit()).toBe(true);
  expect(draft.mock.calls.at(-1)?.[2]).toContain('刚输入新稿');
  const closing = exit(); await tick(5);
  expect((el('confirm-dialog') as HTMLDialogElement).open).toBe(true);
  click('confirm-btn-cancel'); await tick(10);
  await closing;
  expect(destroy).not.toHaveBeenCalled();
});

// ---------- v1.12.0 外部文件自动刷新与防丢稿（桌面指纹流程） ----------

it('桌面：watcher 通知同指纹时零读盘零重绘，不弹横幅也不弹对比', async () => {
  const { read, snap, stat, external, app } = await boot({ autoSave: false }, [], 'utf8', '原稿\n', { desktop: true });
  await tick();
  const readCalls = read.mock.calls.length;
  read.mockClear();
  snap.mockClear();
  stat!.mockClear();
  stat!.mockResolvedValue({ exists: true, fingerprint: 'a', diskBytes: 100, tooLarge: false });
  external();
  await tick(50);
  expect(stat).toHaveBeenCalledWith(path);
  expect(read).not.toHaveBeenCalled();
  expect(snap).not.toHaveBeenCalled();
  expect(readCalls).toBeGreaterThan(0);
  expect(el('external-change-banner').classList.contains('hidden')).toBe(true);
  expect((document.getElementById('conflict-dialog') as HTMLDialogElement).open).toBe(false);
  expect(app.getMarkdown()).toBe('原稿\n');
});

it('桌面：干净文档外部修改自动备份并静默更新，不弹普通刷新提示也不闪横幅', async () => {
  const { read, snap, stat, external, app, bridge } = await boot({ autoSave: false }, [], 'utf8', '旧正文\n', { desktop: true });
  const newFile = { ...disk, content: '磁盘新正文\n', fingerprint: 'b', diskBytes: 20 };
  stat!.mockResolvedValue({ exists: true, fingerprint: 'b', diskBytes: 20, tooLarge: false });
  read.mockResolvedValue(newFile);
  external();
  await tick(50);
  expect(snap).toHaveBeenCalledWith(path, '旧正文\n', 'backup');
  expect(snap.mock.calls.filter(c => c[2] === 'backup')).toHaveLength(1);
  expect(app.getMarkdown()).toBe('磁盘新正文\n');
  expect(el('external-change-banner').classList.contains('hidden')).toBe(true);
  expect(el('toast').textContent).not.toContain('已在外部更新');
  expect(await bridge.readTextFile).toBeDefined();
  expect(app.getMarkdown()).toBe('磁盘新正文\n');
});

const keepConflict = () => document.querySelector<HTMLButtonElement>('#conflict-dialog .modal-foot .secondary-btn')!;

it('桌面：当前脏稿自动弹出对比框，保留后同版不再弹，新版本才再弹，稿子与草稿都保留', async () => {
  const { read, stat, external, draft, app, write } = await boot({ autoSave: true }, [], 'utf8', '原稿\n', { desktop: true });
  click('btn-source');
  edit('本地新稿');
  const bFile = { ...disk, content: '磁盘 B\n', fingerprint: 'b', diskBytes: 12 };
  stat!.mockResolvedValue({ exists: true, fingerprint: 'b', diskBytes: 12, tooLarge: false });
  read.mockResolvedValue(bFile);
  external();
  await tick(50);
  const dlg = (document.getElementById('conflict-dialog') as HTMLDialogElement);
  expect(dlg.open).toBe(true);
  expect(el('conflict-diff').textContent).toContain('磁盘 B');
  expect(field('source-editor').value).toBe('本地新稿');
  expect(el('external-change-banner').classList.contains('hidden')).toBe(false);
  expect(el('external-change-banner').dataset.kind).toBe('modified');
  // 安全按钮文案与自动聚焦保持在原对比框上
  expect(keepConflict().textContent).toBe('保留当前修改');
  expect(keepConflict().hasAttribute('autofocus')).toBe(true);
  expect(el('conflict-btn-load').textContent).toBe('加载磁盘版本');
  // 点「保留当前修改」：只关框，横幅和保护继续有效
  keepConflict().click();
  await tick(5);
  expect(dlg.open).toBe(false);
  expect(field('source-editor').value).toBe('本地新稿');
  expect(el('external-change-banner').classList.contains('hidden')).toBe(false);
  // 自动保存被暂停，停笔两秒也不写盘
  edit('继续写');
  await tick(2500);
  expect(write).not.toHaveBeenCalled();
  // 同一外部版本重复通知：不再自动弹
  read.mockClear();
  external();
  await tick(50);
  expect(dlg.open).toBe(false);
  // 磁盘出现 C：自动再弹一次
  stat!.mockResolvedValue({ exists: true, fingerprint: 'c', diskBytes: 12, tooLarge: false });
  read.mockResolvedValue({ ...disk, content: '磁盘 C\n', fingerprint: 'c', diskBytes: 12 });
  external();
  await tick(50);
  expect(dlg.open).toBe(true);
  expect(el('conflict-diff').textContent).toContain('磁盘 C');
  expect(field('source-editor').value).toBe('继续写');
  expect(draft).toHaveBeenCalled();
  expect(app.getMarkdown()).toBe('继续写');
  // 无冲突对照：保留 C 后关闭对比框并明确加载磁盘版本，之后继续输入能正常自动写盘
  keepConflict().click();
  await tick(5);
  click('ext-btn-primary');
  await tick(50);
  expect(field('source-editor').value).toBe('磁盘 C\n');
  edit('恢复自动保存');
  await tick(2100);
  expect(write).toHaveBeenCalledTimes(1);
  expect(write.mock.calls[0][3]?.saveMode).toBe('auto');
});

it('桌面：保存途中到达真实新冲突，迟到的写入成功不能抹掉横幅，不自动加载，忽略后仍不自动写', async () => {
  const { write, snap, stat, external, read } = await boot({ autoSave: true }, [], 'utf8', '原稿\n', { desktop: true });
  click('btn-source');
  edit('已写入');
  let finishWrite!: () => void;
  write.mockImplementationOnce(() => new Promise(resolve => {
    finishWrite = () => resolve({ fingerprint: 'b', snapshotStatus: 'throttled' });
  }));
  save();
  await tick();
  expect(write).toHaveBeenCalledTimes(1);
  external();
  await tick(10);
  stat!.mockResolvedValue({ exists: true, fingerprint: 'foreign', diskBytes: 20, tooLarge: false });
  read.mockClear();
  finishWrite();
  await tick(50);
  // 写入成功，但新到的外部版本仍然保留横幅，正文保留，不自动拉取
  expect(el('external-change-banner').classList.contains('hidden')).toBe(false);
  expect(el('external-change-banner').dataset.kind).toBe('modified');
  expect(read).not.toHaveBeenCalled();
  expect(field('source-editor').value).toBe('已写入');
  // 忽略横幅后仍不自动写回
  click('ext-btn-ignore');
  edit('即将放弃');
  await tick(3000);
  expect(write).toHaveBeenCalledTimes(1);
  // 关闭标签：确认对话框选不保存，只把上次成功写入的正文补存时光机
  document.querySelector<HTMLButtonElement>('.tab-close')!.click();
  await tick();
  click('confirm-btn-secondary');
  await tick(50);
  expect(write).toHaveBeenCalledTimes(1);
  expect(snap.mock.calls.filter(c => c[2] === 'doc')).toEqual([[path, '已写入', 'doc']]);
});

it('桌面：自身保存回声（同指纹通知）不会永久挡住后续自动保存', async () => {
  const { write, stat, external, snap } = await boot({ autoSave: true }, [], 'utf8', '原稿\n', { desktop: true });
  click('btn-source');
  edit('第一次');
  let finishWrite!: () => void;
  write.mockImplementationOnce(() => new Promise(resolve => {
    finishWrite = () => resolve({ fingerprint: 'b', snapshotStatus: 'saved' });
  }));
  await tick(2000);
  expect(write).toHaveBeenCalledTimes(1);
  // 写入途中到达的只是本次保存产生的同指纹回声
  external();
  await tick(10);
  stat!.mockResolvedValue({ exists: true, fingerprint: 'b', diskBytes: 12, tooLarge: false });
  finishWrite();
  await tick(50);
  expect(el('external-change-banner').classList.contains('hidden')).toBe(true);
  // 确认无变化后，下一次修改仍能正常自动保存
  edit('第二次');
  await tick(2000);
  expect(write).toHaveBeenCalledTimes(2);
  expect(snap.mock.calls.some(c => c[1] === '第二次')).toBe(false);
});

it('桌面：保存失败不解除已有的外部修改保护', async () => {
  const { write, read, stat, external } = await boot({ autoSave: true }, [], 'utf8', '原稿\n', { desktop: true });
  click('btn-source');
  edit('本地稿');
  stat!.mockResolvedValue({ exists: true, fingerprint: 'b', diskBytes: 12, tooLarge: false });
  read.mockResolvedValue({ ...disk, content: '磁盘 B\n', fingerprint: 'b', diskBytes: 12 });
  external();
  await tick(50);
  const dlg = (document.getElementById('conflict-dialog') as HTMLDialogElement);
  expect(dlg.open).toBe(true);
  keepConflict().click();
  await tick(5);
  write.mockRejectedValueOnce('[READONLY] 文件只读');
  save();
  await tick();
  expect(el('confirm-btn-primary').textContent).toBe('覆盖保存');
  click('confirm-btn-primary');
  await tick(50);
  expect(el('toast').textContent).toContain('保存失败');
  // 保护与横幅仍在，继续输入也不会自动写回
  expect(el('external-change-banner').classList.contains('hidden')).toBe(false);
  edit('再写');
  await tick(3000);
  expect(write).toHaveBeenCalledTimes(1);
  expect(field('source-editor').value).toBe('再写');
  // 对照：明确加载磁盘版本解除阻塞后，自动保存恢复，停笔 2 秒正常写盘
  click('ext-btn-primary');
  await tick(50);
  expect(field('source-editor').value).toBe('磁盘 B\n');
  edit('解除阻塞后的新稿');
  await tick(2100);
  expect(write).toHaveBeenCalledTimes(2);
  expect(write.mock.calls[1][3]?.saveMode).toBe('auto');
});

it('桌面：保存返回冲突时在保存队列清空后核实指纹并自动弹出对比', async () => {
  const { write, read, stat } = await boot({ autoSave: false }, [], 'utf8', '原稿\n', { desktop: true });
  click('btn-source');
  edit('本地稿');
  write.mockRejectedValueOnce('[CONFLICT] 原文件已变化');
  read.mockResolvedValue({ ...disk, content: '磁盘 B\n', fingerprint: 'b', diskBytes: 12 });
  stat!.mockResolvedValue({ exists: true, fingerprint: 'b', diskBytes: 12, tooLarge: false });
  save();
  await tick();
  const dlg = (document.getElementById('conflict-dialog') as HTMLDialogElement);
  await tick(50);
  expect(dlg.open).toBe(true);
  expect(el('conflict-diff').textContent).toContain('磁盘 B');
  expect(el('external-change-banner').classList.contains('hidden')).toBe(false);
  expect(field('source-editor').value).toBe('本地稿');
});

it('桌面：窗口回到前台把同一轮聚焦合并 100ms，两次核对至少间隔 750ms，冷却期提示在末尾补查', async () => {
  const { stat } = await boot({ autoSave: false }, [], 'utf8', '原稿\n', { desktop: true });
  await tick();
  stat!.mockClear();
  // 同一轮 focus + focus 合并成一次
  window.dispatchEvent(new Event('focus'));
  await tick(40);
  window.dispatchEvent(new Event('focus'));
  await tick(59);
  expect(stat).not.toHaveBeenCalled();
  await tick(1);
  expect(stat).toHaveBeenCalledTimes(1);
  expect(stat).toHaveBeenCalledWith(path);
  // 冷却期内再次聚焦：不立刻启动，在 750ms 末尾补一次
  await tick(200);
  window.dispatchEvent(new Event('focus'));
  await tick(450);
  expect(stat).toHaveBeenCalledTimes(1);
  await tick(100);
  expect(stat).toHaveBeenCalledTimes(2);
  // 冷却期内的提示仍在冷却结束那一刻补查一次
  await tick(500);
  window.dispatchEvent(new Event('focus'));
  await tick(249);
  expect(stat).toHaveBeenCalledTimes(2);
  await tick(1);
  expect(stat).toHaveBeenCalledTimes(3);
  // 冷却结束后的新提示按 100ms 合并启动
  await tick(800);
  window.dispatchEvent(new Event('focus'));
  await tick(99);
  expect(stat).toHaveBeenCalledTimes(3);
  await tick(1);
  expect(stat).toHaveBeenCalledTimes(4);
});

it('桌面：隐藏时取消待查定时并保留标记，重新可见后核对一次；回前台同时独立重读目录树', async () => {
  const { stat, read } = await boot({ autoSave: false }, [], 'utf8', '原稿\n', { desktop: true });
  await tick();
  stat!.mockClear();
  let hidden = true;
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => (hidden ? 'hidden' : 'visible') });
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden });
  window.dispatchEvent(new Event('focus'));
  await tick(50);
  // 隐藏：取消尚未触发的定时，留下待查标记
  document.dispatchEvent(new Event('visibilitychange'));
  await tick(2000);
  expect(stat).not.toHaveBeenCalled();
  // 回到可见：重新安排并核对活动文档
  hidden = false;
  document.dispatchEvent(new Event('visibilitychange'));
  await tick(150);
  expect(stat).toHaveBeenCalledWith(path);
  expect(read).toBeDefined();
});

it('桌面：workspace-dirs-changed 核对根一致后静默重读指定目录，根不一致则忽略', async () => {
  const { bridge, triggerDirsChanged } = await boot({ autoSave: false }, [], 'utf8', '原稿\n', { desktop: true });
  const app = (window as unknown as { __blueV1: { setWorkspaceDir(dir: string): Promise<void> } }).__blueV1;
  const files: Record<string, { name: string; path: string }[]> = { '/ws': [{ name: 'a.md', path: '/ws/a.md' }] };
  const listDir = vi.spyOn(bridge, 'listDir').mockImplementation(async dir => ({
    path: dir, dirs: [], files: (files[dir] ?? []).map(item => ({ ...item })),
  }));
  await app.setWorkspaceDir('/ws');
  await tick();
  expect(el('file-tree').textContent).toContain('a.md');
  listDir.mockClear();
  // 根不一致：忽略
  triggerDirsChanged('/other', ['/ws']);
  await tick(20);
  expect(listDir).not.toHaveBeenCalled();
  // 根一致：只静默重读事件给出的目录
  files['/ws'].push({ name: 'b.md', path: '/ws/b.md' });
  triggerDirsChanged('/ws', ['/ws']);
  await tick(20);
  expect(el('file-tree').textContent).toContain('b.md');
  expect(listDir.mock.calls.map(c => c[0])).toEqual(['/ws']);
});

// ---------- v1.12.0 复审修复：真实主入口回归测试 ----------

const conflictDialog = () => el('conflict-dialog') as HTMLDialogElement;
const bannerHidden = () => el('external-change-banner').classList.contains('hidden');
const bDisk = (content = '磁盘 B\n', fingerprint = 'b', diskBytes = 12): ReadFileResp => ({
  ...disk, path, name: 'a.md', content, fingerprint, diskBytes,
});
const fpResp = (fingerprint: string, diskBytes = 12) => ({ exists: true, fingerprint, diskBytes, tooLarge: false });
const goneResp = { exists: false, fingerprint: null, diskBytes: 0, tooLarge: false };

/** 打开一篇有本地改动的源码稿，并收到磁盘 B 的通知弹出对比框 */
async function bootConflict(opts: { autoSave?: boolean } = {}) {
  const booted = await boot({ autoSave: opts.autoSave ?? true }, [], 'utf8', '原稿\n', { desktop: true });
  click('btn-source');
  edit('本地新稿');
  booted.stat!.mockResolvedValue(fpResp('b'));
  booted.read.mockResolvedValue(bDisk());
  booted.external();
  await tick(50);
  expect(conflictDialog().open).toBe(true);
  return booted;
}

it.each(['拒绝', '空结果', '缺字段', '删除', '超限', '新版', '正文缺指纹'])('R2-1 保存冲突后横幅加载遇到%s保留本地稿和原基准', async mode => {
  const { write, read, stat, clear, draft, snap } = await boot({ autoSave: false }, [], 'utf8', 'A', { desktop: true });
  click('btn-source');
  edit('本地稿');
  write.mockRejectedValueOnce('[CONFLICT] 原文件已变化');
  stat!.mockRejectedValue('[READ_FAILED] offline');
  save(); await tick(50);
  expect(bannerHidden()).toBe(false);
  stat!.mockClear();
  clear.mockClear();
  snap.mockClear();
  read.mockResolvedValue({ ...bDisk(), fingerprint: mode === '正文缺指纹' ? undefined : 'b' });
  if (mode === '空结果') stat!.mockResolvedValue(null);
  if (mode === '缺字段') stat!.mockResolvedValue({ exists: true, tooLarge: false, fingerprint: 'b' });
  if (mode === '删除') stat!.mockResolvedValue(goneResp);
  if (mode === '超限') stat!.mockResolvedValue({ ...goneResp, exists: true, tooLarge: true, diskBytes: 10_000_001 });
  if (mode === '新版') stat!.mockResolvedValue(fpResp('c'));
  click('ext-btn-primary'); await tick(100);
  expect(stat).toHaveBeenCalledTimes(mode === '正文缺指纹' ? 0 : 1);
  expect(snap).toHaveBeenCalledTimes(mode === '正文缺指纹' ? 0 : 1);
  expect(el('toast').textContent).toContain(['删除', '超限', '新版'].includes(mode) ? '重新对比' : '无法核对');
  await tick(1700);
  expect(field('source-editor').value).toBe('本地稿');
  expect(draft.mock.calls.at(-1)?.slice(2)).toEqual(['本地稿', 'a']);
  expect(clear).not.toHaveBeenCalled();
  expect(bannerHidden()).toBe(false);
});

it.each(['横幅', '对比框'])('从%s手动加载 B，备份期间收到 C 通知仍保留 A 和草稿', async entry => {
  const { read, stat, external, clear, snap, write } = await boot({ autoSave: true }, [], 'utf8', 'A', { desktop: true });
  click('btn-source');
  stat!.mockResolvedValue(fpResp('b'));
  read.mockRejectedValueOnce('暂时读不到').mockResolvedValue(bDisk());
  external(); await tick(50);
  expect(bannerHidden()).toBe(false);
  if (entry === '对比框') {
    click('ext-btn-diff'); await tick(50);
    expect(conflictDialog().open).toBe(true);
    expect(el('conflict-diff').textContent).toContain('磁盘 B');
  }
  let finish!: () => void;
  snap.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve('saved'); }));
  clear.mockClear();
  click(entry === '横幅' ? 'ext-btn-primary' : 'conflict-btn-load'); await tick(50);
  expect(snap).toHaveBeenCalledWith(path, 'A', 'backup');
  read.mockClear(); stat!.mockClear();
  stat!.mockResolvedValue(fpResp('c'));
  read.mockResolvedValue(bDisk('C', 'c'));
  external(); await tick(100);
  expect(stat).toHaveBeenCalled();
  expect(el('toast').textContent).toContain('磁盘版本又有更新');
  finish(); await tick(100);
  window.dispatchEvent(new Event('focus')); await tick(900);
  expect(field('source-editor').value).toBe('A');
  expect(bannerHidden()).toBe(false);
  expect(conflictDialog().open).toBe(false);
  expect(read).not.toHaveBeenCalled();
  expect(clear).not.toHaveBeenCalled();
  expect(write).not.toHaveBeenCalled();
});

it('R2-2 手动备份后 B 变 C，等用户再次决定才加载', async () => {
  const { read, stat, external, clear, snap } = await boot({}, [], 'utf8', 'A', { desktop: true });
  click('btn-source');
  stat!.mockResolvedValue(fpResp('b'));
  read.mockRejectedValueOnce('暂时读不到').mockResolvedValue(bDisk());
  external(); await tick(50);
  expect(bannerHidden()).toBe(false);
  read.mockClear(); clear.mockClear();
  snap.mockImplementationOnce(async () => {
    stat!.mockResolvedValue(fpResp('c'));
    read.mockResolvedValue(bDisk('C', 'c'));
    return 'saved';
  });
  click('ext-btn-primary'); await tick(500);
  expect(el('toast').textContent).toContain('重新对比');
  window.dispatchEvent(new Event('focus')); await tick(900);
  expect(field('source-editor').value).toBe('A');
  expect(bannerHidden()).toBe(false);
  expect(read).toHaveBeenCalledOnce();
  expect(clear).not.toHaveBeenCalled();
  click('ext-btn-primary'); await tick(50);
  expect(field('source-editor').value).toBe('C');
  expect(bannerHidden()).toBe(true);
});

it('R2-3 忽略后从保存确认框查看对比，可重新选择加载', async () => {
  const { write, clear, snap } = await bootConflict();
  keepConflict().click(); await tick(5);
  click('ext-btn-ignore');
  save(); await tick(20);
  click('confirm-btn-compare'); await tick(50);
  expect(conflictDialog().open).toBe(true);
  expect(el('conflict-diff').textContent).toContain('磁盘 B');
  click('conflict-btn-load'); await tick(50);
  expect(field('source-editor').value).toBe('磁盘 B\n');
  expect(snap).toHaveBeenCalledWith(path, '本地新稿', 'backup');
  expect(clear).toHaveBeenCalledOnce();
  expect(write).not.toHaveBeenCalled();
});

it.each(['缺失', '拒绝'])('R2-4 另存后不等旧路径返回%s，新文件立即核对、自动保存并保护新冲突', async mode => {
  const { bridge, read, stat, external, write, watcher } = await boot({ autoSave: true }, [], 'utf8', 'A', { desktop: true });
  click('btn-source'); edit('本地稿');
  const target = '/notes/new.md';
  vi.spyOn(bridge, 'pickSaveFile').mockResolvedValue(target);
  read.mockRejectedValueOnce(new Error('读取文件失败: (os error 2)'));
  let release!: () => void;
  stat!.mockImplementationOnce(() => new Promise((resolve, reject) => {
    release = () => mode === '缺失' ? resolve(goneResp) : reject('[READ_FAILED] offline');
  })).mockResolvedValue(fpResp('b'));
  external(); await tick(20);
  expect(release).toBeTypeOf('function');
  window.dispatchEvent(new KeyboardEvent('keydown', { key: 's', ctrlKey: true, shiftKey: true }));
  await tick(80);
  expect(stat).toHaveBeenCalledWith(target);
  edit('新路径修改'); await tick(2600);
  expect(write).toHaveBeenCalledTimes(2);
  expect(write.mock.calls[1][0]).toBe(target);
  expect(write.mock.calls[1][3]?.saveMode).toBe('auto');
  edit('再修改');
  let finish!: () => void;
  stat!.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve(fpResp('c')); }));
  read.mockResolvedValue({ ...bDisk('外部 C', 'c'), path: target });
  watcher.mock.calls[0][0]({ path: target, kind: 'modified', timestamp: 2 });
  await tick(10); release(); await tick(2600);
  expect(write).toHaveBeenCalledTimes(2);
  expect(bannerHidden()).toBe(true);
  finish(); await tick(50);
  expect(conflictDialog().open).toBe(true);
  expect(field('source-editor').value).toBe('再修改');
});

it.each([false, true])('R2-5 读盘途中组字，结束后补查，输入是否提交 %s', async committed => {
  const { read, stat, external, clear } = await boot({}, [], 'utf8', 'A', { desktop: true });
  click('btn-source');
  let finish!: () => void;
  stat!.mockResolvedValue(fpResp('b'));
  read.mockClear().mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve(bDisk()); })).mockResolvedValue(bDisk());
  external(); await tick(20);
  const src = field('source-editor');
  src.dispatchEvent(new Event('compositionstart'));
  finish(); await tick(20);
  expect(src.value).toBe('A');
  expect(clear).not.toHaveBeenCalled();
  if (committed) edit('新输入');
  src.dispatchEvent(new Event('compositionend')); await tick(1300);
  expect(read).toHaveBeenCalledTimes(2);
  expect(src.value).toBe(committed ? '新输入' : '磁盘 B\n');
  expect(conflictDialog().open).toBe(committed);
  if (committed) expect(clear).not.toHaveBeenCalled();
});

it.each([2_000_000, 1_900_000])('R2-6 磁盘 %i 字节或解码后达阈值，先确认再备份旧小稿', async bytes => {
  const { read, stat, external, clear, snap } = await boot({ autoSave: false }, [], 'utf8', 'A', { desktop: true });
  click('btn-source'); edit('本地稿');
  const large = 'x'.repeat(2_000_000);
  stat!.mockResolvedValue(fpResp('b', bytes));
  read.mockResolvedValue(bDisk(large, 'b', bytes));
  external(); await tick(50);
  stat!.mockClear();
  click('ext-btn-primary'); await tick(30);
  expect((el('confirm-dialog') as HTMLDialogElement).open).toBe(true);
  click('confirm-btn-cancel'); await tick(30);
  expect(field('source-editor').value).toBe('本地稿');
  expect(clear).not.toHaveBeenCalled();
  expect(snap).not.toHaveBeenCalled();
  expect(bannerHidden()).toBe(false);
  click('ext-btn-primary'); await tick(30);
  click('confirm-btn-primary'); await tick(80);
  expect(snap).toHaveBeenCalledWith(path, '本地稿', 'backup');
  expect(stat).toHaveBeenCalledOnce();
  expect(snap.mock.invocationCallOrder[0]).toBeLessThan(stat!.mock.invocationCallOrder[0]);
  expect(field('source-editor').value === large).toBe(true);
  expect(bannerHidden()).toBe(true);
});

it('R2-7 忽略 B 后删除又恢复 B，清除删除横幅并继续暂停自动保存', async () => {
  const { stat, external, write } = await bootConflict();
  keepConflict().click(); await tick(5); click('ext-btn-ignore');
  stat!.mockResolvedValue(goneResp); external('removed'); await tick(50);
  expect(bannerHidden()).toBe(false);
  stat!.mockResolvedValue(fpResp('b')); external(); await tick(50);
  expect(bannerHidden()).toBe(true);
  expect(conflictDialog().open).toBe(false);
  edit('继续修改'); await tick(2600);
  expect(write).not.toHaveBeenCalled();
});

it('R2-8 写入时窗口聚焦，切到新页后不再核对旧页', async () => {
  const { write, read, stat, bridge } = await boot({ autoSave: false }, [], 'utf8', 'A', { desktop: true });
  click('btn-source'); edit('手动保存');
  let finish!: () => void;
  write.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve(saved); }));
  save(); await tick(30);
  expect(write).toHaveBeenCalledOnce();
  const watch = vi.spyOn(bridge, 'watchFile').mockResolvedValue(undefined);
  read.mockClear(); stat!.mockClear().mockResolvedValue(fpResp('c'));
  window.dispatchEvent(new Event('focus')); await tick(900);
  expect(watch).toHaveBeenCalledWith(path);
  expect(stat).not.toHaveBeenCalled();
  click('btn-new-tab'); await tick(30);
  expect(document.querySelectorAll('.tab-item')).toHaveLength(2);
  finish(); await tick(1000);
  expect(stat).not.toHaveBeenCalledWith(path);
  expect(read).not.toHaveBeenCalled();
});

it('对照：开启自动保存且没有外部冲突时，停笔 2 秒会自动写盘', async () => {
  const { write } = await boot({ autoSave: true }, [], 'utf8', '原稿\n', { desktop: true });
  click('btn-source');
  edit('无冲突新稿');
  await tick(2100);
  expect(write).toHaveBeenCalledTimes(1);
  expect(write.mock.calls[0][3]?.saveMode).toBe('auto');
});

it('H1 真实入口：对比框开着且磁盘版本未变，点「加载磁盘版本」成功加载正文并关框', async () => {
  const { read, snap, clear } = await bootConflict();
  expect(document.querySelector('dialog[open]')).toBe(conflictDialog());
  expect(el('conflict-diff').textContent).toContain('磁盘 B');
  const readsBefore = read.mock.calls.length;
  clear.mockClear();
  snap.mockClear();
  click('conflict-btn-load');
  await tick(50);
  expect(conflictDialog().open).toBe(false);
  expect(el('conflict-diff').childNodes.length).toBe(0);
  expect(field('source-editor').value).toBe('磁盘 B\n');
  expect(read.mock.calls.length).toBe(readsBefore + 1);
  expect(snap).toHaveBeenCalledWith(path, '本地新稿', 'backup');
  expect(clear).toHaveBeenCalled();
  expect(bannerHidden()).toBe(true);
  expect(el('toast').textContent).not.toContain('文档已变化');
});

it('H1 真实入口：对比框展示 B 期间收到磁盘变 C 的通知，点加载被拒绝并提示重新对比', async () => {
  const { stat, read, external } = await bootConflict();
  stat!.mockResolvedValue(fpResp('c'));
  read.mockResolvedValue(bDisk('磁盘 C\n', 'c'));
  external();
  await tick(30);
  expect(conflictDialog().open).toBe(true);
  expect(el('conflict-diff').textContent).toContain('磁盘 B');
  expect(bannerHidden()).toBe(false);
  read.mockClear();
  click('conflict-btn-load');
  await tick(20);
  expect(el('toast').textContent).toContain('文档已变化，请重新对比');
  expect(conflictDialog().open).toBe(true);
  expect(field('source-editor').value).toBe('本地新稿');
  expect(read).not.toHaveBeenCalled();
});

it('H1 真实入口：展示 B 期间磁盘悄悄变成 C（无通知），点加载也拒绝换稿并提示重新对比', async () => {
  const { read, clear, snap } = await bootConflict();
  read.mockReset();
  read.mockResolvedValue(bDisk('磁盘 C\n', 'c'));
  clear.mockClear();
  snap.mockClear();
  click('conflict-btn-load');
  await tick(50);
  expect(el('toast').textContent).toContain('磁盘版本又有更新，请重新对比后再决定');
  expect(field('source-editor').value).toBe('本地新稿');
  expect(clear).not.toHaveBeenCalled();
  expect(snap).not.toHaveBeenCalled();
  expect(bannerHidden()).toBe(false);
  expect(el('conflict-diff').childNodes.length).toBe(0);
});

it('H1 真实入口：对比框开着时用户继续输入，点加载被拒绝且保留新输入', async () => {
  const { read } = await bootConflict();
  read.mockClear();
  edit('用户继续修改');
  click('conflict-btn-load');
  await tick(10);
  expect(el('toast').textContent).toContain('文档已变化，请重新对比');
  expect(conflictDialog().open).toBe(true);
  expect(field('source-editor').value).toBe('用户继续修改');
  expect(read).not.toHaveBeenCalled();
});

it('H1 真实入口：对比框开着时文件被外部删除，对比框立即作废，旧加载按钮不再加载任何版本', async () => {
  const { stat, read, external, clear } = await bootConflict();
  stat!.mockReset();
  stat!.mockResolvedValue(goneResp);
  read.mockClear();
  clear.mockClear();
  external('removed');
  await tick(50);
  expect(conflictDialog().open).toBe(false);
  expect(bannerHidden()).toBe(false);
  expect(el('external-change-banner').dataset.kind).toBe('removed');
  expect(el('toast').textContent).toContain('恢复后请重新对比');
  expect(el('conflict-diff').childNodes.length).toBe(0);
  click('conflict-btn-load');
  await tick(20);
  expect(read).not.toHaveBeenCalled();
  expect(clear).not.toHaveBeenCalled();
  expect(field('source-editor').value).toBe('本地新稿');
});

it('H2 真实入口：横幅加载在备份后指纹复核被拒时立即中止，正文、草稿、横幅与基准都保留', async () => {
  const { read, snap, stat, clear, draft } = await bootConflict();
  keepConflict().click();
  await tick(5);
  expect(bannerHidden()).toBe(false);
  snap.mockClear();
  clear.mockClear();
  stat!.mockReset();
  stat!.mockRejectedValue('[READ_FAILED] 网络断开');
  click('ext-btn-primary');
  await tick(60);
  expect(snap).toHaveBeenCalledWith(path, '本地新稿', 'backup');
  expect(field('source-editor').value).toBe('本地新稿');
  expect(clear).not.toHaveBeenCalled();
  expect(bannerHidden()).toBe(false);
  expect(el('external-change-banner').dataset.kind).toBe('modified');
  expect(el('toast').textContent).toContain('无法核对');
  expect(el('toast').textContent).not.toContain('删除');
  // 草稿仍在：停笔后补存的仍是本地原稿
  await tick(1600);
  expect(draft.mock.calls.at(-1)?.[2]).toBe('本地新稿');
  expect(clear).not.toHaveBeenCalled();
  // 基准与已确认版本都保留：恢复可核对后再点加载能成功换上 B
  stat!.mockReset();
  stat!.mockResolvedValue(fpResp('b'));
  read.mockResolvedValue(bDisk());
  click('ext-btn-primary');
  await tick(60);
  expect(field('source-editor').value).toBe('磁盘 B\n');
  expect(bannerHidden()).toBe(true);
});

it('H3 真实入口：未忽略的删除在原样重建后停笔 2 秒自动保存恢复写入', async () => {
  const { stat, external, write } = await boot({ autoSave: true }, [], 'utf8', '原稿\n', { desktop: true });
  click('btn-source');
  edit('本地稿');
  stat!.mockResolvedValue(goneResp);
  external('removed');
  await tick(50);
  expect(el('external-change-banner').dataset.kind).toBe('removed');
  stat!.mockResolvedValue(fpResp('a'));
  external();
  await tick(50);
  expect(bannerHidden()).toBe(true);
  expect(write).not.toHaveBeenCalled();
  await tick(2100);
  expect(write).toHaveBeenCalledTimes(1);
  expect(write.mock.calls[0][3]?.saveMode).toBe('auto');
  expect(write.mock.calls[0][1]).toBe('本地稿');
});

it('H3 真实入口：未忽略的删除原样重建后，失焦也会立即触发自动保存', async () => {
  const { stat, external, write } = await boot({ autoSave: true }, [], 'utf8', '原稿\n', { desktop: true });
  click('btn-source');
  edit('本地稿');
  stat!.mockResolvedValue(goneResp);
  external('removed');
  await tick(50);
  stat!.mockResolvedValue(fpResp('a'));
  external();
  await tick(50);
  expect(write).not.toHaveBeenCalled();
  window.dispatchEvent(new Event('blur'));
  await tick(50);
  expect(write).toHaveBeenCalledTimes(1);
  expect(write.mock.calls[0][3]?.saveMode).toBe('auto');
});

it('H3 真实入口：忽略删除后原样重建，停笔 2 秒与失焦都不恢复自动保存，直到手动保存成功才解锁', async () => {
  const { stat, external, write } = await boot({ autoSave: true }, [], 'utf8', '原稿\n', { desktop: true });
  click('btn-source');
  edit('本地稿');
  stat!.mockResolvedValue(goneResp);
  external('removed');
  await tick(50);
  click('ext-btn-ignore');
  expect(bannerHidden()).toBe(true);
  stat!.mockResolvedValue(fpResp('a'));
  external();
  await tick(50);
  expect(bannerHidden()).toBe(true);
  await tick(2600);
  expect(write).not.toHaveBeenCalled();
  window.dispatchEvent(new Event('blur'));
  await tick(50);
  expect(write).not.toHaveBeenCalled();
  expect(field('source-editor').value).toBe('本地稿');
  // 用户主动保存成功（确认覆盖重建后的文件）才解除忽略阻塞
  save();
  await tick(20);
  expect(el('confirm-btn-primary').textContent).toBe('覆盖保存');
  click('confirm-btn-primary');
  await tick(80);
  expect(write).toHaveBeenCalledTimes(1);
  expect(write.mock.calls[0][3]?.saveMode).toBe('manual');
  // 解锁后继续编辑，停笔 2 秒自动保存恢复
  edit('解锁后的新稿');
  await tick(2100);
  expect(write).toHaveBeenCalledTimes(2);
  expect(write.mock.calls[1][3]?.saveMode).toBe('auto');
});

it.each(['modified', 'removed'] as const)('H4 真实入口：另存为换路径成功且写入期间旧路径收到 %s 通知时，清掉旧冲突只核对新路径', async kind => {
  {
    const { read, stat, external, bridge, write, watcher } = await boot({ autoSave: false }, [], 'utf8', '原稿\n', { desktop: true });
    click('btn-source');
    edit('本地新稿');
    const target = '/notes/new.md';
    vi.spyOn(bridge, 'pickSaveFile').mockResolvedValue(target);
    stat!.mockResolvedValue(fpResp('b'));
    read.mockImplementation(async (p: string) => {
      if (p === target) throw new Error('读取文件失败: (os error 2)');
      return bDisk();
    });
    external();
    await tick(50);
    expect(conflictDialog().open).toBe(true);
    keepConflict().click();
    await tick(5);
    expect(bannerHidden()).toBe(false);
    write.mockClear();
    let finishWrite!: () => void;
    write.mockImplementationOnce(() => new Promise(resolve => {
      finishWrite = () => resolve({ fingerprint: 'new-fp', snapshotStatus: 'saved' });
    }));
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 's', ctrlKey: true, shiftKey: true }));
    await tick(20);
    expect(write).toHaveBeenCalledTimes(1);
    expect(write.mock.calls[0][0]).toBe(target);
    // 写入尚未返回时旧路径又来一次通知
    stat!.mockImplementation(async (p: string) => fpResp(p === target ? 'new-fp' : 'b'));
    external(kind);
    await tick(10);
    finishWrite();
    await tick(80);
    expect(field('source-editor').value).toBe('本地新稿');
    expect(bannerHidden()).toBe(true);
    expect(el('tabbar').textContent).toContain('new.md');
    expect(stat).toHaveBeenCalledWith(target);
    expect(conflictDialog().open).toBe(false);
    if (kind === 'modified') {
      // 新路径真正被外部修改时仍正常按冲突保护
      stat!.mockImplementation(async (p: string) => fpResp(p === target ? 'foreign' : 'b'));
      read.mockImplementation(async (p: string) => p === target
        ? { ...disk, path: target, name: 'new.md', content: '外部新内容\n', fingerprint: 'foreign', diskBytes: 20 }
        : bDisk());
      edit('新文件又改了');
      await tick(5);
      watcher.mock.calls[0][0]({ path: target, kind: 'modified', timestamp: 2 });
      await tick(60);
      expect(conflictDialog().open).toBe(true);
      expect(el('conflict-diff').textContent).toContain('外部新内容');
      expect(field('source-editor').value).toBe('新文件又改了');
      expect(bannerHidden()).toBe(false);
    }
  }
});

it('H6 真实入口：保存期间继续输入且磁盘出现新版本，写入成功后按脏稿自动弹出对比，忽略同版后停止打扰且不自动写', async () => {
  const { write, stat, external, read } = await boot({ autoSave: true }, [], 'utf8', '原稿\n', { desktop: true });
  click('btn-source');
  edit('保存内容');
  let finishWrite!: () => void;
  write.mockImplementationOnce(() => new Promise(resolve => {
    finishWrite = () => resolve({ fingerprint: 'b', snapshotStatus: 'saved' });
  }));
  await tick(2000);
  expect(write).toHaveBeenCalledTimes(1);
  // 保存期间继续输入，同时磁盘外部版本 C 到达
  edit('保存期间的新输入');
  stat!.mockResolvedValue(fpResp('foreign', 20));
  read.mockResolvedValue(bDisk('磁盘 C\n', 'foreign', 20));
  external();
  await tick(10);
  finishWrite();
  await tick(80);
  expect(conflictDialog().open).toBe(true);
  expect(el('conflict-diff').textContent).toContain('磁盘 C');
  expect(field('source-editor').value).toBe('保存期间的新输入');
  expect(bannerHidden()).toBe(false);
  expect(el('external-change-banner').dataset.kind).toBe('modified');
  // 保留当前修改关框并忽略同一外部版本
  keepConflict().click();
  await tick(5);
  expect(conflictDialog().open).toBe(false);
  click('ext-btn-ignore');
  expect(bannerHidden()).toBe(true);
  // 忽略后继续输入并切回窗口：相同指纹保持横幅隐藏、不弹对比
  edit('忽略后再写');
  read.mockClear();
  window.dispatchEvent(new Event('focus'));
  await tick(250);
  expect(bannerHidden()).toBe(true);
  expect(conflictDialog().open).toBe(false);
  expect(read).not.toHaveBeenCalled();
  // 自动保存仍锁定：停笔 2 秒不写盘
  await tick(2600);
  expect(write).toHaveBeenCalledTimes(1);
  expect(field('source-editor').value).toBe('忽略后再写');
});

it('H7 真实入口：对比框关闭后统一唤醒被挡下的目录树静默刷新', async () => {
  const { bridge, triggerDirsChanged, read, stat, external, app } = await boot({ autoSave: false }, [], 'utf8', '原稿\n', { desktop: true });
  const files = [{ name: 'a.md', path: '/ws/a.md' }];
  const listDir = vi.spyOn(bridge, 'listDir').mockImplementation(async dir => ({
    path: dir, dirs: [], files: dir === '/ws' ? files.map(item => ({ ...item })) : [],
  }));
  const appHandle = app as unknown as { setWorkspaceDir(dir: string): Promise<void> };
  await appHandle.setWorkspaceDir('/ws');
  await tick(30);
  expect(el('file-tree').textContent).toContain('a.md');
  click('btn-source');
  edit('本地新稿');
  stat!.mockResolvedValue(fpResp('b'));
  read.mockResolvedValue(bDisk());
  external();
  await tick(50);
  expect(conflictDialog().open).toBe(true);
  listDir.mockClear();
  files.push({ name: 'z.md', path: '/ws/z.md' });
  triggerDirsChanged('/ws', ['/ws']);
  await tick(1500);
  expect(listDir).not.toHaveBeenCalled();
  expect(el('file-tree').textContent).not.toContain('z.md');
  // 用户点「保留当前修改」关框：统一恢复入口补跑被挡下的目录刷新
  keepConflict().click();
  await tick(60);
  expect(listDir).toHaveBeenCalledWith('/ws');
  expect(el('file-tree').textContent).toContain('z.md');
  expect(el('file-tree').textContent).toContain('a.md');
});

it('H7 真实入口：干净文档在组字期间收到外改，组字结束变为脏稿后按最终状态弹出对比', async () => {
  const { read, stat, external, write, clear, snap } = await boot({ autoSave: true }, [], 'utf8', '原稿\n', { desktop: true });
  read.mockClear();
  click('btn-source');
  const src = field('source-editor');
  src.dispatchEvent(new Event('compositionstart'));
  stat!.mockResolvedValue(fpResp('b'));
  read.mockResolvedValue(bDisk());
  external();
  await tick(50);
  expect(conflictDialog().open).toBe(false);
  expect(read).not.toHaveBeenCalled();
  expect(field('source-editor').value).toBe('原稿\n');
  expect(bannerHidden()).toBe(false);
  // 组字最终输入并结束：文档已变成脏稿，应改走脏稿冲突对比
  edit('组字完成');
  src.dispatchEvent(new Event('compositionend'));
  await tick(80);
  expect(conflictDialog().open).toBe(true);
  expect(el('conflict-diff').textContent).toContain('磁盘 B');
  expect(field('source-editor').value).toBe('组字完成');
  expect(write).not.toHaveBeenCalled();
  expect(clear).not.toHaveBeenCalled();
  expect(snap).not.toHaveBeenCalled();
});

it('H8 Windows 取件慢且返回空数组：取件结束后接力执行被暂缓的聚焦核对', async () => {
  const { bridge, stat } = await boot({ autoSave: false }, [], 'utf8', '原稿\n', { desktop: true, windows: true });
  await tick(20);
  stat!.mockClear();
  let finishTake!: (paths: string[]) => void;
  const take = vi.spyOn(bridge, 'windowsTakeOpenFiles').mockImplementationOnce(() => new Promise(resolve => { finishTake = resolve; }));
  window.dispatchEvent(new Event('focus'));
  await tick(150);
  expect(take).toHaveBeenCalledTimes(1);
  expect(stat).not.toHaveBeenCalled();
  finishTake([]);
  await tick(150);
  expect(stat).toHaveBeenCalledWith(path);
});

it('H8 Windows 取件拒绝后仍接力执行待核对的聚焦核对', async () => {
  const { bridge, stat } = await boot({ autoSave: false }, [], 'utf8', '原稿\n', { desktop: true, windows: true });
  await tick(20);
  stat!.mockClear();
  const take = vi.spyOn(bridge, 'windowsTakeOpenFiles').mockRejectedValueOnce(new Error('取件失败'));
  window.dispatchEvent(new Event('focus'));
  await tick(200);
  expect(take).toHaveBeenCalledTimes(1);
  expect(stat).toHaveBeenCalledWith(path);
});

it('H8 Windows 取件慢且取回外部文件：外部打开优先，取件窗口隐藏期间不检查，恢复可见后再接力', async () => {
  const { bridge, stat } = await boot({ autoSave: false }, [], 'utf8', '原稿\n', { desktop: true, windows: true });
  await tick(20);
  stat!.mockClear();
  let finishTake!: (paths: string[]) => void;
  vi.spyOn(bridge, 'windowsTakeOpenFiles').mockImplementationOnce(() => new Promise(resolve => { finishTake = resolve; }));
  let hidden = false;
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => (hidden ? 'hidden' : 'visible') });
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden });
  window.dispatchEvent(new Event('focus'));
  await tick(50);
  hidden = true;
  document.dispatchEvent(new Event('visibilitychange'));
  finishTake([]);
  await tick(250);
  expect(stat).not.toHaveBeenCalled();
  hidden = false;
  document.dispatchEvent(new Event('visibilitychange'));
  await tick(150);
  expect(stat).toHaveBeenCalledWith(path);
});

it('H8 Windows 取件慢且取回外部文件：先打开外部文件，队列收尾后再接力聚焦核对', async () => {
  const { bridge, stat, read } = await boot({ autoSave: false }, [], 'utf8', '原稿\n', { desktop: true, windows: true });
  await tick(20);
  const other = '/notes/other.md';
  read.mockImplementation(async (p: string) => p === other
    ? { ...disk, path: other, name: 'other.md', content: '另一篇\n', fingerprint: 'o', diskBytes: 10 }
    : disk);
  stat!.mockImplementation(async (p: string) => fpResp(p === other ? 'o' : 'a', 10));
  stat!.mockClear();
  read.mockClear();
  let finishTake!: (paths: string[]) => void;
  vi.spyOn(bridge, 'windowsTakeOpenFiles').mockImplementationOnce(() => new Promise(resolve => { finishTake = resolve; }));
  window.dispatchEvent(new Event('focus'));
  await tick(150);
  finishTake([other]);
  await tick(200);
  expect(read).toHaveBeenCalledWith(other);
  expect(el('tabbar').textContent).toContain('other.md');
  expect(stat).toHaveBeenCalledWith(other);
  expect(conflictDialog().open).toBe(false);
  expect(bannerHidden()).toBe(true);
});

it('M1 真实入口：窗口聚焦与激活标签时为仍有引用的文件补发幂等 watchFile', async () => {
  const { bridge } = await boot({ autoSave: false }, [], 'utf8', '原稿\n', { desktop: true });
  const watchFile = vi.spyOn(bridge, 'watchFile').mockResolvedValue(undefined);
  window.dispatchEvent(new Event('focus'));
  await tick(0);
  expect(watchFile).toHaveBeenCalledWith(path);
  watchFile.mockClear();
  click('btn-new-tab');
  await tick(10);
  expect(watchFile).toHaveBeenCalledWith(path);
});

it('M2 页面在外部订阅等待期间销毁：迟到的取消函数立刻执行并中止后续初始化', async () => {
  let resolveFile!: (fn: () => void) => void;
  let resolveDir!: (fn: () => void) => void;
  const fileGate = new Promise<() => void>(resolve => { resolveFile = resolve; });
  const dirGate = new Promise<() => void>(resolve => { resolveDir = resolve; });
  const onFile = vi.fn();
  const onDir = vi.fn();
  const unlistenFile = vi.fn();
  const unlistenDir = vi.fn();
  const { read } = await boot({}, [], 'utf8', '原稿\n', {
    desktop: true, skipReady: true,
    lateSubscribe: { file: fileGate, dir: dirGate, onFile, onDir },
  });
  await vi.waitFor(() => expect(onFile).toHaveBeenCalledTimes(1));
  expect(onDir).toHaveBeenCalledTimes(1);
  read.mockClear();
  window.dispatchEvent(new Event('pagehide'));
  resolveDir(unlistenDir);
  resolveFile(unlistenFile);
  await vi.waitFor(() => expect(unlistenFile).toHaveBeenCalledTimes(1));
  await vi.waitFor(() => expect(unlistenDir).toHaveBeenCalledTimes(1));
  await new Promise(resolve => setTimeout(resolve, 20));
  expect(unlistenFile).toHaveBeenCalledTimes(1);
  expect(unlistenDir).toHaveBeenCalledTimes(1);
  expect((window as unknown as { __blueV1?: unknown }).__blueV1).toBeUndefined();
  expect(read).not.toHaveBeenCalled();
});
