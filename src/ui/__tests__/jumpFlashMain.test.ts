import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { createBlueEditor } from '../../editor/createEditor';
import type { AppSettings } from '../../services/bridge';
import { $ } from '../dom';

const page = new DOMParser().parseFromString(readFileSync('index.html', 'utf8'), 'text/html');
const cleanup: (() => void)[] = [];
const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms);

beforeEach(() => {
  document.body.replaceChildren(...page.body.cloneNode(true).childNodes);
  document.querySelectorAll('dialog').forEach(dlg => {
    dlg.showModal = () => { dlg.open = true; };
    dlg.close = () => { dlg.open = false; dlg.dispatchEvent(new Event('close')); };
  });
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  vi.stubGlobal('requestAnimationFrame', () => 0);
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
  if (typeof Range.prototype.getClientRects !== 'function') Range.prototype.getClientRects = () => [] as unknown as DOMRectList;
  if (typeof Range.prototype.getBoundingClientRect !== 'function') {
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
});

afterEach(() => {
  cleanup.splice(0).reverse().forEach(fn => fn());
  document.body.replaceChildren();
  document.body.className = '';
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.resetModules();
});

const layoutRect = (width: number) => ({
  left: 0, top: 0, right: width, bottom: 800, width, height: 800, x: 0, y: 0, toJSON: () => ({}),
}) as DOMRect;
const cssSidebarWidth = () => parseFloat(document.documentElement.style.getPropertyValue('--sidebar-width')) || 248;

async function boot(markdown: string, settings: AppSettings = {}, layout?: { workspaceWidth: number; sidebarWidth?: number }) {
  const media = Object.assign(new EventTarget(), { matches: false });
  vi.stubGlobal('matchMedia', () => media);
  const layoutState = layout ? { workspaceWidth: layout.workspaceWidth, sidebarWidth: layout.sidebarWidth } : null;
  if (layoutState) {
    $('workspace').getBoundingClientRect = () => layoutRect(layoutState.workspaceWidth);
    $('sidebar').getBoundingClientRect = () => layoutRect(layoutState.sidebarWidth ?? cssSidebarWidth());
  }
  const runtime = await import('../../services/bridge');
  const { bridge } = runtime;
  const prefs = { autoSave: false, autoCheckUpdate: false, ...settings };
  vi.spyOn(bridge, 'settingsGet').mockResolvedValue(prefs);
  vi.spyOn(bridge, 'settingsSet').mockResolvedValue(undefined);
  vi.spyOn(bridge, 'consumeStartupFiles').mockResolvedValue(['/a.md']);
  const readTextFile = vi.spyOn(bridge, 'readTextFile').mockResolvedValue({ path: '/a.md', name: 'a.md', content: markdown, eol: 'LF', encoding: 'utf8', fingerprint: 'a' });
  vi.spyOn(bridge, 'writeTextFile').mockResolvedValue({ fingerprint: 'b', snapshotStatus: 'saved' });
  vi.spyOn(bridge, 'draftList').mockResolvedValue([]);
  vi.spyOn(bridge, 'draftSave').mockResolvedValue(undefined);
  vi.spyOn(bridge, 'draftClear').mockResolvedValue(undefined);
  vi.spyOn(bridge, 'themesList').mockResolvedValue([]);
  const win = window as unknown as {
    __blueV1?: {
      editor: ReturnType<typeof createBlueEditor>;
      openCmdPalette: (q?: string) => void;
      applySidebarWidth: (px: number, persist?: boolean) => void;
      openFileByPath: (path: string) => Promise<unknown>;
    };
  };
  delete win.__blueV1;
  await import('../../main');
  await vi.waitFor(() => expect(win.__blueV1).toBeTruthy());
  const host = win.__blueV1!.editor;
  const app = win.__blueV1!;
  host.editor.view.setProps({ handleScrollToSelection: () => true });
  cleanup.push(() => host.destroy());
  const setLayout = async (next: { workspaceWidth?: number; sidebarWidth?: number }) => {
    if (!layoutState) throw new Error('本次启动未启用布局模拟');
    if (next.workspaceWidth !== undefined) layoutState.workspaceWidth = next.workspaceWidth;
    if (next.sidebarWidth !== undefined) layoutState.sidebarWidth = next.sidebarWidth;
    window.dispatchEvent(new Event('resize'));
    await Promise.resolve();
    await Promise.resolve();
  };
  vi.useFakeTimers();
  return { host, editor: host.editor, app, bridge, readTextFile, setLayout };
}

const MD = '# First\n\n## Second\n\n## Third\n';
const source = () => $<HTMLTextAreaElement>('source-editor');
const preview = () => document.getElementById('split-preview')!;
const previewFlash = () => [...preview().querySelectorAll('.jump-flash')].map(el => el.textContent);
const openOutline = () => document.querySelector<HTMLElement>('.stab[data-pane="outline"]')!.click();
const pressPeek = () => {
  const ev = new KeyboardEvent('keydown', { key: 'j', ctrlKey: true, bubbles: true, cancelable: true });
  window.dispatchEvent(ev);
};
const outlineItems = () => [...document.querySelectorAll<HTMLElement>('#outline-list li')];
const bandCount = () => document.querySelectorAll('.jump-flash-band').length;
const splitSource = () => $<HTMLTextAreaElement>('split-source');
function editSource(next: string, caret = next.length) {
  source().focus();
  source().value = next;
  source().setSelectionRange(caret, caret);
  source().dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: '' }));
}
// jsdom 里文本框尺寸为 0，源码高亮色带会被跳过；这里补上可视尺寸，让左侧是否点亮可被断言
function revealSourceBand() {
  const src = source();
  Object.defineProperty(src, 'clientHeight', { value: 400, configurable: true });
  Object.defineProperty(src, 'clientWidth', { value: 600, configurable: true });
  src.style.lineHeight = '23px';
}
async function bootSourceSplitOutline(markdown: string) {
  const ctx = await boot(markdown);
  $('btn-source').click();
  $('btn-split').click();
  revealSourceBand();
  openOutline();
  return ctx;
}

