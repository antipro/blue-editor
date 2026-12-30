import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';

const h = vi.hoisted(() => {
  if (typeof window !== 'undefined' && typeof window.matchMedia !== 'function') {
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      writable: true,
      value: () => ({
        matches: false,
        media: '',
        addEventListener() {},
        removeEventListener() {},
        addListener() {},
        removeListener() {},
        dispatchEvent: () => false,
      }),
    });
  }
  return {
    buildArticleImage: vi.fn(),
    renderArticlePng: vi.fn(),
    cancelArticlePng: vi.fn(),
    saveArticlePng: vi.fn(),
    pickSaveFile: vi.fn(),
    writeBinaryFile: vi.fn(),
    supportsArticleImage: vi.fn(),
    isTauri: vi.fn(),
    isMac: vi.fn(),
  };
});

vi.mock('../../services/articleImage', () => ({
  ARTICLE_IMAGE_WIDTHS: { desktop: 800, mobile: 375 },
  buildArticleImage: h.buildArticleImage,
}));

vi.mock('../../services/bridge', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/bridge')>();
  return {
    ...actual,
    bridge: {
      ...actual.bridge,
      supportsArticleImage: h.supportsArticleImage,
      renderArticlePng: h.renderArticlePng,
      cancelArticlePng: h.cancelArticlePng,
      saveArticlePng: h.saveArticlePng,
      pickSaveFile: h.pickSaveFile,
      writeBinaryFile: h.writeBinaryFile,
    },
    isTauri: h.isTauri,
    isMac: h.isMac,
  };
});

import * as publish from '../../services/publish';
import { bridge } from '../../services/bridge';
import { imageUploadRegistry } from '../imageUpload';
import type { ArticleImageHighlighter, ArticleImageMode, ArticleImageSnapshot } from '../../services/articleImage';
import { setArticleWidthMode } from '../articleImagePane';
import { $ } from '../dom';
import { bindFindAndCmdEvents, initFindAndCmd, openCmdPalette, type FindCmdDeps } from '../findAndCmd';
import { bindHelpDialogEvents, initHelpDialog, openHelpDialog } from '../helpDialog';
import {
  bindPublishDialogEvents, initPublishDialog, invalidatePublish, openPublishDialog,
} from '../publishDialog';
import { initSkinEngine } from '../skinEngine';

const page = new DOMParser().parseFromString(readFileSync('index.html', 'utf8'), 'text/html');
const toast = vi.fn();
const q = <T extends HTMLElement = HTMLElement>(selector: string): T => document.querySelector<T>(selector)!;
const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

const dims = { width: 800, height: 1200, decode: null as null | (() => Promise<void>) };
let tab = { id: 'tab-1', title: '我的文章.md', path: 'E:/docs/我的文章.md' };
let markdown = '# 标题\n\n正文内容';
let highlighter: ArticleImageHighlighter | null = null;
let platformBuild: MockInstance;
let clipboardWrite: ReturnType<typeof vi.fn>;
let urlCounter = 0;

const originalCreateObjectURL = URL.createObjectURL;
const originalRevokeObjectURL = URL.revokeObjectURL;
const createObjectURL = vi.fn(() => `blob:article-${++urlCounter}`);
const revokeObjectURL = vi.fn();

function built(mode: ArticleImageMode, warnings: string[] = []) {
  return {
    width: mode === 'mobile' ? 375 : 800,
    body: '<p>正文</p>',
    css: 'body{color:#111}',
    warnings,
  };
}

function png(tag = 1): Uint8Array {
  return new Uint8Array([0x89, 0x50, 0x4e, 0x47, tag]);
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function initDeps() {
  initPublishDialog({
    getActiveTab: () => tab,
    getMarkdown: () => markdown,
    getSelectionText: () => '',
    getEditorText: () => markdown,
    getEditorJson: () => ({} as never),
    getEditorDom: () => null,
    isSourceMode: () => true,
    getFallbackSkin: () => 'midnight',
    getSoftLineBreaks: () => true,
    showToast: toast,
    highlighter,
    getLoadGen: () => 7,
  });
}

function init() {
  initDeps();
  bindPublishDialogEvents();
}

function enableClipboard(impl: () => Promise<void> = async () => {}) {
  clipboardWrite = vi.fn(impl);
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { write: clipboardWrite } });
  class FakeClipboardItem {
    items: Record<string, Blob>;
    constructor(items: Record<string, Blob>) { this.items = items; }
  }
  vi.stubGlobal('ClipboardItem', FakeClipboardItem);
}

