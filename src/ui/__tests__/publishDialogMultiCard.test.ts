import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as platform from '../../services/bridge';
import * as cards from '../../services/multiCard';
import * as publish from '../../services/publish';
import { $ } from '../dom';
import { initFindAndCmd, openCmdPalette, type FindCmdDeps } from '../findAndCmd';
import { initSkinEngine } from '../skinEngine';
import {
  bindPublishDialogEvents, initPublishDialog, invalidatePublish, openPublishDialog, recapturePublishSnapshot,
} from '../publishDialog';

vi.hoisted(() => {
  // 皮肤模块在加载时就会探测浏览器的绘图能力。
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValueOnce(null);
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    value: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
  });
});

const page = new DOMParser().parseFromString(readFileSync('index.html', 'utf8'), 'text/html');
const toast = vi.fn();
const button = (selector: string) => document.querySelector<HTMLButtonElement>(selector)!;
const label = () => document.querySelector('.mc-stage canvas')?.getAttribute('aria-label');
let dialog: HTMLDialogElement;
let tab: { id: string; title: string; path: string | null };
let markdown: string;

beforeEach(() => {
  document.body.replaceChildren(...page.body.cloneNode(true).childNodes);
  document.querySelectorAll('dialog').forEach(dlg => {
    dlg.showModal = () => { dlg.open = true; };
    dlg.close = () => { dlg.open = false; dlg.dispatchEvent(new Event('close')); };
  });
  dialog = $('publish-dialog');
  tab = { id: 'a', title: '文稿.md', path: null };
  markdown = '# 第一篇\n\n原始正文';
  toast.mockClear();
  const ctx = new Proxy({
    createLinearGradient: () => ({ addColorStop() {} }),
    measureText: (text: string) => ({ width: text.length * 24 }),
  }, { get: (obj, key) => Reflect.get(obj, key) ?? (() => {}) });
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(ctx as unknown as CanvasRenderingContext2D);
  vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation(cb => cb(new Blob(['png'])));
  vi.spyOn(publish, 'renderQuoteCard').mockReturnValue({ truncated: false });
  initPublishDialog({
    getActiveTab: () => tab, getMarkdown: () => markdown, getEditorDom: () => null,
    getSelectionText: () => '选中的句子', getEditorText: () => markdown, getEditorJson: () => ({}),
    isSourceMode: () => true, getFallbackSkin: () => 'porcelain', showToast: toast,
  });
  bindPublishDialogEvents();
});