describe('主流程：大纲跳转高亮', () => {
  it('分屏源码刚编辑就点旧侧栏项：先刷新预览并按最新位置亮同一个标题', async () => {
    const { host, editor } = await boot(MD);
    $('btn-source').click();
    $('btn-split').click();
    revealSourceBand();
    openOutline();
    expect(outlineItems().map(li => li.textContent)).toEqual(['First', 'Second', 'Third']);
    expect(preview().querySelectorAll('h2').length).toBe(2);
    const oldItems = outlineItems();
    source().focus();
    source().value = 'intro\n\n' + source().value;
    source().setSelectionRange(16, 16);
    source().dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: 'intro\n\n' }));
    // 同一个任务里立刻点击防抖刷新前的旧大纲项
    oldItems[1].click();
    expect(source().selectionStart).toBe(16);
    expect(source().value.slice(source().selectionStart, source().selectionStart + 9)).toBe('## Second');
    expect(preview().firstElementChild?.tagName).toBe('P');
    expect(preview().firstElementChild?.textContent).toBe('intro');
    // 左侧源码色带与右侧预览标题同时点亮
    expect(bandCount()).toBe(1);
    expect(previewFlash()).toEqual(['Second']);
    expect(preview().querySelector('h2.jump-flash')?.textContent).toBe('Second');
    expect(editor.view.dom.querySelectorAll('.jump-flash')).toHaveLength(0);
    await tick(1200);
    expect(previewFlash()).toEqual([]);
    void host;
  });

  it('分屏待刷新时打开快捷大纲先同步预览，组字期间则跳过过期预览高亮', async () => {
    const { editor } = await boot(MD);
    $('btn-source').click();
    $('btn-split').click();
    await tick(10);
    source().focus();
    source().value = 'intro\n\n' + source().value;
    source().setSelectionRange(16, 16);
    source().dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: 'intro\n\n' }));
    // 同一任务内打开快捷大纲（打开前就刷新预览）并点第二项
    pressPeek();
    expect(preview().firstElementChild?.textContent).toBe('intro');
    expect([...document.querySelectorAll('.peek-jump')].map(b => b.textContent)).toEqual(['First', 'Second', 'Third']);
    (document.querySelectorAll<HTMLElement>('.peek-jump')[1]).click();
    expect(source().selectionStart).toBe(16);
    expect(preview().firstElementChild?.tagName).toBe('P');
    expect(previewFlash()).toEqual(['Second']);
    expect(editor.view.dom.querySelectorAll('.jump-flash')).toHaveLength(0);
    await tick(1200);
    // 组字期间再编辑并跳转：不打断输入法，直接跳过过期的预览高亮
    source().dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
    source().value = 'in\n\n' + source().value;
    source().setSelectionRange(20, 20);
    source().dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertCompositionText', data: 'in\n\n', isComposing: true }));
    outlineItems()[1].click();
    expect(source().selectionStart).toBe(20);
    expect(source().value.slice(20, 20 + 9)).toBe('## Second');
    expect(previewFlash()).toEqual([]);
    expect(preview().querySelectorAll('.jump-flash')).toHaveLength(0);
    // 组字中的新前缀还没写进预览，预览保持上一版且绝不能被旧行号点亮
    expect(preview().firstElementChild?.textContent).toBe('intro');
    source().dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
    await tick(200);
  });

  it('关闭分屏同步滚动后仍能高亮右侧预览，编辑刷新后也指向新标题', async () => {
    await boot(MD);
    $('btn-source').click();
    $('btn-split').click();
    $('btn-split-sync').click();
    await tick(10);
    openOutline();
    outlineItems()[1].click();
    expect(previewFlash()).toEqual(['Second']);
    expect(preview().querySelector('h2.jump-flash')?.textContent).toBe('Second');
    // 关闭同步滚动时编辑并等待预览刷新，再次跳转仍正确
    source().focus();
    source().value = 'intro\n\n' + source().value;
    source().setSelectionRange(16, 16);
    source().dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: 'intro\n\n' }));
    await tick(160);
    outlineItems()[1].click();
    expect(source().selectionStart).toBe(16);
    expect(preview().firstElementChild?.tagName).toBe('P');
    expect(previewFlash()).toEqual(['Second']);
    expect(preview().querySelector('h2.jump-flash')?.textContent).toBe('Second');
    expect(preview().querySelector('h3.jump-flash')).toBeNull();
  });

  it('切换分屏与切换视图时预览高亮立即清除', async () => {
    await boot(MD);
    $('btn-source').click();
    $('btn-split').click();
    await tick(10);
    openOutline();
    outlineItems()[1].click();
    expect(previewFlash()).toEqual(['Second']);
    $('btn-split').click();
    expect(document.querySelectorAll('.jump-flash')).toHaveLength(0);
    $('btn-split').click();
    await tick(200);
    openOutline();
    outlineItems()[1].click();
    expect(previewFlash()).toEqual(['Second']);
    // 源码 → 富文本：切换视图会重建视图并清除两侧高亮
    $('btn-source').click();
    expect(document.querySelectorAll('.jump-flash')).toHaveLength(0);
    expect(previewFlash()).toEqual([]);
  });

  it('无标题文档回退到普通段落：源码与所见即所得都只定位不点亮标题高亮', async () => {
    const md = '第一段。后续内容\n\n第二段。还有内容\n\n第三段。收尾';
    const { editor } = await boot(md);
    $('btn-source').click();
    expect(source().value).toBe(md);
    pressPeek();
    expect(document.querySelector('.peek-title')?.textContent).toBe('段落跳转');
    (document.querySelectorAll<HTMLElement>('.peek-jump')[1]).click();
    expect(source().selectionStart).toBe(10);
    expect(source().value.slice(10, 13)).toBe('第二段');
    expect(document.querySelectorAll('.jump-flash-band')).toHaveLength(0);
    expect(document.querySelectorAll('.jump-flash')).toHaveLength(0);
    // 切回所见即所得后同样不点亮
    $('btn-source').click();
    await tick(10);
    pressPeek();
    (document.querySelectorAll<HTMLElement>('.peek-jump')[1]).click();
    expect(document.querySelectorAll('.jump-flash')).toHaveLength(0);
    expect(editor.state.selection.from).toBeGreaterThan(0);
    void editor;
  });
});

// 每章用不同正文（AAA / BBB / CCC / NEW）核对真实身份，避免同名标题只比对文字时漏判
const SAME_MD = '## Same\n\nAAA\n\n## Same\n\nBBB';
const SAME_HTML = '<h2>Same</h2><p>AAA</p><h2>Same</h2><p>BBB</p>';
type RichEditor = Awaited<ReturnType<typeof boot>>['editor'];
function richFlash(editor: RichEditor): string[] {
  return [...editor.view.dom.querySelectorAll('.jump-flash')].map(el => el.textContent);
}
// 富文本模式下整篇替换正文，模拟用户在所见即所得里把原稿改成另一份内容
function setRichContent(editor: RichEditor, html: string) {
  editor.commands.setContent(html, true);
}

// 源码分屏：旧侧栏项点击后只刷新大纲、不跳转也不点亮；刷新后再点新侧栏项应精准跳转并点亮两侧
async function expectSourceStaleClickRefreshesOnly(
  initial: string, next: string, oldIndex: number, titles: string[],
  targetIndex: number, targetStart: string, targetAfter: string,
) {
  await bootSourceSplitOutline(initial);
  const oldItems = outlineItems();
  editSource(next);
  oldItems[oldIndex].click();
  expect(outlineItems().map(li => li.textContent)).toEqual(titles);
  expect(source().selectionStart).toBe(next.length);
  expect(bandCount()).toBe(0);
  expect(previewFlash()).toEqual([]);
  expect(document.querySelectorAll('.jump-flash')).toHaveLength(0);
  // 刷新完成后再点新侧栏对应项：精准跳到目标章节并点亮左侧源码色带与右侧预览标题
  outlineItems()[targetIndex].click();
  const pos = source().selectionStart;
  expect(source().value.slice(pos, pos + targetStart.length)).toBe(targetStart);
  expect(bandCount()).toBe(1);
  expect(previewFlash()).toEqual(['Same']);
  const lit = preview().querySelector('.jump-flash');
  const following = [lit?.nextElementSibling, lit?.nextElementSibling?.nextElementSibling]
    .map(el => el?.textContent ?? '').join(' ');
  expect(following).toContain(targetAfter);
}

