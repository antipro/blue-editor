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
type Handle = { editor: ReturnType<typeof createBlueEditor>; getMarkdown(): string; openCmdPalette(query: string): void };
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

async function start(withHeavyTab = false) {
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
  const { bridge } = await import('../../services/bridge');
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
  return { editor, app, draft, write, copy, command, change };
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

it('锁定前已有修改，取消关页和失焦都不写稿，解锁后继续保存最新内容', async () => {
  const { editor, app, write, draft } = await start();
  editor.commands.insertContent('新写的内容');
  const current = app.getMarkdown();
  expect(current).toContain('新写的内容');
  click('#btn-review');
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
  expect(draft).not.toHaveBeenCalled();
  click('#btn-review');
  expect(editor.isEditable).toBe(true);
  await tick(2100);
  expect(write.mock.calls[0]?.[1]).toBe(current);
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
