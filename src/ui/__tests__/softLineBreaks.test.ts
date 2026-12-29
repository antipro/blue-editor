import { readFileSync } from 'node:fs';
import { afterEach, expect, it, vi } from 'vitest';
import type { createBlueEditor } from '../../editor/createEditor';
import type { AppSettings, WriteFileResp } from '../../services/bridge';

const el = (id: string) => document.getElementById(id)!;
const toggle = () => el('btn-soft-line-breaks').click();
const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms);
const cleanup: (() => void)[] = [];
const path = '/notes/a.md';
const source = '甲\n乙  \n丙\n\n> 引用';

afterEach(() => {
  cleanup.splice(0).forEach(fn => fn());
  document.body.replaceChildren();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.resetModules();
});

async function boot(settings: AppSettings = {}, recover = false) {
  const services = await import('../../services/bridge');
  const { bridge } = services;
  const page = new DOMParser().parseFromString(readFileSync('index.html', 'utf8'), 'text/html');
  document.body.replaceChildren(...page.body.childNodes);
  document.querySelectorAll('dialog').forEach(dlg => {
    dlg.showModal = () => { dlg.open = true; };
    dlg.close = () => { dlg.open = false; dlg.dispatchEvent(new Event('close')); };
  });
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {} }));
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
  const pref = vi.spyOn(bridge, 'settingsSet').mockResolvedValue(undefined);
  vi.spyOn(bridge, 'consumeStartupFiles').mockResolvedValue([path]);
  vi.spyOn(bridge, 'readTextFile').mockResolvedValue({ path, name: 'a.md', content: source, eol: 'LF', encoding: 'utf8', fingerprint: 'a' });
  vi.spyOn(bridge, 'draftList').mockResolvedValue(recover ? [{ path, id: 'd', content: '草稿\n正文', savedAt: 1, baseFingerprint: 'a' }] : []);
  const draft = vi.spyOn(bridge, 'draftSave').mockResolvedValue(undefined);
  const clear = vi.spyOn(bridge, 'draftClear').mockResolvedValue(undefined);
  const write = vi.spyOn(bridge, 'writeTextFile').mockResolvedValue({ fingerprint: 'b', snapshotStatus: 'saved' });
  vi.spyOn(bridge, 'historySnap').mockResolvedValue('saved');
  const destroy = vi.spyOn(bridge, 'windowDestroy').mockResolvedValue(undefined);
  const close = vi.spyOn(bridge, 'onWindowCloseRequested').mockResolvedValue(() => {});
  const win = window as unknown as { __blueV1?: { editor: ReturnType<typeof createBlueEditor>; getMarkdown(): string } };
  delete win.__blueV1;
  await import('../../main');
  if (recover) {
    await vi.waitFor(() => expect(el('confirm-title').textContent).toContain('份'));
    el('confirm-btn-primary').click();
  }
  await vi.waitFor(() => expect(win.__blueV1).toBeTruthy());
  const app = win.__blueV1!;
  const { editor } = app.editor;
  editor.view.setProps({ handleScrollToSelection: () => true });
  cleanup.push(() => app.editor.destroy());
  vi.useFakeTimers();
  pref.mockClear();
  return { app, editor, pref, draft, clear, write, services, destroy, exit: () => close.mock.calls[0][0]({ preventDefault: vi.fn() }) };
}

