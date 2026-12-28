import { readFileSync } from 'node:fs';
import { afterEach, expect, it, vi } from 'vitest';
import type { createBlueEditor } from '../../editor/createEditor';
import type { ReadFileResp } from '../../services/bridge';
import { createReviewAnnotation, createReviewStore } from '../../services/reviewStore';

const path = '/notes/review.md';
const original = '# 标题\n\n第一句。\n\n第二句。\n\n- [ ] 读稿\n';
const disk: ReadFileResp = { path, name: 'review.md', content: original, eol: 'LF', encoding: 'utf8', fingerprint: 'a' };
const get = <T extends HTMLElement = HTMLElement>(selector: string) => document.querySelector<T>(selector)!;
const click = (selector: string) => get(selector).click();
const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms);
const cleanups: (() => void)[] = [];
type Handle = { editor: ReturnType<typeof createBlueEditor>; getMarkdown(): string; openCmdPalette(query: string): void; openFileByPath(path: string): Promise<unknown> };
const win = window as unknown as { __blueV1?: Handle };

afterEach(() => {
  win.__blueV1?.editor.destroy();
  delete win.__blueV1;
  cleanups.splice(0).forEach(clean => clean());
  document.body.replaceChildren();
  localStorage.clear();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.resetModules();
});

async function start(withHeavyTab = false, desktop = false) {
  const html = new DOMParser().parseFromString(readFileSync('index.html', 'utf8'), 'text/html');
  document.body.replaceChildren(...html.body.childNodes);
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  vi.stubGlobal('requestAnimationFrame', () => 1);
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
  for (const target of [window as EventTarget, document as EventTarget]) {
    const add = target.addEventListener.bind(target);
    vi.spyOn(target, 'addEventListener').mockImplementation((type, fn, opts) => {
      cleanups.push(() => target.removeEventListener(type, fn, opts));
      add(type, fn, opts);
    });
  }
  const runtime = await import('../../services/bridge');
  const { bridge } = runtime;
  const nativeDrop = vi.spyOn(bridge, 'onNativeFileDrop').mockResolvedValue(() => {});
  if (desktop) {
    vi.spyOn(runtime, 'isTauri').mockReturnValue(true);
    vi.spyOn(bridge, 'classifyDroppedPaths').mockImplementation(async paths => paths.map(path => ({ path, kind: 'image' as const })));
    cleanups.push(() => document.documentElement.classList.remove('is-tauri'));
  }
  vi.spyOn(bridge, 'settingsGet').mockResolvedValue({ autoCheckUpdate: false, autoSave: true, sidebarPane: 'outline' });
  vi.spyOn(bridge, 'settingsSet').mockResolvedValue(undefined);
  vi.spyOn(bridge, 'consumeStartupFiles').mockResolvedValue(withHeavyTab ? ['/long.md', path] : [path]);
  const read = vi.spyOn(bridge, 'readTextFile').mockImplementation(async file => file === path ? disk : {
    ...disk, path: file, name: 'long.md', content: '# 长稿\n\n' + 'a'.repeat(410_000),
  });
  vi.spyOn(bridge, 'draftList').mockResolvedValue([]);
  vi.spyOn(bridge, 'draftClear').mockResolvedValue(undefined);
  const draft = vi.spyOn(bridge, 'draftSave').mockResolvedValue(undefined);
  const write = vi.spyOn(bridge, 'writeTextFile').mockResolvedValue({ fingerprint: 'b', snapshotStatus: 'saved' });
  const watcher = vi.spyOn(bridge, 'onExternalFileChanged').mockResolvedValue(() => {});
  const copy = vi.fn(async (_text: string) => {});
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: copy } });
  cleanups.push(() => Reflect.deleteProperty(navigator, 'clipboard'));
  await import('../../main');
  await vi.waitFor(() => expect(win.__blueV1).toBeTruthy());
  const app = win.__blueV1!;
  const editor = app.editor.editor;
  editor.view.setProps({ handleScrollToSelection: () => true });
  document.querySelectorAll('dialog').forEach(dialog => {
    dialog.showModal = () => { dialog.open = true; };
    dialog.close = () => { dialog.open = false; dialog.dispatchEvent(new Event('close')); };
  });
  vi.useFakeTimers();
  const change = async (content: string, fingerprint: string) => {
    read.mockResolvedValueOnce({ ...disk, content, fingerprint });
    watcher.mock.calls[0][0]({ path, kind: 'modified', timestamp: Date.now() });
    await tick();
  };
  const command = (title: string) => {
    app.openCmdPalette(title);
    const entry = [...document.querySelectorAll<HTMLElement>('.cmd-item')].find(el => el.querySelector('.cmd-item-title')?.textContent === title);
    expect(entry).toBeTruthy();
    entry!.click();
  };
  const drop = (...paths: string[]) => nativeDrop.mock.calls[0][0]({ type: 'drop', paths });
  return { editor, app, draft, write, copy, command, change, read, bridge, drop };
}

function addNote() {
  click('#btn-review');
  const node = get('.ProseMirror p').firstChild!;
  const range = document.createRange();
  range.setStart(node, 0);
  range.setEnd(node, 3);
  window.getSelection()!.removeAllRanges();
  window.getSelection()!.addRange(range);
  node.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
  expect(get('.review-selection').hidden).toBe(false);
  click('.review-selection button');
  click('.review-quick button');
  click('.review-composer .review-primary');
  expect(get('.review-note p').textContent).toBe('补证据');
  expect(get('.review-pin').textContent).toBe('①');
}