// 富文本：旧侧栏项点击后只刷新大纲、不跳转也不点亮；刷新后再点新侧栏项应精准跳转并高亮
async function expectRichStaleClickRefreshesOnly(
  initial: string, nextHtml: string, oldIndex: number, titles: string[],
  targetIndex: number, targetAfter: string,
) {
  const { host, editor } = await boot(initial);
  openOutline();
  const oldItems = outlineItems();
  setRichContent(editor, nextHtml);
  const caret = editor.state.selection.from;
  oldItems[oldIndex].click();
  expect(outlineItems().map(li => li.textContent)).toEqual(titles);
  expect(editor.state.selection.from).toBe(caret);
  expect(richFlash(editor)).toEqual([]);
  expect(bandCount()).toBe(0);
  // 刷新完成后再点新侧栏对应项：精准跳到目标章节并高亮
  outlineItems()[targetIndex].click();
  expect(richFlash(editor)).toEqual(['Same']);
  const lit = editor.view.dom.querySelector('.jump-flash');
  const following = [lit?.nextElementSibling, lit?.nextElementSibling?.nextElementSibling]
    .map(el => el?.textContent ?? '').join(' ');
  expect(following).toContain(targetAfter);
  expect(editor.state.selection.from).toBe(host.getHeadings()[targetIndex].pos + 1);
}

describe('大纲待刷新时唯一标题仍精准跳到新位置（源码与富文本）', () => {
  it('富文本：文首插入普通段落后点击旧第二项，仍精准跳到 Second 并高亮', async () => {
    const { editor } = await boot(MD);
    openOutline();
    const oldItems = outlineItems();
    expect(oldItems.map(li => li.textContent)).toEqual(['First', 'Second', 'Third']);
    // 文首插入 intro 段落（7 个文档位置），三个标题依次后移
    editor.view.dispatch(editor.state.tr.insert(0, editor.schema.nodes.paragraph.create(null, editor.schema.text('intro'))));
    oldItems[1].click();
    // 原第二个标题 ## Second 在富文本文档里的位置从 7 移到 14，光标落在标题文字首字符 15
    expect(editor.state.selection.from).toBe(15);
    const $sel = editor.state.doc.resolve(editor.state.selection.from);
    expect($sel.parent.type.name).toBe('heading');
    expect($sel.parent.textContent).toBe('Second');
    expect(richFlash(editor)).toEqual(['Second']);
    expect(bandCount()).toBe(0);
    await tick(1200);
    expect(richFlash(editor)).toEqual([]);
  });

  it('未过期时同名标题照常直接跳转并点亮两侧（源码）', async () => {
    await bootSourceSplitOutline(SAME_MD);
    outlineItems()[1].click();
    expect(source().selectionStart).toBe(14);
    expect(source().value.slice(14, 14 + '## Same\n\nBBB'.length)).toBe('## Same\n\nBBB');
    expect(bandCount()).toBe(1);
    expect(previewFlash()).toEqual(['Same']);
    expect(preview().querySelector('.jump-flash')?.nextElementSibling?.textContent).toBe('BBB');
  });

  it('未过期时同名标题照常直接跳转并高亮（富文本）', async () => {
    const { host, editor } = await boot(SAME_MD);
    openOutline();
    outlineItems()[1].click();
    expect(richFlash(editor)).toEqual(['Same']);
    expect(editor.view.dom.querySelector('.jump-flash')?.nextElementSibling?.textContent).toBe('BBB');
    expect(editor.state.selection.from).toBe(host.getHeadings()[1].pos + 1);
  });
});

describe('同名标题增删替换后点击旧侧栏项：源码模式', () => {
  it('文首新插同名标题后点击旧第二项：刷新为 3 项并放弃跳转，新侧栏项再精准跳到 BBB 章', async () => {
    await expectSourceStaleClickRefreshesOnly(SAME_MD, '## Same\n\nNEW\n\n' + SAME_MD, 1, ['Same', 'Same', 'Same'], 2, '## Same\n\nBBB', 'BBB');
  });

  it('文首新插同名标题后点击旧第一项：刷新为 3 项并放弃跳转，新侧栏项再精准跳到 AAA 章', async () => {
    await expectSourceStaleClickRefreshesOnly(SAME_MD, '## Same\n\nNEW\n\n' + SAME_MD, 0, ['Same', 'Same', 'Same'], 1, '## Same\n\nAAA', 'AAA');
  });

  it('删除文首同名标题后点击旧第一项：刷新为 1 项并放弃跳转，不把旧第一项错跳到 BBB', async () => {
    await expectSourceStaleClickRefreshesOnly(SAME_MD, '## Same\n\nBBB', 0, ['Same'], 0, '## Same\n\nBBB', 'BBB');
  });

  it('删除文首同名标题后点击旧第二项：刷新为 1 项并放弃跳转，新侧栏项再精准跳到 BBB 章', async () => {
    await expectSourceStaleClickRefreshesOnly(SAME_MD, '## Same\n\nBBB', 1, ['Same'], 0, '## Same\n\nBBB', 'BBB');
  });

  it('一增一删同名标题数量不变时点击旧第一项：只刷新侧栏，新侧栏项再精准跳到 CCC 章', async () => {
    // 删掉第一章 AAA，并在文末新增同名的第三章 CCC，同名总数仍是 2
    await expectSourceStaleClickRefreshesOnly(SAME_MD, '## Same\n\nBBB\n\n## Same\n\nCCC', 0, ['Same', 'Same'], 1, '## Same\n\nCCC', 'CCC');
  });

  it('一增一删同名标题数量不变时点击旧第二项：只刷新侧栏，新侧栏项再精准跳到 BBB 章', async () => {
    await expectSourceStaleClickRefreshesOnly(SAME_MD, '## Same\n\nBBB\n\n## Same\n\nCCC', 1, ['Same', 'Same'], 0, '## Same\n\nBBB', 'BBB');
  });

  it('文首只插入普通段落时点击旧第二项：同名标题不猜位置，先刷新侧栏，点新侧栏项再精准跳到 BBB 章', async () => {
    await expectSourceStaleClickRefreshesOnly(SAME_MD, 'intro\n\n' + SAME_MD, 1, ['Same', 'Same'], 1, '## Same\n\nBBB', 'BBB');
  });

  it('文首只插入普通段落时点击旧第一项：同名标题不猜位置，先刷新侧栏，点新侧栏项再精准跳到 AAA 章', async () => {
    await expectSourceStaleClickRefreshesOnly(SAME_MD, 'intro\n\n' + SAME_MD, 0, ['Same', 'Same'], 0, '## Same\n\nAAA', 'AAA');
  });

  it('全空同名标题编辑后点击旧项：保守只刷新侧栏，新侧栏项再精准跳到 NEW 章', async () => {
    const empty = '## Same\n\n## Same';
    await expectSourceStaleClickRefreshesOnly(empty, empty + '\n\nNEW', 1, ['Same', 'Same'], 1, '## Same\n\nNEW', 'NEW');
  });
});