function setupCmd() {
  initFindAndCmd({
    isSourceMode: () => true,
    getEditorHost: () => ({
      editor: { state: { doc: {}, selection: { eq: () => true } } } as never,
      getHeadings: () => [],
      scrollToPos: () => {},
      showFindMatch: () => {},
    }),
    getSettings: () => ({ softLineBreaks: true }),
    showToast: toast,
    toggleSidebar: () => {}, switchSidebarPane: () => {}, toggleSplitPane: () => {}, toggleSourceMode: () => {},
    toggleImmersive: () => {}, togglePeek: () => {}, setImmersiveWing: () => {}, resetSplitRatio: () => {},
    setFocusMode: () => {}, isFocusMode: () => false, setTypewriterMode: () => {}, isTypewriterMode: () => false,
    stepEditorFontSize: () => {}, resetEditorFontSize: () => {}, toggleEditorFullWidth: () => {},
    resetSidebarAndEditorWidths: () => {}, runCnTypography: () => {}, copySelectionAsMarkdown: async () => {},
    openFileByPath: async () => ({}),
  } as unknown as FindCmdDeps);
  bindFindAndCmdEvents();
}

beforeEach(() => {
  document.body.replaceChildren(...page.body.cloneNode(true).childNodes);
  document.documentElement.dataset.skin = 'paper'; // 模拟命令面板悬停时的临时皮肤
  document.querySelectorAll('dialog').forEach((dlg) => {
    dlg.showModal = () => { dlg.open = true; };
    dlg.close = () => { dlg.open = false; dlg.dispatchEvent(new Event('close')); };
  });
  dims.width = 800;
  dims.height = 1200;
  dims.decode = null;
  const img = $<HTMLImageElement>('aimg-preview');
  Object.defineProperty(img, 'naturalWidth', { configurable: true, get: () => dims.width });
  Object.defineProperty(img, 'naturalHeight', { configurable: true, get: () => dims.height });
  (img as unknown as { decode: () => Promise<void> }).decode = () => dims.decode ? dims.decode() : Promise.resolve();

  tab = { id: 'tab-1', title: '我的文章.md', path: 'E:/docs/我的文章.md' };
  markdown = '# 标题\n\n正文内容';
  highlighter = null;
  urlCounter = 0;
  clipboardWrite = vi.fn();
  Reflect.deleteProperty(navigator, 'clipboard');
  URL.createObjectURL = createObjectURL as unknown as typeof URL.createObjectURL;
  URL.revokeObjectURL = revokeObjectURL as unknown as typeof URL.revokeObjectURL;
  createObjectURL.mockClear();
  revokeObjectURL.mockClear();
  toast.mockClear();

  h.buildArticleImage.mockReset();
  h.buildArticleImage.mockImplementation(async (_snap: ArticleImageSnapshot, mode: ArticleImageMode) => built(mode));
  h.renderArticlePng.mockReset();
  h.renderArticlePng.mockImplementation(async () => png());
  h.cancelArticlePng.mockReset();
  h.cancelArticlePng.mockResolvedValue(undefined);
  h.saveArticlePng.mockReset();
  h.saveArticlePng.mockResolvedValue(undefined);
  h.pickSaveFile.mockReset();
  h.pickSaveFile.mockImplementation(async (name: string) => name);
  h.writeBinaryFile.mockReset();
  h.supportsArticleImage.mockReset();
  h.supportsArticleImage.mockReturnValue(true);
  h.isTauri.mockReset();
  h.isTauri.mockReturnValue(true);
  h.isMac.mockReset();
  h.isMac.mockReturnValue(false);

  vi.spyOn(publish, 'renderQuoteCard').mockReturnValue({ truncated: false });
  platformBuild = vi.spyOn(publish, 'buildPlatformArticle').mockImplementation((md: string) => ({
    plain: md, html: `<p>${md}</p>`, localImgCount: 0, refCount: 0, diagramFallbackCount: 0,
  }));
  initSkinEngine({ getSettings: () => ({}), showToast: toast });
  setArticleWidthMode('desktop');
  init();
});