it('默认可编辑，锁定后拒绝正文、分屏与源码写入，浏览和关页全程不保存', async () => {
  const { app, editor, command, draft, write } = await start();
  expect(editor.isEditable).toBe(true);
  command('切换只读审阅模式');
  expect(editor.isEditable).toBe(false);
  expect(editor.view.dom.getAttribute('contenteditable')).toBe('false');
  const doc = editor.state.doc;
  editor.commands.insertContent('误改');
  for (const key of ['b', 'i', 's']) {
    expect(editor.view.dom.dispatchEvent(new KeyboardEvent('keydown', { key, ctrlKey: true, bubbles: true, cancelable: true }))).toBe(false);
  }
  for (const type of ['paste', 'drop', 'beforeinput']) {
    expect(editor.view.dom.dispatchEvent(new Event(type, { bubbles: true, cancelable: true }))).toBe(false);
  }
  const task = get<HTMLInputElement>('.ProseMirror input[type=checkbox]');
  task.click();
  expect(task.checked).toBe(false);
  click('#btn-cn-fix');
  expect(editor.state.doc).toBe(doc);
  click('#btn-split');
  expect(get<HTMLTextAreaElement>('#split-source').readOnly).toBe(true);
  click('#btn-source');
  const src = get<HTMLTextAreaElement>('#source-editor');
  expect(src.readOnly).toBe(true);
  get<HTMLInputElement>('#find-input').value = '第一句';
  get<HTMLInputElement>('#replace-input').value = '被替换';
  click('#find-next');
  click('#replace-one');
  click('#replace-all');
  expect(src.value).toBe(original);
  src.value = '模拟迟到的输入';
  src.dispatchEvent(new Event('input'));
  expect(app.getMarkdown()).toBe(original);
  window.dispatchEvent(new Event('blur'));
  await tick(11000);
  click('.tab-close');
  await tick();
  expect(get('.tab-title').textContent).toBe('未命名.md');
  expect(src.readOnly).toBe(false);
  expect(write).not.toHaveBeenCalled();
  expect(draft).not.toHaveBeenCalled();
});

it('有路径的文章立即锁定时先保存最后一笔草稿，关页取消和失焦都不重复写', async () => {
  const { editor, app, write, draft } = await start();
  editor.commands.insertContent('新写的内容');
  const current = app.getMarkdown();
  expect(current).toContain('新写的内容');
  click('#btn-review');
  await tick();
  expect(draft).toHaveBeenCalledExactlyOnceWith(expect.any(String), path, current, 'a');
  expect(editor.isEditable).toBe(false);
  window.dispatchEvent(new Event('blur'));
  await tick(11000);
  click('.tab-close');
  await tick();
  expect(get('#confirm-btn-primary').textContent).toBe('返回文档');
  click('#confirm-btn-primary');
  await tick();
  expect(editor.isEditable).toBe(false);
  expect(app.getMarkdown()).toBe(current);
  expect(write).not.toHaveBeenCalled();
  expect(draft).toHaveBeenCalledOnce();
  click('#btn-review');
  expect(editor.isEditable).toBe(true);
  await tick(2100);
  expect(write.mock.calls[0]?.[1]).toBe(current);
});

it('新稿写完立刻锁定，不等 1.5 秒就能从恢复草稿读回最后一笔', async () => {
  const { app, editor, draft, write } = await start();
  click('#btn-new-tab');
  await tick();
  const recovery = new Map<string, string>();
  draft.mockImplementation(async (id, _path, content) => { recovery.set(id, content); });
  editor.commands.insertContent('刚写完的最后一句');
  const latest = app.getMarkdown();
  click('#btn-review');
  await tick();
  expect(editor.isEditable).toBe(false);
  expect(draft).toHaveBeenCalledExactlyOnceWith(expect.any(String), null, latest, null);
  expect([...recovery.values()]).toEqual([latest]);
  await tick(11000);
  expect(draft).toHaveBeenCalledOnce();
  expect(write).not.toHaveBeenCalled();
});

it('旧草稿慢写时按顺序保存最新源码，写完之前不报告锁定成功', async () => {
  const { draft, write } = await start();
  click('#btn-source');
  const src = get<HTMLTextAreaElement>('#source-editor');
  let finish!: () => void;
  draft.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
  src.value = '旧稿';
  src.dispatchEvent(new Event('input'));
  await tick(1500);
  src.value = '最新的源码';
  src.dispatchEvent(new Event('input'));
  click('#btn-review');
  await tick(2500);
  expect(draft).toHaveBeenCalledOnce();
  expect(src.readOnly).toBe(false);
  finish();
  await tick();
  expect(src.readOnly).toBe(true);
  expect(draft.mock.calls.map(call => call[2])).toEqual(['旧稿', '最新的源码']);
  expect(write).not.toHaveBeenCalled();
});

it('锁定时还在输入，等最后一次写入完成再进入只读，重复点击不重复写', async () => {
  const { editor, draft, app, write } = await start();
  let finish!: () => void;
  draft.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
  editor.commands.insertContent('第一版');
  const first = app.getMarkdown();
  click('#btn-review');
  await tick();
  click('#btn-review');
  editor.commands.insertContent('最后一笔');
  const last = app.getMarkdown();
  expect(last).not.toBe(first);
  finish();
  await tick(11000);
  expect(draft.mock.calls.map(call => call[2])).toEqual([first, last]);
  expect(editor.isEditable).toBe(false);
  expect(write).not.toHaveBeenCalled();
});