describe('同名标题增删替换后点击旧侧栏项：富文本模式', () => {
  it('文首新插同名标题后点击旧第二项：刷新为 3 项并放弃跳转，新侧栏项再精准跳到 BBB 章', async () => {
    await expectRichStaleClickRefreshesOnly(SAME_MD, '<h2>Same</h2><p>NEW</p>' + SAME_HTML, 1, ['Same', 'Same', 'Same'], 2, 'BBB');
  });

  it('文首新插同名标题后点击旧第一项：刷新为 3 项并放弃跳转，新侧栏项再精准跳到 AAA 章', async () => {
    await expectRichStaleClickRefreshesOnly(SAME_MD, '<h2>Same</h2><p>NEW</p>' + SAME_HTML, 0, ['Same', 'Same', 'Same'], 1, 'AAA');
  });

  it('删除文首同名标题后点击旧第一项：刷新为 1 项并放弃跳转，不把旧第一项错跳到 BBB', async () => {
    await expectRichStaleClickRefreshesOnly(SAME_MD, '<h2>Same</h2><p>BBB</p>', 0, ['Same'], 0, 'BBB');
  });

  it('删除文首同名标题后点击旧第二项：刷新为 1 项并放弃跳转，新侧栏项再精准跳到 BBB 章', async () => {
    await expectRichStaleClickRefreshesOnly(SAME_MD, '<h2>Same</h2><p>BBB</p>', 1, ['Same'], 0, 'BBB');
  });

  it('一增一删同名标题数量不变时点击旧第一项：只刷新侧栏，新侧栏项再精准跳到 CCC 章', async () => {
    await expectRichStaleClickRefreshesOnly(SAME_MD, '<h2>Same</h2><p>BBB</p><h2>Same</h2><p>CCC</p>', 0, ['Same', 'Same'], 1, 'CCC');
  });

  it('一增一删同名标题数量不变时点击旧第二项：只刷新侧栏，新侧栏项再精准跳到 BBB 章', async () => {
    await expectRichStaleClickRefreshesOnly(SAME_MD, '<h2>Same</h2><p>BBB</p><h2>Same</h2><p>CCC</p>', 1, ['Same', 'Same'], 0, 'BBB');
  });

  it('文首只插入普通段落时点击旧第二项：同名标题不猜位置，先刷新侧栏，点新侧栏项再精准跳到 BBB 章', async () => {
    await expectRichStaleClickRefreshesOnly(SAME_MD, '<p>intro</p>' + SAME_HTML, 1, ['Same', 'Same'], 1, 'BBB');
  });

  it('文首只插入普通段落时点击旧第一项：同名标题不猜位置，先刷新侧栏，点新侧栏项再精准跳到 AAA 章', async () => {
    await expectRichStaleClickRefreshesOnly(SAME_MD, '<p>intro</p>' + SAME_HTML, 0, ['Same', 'Same'], 0, 'AAA');
  });

  it('全空同名标题编辑后点击旧项：保守只刷新侧栏，新侧栏项再精准跳到 NEW 章', async () => {
    await expectRichStaleClickRefreshesOnly('## Same\n\n## Same', '<h2>Same</h2><h2>Same</h2><p>NEW</p>', 1, ['Same', 'Same'], 1, 'NEW');
  });
});

// 三个会让旧版“看标题后前 32 个字符”办法认错章节的排版：Setext 标题、两章开头正文相同、代码围栏首行含 ## Wrong
const SETEXT_MD = 'Same\n----\n\nAAA\n\nSame\n----\n\nBBB';
const SETEXT_NEXT = 'Same\n----\n\nBBB\n\nSame\n----\n\nCCC';
const NOTES_HEAD = '共同开头超过三十二个字符的第二段正文内容用来验证两章开头完全一致的情况';
const notesChapter = (tail: string) => `## Same\n\nNotes\n\n${NOTES_HEAD}${tail}`;
const NOTES_MD = `${notesChapter('AAA')}\n\n${notesChapter('BBB')}`;
const NOTES_NEXT = `${notesChapter('BBB')}\n\n${notesChapter('CCC')}`;
const notesHtml = (tail: string) => `<h2>Same</h2><p>Notes</p><p>${NOTES_HEAD}${tail}</p>`;
const NOTES_NEXT_HTML = notesHtml('BBB') + notesHtml('CCC');
const fenceChapter = (tail: string) => '## Same\n\n```md\n## Wrong\n' + tail + '\n```';
const FENCE_MD = `${fenceChapter('alpha')}\n\n${fenceChapter('beta')}`;
const FENCE_NEXT = `${fenceChapter('beta')}\n\n${fenceChapter('gamma')}`;
const fenceHtml = (tail: string) => `<h2>Same</h2><pre><code>## Wrong\n${tail}</code></pre>`;
const FENCE_NEXT_HTML = fenceHtml('beta') + fenceHtml('gamma');

describe('Setext 标题、相同开头正文和含 ## Wrong 的代码围栏：等量替换同名标题后同样只刷新不乱跳', () => {
  it('源码：Setext 同名标题删一增一后点旧第一项，只刷新不跳，新侧栏项再精准跳到 CCC 章', async () => {
    await expectSourceStaleClickRefreshesOnly(SETEXT_MD, SETEXT_NEXT, 0, ['Same', 'Same'], 1, 'Same\n----\n\nCCC', 'CCC');
  });

  it('源码：Setext 同名标题删一增一后点旧第二项，只刷新不跳，新侧栏项再精准跳到 BBB 章', async () => {
    await expectSourceStaleClickRefreshesOnly(SETEXT_MD, SETEXT_NEXT, 1, ['Same', 'Same'], 0, 'Same\n----\n\nBBB', 'BBB');
  });

  it('富文本：Setext 同名标题删一增一后点旧第一项，只刷新不跳，新侧栏项再精准跳到 CCC 章', async () => {
    await expectRichStaleClickRefreshesOnly(SETEXT_MD, '<h2>Same</h2><p>BBB</p><h2>Same</h2><p>CCC</p>', 0, ['Same', 'Same'], 1, 'CCC');
  });

  it('富文本：Setext 同名标题删一增一后点旧第二项，只刷新不跳，新侧栏项再精准跳到 BBB 章', async () => {
    await expectRichStaleClickRefreshesOnly(SETEXT_MD, '<h2>Same</h2><p>BBB</p><h2>Same</h2><p>CCC</p>', 1, ['Same', 'Same'], 0, 'BBB');
  });

  it('源码：两章都以相同的 Notes 段落开头，删一增一后点旧第一项只刷新不跳，新侧栏项再精准跳到 CCC 章', async () => {
    await expectSourceStaleClickRefreshesOnly(NOTES_MD, NOTES_NEXT, 0, ['Same', 'Same'], 1, notesChapter('CCC'), 'CCC');
  });

  it('源码：两章都以相同的 Notes 段落开头，删一增一后点旧第二项只刷新不跳，新侧栏项再精准跳到 BBB 章', async () => {
    await expectSourceStaleClickRefreshesOnly(NOTES_MD, NOTES_NEXT, 1, ['Same', 'Same'], 0, notesChapter('BBB'), 'BBB');
  });

  it('富文本：两章都以相同的 Notes 段落开头，删一增一后点旧第一项只刷新不跳，新侧栏项再精准跳到 CCC 章', async () => {
    await expectRichStaleClickRefreshesOnly(NOTES_MD, NOTES_NEXT_HTML, 0, ['Same', 'Same'], 1, 'CCC');
  });

  it('富文本：两章都以相同的 Notes 段落开头，删一增一后点旧第二项只刷新不跳，新侧栏项再精准跳到 BBB 章', async () => {
    await expectRichStaleClickRefreshesOnly(NOTES_MD, NOTES_NEXT_HTML, 1, ['Same', 'Same'], 0, 'BBB');
  });

  it('源码：同名标题紧随含 ## Wrong 的代码围栏，删一增一后点旧第一项只刷新不跳，新侧栏项再精准跳到 gamma 章', async () => {
    await expectSourceStaleClickRefreshesOnly(FENCE_MD, FENCE_NEXT, 0, ['Same', 'Same'], 1, '## Same\n\n```md\n## Wrong\ngamma', 'gamma');
  });

  it('源码：同名标题紧随含 ## Wrong 的代码围栏，删一增一后点旧第二项只刷新不跳，新侧栏项再精准跳到 beta 章', async () => {
    await expectSourceStaleClickRefreshesOnly(FENCE_MD, FENCE_NEXT, 1, ['Same', 'Same'], 0, '## Same\n\n```md\n## Wrong\nbeta', 'beta');
  });

  it('富文本：同名标题紧随含 ## Wrong 的代码围栏，删一增一后点旧第一项只刷新不跳，新侧栏项再精准跳到 gamma 章', async () => {
    await expectRichStaleClickRefreshesOnly(FENCE_MD, FENCE_NEXT_HTML, 0, ['Same', 'Same'], 1, 'gamma');
  });

  it('富文本：同名标题紧随含 ## Wrong 的代码围栏，删一增一后点旧第二项只刷新不跳，新侧栏项再精准跳到 beta 章', async () => {
    await expectRichStaleClickRefreshesOnly(FENCE_MD, FENCE_NEXT_HTML, 1, ['Same', 'Same'], 0, 'beta');
  });
});