afterEach(() => {
  const dlg = document.getElementById('publish-dialog') as HTMLDialogElement | null;
  if (dlg?.open) dlg.close();
  invalidatePublish();
  imageUploadRegistry.clear();
  document.body.replaceChildren();
  delete document.documentElement.dataset.skin;
  URL.createObjectURL = originalCreateObjectURL;
  URL.revokeObjectURL = originalRevokeObjectURL;
  Reflect.deleteProperty(navigator, 'clipboard');
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('长图直达与平台稿件延迟构建', () => {
  it('打开导出图片只采集快照并直接渲染，切到多平台复制才构建平台稿', () => {
    const high = { highlight: vi.fn(), registered: vi.fn(() => false) };
    highlighter = high;
    initDeps();
    openPublishDialog('image');
    const dlg = $<HTMLDialogElement>('publish-dialog');
    expect(dlg.open).toBe(true);
    expect($('pub-pane-image').classList.contains('hidden')).toBe(false);
    expect($('pub-pane-wechat').classList.contains('hidden')).toBe(true);
    expect(platformBuild).not.toHaveBeenCalled();
    expect(h.buildArticleImage).toHaveBeenCalledTimes(1);
    const [snap, mode, usedHighlighter, signal] = h.buildArticleImage.mock.calls[0];
    expect(snap).toEqual({
      tabId: 'tab-1',
      title: '我的文章.md',
      filePath: 'E:/docs/我的文章.md',
      markdown: '# 标题\n\n正文内容',
      softLineBreaks: true,
      skin: 'midnight', // 用已保存皮肤，避开 dataset 上的悬停临时皮肤
    });
    expect(mode).toBe('desktop');
    expect(usedHighlighter).toBe(high);
    expect(signal).toBeInstanceOf(AbortSignal);
    expect(signal.aborted).toBe(false);

    q<HTMLButtonElement>('.ptab[data-pub="wechat"]').click();
    expect(platformBuild).toHaveBeenCalledTimes(1);
    expect($('pub-pane-wechat').classList.contains('hidden')).toBe(false);
    expect($('pub-pane-image').classList.contains('hidden')).toBe(true);
  });
});

describe('桌面版 / 手机版切换与取消保护', () => {
  it('切换宽度会取消旧任务，旧任务迟到不覆盖新图', async () => {
    const firstBuild = deferred<ReturnType<typeof built>>();
    const secondBuild = deferred<ReturnType<typeof built>>();
    const firstRender = deferred<Uint8Array>();
    const secondBytes = png(2);
    h.buildArticleImage.mockReturnValueOnce(firstBuild.promise).mockReturnValueOnce(secondBuild.promise);
    h.renderArticlePng.mockReturnValueOnce(firstRender.promise).mockResolvedValueOnce(secondBytes);
    enableClipboard();

    openPublishDialog('image');
    const firstSignal = h.buildArticleImage.mock.calls[0][3] as AbortSignal;
    expect($('aimg-status').textContent).toContain('正在生成高清长图');
    expect($('aimg-skeleton').classList.contains('hidden')).toBe(false);
    expect($<HTMLButtonElement>('btn-aimg-save').disabled).toBe(true);
    expect($<HTMLButtonElement>('btn-aimg-copy').disabled).toBe(true);

    firstBuild.resolve(built('desktop'));
    await flush();
    expect(h.renderArticlePng).toHaveBeenCalledTimes(1);
    const firstJob = h.renderArticlePng.mock.calls[0][0];
    expect(firstJob).toMatchObject({ width: 800, body: '<p>正文</p>', css: 'body{color:#111}' });
    expect(firstJob.jobId).toMatch(/^[A-Za-z0-9-]+$/);
    expect($<HTMLButtonElement>('btn-aimg-save').disabled).toBe(true);

    q<HTMLButtonElement>('[data-aimg-width="mobile"]').click();
    expect(firstSignal.aborted).toBe(true);
    expect(h.cancelArticlePng).toHaveBeenCalledWith(firstJob.jobId);
    expect(h.buildArticleImage).toHaveBeenCalledTimes(2);
    expect(h.buildArticleImage.mock.calls[1][1]).toBe('mobile');
    expect(q<HTMLButtonElement>('[data-aimg-width="mobile"]').getAttribute('aria-pressed')).toBe('true');
    expect(q<HTMLButtonElement>('[data-aimg-width="desktop"]').getAttribute('aria-pressed')).toBe('false');
    expect(q<HTMLButtonElement>('[data-pub-width="mobile"]').classList.contains('active')).toBe(true);
    expect(q<HTMLButtonElement>('[data-pub-width="desktop"]').classList.contains('active')).toBe(false);
    expect($('pub-preview').classList.contains('is-mobile')).toBe(true);

    // 旧任务的后端结果迟到：静默丢弃，不点亮按钮也不出图
    firstRender.resolve(png(1));
    await flush();
    expect(createObjectURL).not.toHaveBeenCalled();
    expect($<HTMLButtonElement>('btn-aimg-save').disabled).toBe(true);
    expect($('aimg-paper').classList.contains('hidden')).toBe(true);

    secondBuild.resolve(built('mobile'));
    await flush();
    expect(h.renderArticlePng).toHaveBeenCalledTimes(2);
    const secondJob = h.renderArticlePng.mock.calls[1][0];
    expect(secondJob.jobId).not.toBe(firstJob.jobId);
    expect(secondJob.width).toBe(375);
    expect(createObjectURL).toHaveBeenCalledTimes(1);
    expect($<HTMLImageElement>('aimg-preview').getAttribute('src')).toBe('blob:article-1');
    expect($('aimg-paper').classList.contains('hidden')).toBe(false);
    expect($('aimg-skeleton').classList.contains('hidden')).toBe(true);
    expect($('aimg-status').classList.contains('hidden')).toBe(true);
    expect($<HTMLButtonElement>('btn-aimg-save').disabled).toBe(false);
    expect($<HTMLButtonElement>('btn-aimg-copy').disabled).toBe(false);
  });

  it('两组宽度按钮共享状态且只高亮各自组内的按钮', async () => {
    openPublishDialog('image');
    await flush();
    const pubDesktop = q<HTMLButtonElement>('[data-pub-width="desktop"]');
    const pubMobile = q<HTMLButtonElement>('[data-pub-width="mobile"]');
    const imgDesktop = q<HTMLButtonElement>('[data-aimg-width="desktop"]');
    const imgMobile = q<HTMLButtonElement>('[data-aimg-width="mobile"]');
    expect(pubDesktop.classList.contains('active')).toBe(true);
    expect(imgDesktop.getAttribute('aria-pressed')).toBe('true');

    pubMobile.click();
    expect(pubMobile.classList.contains('active')).toBe(true);
    expect(pubDesktop.classList.contains('active')).toBe(false);
    expect(imgMobile.classList.contains('active')).toBe(true);
    expect(imgMobile.getAttribute('aria-pressed')).toBe('true');
    expect(imgDesktop.classList.contains('active')).toBe(false);
    expect(imgDesktop.getAttribute('aria-pressed')).toBe('false');
    expect($('pub-preview').classList.contains('is-mobile')).toBe(true);
    await flush();
    expect(h.buildArticleImage).toHaveBeenCalledTimes(2);
    expect(h.buildArticleImage.mock.calls[1][1]).toBe('mobile');
    expect($('aimg-preview').getAttribute('src')).toBe('blob:article-2');
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:article-1');

    imgDesktop.click();
    expect(pubDesktop.classList.contains('active')).toBe(true);
    expect(pubMobile.classList.contains('active')).toBe(false);
    expect(imgDesktop.getAttribute('aria-pressed')).toBe('true');
    expect(imgMobile.getAttribute('aria-pressed')).toBe('false');
    expect($('pub-preview').classList.contains('is-mobile')).toBe(false);
    await flush();
    expect(h.buildArticleImage).toHaveBeenCalledTimes(3);
    expect(h.buildArticleImage.mock.calls[2][1]).toBe('desktop');
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:article-2');
    expect($('aimg-preview').getAttribute('src')).toBe('blob:article-3');
  });
});

describe('关闭、失效与 Object URL 释放', () => {
  it('关闭弹窗和 invalidatePublish 都会取消任务并释放 Object URL', async () => {
    openPublishDialog('image');
    await flush();
    const dlg = $<HTMLDialogElement>('publish-dialog');
    const firstJob = h.renderArticlePng.mock.calls[0][0].jobId;
    expect($('aimg-preview').getAttribute('src')).toBe('blob:article-1');
    expect($<HTMLButtonElement>('btn-aimg-save').disabled).toBe(false);

    dlg.close();
    expect(h.cancelArticlePng).toHaveBeenCalledWith(firstJob);
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:article-1');
    expect($('aimg-preview').getAttribute('src')).toBeNull();
    expect($<HTMLButtonElement>('btn-aimg-save').disabled).toBe(true);
    expect($('aimg-paper').classList.contains('hidden')).toBe(true);

    openPublishDialog('image');
    await flush();
    const secondJob = h.renderArticlePng.mock.calls[1][0].jobId;
    expect($('aimg-preview').getAttribute('src')).toBe('blob:article-2');
    invalidatePublish();
    expect(h.cancelArticlePng).toHaveBeenCalledWith(secondJob);
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:article-2');
    expect(dlg.open).toBe(false);
    expect($<HTMLButtonElement>('btn-aimg-save').disabled).toBe(true);
    expect($('aimg-preview').getAttribute('src')).toBeNull();
  });

  it('平台稿未构建、长图仍在准备时 invalidatePublish 也能取消并清空快照', async () => {
    const pending = deferred<ReturnType<typeof built>>();
    h.buildArticleImage.mockReturnValueOnce(pending.promise);
    openPublishDialog('image');
    const signal = h.buildArticleImage.mock.calls[0][3] as AbortSignal;
    expect(platformBuild).not.toHaveBeenCalled();

    invalidatePublish();
    expect(signal.aborted).toBe(true);
    expect(h.cancelArticlePng).toHaveBeenCalledTimes(1);
    expect(h.cancelArticlePng.mock.calls[0][0]).toMatch(/^img-/);
    expect($<HTMLDialogElement>('publish-dialog').open).toBe(false);
    expect($('aimg-status').classList.contains('hidden')).toBe(true);

    pending.resolve(built('desktop'));
    await flush();
    expect(h.renderArticlePng).not.toHaveBeenCalled();
    expect(createObjectURL).not.toHaveBeenCalled();

    openPublishDialog('image');
    expect(h.buildArticleImage).toHaveBeenCalledTimes(2);
  });
});

describe('按钮启用条件、复制与保存', () => {
  it('渲染中、失败或图片未解码通过时复制和保存都保持禁用', async () => {
    enableClipboard();
    const build = deferred<ReturnType<typeof built>>();
    const render = deferred<Uint8Array>();
    h.buildArticleImage.mockReturnValueOnce(build.promise);
    h.renderArticlePng.mockReturnValueOnce(render.promise);
    openPublishDialog('image');
    const copy = $<HTMLButtonElement>('btn-aimg-copy');
    const save = $<HTMLButtonElement>('btn-aimg-save');
    expect(copy.disabled).toBe(true);
    expect(save.disabled).toBe(true);

    build.resolve(built('desktop'));
    await flush();
    expect(h.renderArticlePng).toHaveBeenCalledTimes(1);
    expect(copy.disabled).toBe(true);
    expect(save.disabled).toBe(true);

    // 宽高为 0 视为未解码通过
    dims.width = 0;
    render.resolve(png(1));
    await flush();
    expect(copy.disabled).toBe(true);
    expect(save.disabled).toBe(true);
    expect($('aimg-status').textContent).toContain('长图没能正常显示');
    expect($('aimg-status').querySelector('#btn-aimg-retry')).toBeTruthy();
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:article-1');
    expect($('aimg-preview').getAttribute('src')).toBeNull();
    expect($('aimg-paper').classList.contains('hidden')).toBe(true);

    // 解码抛错同样保持禁用
    dims.width = 375;
    dims.height = 1200;
    dims.decode = () => Promise.reject(new Error('decode failed'));
    $('btn-aimg-retry').click();
    await flush();
    expect(h.buildArticleImage).toHaveBeenCalledTimes(2);
    expect(copy.disabled).toBe(true);
    expect(save.disabled).toBe(true);
    expect($('aimg-status').textContent).toContain('长图没能正常显示');
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:article-2');
  });

  it('解码通过后按钮可用，保存 PNG 传入正确默认名与原始字节', async () => {
    const desktopBytes = png(7);
    const mobileBytes = png(8);
    h.renderArticlePng.mockResolvedValueOnce(desktopBytes);
    openPublishDialog('image');
    await flush();
    expect($('aimg-preview').getAttribute('src')).toBe('blob:article-1');
    expect($<HTMLButtonElement>('btn-aimg-save').disabled).toBe(false);
    expect($('btn-aimg-copy').hidden).toBe(true); // 没有剪贴板写图 API 时自动隐藏

    $('btn-aimg-save').click();
    await vi.waitFor(() => expect(h.saveArticlePng).toHaveBeenCalledTimes(1));
    expect(h.pickSaveFile).toHaveBeenCalledWith('我的文章-桌面版.png', 'PNG 图片', ['png']);
    expect(h.saveArticlePng.mock.calls[0][0]).toBe('我的文章-桌面版.png');
    expect(h.saveArticlePng.mock.calls[0][1]).toBe(desktopBytes);
    expect(toast).toHaveBeenLastCalledWith('已保存图片');

    h.renderArticlePng.mockResolvedValueOnce(mobileBytes);
    q<HTMLButtonElement>('[data-aimg-width="mobile"]').click();
    await flush();
    expect($('aimg-preview').getAttribute('src')).toBe('blob:article-2');
    $('btn-aimg-save').click();
    await vi.waitFor(() => expect(h.saveArticlePng).toHaveBeenCalledTimes(2));
    expect(h.pickSaveFile).toHaveBeenLastCalledWith('我的文章-手机版.png', 'PNG 图片', ['png']);
    expect(h.saveArticlePng.mock.calls[1][1]).toBe(mobileBytes);
  });

  it('保存时取消选路径静默不动并保留预览', async () => {
    h.pickSaveFile.mockResolvedValueOnce(null);
    openPublishDialog('image');
    await flush();
    $('btn-aimg-save').click();
    await flush();
    expect(h.pickSaveFile).toHaveBeenCalledWith('我的文章-桌面版.png', 'PNG 图片', ['png']);
    expect(h.saveArticlePng).not.toHaveBeenCalled();
    expect(toast).not.toHaveBeenCalled();
    expect($('aimg-preview').getAttribute('src')).toBe('blob:article-1');
    expect($<HTMLButtonElement>('btn-aimg-save').disabled).toBe(false);
  });

  it('保存失败提示可读原因并保留预览，技术性错误不泄露内部词', async () => {
    h.saveArticlePng.mockRejectedValueOnce(new Error('目标文件为只读，请更换保存位置或取消只读属性'));
    openPublishDialog('image');
    await flush();
    $('btn-aimg-save').click();
    await vi.waitFor(() => expect(toast).toHaveBeenCalledWith('图片未保存：目标文件为只读，请更换保存位置或取消只读属性'));
    await flush();
    expect($('aimg-preview').getAttribute('src')).toBe('blob:article-1');
    expect($<HTMLButtonElement>('btn-aimg-save').disabled).toBe(false);

    h.saveArticlePng.mockRejectedValueOnce(new Error('IPC invoke failed: ArrayBuffer jobId'));
    $('btn-aimg-save').click();
    await vi.waitFor(() => expect(toast).toHaveBeenLastCalledWith('图片未保存，请检查保存位置后重试'));
    expect(toast.mock.calls.flat().join(' ')).not.toMatch(/IPC|ArrayBuffer|jobId/i);
  });

  it('复制图片直接提交现成 Blob，不重新渲染；失败时保留预览并提示', async () => {
    const bytes = png(3);
    h.renderArticlePng.mockResolvedValueOnce(bytes);
    enableClipboard();
    openPublishDialog('image');
    await flush();
    const copy = $<HTMLButtonElement>('btn-aimg-copy');
    expect(copy.hidden).toBe(false);
    expect(copy.disabled).toBe(false);
    copy.click();
    await vi.waitFor(() => expect(clipboardWrite).toHaveBeenCalledTimes(1));
    expect(toast).toHaveBeenLastCalledWith('图片已复制，可直接粘贴');
    const items = clipboardWrite.mock.calls[0][0] as Array<{ items: Record<string, Blob> }>;
    expect(items).toHaveLength(1);
    const blob = items[0].items['image/png'];
    expect(blob).toBeInstanceOf(Blob);
    expect(blob.type).toBe('image/png');
    expect(new Uint8Array(await blob.arrayBuffer())).toEqual(bytes);
    expect(h.renderArticlePng).toHaveBeenCalledTimes(1);
    expect(h.buildArticleImage).toHaveBeenCalledTimes(1);

    clipboardWrite.mockRejectedValueOnce(new Error('NotAllowedError'));
    copy.click();
    await vi.waitFor(() => expect(toast).toHaveBeenLastCalledWith('复制失败，请点击保存 PNG'));
    expect($('aimg-preview').getAttribute('src')).toBe('blob:article-1');
    expect(copy.disabled).toBe(false);
  });
});

describe('资源提醒、超长失败与重试', () => {
  it('有资源提醒时展示温和提示，超长失败展示中文原因与重试按钮', async () => {
    h.buildArticleImage.mockResolvedValueOnce(built('desktop', ['有 1 张网络图片未能加载，已保留占位']));
    openPublishDialog('image');
    await flush();
    const status = $('aimg-status');
    expect(status.classList.contains('hidden')).toBe(false);
    expect(status.textContent).toContain('有 1 张网络图片未能加载，已保留占位');
    expect(status.querySelector('#btn-aimg-retry')).toBeNull();
    expect($<HTMLButtonElement>('btn-aimg-save').disabled).toBe(false);
    expect($('aimg-paper').classList.contains('hidden')).toBe(false);

    h.buildArticleImage.mockResolvedValueOnce(built('mobile'));
    h.renderArticlePng.mockRejectedValueOnce(new Error('这篇内容太长，试试切换桌面版，或改用导出 PDF'));
    q<HTMLButtonElement>('[data-aimg-width="mobile"]').click();
    await flush();
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:article-1');
    expect(status.classList.contains('hidden')).toBe(false);
    expect(status.textContent).toContain('太长');
    expect(status.textContent).toContain('导出 PDF');
    const retry = status.querySelector<HTMLButtonElement>('#btn-aimg-retry');
    expect(retry).toBeTruthy();
    expect($<HTMLButtonElement>('btn-aimg-save').disabled).toBe(true);
    expect($<HTMLButtonElement>('btn-aimg-copy').disabled).toBe(true);
    expect($('aimg-paper').classList.contains('hidden')).toBe(true);

    h.buildArticleImage.mockResolvedValueOnce(built('mobile'));
    h.renderArticlePng.mockResolvedValueOnce(png(9));
    retry!.click();
    await flush();
    expect(h.buildArticleImage).toHaveBeenCalledTimes(3);
    expect(h.buildArticleImage.mock.calls[2][1]).toBe('mobile');
    expect(status.classList.contains('hidden')).toBe(true);
    expect($<HTMLButtonElement>('btn-aimg-save').disabled).toBe(false);
    expect($('aimg-preview').getAttribute('src')).toBe('blob:article-2');
  });

  it('失败提示不暴露内部技术词', async () => {
    h.renderArticlePng.mockRejectedValueOnce(new Error('WebView2 CDP IPC ArrayBuffer jobId IHDR failed'));
    openPublishDialog('image');
    await flush();
    const text = $('aimg-status').textContent || '';
    expect(text).toContain('长图没能生成');
    expect(text).not.toMatch(/WebView2|CDP|IPC|ArrayBuffer|jobId|IHDR/i);
    expect($('aimg-status').querySelector('#btn-aimg-retry')).toBeTruthy();
    expect($<HTMLButtonElement>('btn-aimg-save').disabled).toBe(true);
  });

  it('后端返回「离屏」等内部用词时替换成普通用户能看懂的大白话', async () => {
    h.renderArticlePng.mockRejectedValueOnce(new Error('离屏页面排版失败，请重试'));
    openPublishDialog('image');
    await flush();
    const status = $('aimg-status');
    expect(status.classList.contains('hidden')).toBe(false);
    expect(status.textContent).toContain('图片排版失败，请重试');
    expect(status.textContent).not.toContain('离屏');
    expect(status.querySelector('#btn-aimg-retry')).toBeTruthy();

    // 重试成功后保存失败，沿用同一套文案映射
    h.buildArticleImage.mockResolvedValueOnce(built('desktop'));
    h.renderArticlePng.mockResolvedValueOnce(png(3));
    status.querySelector<HTMLButtonElement>('#btn-aimg-retry')!.click();
    await vi.waitFor(() => expect($<HTMLButtonElement>('btn-aimg-save').disabled).toBe(false));
    h.saveArticlePng.mockRejectedValueOnce(new Error('离屏页面排版失败，请重试'));
    $('btn-aimg-save').click();
    await vi.waitFor(() => expect(toast).toHaveBeenLastCalledWith('图片未保存：图片排版失败，请重试'));
    expect(toast.mock.calls.flat().join(' ')).not.toContain('离屏');
  });
});

describe('不支持长图的环境与入口显隐', () => {
  it('不支持时隐藏页签和命令面板项，外部直达回退到文档导出并显示温和提示', () => {
    h.supportsArticleImage.mockReturnValue(false);
    openPublishDialog('image');
    const imageTab = q<HTMLButtonElement>('.ptab[data-pub="image"]');
    expect(imageTab.hidden).toBe(true);
    expect(imageTab.classList.contains('active')).toBe(false);
    expect($('pub-export-tip').classList.contains('hidden')).toBe(false);
    expect($('pub-pane-export').classList.contains('hidden')).toBe(false);
    expect($('pub-pane-image').classList.contains('hidden')).toBe(true);
    expect(q<HTMLButtonElement>('.ptab[data-pub="export"]').classList.contains('active')).toBe(true);
    expect(h.buildArticleImage).not.toHaveBeenCalled();

    setupCmd();
    openCmdPalette();
    expect($('cmd-list').textContent).not.toContain('导出为图片');
    $<HTMLDialogElement>('cmd-dialog').close();
  });

  it('支持时命令面板列出「导出为图片（PNG）」，点击或回车先关面板再直达长图', () => {
    setupCmd();
    openCmdPalette();
    const items = [...$('cmd-list').querySelectorAll<HTMLElement>('.cmd-item')];
    const entry = items.find((el) => el.textContent?.includes('导出为图片（PNG）'));
    expect(entry).toBeTruthy();
    expect(entry!.textContent).toContain('整篇长图，桌面版或手机版，可复制图片');
    entry!.click();
    expect($<HTMLDialogElement>('cmd-dialog').open).toBe(false);
    expect($<HTMLDialogElement>('publish-dialog').open).toBe(true);
    expect($('pub-pane-image').classList.contains('hidden')).toBe(false);
    expect(h.buildArticleImage).toHaveBeenCalledTimes(1);

    $<HTMLDialogElement>('publish-dialog').close();
    openCmdPalette();
    const input = $<HTMLInputElement>('cmd-input');
    input.value = '导出为图片';
    input.dispatchEvent(new Event('input'));
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    expect($<HTMLDialogElement>('cmd-dialog').open).toBe(false);
    expect($<HTMLDialogElement>('publish-dialog').open).toBe(true);
    expect(h.buildArticleImage).toHaveBeenCalledTimes(2);
  });

  it('帮助说明自然提到桌面版或手机版高清长图', () => {
    initHelpDialog({
      showToast: toast, toggleSourceMode: () => {}, toggleSplitPane: () => {}, toggleImmersive: () => {}, togglePeek: () => {},
      openFindBar: () => {}, setFocusMode: () => {}, isFocusMode: () => false, setTypewriterMode: () => {}, isTypewriterMode: () => false,
      stepEditorFontSize: () => {}, runCnTypography: () => {}, toggleSidebar: () => {}, toggleEditorFullWidth: () => {},
      openPublishDialog, openSettingsDialog: async () => {}, createTab: () => {}, switchSidebarPane: () => {},
      openCmdPalette, openHistoryDialog: () => {}, openUpdateDialog: async () => {},
    });
    bindHelpDialogEvents();
    openHelpDialog();
    expect($('help-pane-publish').textContent).toContain('桌面版或手机版高清长图');
    $<HTMLDialogElement>('help-dialog').close();
  });
});

describe('长图导出当次复用上传前的本地图片', () => {
  it('H1 有本地副本候选时先提示选择图片方式，不预选也不提前渲染；选定后才按所选方式生成，切回本地会重新渲染', async () => {
    const url = 'https://cdn.example.com/a.png';
    markdown = `# 标题\n\n![图](${url})`;
    const readVerified = vi.spyOn(bridge, 'readVerifiedLocalAsset').mockResolvedValue({ matched: true, mime: 'image/png', base64: 'AAAA' });
    imageUploadRegistry.add({
      windowScoped: true, tabId: 'tab-1', docPath: 'E:/docs/我的文章.md', loadGen: 7, nodeToken: 'n1',
      url, relPath: '我的文章.assets/a.png', sha1: 'a'.repeat(40), size: 4,
    });
    initDeps();
    openPublishDialog('image');
    await flush();

    expect($('aimg-local-copy-choice').classList.contains('hidden')).toBe(false);
    expect($('aimg-local-copy-label').textContent).toBe('本次会话刚上传的 1 张图片：使用上传前的本地图片');
    // 两个单选项都未选中，也不会在用户选择前生成预览或读取本地图
    expect($<HTMLInputElement>('aimg-local-copy-option-local').checked).toBe(false);
    expect($<HTMLInputElement>('aimg-local-copy-option-remote').checked).toBe(false);
    expect(h.buildArticleImage).not.toHaveBeenCalled();
    expect(readVerified).not.toHaveBeenCalled();
    expect($('aimg-status').classList.contains('hidden')).toBe(false);
    expect($('aimg-status').textContent).toContain('请先选择');

    // 明确选择「使用上传前的本地图片」后才开始生成，并带上冻结候选
    const local = $<HTMLInputElement>('aimg-local-copy-option-local');
    local.checked = true;
    local.dispatchEvent(new Event('change'));
    await flush();
    expect(h.buildArticleImage).toHaveBeenCalledTimes(1);
    expect((h.buildArticleImage.mock.calls[0][0] as ArticleImageSnapshot).localAssets?.urls).toEqual([url]);

    // 切到「仅用外链」：重新渲染且不带本地副本；此时即使 mock 的构建流程不读本地，正式实现也不会读取
    const remote = $<HTMLInputElement>('aimg-local-copy-option-remote');
    remote.checked = true;
    remote.dispatchEvent(new Event('change'));
    await flush();
    expect(h.buildArticleImage).toHaveBeenCalledTimes(2);
    expect((h.buildArticleImage.mock.calls[1][0] as ArticleImageSnapshot).localAssets).toBeUndefined();

    // 切回本地图片：每次实际渲染都基于冻结候选重新生成
    local.checked = true;
    local.dispatchEvent(new Event('change'));
    await flush();
    expect(h.buildArticleImage).toHaveBeenCalledTimes(3);
    expect((h.buildArticleImage.mock.calls[2][0] as ArticleImageSnapshot).localAssets?.urls).toEqual([url]);
  });
});