it('保存草稿期间切页不会锁住新标签，原标签继续自动保存', async () => {
  const { editor, draft, app, write } = await start();
  let finish!: () => void;
  draft.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
  editor.commands.insertContent('保存期间切页');
  const current = app.getMarkdown();
  click('#btn-review');
  await tick();
  click('#btn-new-tab');
  finish();
  await tick(2100);
  expect(editor.isEditable).toBe(true);
  expect(write.mock.calls[0]?.[1]).toBe(current);
  expect(createReviewStore().load(path).readOnly).toBe(false);
});

it('保存草稿失败时保留编辑能力，再次锁定保存新内容', async () => {
  const { draft, editor, app } = await start();
  draft.mockRejectedValueOnce(new Error('磁盘已满'));
  editor.commands.insertContent('修改');
  click('#btn-review');
  await tick();
  expect(editor.isEditable).toBe(true);
  expect(get('#toast').textContent).toContain('磁盘已满');
  editor.commands.insertContent('继续补充');
  click('#btn-review');
  await tick();
  expect(editor.isEditable).toBe(false);
  expect(draft.mock.calls.at(-1)?.[2]).toBe(app.getMarkdown());
});

function seedReview() {
  const store = createReviewStore();
  const start = original.indexOf('第一句');
  expect(store.save({ ...store.load(path), annotations: [createReviewAnnotation(original, start, start + 3, '核对')],
    baselineMarkdown: original.replace('第二句', '旧句'), baselineAt: 123 })).toBe(true);
}

it.each(['.review-note p', '.review-chapter', '.review-banner .review-accent'])('%s 先等待草稿，锁定后继续原来的跳转', async selector => {
  seedReview();
  const { editor, draft, write } = await start();
  let finish!: () => void;
  draft.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
  editor.commands.insertContent('新内容');
  click(selector);
  await tick(2100);
  expect(draft).toHaveBeenCalledOnce();
  expect(editor.isEditable).toBe(true);
  expect(createReviewStore().load(path).readOnly).toBe(false);
  finish();
  await tick();
  expect(editor.isEditable).toBe(false);
  expect(createReviewStore().load(path).readOnly).toBe(true);
  expect(document.querySelector(selector.includes('banner') ? '.review-insert.review-current' : '.review-note.review-current')).toBeTruthy();
  expect(write).not.toHaveBeenCalled();
});

it.each(['#btn-review', '.review-note', '.review-banner .review-accent'])('%s 草稿写入失败后可编辑，原定两秒自动保存仍生效', async selector => {
  seedReview();
  const { editor, draft, app, write } = await start();
  draft.mockRejectedValueOnce(new Error('磁盘已满'));
  editor.commands.insertContent('未存的最后一句');
  const latest = app.getMarkdown();
  await tick(1000);
  click(selector);
  await tick();
  expect(editor.isEditable).toBe(true);
  expect(createReviewStore().load(path).readOnly).toBe(false);
  expect(get('#toast').textContent).toContain('磁盘已满');
  expect(get('#btn-review').getAttribute('aria-pressed')).toBe('false');
  await tick(1000);
  expect(write.mock.calls[0]?.slice(0, 2)).toEqual([path, latest]);
});

it('点击批注时旧草稿已经在写，失败后不能用下一次成功掩盖错误', async () => {
  seedReview();
  const { editor, draft, write } = await start();
  let fail!: (err: Error) => void;
  draft.mockImplementationOnce(() => new Promise<void>((_, reject) => { fail = reject; }));
  editor.commands.insertContent('等待草稿');
  await tick(1500);
  click('.review-note');
  fail(new Error('磁盘已满'));
  await tick();
  expect(draft).toHaveBeenCalledOnce();
  expect(editor.isEditable).toBe(true);
  expect(get('#toast').textContent).toContain('磁盘已满');
  await tick(500);
  expect(write).toHaveBeenCalledOnce();
});

it('批注卡片的查看改动按钮等待草稿成功后跳到对应差异', async () => {
  const store = createReviewStore();
  const before = original.replace('第一句', '原始句');
  const pos = before.indexOf('原始句');
  expect(store.save({ ...store.load(path), annotations: [createReviewAnnotation(before, pos, pos + 3, '核对')],
    baselineMarkdown: before, baselineAt: 123 })).toBe(true);
  const { editor, draft } = await start();
  let finish!: () => void;
  draft.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
  editor.commands.insertContent('另改标题');
  click('.review-note button.review-state');
  await tick();
  expect(editor.isEditable).toBe(true);
  expect(store.load(path).readOnly).toBe(false);
  finish();
  await tick();
  expect(editor.isEditable).toBe(false);
  expect(get('.review-insert.review-current').textContent).toBe('第一');
});

it('两笔草稿都已排队时，第一笔失败、第二笔成功也取消本次锁定', async () => {
  seedReview();
  const { editor, draft, write } = await start();
  let fail!: (err: Error) => void;
  draft.mockImplementationOnce(() => new Promise<void>((_, reject) => { fail = reject; }));
  editor.commands.insertContent('第一笔');
  await tick(1500);
  editor.commands.insertContent('第二笔');
  await tick(1500);
  click('.review-banner .review-accent');
  fail(new Error('磁盘已满'));
  await tick();
  expect(draft).toHaveBeenCalledTimes(2);
  expect(createReviewStore().load(path).readOnly).toBe(false);
  expect(editor.isEditable).toBe(true);
  expect(get('#toast').textContent).toContain('磁盘已满');
  await tick(500);
  expect(write).toHaveBeenCalledOnce();
});