describe('分屏模式细节与大纲性能', () => {
  it('左富文本右源码分屏无待刷新编辑时打开快捷大纲不重复同步右栏，有待处理编辑时仍先同步', async () => {
    const { editor } = await boot(MD);
    $('btn-split').click();
    expect(splitSource().value).toBe(MD);
    const toggles: string[] = [];
    const origToggle = DOMTokenList.prototype.toggle;
    const toggleSpy = vi.spyOn(DOMTokenList.prototype, 'toggle').mockImplementation(function (this: DOMTokenList, token: string, force?: boolean) {
      toggles.push(token);
      return origToggle.call(this, token, force);
    });
    pressPeek();
    expect(document.querySelector('.peek-title')?.textContent).toBe('大纲目录');
    // 旧逻辑会再次执行整篇同步，对右栏源码框与隐藏预览框各切换一次 hidden
    expect(toggles.filter(token => token === 'hidden')).toEqual([]);
    toggleSpy.mockRestore();
    // 关闭面板后在富文本里编辑，趁防抖未同步前打开快捷大纲：右栏仍应拿到最新正文
    pressPeek();
    expect(document.querySelector<HTMLElement>('.peek-menu')?.hidden).toBe(true);
    editor.view.dispatch(editor.state.tr.insertText('新', 1));
    pressPeek();
    expect(document.querySelector<HTMLElement>('.peek-menu')?.hidden).toBe(false);
    expect(splitSource().value).not.toBe(MD);
    expect(splitSource().value).toContain('新First');
  });

  it('源码模式大量同名标题渲染大纲保持线性，不逐项切片过滤', async () => {
    const make = (count: number) => '## Same\n\n'.repeat(count);
    await boot(make(600));
    $('btn-source').click();
    const counts = { slice: 0, filter: 0 };
    const origSlice = Array.prototype.slice, origFilter = Array.prototype.filter;
    const sliceSpy = vi.spyOn(Array.prototype, 'slice').mockImplementation(function (this: unknown[], start?: number, end?: number) {
      counts.slice++;
      return origSlice.call(this, start, end);
    });
    const filterSpy = vi.spyOn(Array.prototype, 'filter').mockImplementation(function (
      this: unknown[], predicate: (value: unknown, index: number, array: unknown[]) => unknown, thisArg?: unknown,
    ) {
      counts.filter++;
      return origFilter.call(this, predicate, thisArg);
    });
    const renderOutlineWith = (count: number) => {
      counts.slice = 0;
      counts.filter = 0;
      // 临时换回真实计时器，测出真实渲染耗时
      vi.useRealTimers();
      const started = performance.now();
      openOutline();
      const elapsed = performance.now() - started;
      vi.useFakeTimers();
      expect(document.querySelectorAll('#outline-list li')).toHaveLength(count);
      return { slice: counts.slice, filter: counts.filter, elapsed };
    };
    const small = renderOutlineWith(600);
    source().focus();
    // 同一实例里把源码扩到 3000 个同名标题，再重新渲染大纲
    source().value = make(3000);
    source().setSelectionRange(0, 0);
    source().dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: '' }));
    const large = renderOutlineWith(3000);
    sliceSpy.mockRestore();
    filterSpy.mockRestore();
    // 旧实现每项执行一次 heads.slice(...).filter(...)，3000 项会比 600 项多出约 2400 次调用
    expect(large.slice - small.slice).toBeLessThan(50);
    expect(large.filter - small.filter).toBeLessThan(50);
    // 宽松上限，只防明显的平方级退化，不作为精确耗时基准
    expect(large.elapsed).toBeLessThan(2000);
  });

  it('富文本模式大量同名标题渲染大纲保持线性，不对每个标题查找文档节点', async () => {
    const makeHtml = (count: number) => '<h2>Same</h2>'.repeat(count);
    const { editor } = await boot('## Same\n\n'.repeat(600));
    const doc = editor.state.doc;
    const counts = { nodeAt: 0, resolve: 0 };
    const origNodeAt = doc.nodeAt, origResolve = doc.resolve;
    const nodeAtSpy = vi.spyOn(Object.getPrototypeOf(doc), 'nodeAt').mockImplementation(function (this: typeof doc, pos: number) {
      counts.nodeAt++;
      return origNodeAt.call(this, pos);
    });
    const resolveSpy = vi.spyOn(Object.getPrototypeOf(doc), 'resolve').mockImplementation(function (this: typeof doc, pos: number, ...rest: [number?]) {
      counts.resolve++;
      return origResolve.call(this, pos, ...rest);
    });
    // 先确认计数确实能拦到节点查找，避免 spy 失效导致性能断言假通过
    doc.nodeAt(0);
    doc.resolve(0);
    expect(counts).toEqual({ nodeAt: 1, resolve: 1 });
    const renderOutlineWith = (count: number) => {
      counts.nodeAt = 0;
      counts.resolve = 0;
      // 临时换回真实计时器，测出真实渲染耗时
      vi.useRealTimers();
      const started = performance.now();
      openOutline();
      const elapsed = performance.now() - started;
      vi.useFakeTimers();
      expect(document.querySelectorAll('#outline-list li')).toHaveLength(count);
      return { nodeAt: counts.nodeAt, resolve: counts.resolve, elapsed };
    };
    const small = renderOutlineWith(600);
    // 同一实例里在富文本编辑器中把正文换成 3000 个同名标题（会触发待刷新状态），再重新渲染大纲
    setRichContent(editor, makeHtml(3000));
    const large = renderOutlineWith(3000);
    nodeAtSpy.mockRestore();
    resolveSpy.mockRestore();
    // 旧实现每个标题调用一次 doc.nodeAt / doc.resolve，3000 项会比 600 项多出约 2400 次节点查找
    expect(small.nodeAt).toBeLessThan(20);
    expect(small.resolve).toBeLessThan(20);
    expect(large.nodeAt - small.nodeAt).toBeLessThan(20);
    expect(large.resolve - small.resolve).toBeLessThan(20);
    // 宽松上限，只防明显的平方级退化，不作为精确耗时基准
    expect(large.elapsed).toBeLessThan(2000);
  });
});