it('默认开启，三个入口联动，连续切换不计入文档编辑', async () => {
  const { app, editor, pref, draft, clear, write } = await boot();
  const { doc, selection } = editor.state;
  const box = el('set-soft-line-breaks') as HTMLInputElement;
  expect(box.checked).toBe(true);
  expect(editor.view.dom.querySelector('br[data-blue-soft]')).toBeTruthy();
  toggle();
  expect(box.checked).toBe(false);
  expect(editor.view.dom.querySelector('span[data-blue-soft]')?.textContent).toBe(' ');
  box.click();
  expect(el('btn-soft-line-breaks').getAttribute('aria-checked')).toBe('true');
  el('btn-cmd').click();
  const cmd = Array.from(el('cmd-list').querySelectorAll<HTMLElement>('.cmd-item'))
    .find(item => item.querySelector('.cmd-item-title')?.textContent === '单回车直接换行')!;
  expect(cmd.textContent).toContain('单回车直接换行');
  expect(cmd.textContent).toContain('Typora · 软换行 · 点击关闭');
  cmd.click();
  await tick(3500);
  expect(pref.mock.calls.map(([patch]) => patch.softLineBreaks)).toEqual([false, true, false]);
  expect(box.checked).toBe(false);
  expect(app.getMarkdown()).toBe(source);
  expect(editor.state.doc).toBe(doc);
  expect(editor.state.selection).toBe(selection);
  expect(document.querySelector('.tab-dirty')).toBeNull();
  for (const fn of [write, draft, clear]) expect(fn).not.toHaveBeenCalled();
});

it.each([true, false])('同步滚动 %s 时保留右侧源码选区，主源码按最新输入和偏好预览', async splitSyncScroll => {
  const { editor, write } = await boot({ softLineBreaks: false, splitSyncScroll });
  expect(editor.view.dom.querySelector('span.blue-soft-joined')).toBeTruthy();
  el('btn-split').click();
  const right = el('split-source') as HTMLTextAreaElement;
  right.setSelectionRange(1, 3);
  right.scrollTop = 9;
  toggle();
  expect([right.selectionStart, right.selectionEnd, right.scrollTop]).toEqual([1, 3, 9]);
  el('btn-source').click();
  const left = el('source-editor') as HTMLTextAreaElement;
  left.value = '新的\n正文';
  left.dispatchEvent(new Event('input'));
  toggle();
  expect(el('split-preview').querySelector('p')?.innerHTML).toBe('新的 正文');
  toggle();
  expect(el('split-preview').querySelector('p')?.innerHTML).toBe('新的<br>正文');
  expect(write).not.toHaveBeenCalled();
});

it('输入法组合中等到结束再按最后一次设置刷新', async () => {
  const { editor } = await boot();
  const target = el('wysiwyg-scroll');
  target.dispatchEvent(new Event('compositionstart'));
  toggle(); toggle(); toggle();
  expect(editor.view.dom.querySelector('br[data-blue-soft]')).toBeTruthy();
  target.dispatchEvent(new Event('compositionend'));
  await tick();
  expect(editor.view.dom.querySelector('span.blue-soft-joined')).toBeTruthy();
});

it('已排队和进行中的保存不受切换影响，保存完成后仍能撤销', async () => {
  const { editor, write, app } = await boot();
  let finish!: (res: WriteFileResp) => void;
  write.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  editor.commands.insertContent('改');
  await tick(1500);
  toggle();
  expect(document.querySelector('.tab-dirty')).toBeTruthy();
  await tick(500);
  expect(write).toHaveBeenCalledTimes(1);
  expect(write.mock.calls[0][1]).toBe('改' + source + '\n');
  toggle();
  finish({ fingerprint: 'b', snapshotStatus: 'saved' });
  await tick(3000);
  expect(write).toHaveBeenCalledTimes(1);
  expect(document.querySelector('.tab-dirty')).toBeNull();
  editor.commands.undo();
  expect(app.getMarkdown()).toBe(source);
});

it('恢复的草稿保持未保存，后台标签再次激活使用新偏好', async () => {
  const { app, editor, draft, clear, write } = await boot({}, true);
  const count = draft.mock.calls.length;
  toggle();
  await tick(4000);
  expect(draft).toHaveBeenCalledTimes(count);
  expect(document.querySelector('.tab-dirty')).toBeTruthy();
  expect(clear).not.toHaveBeenCalled();
  expect(write).not.toHaveBeenCalled();
  el('btn-new-tab').click();
  toggle();
  document.querySelector<HTMLElement>('.tab-item')!.click();
  expect(app.getMarkdown()).toBe('草稿\n正文');
  expect(editor.view.dom.querySelector('br[data-blue-soft]')).toBeTruthy();
});