it('点击批注后正在执行的正文保存失败，保留编辑和自动保存机会', async () => {
  seedReview();
  const { editor, write, app } = await start();
  let fail!: (err: Error) => void;
  write.mockImplementationOnce(() => new Promise((_, reject) => { fail = reject; }));
  editor.commands.insertContent('未保存正文');
  const latest = app.getMarkdown();
  await tick(2000);
  click('.review-note');
  fail(new Error('磁盘已满'));
  await tick();
  expect(editor.isEditable).toBe(true);
  expect(get('#toast').textContent).toContain('磁盘已满');
  expect(createReviewStore().load(path).readOnly).toBe(false);
  await tick(2000);
  expect(write).toHaveBeenCalledTimes(2);
  expect(write.mock.calls[1].slice(0, 2)).toEqual([path, latest]);
});

it('查看差异时正文已开始保存，等待写入结束后才锁定', async () => {
  seedReview();
  const { editor, write } = await start();
  let finish!: () => void;
  write.mockImplementationOnce(() => new Promise(resolve => {
    finish = () => resolve({ fingerprint: 'b', snapshotStatus: 'saved' });
  }));
  editor.commands.insertContent('正文');
  await tick(2000);
  expect(write).toHaveBeenCalledOnce();
  click('.review-banner .review-accent');
  expect(editor.isEditable).toBe(true);
  finish();
  await tick();
  expect(editor.isEditable).toBe(false);
  expect(document.querySelector('.review-insert.review-current')).toBeTruthy();
});

it('选区批注不改原稿，复制意见后连续换稿逐处核对，标为已阅收起横幅', async () => {
  const { app, editor, change, copy, command, write, draft } = await start();
  const json = editor.getJSON();
  addNote();
  expect(editor.getJSON()).toEqual(json);
  expect(app.getMarkdown()).toBe(original);
  expect(get('#review-host').classList.contains('hidden')).toBe(false);
  click('#pane-outline [data-rail=outline]');
  command('打开批注栏');
  expect(get('#outline-list').classList.contains('hidden')).toBe(true);
  command('复制修改意见给 AI');
  await tick();
  expect(copy).toHaveBeenCalledWith(expect.stringContaining('补证据'));
  get<HTMLDialogElement>('.review-preview').close();
  const first = original.replace('第一', '开头'), second = first.replace('第二', '末尾');
  await change(first, 'b');
  await change(second, 'c');
  expect(createReviewStore().load(path).baselineMarkdown).toBe(original);
  expect(get('.review-banner').hidden).toBe(false);
  expect(get('.review-banner').textContent).toContain('2 处变化');
  click('.review-banner .review-accent');
  expect(get('.review-insert.review-current').textContent).toBe('开头');
  click('.review-banner .review-row button:last-child');
  expect(get('.review-insert.review-current').textContent).toBe('末尾');
  expect(app.getMarkdown()).toBe(second);
  expect(editor.isEditable).toBe(false);
  click('.review-banner > button:last-child');
  expect(get('.review-banner').hidden).toBe(true);
  expect(document.querySelector('.review-widget')).toBeNull();
  expect(createReviewStore().load(path).baselineMarkdown).toBe(second);
  click('#btn-source');
  expect(get<HTMLTextAreaElement>('#source-editor').value).toBe(second);
  click('#btn-source');
  click('#btn-review');
  expect(editor.isEditable).toBe(true);
  expect(write).not.toHaveBeenCalled();
  expect(draft).not.toHaveBeenCalled();
});

it('H3 后台有批注的可编辑文件连续自动刷新，保留第一次换稿前的独立原文', async () => {
  const { change, app } = await start();
  addNote();
  click('#btn-review');
  click('#btn-new-tab');
  await tick();
  const current = app.getMarkdown();
  const store = createReviewStore();
  expect(store.load(path).baselineMarkdown).toBeNull();
  const next = original.replace('第一句', '改稿一');
  await change(next, 'b');
  await change(next.replace('改稿一', '改稿二'), 'c');
  expect(store.load(path).baselineMarkdown).toBe(original);
  expect(app.getMarkdown()).toBe(current);
  expect(document.querySelector('.review-note')).toBeNull();
  expect(get('.review-banner').hidden).toBe(true);
  click('.tab-item');
  await tick();
  expect(app.getMarkdown()).toContain('改稿二');
  expect(get('.review-banner').textContent).toContain('外部文件已更新 · 较上次审阅共 1 处变化');
});

it('M7 文件树改名未打开的稿件，失败时保留原记录，成功后迁移批注、基准与只读状态', async () => {
  const { app } = await start();
  const { bridge } = await import('../../services/bridge');
  const { setWorkspaceDir, startInlineTreeRename } = await import('../fileTree');
  const from = '/notes/旧稿.md', to = '/notes/新稿.md';
  const store = createReviewStore();
  const record = { ...store.load(from), annotations: [createReviewAnnotation('旧稿正文', 0, 2, '改标题')],
    baselineMarkdown: '旧稿正文', baselineAt: 123, readOnly: true };
  expect(store.save(record)).toBe(true);
  let name = '旧稿.md';
  vi.spyOn(bridge, 'listDir').mockImplementation(async dir => ({ path: dir, dirs: [], files: [{ name, path: `${dir}/${name}` }] }));
  const rename = vi.spyOn(bridge, 'renameItem').mockRejectedValueOnce('重名').mockImplementation(async (_, next) => {
    name = next;
    return to;
  });
  await setWorkspaceDir('/notes');
  const commit = async (source = from, target = '新稿.md') => {
    startInlineTreeRename(source, 'file');
    const input = get<HTMLInputElement>('.tree-inline-input');
    input.value = target;
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await tick();
  };
  await commit();
  expect(rename).toHaveBeenCalledWith(from, '新稿.md');
  expect(store.load(from)).toEqual(record);
  expect(store.load(to).annotations).toEqual([]);
  await commit();
  expect(rename).toHaveBeenCalledTimes(2);
  expect(store.load(to)).toEqual({ ...record, docKey: to });
  expect(localStorage.getItem(`blue_editor_review_v1:${from}`)).toBeNull();
  const setItem = Storage.prototype.setItem;
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key, value) {
    if (key === `blue_editor_review_v1:${from}`) throw new Error('空间不足');
    setItem.call(this, key, value);
  });
  rename.mockImplementationOnce(async () => { name = '旧稿.md'; return from; });
  await commit(to, '旧稿.md');
  expect(rename).toHaveBeenLastCalledWith(to, '旧稿.md');
  expect(store.load(to)).toEqual({ ...record, docKey: to });
  expect(get('#toast').textContent).toContain('原记录仍保留在本机');
  expect(app.getMarkdown()).toBe(original);
  expect(document.querySelector('.review-note')).toBeNull();
});