describe('左富文本右源码分屏：右栏组字结束后大纲与快照依据失效', () => {
  const THREE_SAME_MD = '## Same\n\nAAA\n\n## Same\n\nBBB\n\n## Same\n\nCCC';
  const COMPOSED_MD = '## Same\n\nzhongwenabcAAA\n\n## Same\n\nBBB\n\n## Same\n\nCCC';
  const COMPOSED_HTML = '<h2>Same</h2><p>zhongwenabcAAA</p><h2>Same</h2><p>BBB</p><h2>Same</h2><p>CCC</p>';

  it.each([50, 500])('右栏组字超过 220ms 后，结束组字再等 %ims 点击第三个同名标题仍精准跳到 CCC 章', async (wait) => {
    const { editor } = await boot(THREE_SAME_MD);
    $('btn-split').click();
    expect(splitSource().value).toBe(THREE_SAME_MD);
    openOutline();
    expect(outlineItems().map(li => li.textContent)).toEqual(['Same', 'Same', 'Same']);
    const right = splitSource();
    right.focus();
    right.setSelectionRange(9, 9);
    right.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
    right.value = COMPOSED_MD;
    right.setSelectionRange(20, 20);
    right.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertCompositionText', data: 'zhongwenabc', isComposing: true }));
    // 组字超过 220ms：防抖大纲会在左栏旧富文本上先刷新一次，但右栏输入已经递增了编辑版本号
    await tick(300);
    expect(editor.state.doc.textContent).toBe('SameAAASameBBBSameCCC');
    // 结束组字后左栏富文本立即重载成新文档，大纲同步刷新到新位置
    right.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
    await tick(0);
    expect(editor.state.doc.textContent).toBe('SamezhongwenabcAAASameBBBSameCCC');
    await tick(wait);
    outlineItems()[2].click();
    // 第三个标题在新文档里位于位置 33，光标落在文字首字符 34，绝不按旧位置跳到 BBB 章
    expect(editor.state.selection.from).toBe(34);
    expect(richFlash(editor)).toEqual(['Same']);
    expect(editor.view.dom.querySelector('.jump-flash')?.nextElementSibling?.textContent).toBe('CCC');
  });

  it('富文本文档对象被替换但编辑版本号未变时快照同样失效，点击旧同名项不会跳到 BBB 章', async () => {
    const { editor } = await boot(THREE_SAME_MD);
    openOutline();
    const oldItems = outlineItems();
    expect(oldItems.map(li => li.textContent)).toEqual(['Same', 'Same', 'Same']);
    // 不触发编辑通知（编辑版本号保持不变），只把富文本文档整体换成标题位置后移的新文档
    editor.commands.setContent(COMPOSED_HTML, false);
    const caret = editor.state.selection.from;
    oldItems[2].click();
    // 快照依据的文档引用已变：旧侧栏项只刷新列表，不按旧位置 22 跳到新文档的第二章 BBB
    expect(editor.state.selection.from).toBe(caret);
    expect(richFlash(editor)).toEqual([]);
    expect(editor.view.dom.querySelector('.jump-flash')).toBeNull();
    expect(outlineItems().map(li => li.textContent)).toEqual(['Same', 'Same', 'Same']);
    outlineItems()[2].click();
    expect(editor.state.selection.from).toBe(34);
    expect(richFlash(editor)).toEqual(['Same']);
    expect(editor.view.dom.querySelector('.jump-flash')?.nextElementSibling?.textContent).toBe('CCC');
  });
});