afterEach(() => {
  invalidatePublish();
  document.body.replaceChildren();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('旧入口保留单张文案和署名，切换模式共用六套风格并保留页码', () => {
  const build = vi.spyOn(cards, 'buildMultiCardPlan');
  openPublishDialog('card', '浮条金句');
  const text = $<HTMLTextAreaElement>('card-text');
  expect(text.value).toBe('浮条金句');
  expect($<HTMLInputElement>('card-author').value).toBe('《文稿》');
  expect(button('[data-card-mode=single]').getAttribute('aria-pressed')).toBe('true');
  expect(build).not.toHaveBeenCalled();
  text.value = '自己改的句子';
  text.dispatchEvent(new Event('input'));
  button('[data-card-mode=multi]').click();
  expect(label()).toContain('第一篇');
  expect(document.querySelectorAll('.card-skin-opt')).toHaveLength(6);
  button('[data-card-skin=paper]').click();
  expect(build).toHaveBeenLastCalledWith(expect.objectContaining({ skin: 'paper', markdown }));
  button('.mc-next').click();
  button('[data-card-mode=single]').click();
  expect(text.value).toBe('自己改的句子');
  expect($('multi-card-mount').classList.contains('hidden')).toBe(true);
  expect($<HTMLInputElement>('card-skin').value).toBe('paper');
  button('[data-card-mode=multi]').click();
  expect(label()).toContain('第 2 页');
  expect(document.querySelectorAll('.multi-card')).toHaveLength(1);
  dialog.close();
  expect($('multi-card-mount').childElementCount).toBe(0);
  openPublishDialog('card');
  expect(text.value).toBe('选中的句子');
  expect($('pub-pane-card').classList.contains('is-multi')).toBe(false);
});

it('命令面板可直达多页，不提前生成平台稿，浏览器批量导出提示逐张下载', async () => {
  const article = vi.spyOn(publish, 'buildPlatformArticle');
  const folder = vi.spyOn(platform.bridge, 'pickFolder');
  const write = vi.spyOn(platform.bridge, 'writeBinaryFile').mockResolvedValue(undefined);
  initSkinEngine({ getSettings: () => ({}), showToast: toast });
  initFindAndCmd({
    isSourceMode: () => true, getSettings: () => ({}), showToast: toast,
    getEditorHost: () => ({ editor: { state: { doc: {}, selection: {} } }, getHeadings: () => [] }),
  } as unknown as FindCmdDeps);
  openCmdPalette('多页图文卡片');
  button('#cmd-list .cmd-item').click();
  expect($<HTMLDialogElement>('cmd-dialog').open).toBe(false);
  expect(dialog.open).toBe(true);
  expect(button('[data-pub=card]').getAttribute('aria-selected')).toBe('true');
  expect(button('[data-card-mode=multi]').getAttribute('aria-pressed')).toBe('true');
  expect(article).not.toHaveBeenCalled();
  button('.mc-all').click();
  await vi.waitFor(() => expect(button('.mc-save').disabled).toBe(false));
  expect(toast).toHaveBeenCalledWith(expect.stringContaining('保存当前页'));
  expect(folder).not.toHaveBeenCalled();
  expect(write).not.toHaveBeenCalled();
  button('.mc-save').click();
  await vi.waitFor(() => expect(write).toHaveBeenCalledWith('第一篇-01.png', expect.any(Uint8Array)));
  button('[data-pub=wechat]').click();
  expect(article).toHaveBeenCalledOnce();
});

it('按打开时的正文生成，明确刷新或文档切换时更新，失效后停止监听', async () => {
  openPublishDialog('wechat');
  markdown = '# 更新后的正文';
  button('[data-pub=card]').click();
  button('[data-card-mode=multi]').click();
  expect(label()).toContain('第一篇');
  recapturePublishSnapshot();
  expect(label()).toContain('更新后的正文');
  tab = { id: 'b', title: '另一篇.md', path: null };
  markdown = '# 第二篇';
  $('tabbar').dataset.activeId = tab.id;
  await Promise.resolve();
  expect(label()).toContain('第二篇');
  expect($('pub-preview').textContent).toContain('更新后的正文');
  invalidatePublish();
  $('tabbar').dataset.activeId = 'c';
  await Promise.resolve();
  expect($('multi-card-mount').childElementCount).toBe(0);
});

it('桌面端用系统路径保存当前页、按顺序批量写入，关闭后放弃尚未选定的目录', async () => {
  vi.spyOn(platform, 'isTauri').mockReturnValue(true);
  vi.spyOn(navigator, 'platform', 'get').mockReturnValue('Win32');
  const pick = vi.spyOn(platform.bridge, 'pickSaveFile').mockResolvedValue('D:\\当前页.png');
  const folder = vi.spyOn(platform.bridge, 'pickFolder').mockResolvedValue('D:\\卡片');
  const list = vi.spyOn(platform.bridge, 'listDir').mockResolvedValue({ path: 'D:\\卡片', dirs: [], files: [] });
  const create = vi.spyOn(platform.bridge, 'createDir').mockResolvedValue('D:\\卡片\\第一篇-图文卡片');
  const write = vi.spyOn(platform.bridge, 'writeBinaryFile').mockResolvedValue(undefined);
  openPublishDialog('card', undefined, 'multi');
  button('.mc-next').click();
  button('.mc-save').click();
  await vi.waitFor(() => expect(write).toHaveBeenCalledOnce());
  expect(pick).toHaveBeenCalledWith('第一篇-02.png', 'PNG 图片', ['png']);
  button('.mc-all').click();
  button('[data-card-skin=paper]').click();
  expect($<HTMLInputElement>('card-skin').value).toBe('porcelain');
  await vi.waitFor(() => expect(write).toHaveBeenCalledTimes(3));
  expect(folder).toHaveBeenCalledOnce();
  expect(list).toHaveBeenCalledWith('D:\\卡片');
  expect(create).toHaveBeenCalledWith('D:\\卡片', '第一篇-图文卡片');
  expect(write.mock.calls.map(([path]) => path)).toEqual(['D:\\当前页.png', 'D:\\卡片\\第一篇-图文卡片\\第一篇-01.png', 'D:\\卡片\\第一篇-图文卡片\\第一篇-02.png']);
  button('.mc-all').click();
  dialog.close();
  await Promise.resolve();
  expect(write).toHaveBeenCalledTimes(3);
  expect(list).toHaveBeenCalledOnce();
  expect(create).toHaveBeenCalledOnce();
});

it('复制当前页写入 PNG，剪贴板拒绝时提示并恢复按钮', async () => {
  const write = vi.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('denied'));
  vi.stubGlobal('navigator', { clipboard: { write } });
  vi.stubGlobal('ClipboardItem', class { constructor(readonly data: Record<string, Blob>) {} });
  openPublishDialog('card', undefined, 'multi');
  button('.mc-copy').click();
  await vi.waitFor(() => expect(toast).toHaveBeenCalledWith('已复制第 1 页'));
  expect(write.mock.calls[0][0][0].data['image/png'].type).toBe('image/png');
  button('.mc-copy').click();
  await vi.waitFor(() => expect(toast).toHaveBeenCalledWith('第 1 页复制失败，请重试'));
  expect(button('.mc-copy').disabled).toBe(false);
});

it('多页图文换皮肤留在当前页，切换到另一篇文档回到第 1 页', async () => {
  openPublishDialog('card', undefined, 'multi');
  button('.mc-next').click();
  expect(label()).toContain('第 2 页');
  button('[data-card-skin=paper]').click();
  expect(label()).toContain('第 2 页');
  expect(document.querySelector('.mc-status')?.textContent).toContain('第 2 页');
  expect(document.querySelectorAll('.multi-card')).toHaveLength(1);

  tab = { id: 'b', title: '另一篇.md', path: null };
  markdown = '# 第二篇\n\n另一篇正文';
  $('tabbar').dataset.activeId = tab.id;
  await Promise.resolve();
  expect(label()).toContain('第 1 页');
});

it('不同目录下的同名同内容文稿切换后回到第 1 页，不沿用旧稿页码', async () => {
  tab = { id: 'a', title: '同名.md', path: '/A/同名.md' };
  markdown = '# 同名\n\n正文内容';
  openPublishDialog('card', undefined, 'multi');
  button('.mc-next').click();
  expect(label()).toContain('第 2 页');

  tab = { id: 'b', title: '同名.md', path: '/B/同名.md' };
  $('tabbar').dataset.activeId = 'b';
  await Promise.resolve();
  expect(label()).toContain('第 1 页');
});