it.each([true, false])('A 另存为 B 再改名 C，原稿批注始终留在 A（B 的批注损坏：%s）', async damaged => {
  seedReview();
  const { bridge, read, write } = await start();
  const { setWorkspaceDir, startInlineTreeRename } = await import('../fileTree');
  const store = createReviewStore();
  const sourceKey = `blue_editor_review_v1:${path}`;
  const before = localStorage.getItem(sourceKey);
  const copy = '/notes/B.md', renamed = '/notes/C.md';
  const copyKey = `blue_editor_review_v1:${copy}`;
  if (damaged) localStorage.setItem(copyKey, '{');
  expect(get('.review-note p').textContent).toBe('核对');
  vi.spyOn(bridge, 'pickSaveFile').mockResolvedValue(copy);
  read.mockResolvedValueOnce({ ...disk, path: copy, name: 'B.md' });
  window.dispatchEvent(new KeyboardEvent('keydown', { key: 's', ctrlKey: true, shiftKey: true }));
  await tick();
  expect(write.mock.calls[0]?.[0]).toBe(copy);
  expect(get('.tab-title').textContent).toBe('B.md');
  expect(get('#toast').textContent?.includes('批注未能随文件迁移')).toBe(damaged);
  const noteOnCopy = document.querySelector('.review-note p')?.textContent;
  let name = 'B.md';
  vi.spyOn(bridge, 'listDir').mockImplementation(async dir => ({ path: dir, dirs: [], files: [{ name, path: `${dir}/${name}` }] }));
  const rename = vi.spyOn(bridge, 'renameItem').mockImplementation(async (_, next) => { name = next; return renamed; });
  await setWorkspaceDir('/notes');
  startInlineTreeRename(copy, 'file');
  const input = get<HTMLInputElement>('.tree-inline-input');
  input.value = 'C.md';
  input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  await tick();
  expect(rename).toHaveBeenCalledWith(copy, 'C.md');
  expect(get('.tab-title').textContent).toBe('C.md');
  expect(localStorage.getItem(sourceKey)).toBe(before);
  expect(noteOnCopy).toBe(damaged ? undefined : '核对');
  expect(localStorage.getItem(copyKey)).toBe(damaged ? '{' : null);
  expect(store.load(renamed).annotations).toEqual(damaged ? [] : store.load(path).annotations);
});

it('写批注后关标签，父目录改名再打开时批注完整，打开的同目录标签也改用新路径', async () => {
  const { app, bridge, read } = await start();
  const { setWorkspaceDir, startInlineTreeRename } = await import('../fileTree');
  const store = createReviewStore();
  addNote();
  const closed = store.load(path);
  click('.tab-close');
  await tick();
  expect(document.querySelector('.review-note')).toBeNull();
  const sibling = '/notes/other.md';
  read.mockImplementation(async file => ({ ...disk, path: file, name: file.split('/').at(-1)! }));
  await app.openFileByPath(sibling);
  addNote();
  const opened = store.load(sibling);
  let name = 'notes';
  vi.spyOn(bridge, 'listDir').mockImplementation(async root => ({ path: root, dirs: [{ name, path: `/${name}` }], files: [] }));
  vi.spyOn(bridge, 'renameItem').mockImplementation(async (_, next) => { name = next; return `/${name}`; });
  await setWorkspaceDir('/');
  startInlineTreeRename('/notes', 'dir');
  const input = get<HTMLInputElement>('.tree-inline-input');
  input.value = 'archive';
  input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  await tick();
  expect(store.load('/archive/other.md')).toEqual({ ...opened, docKey: '/archive/other.md' });
  expect(get('.review-note p').textContent).toBe('补证据');
  click('#btn-review');
  expect(store.load('/archive/other.md').readOnly).toBe(false);
  expect(localStorage.getItem(`blue_editor_review_v1:${sibling}`)).toBeNull();
  expect(localStorage.getItem(`blue_editor_review_v1:${path}`)).toBeNull();
  await app.openFileByPath('/archive/review.md');
  expect(store.load('/archive/review.md')).toEqual({ ...closed, docKey: '/archive/review.md' });
  expect(get('.review-note p').textContent).toBe('补证据');
  expect(get('.review-pin').textContent).toBe('①');
});