describe('右侧大纲停靠：唯一列表、滚动保持、隐藏后重绘与高亮清理', () => {
  const parentId = () => $('outline-list').parentElement?.id ?? '';
  const flush = async () => { await Promise.resolve(); await Promise.resolve(); };
  const clickTabByTitle = (title: string) => {
    const tab = [...document.querySelectorAll<HTMLElement>('.tab-item')]
      .find(item => item.querySelector('.tab-title')?.textContent === title);
    expect(tab, title).toBeTruthy();
    tab!.click();
  };
  /**
   * 模拟真实浏览器布局行为：列表隐藏（祖先 .hidden）、沉浸隐藏或脱离文档时，
   * scrollTop 读出来是 0，并且重新显示后原位置已丢失。
   */
  const simulateHiddenScrollReset = (ul: HTMLElement) => {
    let stored = 0;
    const hidden = () => !ul.isConnected || !!ul.closest('.hidden') || document.body.classList.contains('immersive-mode');
    Object.defineProperty(ul, 'scrollTop', {
      configurable: true,
      get() { if (hidden()) { stored = 0; return 0; } return stored; },
      set(value: number) { stored = Number(value) || 0; },
    });
  };

  it('左右宿主之间移动保持同一 ul 与现有 li、只保留一份列表，并保留滚动位置', async () => {
    await boot(MD, { sidebarPane: 'outline', sidebarWidth: 248 }, { workspaceWidth: 1366 });
    expect(parentId()).toBe('pane-outline');
    const ul = $('outline-list');
    ul.scrollTop = 120;
    const items = outlineItems();
    $('btn-outline-right').click();
    await flush();
    expect(parentId()).toBe('outline-dock');
    expect(document.querySelectorAll('#outline-list')).toHaveLength(1);
    expect($('outline-list')).toBe(ul);
    expect(outlineItems()).toEqual(items);
    expect(ul.scrollTop).toBe(120);

    $('btn-outline-left').click();
    await flush();
    expect(parentId()).toBe('pane-outline');
    expect($('outline-list')).toBe(ul);
    expect(outlineItems()).toEqual(items);
    expect(ul.scrollTop).toBe(120);

    $('btn-outline-right').click();
    await flush();
    expect(parentId()).toBe('outline-dock');
    expect(document.querySelectorAll('#outline-list')).toHaveLength(1);
    expect(outlineItems()).toEqual(items);
  });

  it('隐藏时改稿，重新显示当场重绘新标题并恢复滚动位置，新项照常跳转', async () => {
    const { editor } = await boot(MD, { sidebarPane: 'outline', sidebarWidth: 248 });
    const ul = $('outline-list');
    ul.scrollTop = 88;
    $('btn-sidebar').click();
    expect($('sidebar').classList.contains('hidden')).toBe(true);
    editor.view.dispatch(editor.state.tr.insert(0, editor.schema.nodes.heading.create({ level: 2 }, editor.schema.text('Inserted'))));
    await tick(260);
    // 隐藏期间防抖已过但仍不重绘旧稿
    expect(outlineItems().map(li => li.textContent)).toEqual(['First', 'Second', 'Third']);
    $('btn-sidebar').click();
    expect($('sidebar').classList.contains('hidden')).toBe(false);
    expect(outlineItems().map(li => li.textContent)).toEqual(['Inserted', 'First', 'Second', 'Third']);
    expect(ul.scrollTop).toBe(88);
    expect($('outline-list')).toBe(ul);
    outlineItems().find(li => li.textContent === 'Second')!.click();
    expect(richFlash(editor)).toEqual(['Second']);
  });

  it('沉浸隐藏右栏时不回读 0，退出 F11 当帧重绘并恢复滚动位置，进入时清掉旧高亮', async () => {
    const { editor } = await boot(MD, { outlineDock: 'right', sidebarPane: 'files', sidebarWidth: 248 }, { workspaceWidth: 1366 });
    expect(parentId()).toBe('outline-dock');
    const ul = $('outline-list');
    outlineItems()[1].click();
    expect(richFlash(editor)).toEqual(['Second']);
    ul.scrollTop = 64;
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'F11' }));
    expect(document.body.classList.contains('immersive-mode')).toBe(true);
    expect($('outline-dock').classList.contains('hidden')).toBe(true);
    expect(richFlash(editor)).toEqual([]);
    // 沉浸中编辑（大纲隐藏期间）
    editor.view.dispatch(editor.state.tr.insert(0, editor.schema.nodes.heading.create({ level: 2 }, editor.schema.text('Imm'))));
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'F11' }));
    expect(document.body.classList.contains('immersive-mode')).toBe(false);
    expect($('outline-dock').classList.contains('hidden')).toBe(false);
    expect(outlineItems().map(li => li.textContent)).toEqual(['Imm', 'First', 'Second', 'Third']);
    expect(ul.scrollTop).toBe(64);
    outlineItems().find(li => li.textContent === 'Third')!.click();
    expect(richFlash(editor)).toEqual(['Third']);
  });

  it('隐藏时 scrollTop 真的归 0：右栏进出 F11 仍恢复 555，沉浸中新增标题退出后出现且位置保持', async () => {
    const { editor } = await boot(MD, { outlineDock: 'right', sidebarPane: 'files', sidebarWidth: 248 }, { workspaceWidth: 1366 });
    expect(parentId()).toBe('outline-dock');
    const ul = $('outline-list');
    simulateHiddenScrollReset(ul);
    ul.scrollTop = 555;
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'F11' }));
    expect(document.body.classList.contains('immersive-mode')).toBe(true);
    expect($('outline-dock').classList.contains('hidden')).toBe(true);
    expect(ul.scrollTop).toBe(0); // 真实浏览器隐藏节点读 0
    editor.view.dispatch(editor.state.tr.insert(0, editor.schema.nodes.heading.create({ level: 2 }, editor.schema.text('新增'))));
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'F11' }));
    expect(document.body.classList.contains('immersive-mode')).toBe(false);
    expect($('outline-dock').classList.contains('hidden')).toBe(false);
    expect(outlineItems().map(li => li.textContent)).toEqual(['新增', 'First', 'Second', 'Third']);
    expect(ul.scrollTop).toBe(555);
    // 再进出一次仍保持
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'F11' }));
    expect(ul.scrollTop).toBe(0);
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'F11' }));
    expect(ul.scrollTop).toBe(555);
    outlineItems().find(li => li.textContent === 'Third')!.click();
    expect(richFlash(editor)).toEqual(['Third']);
  });

  it('隐藏时 scrollTop 真的归 0：左栏大纲收起再展开仍恢复 555', async () => {
    await boot(MD, { sidebarPane: 'outline', sidebarWidth: 248 });
    expect(parentId()).toBe('pane-outline');
    const ul = $('outline-list');
    simulateHiddenScrollReset(ul);
    ul.scrollTop = 555;
    $('btn-sidebar').click();
    expect($('sidebar').classList.contains('hidden')).toBe(true);
    expect(ul.scrollTop).toBe(0);
    $('btn-sidebar').click();
    expect($('sidebar').classList.contains('hidden')).toBe(false);
    expect(parentId()).toBe('pane-outline');
    expect(outlineItems().map(li => li.textContent)).toEqual(['First', 'Second', 'Third']);
    expect(ul.scrollTop).toBe(555);
  });

  it('隐藏时 scrollTop 真的归 0：1100 宽收起左栏触发自动右停靠仍保持 555，展开左栏自动回左也不丢', async () => {
    const { setLayout } = await boot(
      MD,
      { outlineDock: 'right', sidebarPane: 'outline', sidebarWidth: 248 },
      { workspaceWidth: 1366 },
    );
    expect(parentId()).toBe('outline-dock');
    const ul = $('outline-list');
    simulateHiddenScrollReset(ul);
    await setLayout({ workspaceWidth: 1100 });
    expect(parentId()).toBe('pane-outline');
    expect($('pane-outline').classList.contains('hidden')).toBe(false);
    ul.scrollTop = 555;
    $('btn-sidebar').click();
    expect($('sidebar').classList.contains('hidden')).toBe(true);
    expect(parentId()).toBe('outline-dock');
    expect($('outline-dock').classList.contains('hidden')).toBe(false);
    expect(ul.scrollTop).toBe(555);
    $('btn-sidebar').click();
    expect($('sidebar').classList.contains('hidden')).toBe(false);
    expect(parentId()).toBe('pane-outline');
    expect(ul.scrollTop).toBe(555);
  });

  it('隐藏时 scrollTop 真的归 0：同一篇文稿富文本与源码切换保留 555，切换标签页才清零', async () => {
    await boot(MD, { outlineDock: 'right', sidebarPane: 'files', sidebarWidth: 248 }, { workspaceWidth: 1366 });
    expect(parentId()).toBe('outline-dock');
    const ul = $('outline-list');
    simulateHiddenScrollReset(ul);
    ul.scrollTop = 555;
    $('btn-source').click();
    expect($('source-editor').classList.contains('hidden')).toBe(false);
    expect(parentId()).toBe('outline-dock');
    expect(outlineItems().map(li => li.textContent)).toEqual(['First', 'Second', 'Third']);
    expect(ul.scrollTop).toBe(555);
    $('btn-source').click();
    expect($('wysiwyg-scroll').classList.contains('hidden')).toBe(false);
    expect(outlineItems().map(li => li.textContent)).toEqual(['First', 'Second', 'Third']);
    expect(ul.scrollTop).toBe(555);
    // 切换标签页才丢弃旧位置：新稿与切回原稿都从 0 开始
    $('btn-new-tab').click();
    expect(outlineItems().map(li => li.textContent)).toEqual(['当前文档暂无标题']);
    expect(ul.scrollTop).toBe(0);
    clickTabByTitle('a.md');
    await tick(30);
    expect(outlineItems().map(li => li.textContent)).toEqual(['First', 'Second', 'Third']);
    expect(ul.scrollTop).toBe(0);
  });

  it('源码分屏出现色带后要求停靠、收回与关闭分屏都会清除旧色带和预览色块，再次跳转照常点亮', async () => {
    await boot(MD, { sidebarPane: 'outline', sidebarWidth: 248 }, { workspaceWidth: 1366 });
    $('btn-source').click();
    $('btn-split').click();
    revealSourceBand();
    outlineItems()[1].click();
    expect(bandCount()).toBe(1);
    expect(previewFlash()).toEqual(['Second']);

    // 分屏中要求停靠右侧：塞不下暂留左侧，但旧色带与预览色块同步清掉
    $('btn-outline-right').click();
    await flush();
    expect(bandCount()).toBe(0);
    expect(previewFlash()).toEqual([]);
    expect(document.querySelectorAll('.jump-flash')).toHaveLength(0);
    outlineItems()[1].click();
    expect(bandCount()).toBe(1);
    expect(previewFlash()).toEqual(['Second']);

    // 关闭分屏后自动出现右栏；重置分屏与移动宿主都清理旧高亮，列表仍是同一份
    $('btn-split').click();
    await flush();
    expect($('split-pane').classList.contains('hidden')).toBe(true);
    expect(parentId()).toBe('outline-dock');
    expect(document.querySelectorAll('#outline-list')).toHaveLength(1);
    expect(bandCount()).toBe(0);
    expect(previewFlash()).toEqual([]);
    expect(document.querySelectorAll('.jump-flash')).toHaveLength(0);
    outlineItems()[1].click();
    expect(bandCount()).toBe(1);

    // 收回左侧时清掉源码色带，再次点击照常点亮
    $('btn-outline-left').click();
    await flush();
    expect(parentId()).toBe('pane-outline');
    expect(bandCount()).toBe(0);
    outlineItems()[1].click();
    expect(bandCount()).toBe(1);
  });

  it('富文本标题高亮在拖宽左栏、开分屏、缩窗、收回与停靠时清掉，再次跳转照常点亮', async () => {
    const { editor, app } = await boot(MD, { outlineDock: 'right', sidebarPane: 'outline', sidebarWidth: 248 }, { workspaceWidth: 1366 });
    expect(parentId()).toBe('outline-dock');
    outlineItems()[1].click();
    expect(richFlash(editor)).toEqual(['Second']);

    // 拖宽左栏越过临界：回到左侧显示大纲，旧标题装饰被清掉
    app.applySidebarWidth(399, false);
    await flush();
    expect(richFlash(editor)).toEqual([]);
    expect(parentId()).toBe('pane-outline');
    expect($('pane-outline').classList.contains('hidden')).toBe(false);
    app.applySidebarWidth(248, false);
    await flush();
    expect(parentId()).toBe('outline-dock');
    outlineItems()[1].click();
    expect(richFlash(editor)).toEqual(['Second']);

    // 开分屏：右栏避让回左并清掉装饰
    $('btn-split').click();
    expect(richFlash(editor)).toEqual([]);
    expect(parentId()).toBe('pane-outline');
    outlineItems()[1].click();
    expect(richFlash(editor)).toEqual(['Second']);
    $('btn-split').click();
    await flush();
    expect(richFlash(editor)).toEqual([]);
    expect(parentId()).toBe('outline-dock');
    outlineItems()[1].click();
    expect(richFlash(editor)).toEqual(['Second']);
    // 收回左侧时也清掉装饰，左侧列表项再次跳转照常点亮
    $('btn-outline-left').click();
    await flush();
    expect(richFlash(editor)).toEqual([]);
    expect(parentId()).toBe('pane-outline');
    outlineItems()[1].click();
    expect(richFlash(editor)).toEqual(['Second']);
  });

  it('右停靠时缩窗 1215 与 1220 往返清掉旧高亮，新列表项照常点亮；收回左侧也清理', async () => {
    const { editor, setLayout } = await boot(MD, { outlineDock: 'right', sidebarPane: 'outline', sidebarWidth: 248 }, { workspaceWidth: 1366 });
    outlineItems()[1].click();
    expect(richFlash(editor)).toEqual(['Second']);
    await setLayout({ workspaceWidth: 1215 });
    expect(richFlash(editor)).toEqual([]);
    expect($('outline-dock').classList.contains('hidden')).toBe(true);
    expect(parentId()).toBe('pane-outline');
    outlineItems()[1].click();
    expect(richFlash(editor)).toEqual(['Second']);
    await setLayout({ workspaceWidth: 1220 });
    expect(richFlash(editor)).toEqual([]);
    expect($('outline-dock').classList.contains('hidden')).toBe(false);
    expect(parentId()).toBe('outline-dock');
    outlineItems()[1].click();
    expect(richFlash(editor)).toEqual(['Second']);
    $('btn-outline-left').click();
    await Promise.resolve();
    await Promise.resolve();
    expect(richFlash(editor)).toEqual([]);
    expect(parentId()).toBe('pane-outline');
    outlineItems()[1].click();
    expect(richFlash(editor)).toEqual(['Second']);
  });

  it('右停靠时切到 2MB 大文件显示暂停大纲并丢弃旧滚动位置，切回普通稿重新渲染', async () => {
    await boot(MD, { outlineDock: 'right', sidebarPane: 'files', sidebarWidth: 248 }, { workspaceWidth: 1366 });
    expect(outlineItems().map(li => li.textContent)).toEqual(['First', 'Second', 'Third']);
    const ul = $('outline-list');
    $('btn-new-tab').click();
    expect(outlineItems().map(li => li.textContent)).toEqual(['当前文档暂无标题']);
    expect(parentId()).toBe('outline-dock');
    clickTabByTitle('a.md');
    await tick(30);
    expect(outlineItems().map(li => li.textContent)).toEqual(['First', 'Second', 'Third']);
    ul.scrollTop = 50;
    $('btn-source').click();
    source().focus();
    source().value = '# Big\n\n' + 'x'.repeat(2_000_000);
    source().dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: '' }));
    expect(outlineItems().map(li => li.textContent)).toEqual(['大文件已暂停大纲']);
    expect(ul.scrollTop).toBe(0);
    expect(parentId()).toBe('outline-dock');
    clickTabByTitle('未命名.md');
    await tick(30);
    expect(outlineItems().map(li => li.textContent)).toEqual(['当前文档暂无标题']);
    expect(parentId()).toBe('outline-dock');
    clickTabByTitle('a.md');
    await tick(30);
    expect(outlineItems().map(li => li.textContent)).toEqual(['大文件已暂停大纲']);
    expect(ul.scrollTop).toBe(0);
  });

  it('右停靠时富文本与源码切换仍按原快照语义处理过期同名项，点击新项照常跳转点亮', async () => {
    const { editor } = await boot(SAME_MD, { outlineDock: 'right', sidebarPane: 'files', sidebarWidth: 248 }, { workspaceWidth: 1366 });
    expect(outlineItems().map(li => li.textContent)).toEqual(['Same', 'Same']);
    const oldItems = outlineItems();
    setRichContent(editor, '<h2>Same</h2><p>AAA</p><h2>Same</h2><p>BBB</p><h2>Same</h2><p>CCC</p>');
    const caret = editor.state.selection.from;
    oldItems[0].click();
    expect(outlineItems().map(li => li.textContent)).toEqual(['Same', 'Same', 'Same']);
    expect(editor.state.selection.from).toBe(caret);
    expect(richFlash(editor)).toEqual([]);
    outlineItems()[2].click();
    expect(richFlash(editor)).toEqual(['Same']);
    expect(editor.view.dom.querySelector('.jump-flash')?.nextElementSibling?.textContent).toBe('CCC');
    // 切到源码：列表按当前 Markdown 新快照，点击第二项高亮对应源码行
    revealSourceBand();
    $('btn-source').click();
    expect(outlineItems().map(li => li.textContent)).toEqual(['Same', 'Same', 'Same']);
    outlineItems()[1].click();
    expect(bandCount()).toBe(1);
    expect(source().value.slice(source().selectionStart, source().selectionStart + '## Same\n\nBBB'.length)).toBe('## Same\n\nBBB');
  });
});