it('设置写入失败仍保留显示，读取失败仅改本窗口', async () => {
  const { services, pref, editor } = await boot();
  pref.mockRejectedValueOnce(new Error('磁盘不可写'));
  toggle();
  await tick();
  expect(el('toast').textContent).toContain('没能保存换行偏好，重启后可能恢复');
  expect(editor.view.dom.querySelector('span.blue-soft-joined')).toBeTruthy();
  vi.spyOn(services, 'wasSettingsLoadFailed').mockReturnValue(true);
  toggle();
  await tick();
  expect(el('toast').textContent).toContain('设置读取失败，这次调整只在当前窗口生效');
  expect(pref).toHaveBeenCalledTimes(1);
});

it('快速切换后退出会等偏好按顺序写完', async () => {
  const { pref, destroy, exit } = await boot();
  let release!: () => void;
  pref.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
  toggle(); toggle();
  const closing = exit();
  await tick();
  expect(destroy).not.toHaveBeenCalled();
  release();
  await closing;
  await tick();
  expect(pref.mock.calls.map(([patch]) => patch.softLineBreaks)).toEqual([false, true]);
  expect(destroy).toHaveBeenCalledTimes(1);
});

it('切换取消旧图表任务，当前预览失败时按同一偏好回退，迟到的内容不能覆盖', async () => {
  await boot();
  const publish = await import('../../services/publish');
  let finish!: (article: ReturnType<typeof publish.buildPlatformHtml>) => void;
  const article = vi.spyOn(publish, 'buildPlatformArticle')
    .mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
    .mockImplementationOnce(() => Promise.reject(new Error('图表失败')));
  const fallback = vi.spyOn(publish, 'buildPlatformHtml');
  const button = el('btn-pub-copy') as HTMLButtonElement;
  el('btn-publish').click();
  expect(button.disabled).toBe(true);
  toggle();
  expect(article.mock.calls[0][3]?.aborted).toBe(true);
  expect(article.mock.calls.map(call => call[4])).toEqual([true, false]);
  await tick();
  expect(fallback.mock.calls[0][3]).toBe(false);
  expect(button.disabled).toBe(false);
  finish({ html: '<p>旧图</p>', plain: '旧图', localImgCount: 0, remoteImgCount: 0, refCount: 0 });
  await tick();
  expect(el('pub-preview').textContent).toContain('甲 乙');
  expect(el('pub-preview').textContent).not.toContain('旧图');
});

it('发布中换标签再切偏好和平台，保留原稿和卡片输入，导出沿用选择路径前的偏好', async () => {
  const { services } = await boot();
  const publish = await import('../../services/publish');
  const dialog = await import('../publishDialog');
  const copy = vi.spyOn(publish, 'copyRichHtml').mockResolvedValue(true);
  const html = vi.spyOn(publish, 'buildStandaloneHtmlWithReport').mockResolvedValue({ html: '网页', missingLocalImages: 0 });
  vi.spyOn(services.bridge, 'writeBinaryFile').mockResolvedValue(undefined);
  let choose!: (path: string) => void;
  vi.spyOn(services.bridge, 'pickSaveFile').mockImplementation(() => new Promise(resolve => { choose = resolve; }));
  el('btn-publish').click();
  const card = el('card-text') as HTMLTextAreaElement;
  card.value = '保留此句';
  el('btn-new-tab').click();
  toggle();
  for (const id of ['pub-theme', 'pub-platform']) el(id).dispatchEvent(new Event('change'));
  expect(card.value).toBe('保留此句');
  expect(el('pub-preview').querySelector('blockquote')?.style.borderLeftWidth).toBe('3px');
  el('btn-pub-copy').click();
  expect(copy.mock.calls[0][1]).toContain('甲 乙\n丙');
  const pending = dialog.handleExportHtml();
  toggle();
  choose('a.html');
  await pending;
  expect(html).toHaveBeenCalledWith('a.md', source, path, false);
});