it.each(['同目录损坏', '目标损坏', '空间不足'])('父目录改名遇到%s，锁定稿切换标签后也不会写到新路径', async reason => {
  seedReview();
  const { app, bridge, editor, write, draft } = await start();
  const { setWorkspaceDir, startInlineTreeRename } = await import('../fileTree');
  editor.commands.insertContent('尚未保存到原稿');
  const current = app.getMarkdown();
  click('#btn-review');
  await tick();
  expect(editor.isEditable).toBe(false);
  draft.mockClear();
  const next = '/archive/review.md';
  const badKey = `blue_editor_review_v1:${reason === '目标损坏' ? next : '/notes/broken.md'}`;
  localStorage.setItem(badKey, '{');
  if (reason === '空间不足') {
    const set = Storage.prototype.setItem;
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key, value) {
      if (key === `blue_editor_review_v1:${next}`) throw new Error('空间不足');
      set.call(this, key, value);
    });
  }
  let name = 'notes';
  vi.spyOn(bridge, 'listDir').mockImplementation(async root => ({ path: root, dirs: [{ name, path: `/${name}` }], files: [] }));
  const rename = vi.spyOn(bridge, 'renameItem').mockImplementation(async (_, value) => { name = value; return `/${name}`; });
  await setWorkspaceDir('/');
  startInlineTreeRename('/notes', 'dir');
  const input = get<HTMLInputElement>('.tree-inline-input');
  input.value = 'archive';
  input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  await tick();
  expect(rename).toHaveBeenCalledWith('/notes', 'archive');
  expect(get('#toast').textContent).toContain('批注');
  expect(localStorage.getItem(badKey)).toBe('{');
  expect(createReviewStore().load(reason === '同目录损坏' ? next : path).readOnly).toBe(true);
  expect(editor.isEditable).toBe(false);
  await tick(2100);
  expect(write).not.toHaveBeenCalled();
  click('#btn-new-tab');
  await tick();
  click('.tab-item');
  await tick(2100);
  expect(app.getMarkdown()).toBe(current);
  expect(get('.review-note p').textContent).toBe('核对');
  expect(get('#btn-review').getAttribute('aria-pressed')).toBe('true');
  expect(editor.isEditable).toBe(false);
  expect(write).not.toHaveBeenCalled();
  expect(draft).not.toHaveBeenCalled();
  click('#btn-review');
  await tick(2100);
  expect(write.mock.calls[0]?.slice(0, 2)).toEqual([next, current]);
});

it('富文本查找后在开头插字，下一处和上一处从新光标位置开始找', async () => {
  const { editor, app } = await start();
  if (!HTMLElement.prototype.scrollIntoView) {
    HTMLElement.prototype.scrollIntoView = vi.fn();
    cleanups.push(() => Reflect.deleteProperty(HTMLElement.prototype, 'scrollIntoView'));
  }
  const show = vi.spyOn(app.editor, 'showFindMatch');
  const term = get<HTMLInputElement>('#find-input');
  term.value = '句';
  term.dispatchEvent(new Event('input'));
  const first = show.mock.calls.at(-1)![0]!.from;
  editor.commands.insertContentAt(1, '开头加字');
  click('#find-next');
  expect(show).toHaveBeenLastCalledWith({ from: first + 4, to: first + 5 });
  expect(get('.find-match').textContent).toBe('句');
  expect(get('#find-count').textContent).toBe('1/2');
  editor.commands.insertContentAt(first + 5, '字');
  click('#find-prev');
  expect(show).toHaveBeenLastCalledWith({ from: first + 4, to: first + 5 });
  click('#find-close');
  expect(document.querySelector('.find-match')).toBeNull();
});

it('源码开头插字后从光标找下一处，删掉全部命中后清空计数', async () => {
  await start();
  click('#btn-source');
  const src = get<HTMLTextAreaElement>('#source-editor');
  const term = get<HTMLInputElement>('#find-input');
  term.value = '句';
  term.dispatchEvent(new Event('input'));
  src.setRangeText('前言', 0, 0, 'end');
  src.dispatchEvent(new Event('input'));
  click('#find-next');
  expect(src.selectionStart).toBe(src.value.indexOf('句'));
  expect(src.value.slice(src.selectionStart, src.selectionEnd)).toBe('句');
  src.setRangeText('补充', src.selectionEnd, src.selectionEnd, 'end');
  src.dispatchEvent(new Event('input'));
  click('#find-next');
  expect(src.selectionStart).toBe(src.value.lastIndexOf('句'));
  src.value = '找不到了';
  src.dispatchEvent(new Event('input'));
  click('#find-prev');
  expect(get('#find-count').textContent).toBe('0/0');
});

// 使用可完整解码的 1×1 图片，损坏样本从这些原件截断或改写。
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR42mNgAAAAAgAB5Sfe/AAAAABJRU5ErkJggg==';
const jpeg = '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACP/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AP7//2Q==';
const webp = 'UklGRhoAAABXRUJQVlA4TA4AAAAvAAAAAAcQEf0PRET/Aw==';
const gif = 'R0lGODdhAQABAIEAAAAAAAAAAAAAAAAAACwAAAAAAQABAAAIBAABBAQAOw==';
const bmp = 'Qk06AAAAAAAAADYAAAAoAAAAAQAAAAEAAAABABgAAAAAAAQAAADEDgAAxA4AAAAAAAAAAAAAAAAAAA==';
const ico = 'AAABAAEAAQEAAAAAIABDAAAAFgAAAIlQTkcNChoKAAAADUlIRFIAAAABAAAAAQgAAAAAOn6bVQAAAApJREFUeNpjYAAAAAIAAeUn3vwAAAAASUVORK5CYII=';
const avif = 'AAAAIGZ0eXBhdmlmAAAAAGF2aWZtaWYxbWlhZk1BMUIAAADrbWV0YQAAAAAAAAAhaGRscgAAAAAAAAAAcGljdAAAAAAAAAAAAAAAAAAAAAAOcGl0bQAAAAAAAQAAAB5pbG9jAAAAAEQAAAEAAQAAAAEAAAETAAAAIgAAAChpaW5mAAAAAAABAAAAGmluZmUCAAAAAAEAAGF2MDFDb2xvcgAAAABqaXBycAAAAEtpcGNvAAAAFGlzcGUAAAAAAAAAAQAAAAEAAAAQcGl4aQAAAAADCAgIAAAADGF2MUOBAAwAAAAAE2NvbHJuY2x4AAEADQAGgAAAABdpcG1hAAAAAAAAAAEAAQQBAoMEAAAAKm1kYXQSAAoIGAAGiAhoNCAyFBTHh4ZlAgggnkAAAJBLsrmsYC7A';

it('桌面拖图拒绝三字节假 PNG、八字节 PNG 签名和三字节 JPEG 签名，混合拖入只插入真图', async () => {
  const { app, bridge, drop } = await start(false, true);
  const insert = vi.spyOn(app.editor, 'insertImageFiles').mockReturnValue(true);
  const read = vi.spyOn(bridge, 'readImageBase64').mockResolvedValue({ mime: 'image/png', base64: 'iVBORw0KGgo=' });
  read.mockResolvedValueOnce({ mime: 'image/png', base64: 'AQID' })
    .mockResolvedValueOnce({ mime: 'image/jpeg', base64: '/9j/' });
  await drop('假.png', '截断.jpg', '截断.png');
  expect(insert).not.toHaveBeenCalled();
  expect(get('#toast').textContent).toContain('有 3 张图片文件已损坏或格式不支持，已跳过');
  read.mockResolvedValueOnce({ mime: 'image/png', base64: png });
  await drop('真.png', '截断.png');
  expect(insert).toHaveBeenCalledOnce();
  expect(insert.mock.calls[0][0].map(file => [file.name, file.size])).toEqual([['真.png', 67]]);
});

it('桌面拖图放行完整图片、兼容品牌和含注释的 SVG', async () => {
  const { app, bridge, drop } = await start(false, true);
  const insert = vi.spyOn(app.editor, 'insertImageFiles').mockReturnValue(true);
  const images = [
    ['gif', gif], ['gif', 'R0lGODlhAQABAIEAAAAAAAAAAAAAAAAAACH5BAEAAAAALAAAAAABAAEAAAgEAAEEBAA7'],
    ['bmp', bmp], ['x-icon', ico], ['avif', avif], ['heif', btoa(atob(avif).replace('avif', 'miaf'))],
    ['webp', 'UklGRoQAAABXRUJQVlA4WAoAAAACAAAAAAAAAAAAQU5JTQYAAAAAAAAAAABBTk1GJgAAAAAAAAAAAAAAAAAAADIAAAJWUDhMDgAAAC8AAAAABxAR/Q9ERP8DQU5NRioAAAAAAAAAAAAAAAAAAAAyAAAAVlA4TBEAAAAvAAAAAAfQ//73v/+BiOh/AAA='],
    ['webp', 'UklGRiQAAABXRUJQVlA4IBgAAAAwAQCdASoBAAEAAUAmJaQAA3AA/v02aAA='],
    ['webp', 'UklGRkAAAABXRUJQVlA4WAoAAAAIAAAAAAAAAAAAVlA4IBgAAAAwAQCdASoBAAEAAUAmJaQAA3AA/v02aABFWElGAQAAAEEA'],
    ['svg+xml', btoa('\xef\xbb\xbf  <?xml version="1.0"?>\n<!-- icon --><svg/>')],
    ['svg+xml', btoa(' <!-- icon --> <svg xmlns="http://www.w3.org/2000/svg"><path/></svg>')],
  ];
  vi.spyOn(bridge, 'readImageBase64').mockImplementation(async file => {
    const [type, base64] = images[parseInt(file)];
    return { mime: `image/${type}`, base64 };
  });
  const paths = images.map(([type], i) => `${i}.${type}`);
  await drop(...paths);
  expect(insert.mock.calls[0][0].map(file => file.name)).toEqual(paths);
});

it('桌面拖图拦截伪装格式、越界长度、空尺寸、缺失图像数据和未闭合的标签', async () => {
  const { app, bridge, drop } = await start(false, true);
  const insert = vi.spyOn(app.editor, 'insertImageFiles').mockReturnValue(true);
  const replaceByte = (base64: string, offset: number, value: number) => {
    const raw = atob(base64);
    return raw.slice(0, offset) + String.fromCharCode(value) + raw.slice(offset + 1);
  };
  const images = [
    ['png', atob(gif)], ['png', replaceByte(png, 19, 0)], ['png', replaceByte(png, 36, 255)],
    ['png', atob(png).slice(0, -12)], ['png', atob(png).slice(0, 33) + atob(png).slice(-12)],
    ['jpeg', replaceByte(jpeg, 5, 255)], ['jpeg', atob(jpeg).slice(0, -2)],
    ['jpeg', atob(jpeg).replace('\xff\xc0', '\xff\xe0')], ['jpeg', atob(jpeg).split('\xff\xda')[0] + '\xff\xd9'],
    ['gif', atob(gif).slice(0, -1)], ['gif', replaceByte(gif, 6, 0)],
    ['bmp', replaceByte(bmp, 10, 255)], ['x-icon', atob(ico).slice(0, -1)],
    ['webp', replaceByte(webp, 4, 255)], ['webp', replaceByte(webp, 16, 255)],
    ['avif', atob(avif).slice(0, 16)], ['heic', '\x00\x00\x00\x10ftypisomheic'],
    ['svg+xml', '<html><svg/></html>'], ['svg+xml', '<svg><path/>'], ['svg+xml', '<svg><!-- </svg> -->'],
  ];
  vi.spyOn(bridge, 'readImageBase64').mockImplementation(async file => {
    const [type, raw] = images[parseInt(file)];
    return { mime: `image/${type}`, base64: btoa(raw) };
  });
  await drop(...images.map(([type], i) => `${i}.${type}`));
  expect(insert).not.toHaveBeenCalled();
  expect(get('#toast').textContent).toContain(`${images.length} 张图片文件已损坏`);
});

it('桌面拖图按顺序交给编辑器，保留文件名、字节和 MIME，汇总失败和超限', async () => {
  const { app, bridge, drop } = await start(false, true);
  const insert = vi.spyOn(app.editor, 'insertImageFiles').mockReturnValue(true);
  const readImage = vi.spyOn(bridge, 'readImageBase64')
    .mockResolvedValueOnce({ mime: 'image/jpeg', base64: jpeg })
    .mockRejectedValueOnce(new Error('找不到文件'))
    .mockRejectedValueOnce('[TOO_LARGE] 图片超过 10 MB')
    .mockResolvedValueOnce({ mime: 'image/webp', base64: webp });
  await drop('C:\\图片\\甲.JPG', '没了.png', '过大.jpg', '/tmp/乙.webp');
  expect(readImage).toHaveBeenCalledTimes(4);
  expect(insert).toHaveBeenCalledOnce();
  expect(insert.mock.calls[0][0].map(file => [file.name, file.type, file.size])).toEqual([
    ['甲.JPG', 'image/jpeg', 160], ['乙.webp', 'image/webp', 34],
  ]);
  expect(get('#toast').textContent).toContain('1 张超过 10 MB');
  expect(get('#toast').textContent).toContain('1 张图片未能读取');
  readImage.mockRejectedValueOnce('读取失败');
  await drop('失败.png');
  expect(insert).toHaveBeenCalledOnce();
  expect(get('#toast').textContent).toBe('1 张图片未能读取');
});

it('桌面拖图遇到审阅锁定、源码或大文件时提示原因，不读取图片', async () => {
  const { app, bridge, drop, read } = await start(false, true);
  const readImage = vi.spyOn(bridge, 'readImageBase64');
  click('#btn-review');
  await drop('a.jpg');
  expect(get('#toast').textContent).toContain('退出审阅锁定');
  click('#btn-review');
  click('#btn-source');
  await drop('a.jpg');
  expect(get('#toast').textContent).toContain('切回富文本视图');
  read.mockResolvedValueOnce({ ...disk, path: '/big.md', diskBytes: 2_000_000 });
  const opening = app.openFileByPath('/big.md');
  await tick(100);
  await opening;
  await drop('a.jpg');
  expect(get('#toast').textContent).toContain('大文件模式');
  expect(readImage).not.toHaveBeenCalled();
});

it('图片读取途中换标签不插入到新文章', async () => {
  const { app, bridge, drop } = await start(false, true);
  const insert = vi.spyOn(app.editor, 'insertImageFiles').mockReturnValue(true);
  vi.spyOn(bridge, 'readImageBase64').mockImplementationOnce(async () => {
    click('#btn-new-tab');
    return { mime: 'image/png', base64: png };
  });
  await drop('a.png');
  expect(insert).not.toHaveBeenCalled();
  expect(get('#toast').textContent).toContain('文档已切换');
});

it('M2 连续输入只在停下后更新一次批注栏，本地修改不报外部更新', async () => {
  const { editor, copy } = await start();
  addNote();
  click('.review-footer .review-primary');
  await tick();
  expect(copy).toHaveBeenCalledOnce();
  get<HTMLDialogElement>('.review-preview').close();
  click('#btn-review');
  const initial = get('.review-note');
  for (let i = 0; i < 5; i++) {
    editor.commands.insertContentAt(2, '改');
    await tick(70);
    expect(get('.review-note')).toBe(initial);
  }
  await tick(220);
  expect(get('.review-note')).not.toBe(initial);
  expect(get('.review-banner .review-message').textContent).toBe('较上次审阅有变化 · 共 1 处');
});

it.each(['切换', '关闭'])('%s到长稿等待期间立即清掉短稿批注和装饰', async action => {
  const { editor, app } = await start(true);
  addNote();
  click(action === '切换' ? '.tab-item' : '.tab-item.active .tab-close');
  expect(document.querySelector('.review-note, .review-pin, .review-quote')).toBeNull();
  expect(get('.review-banner').hidden).toBe(true);
  await tick();
  expect(editor.isEditable).toBe(false);
  if (action === '关闭') {
    expect(get('#btn-review').title).toBe('切换到只读审阅');
    expect(get('#btn-review').getAttribute('aria-pressed')).toBe('false');
  }
  await tick(60);
  expect(app.getMarkdown()).toMatch(/^# 长稿/);
  expect(editor.isEditable).toBe(true);
  expect(document.querySelector('.review-note, .review-pin')).toBeNull();
  if (action === '切换') {
    click('.tab-item:last-child');
    expect(editor.isEditable).toBe(false);
    expect(get('.review-pin').textContent).toBe('①');
    click('#btn-new-tab');
    expect(editor.isEditable).toBe(true);
    expect(document.querySelector('.review-pin, .review-note')).toBeNull();
  }
});
