import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createBlueEditor } from '../createEditor';
import { bridge } from '../../services/bridge';

const hosts: ReturnType<typeof createBlueEditor>[] = [];
afterEach(() => {
  hosts.splice(0).forEach(host => host.destroy());
  vi.restoreAllMocks();
});

function setup(markdown: string) {
  let tab = 'A';
  const div = () => document.createElement('div');
  const onChange = vi.fn();
  const onOpenLink = vi.fn();
  const host = createBlueEditor({
    element: div(), scrollContainer: div(), slashMenuEl: div(), tableBarEl: div(), bubbleBarEl: div(),
    getDocPath: () => '/docs/a.md', getTabId: () => tab,
    isTypewriter: () => false, isFocusMode: () => false,
    onChange, onSelectionChange: vi.fn(), onOpenCard: vi.fn(), onOpenLink, onToast: vi.fn(),
  });
  hosts.push(host);
  host.setMarkdown(markdown);
  const { view } = host.editor;
  function editHtml(raw: string, index = 0) {
    const block = view.dom.querySelectorAll('.raw-html-block')[index];
    block.querySelector<HTMLButtonElement>('.raw-html-edit-btn')!.click();
    const textarea = block.querySelector('textarea')!;
    textarea.value = raw;
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
    return { textarea, save: block.querySelector<HTMLButtonElement>('.raw-html-save')! };
  }
  return { host, view, onChange, onOpenLink, editHtml, switchTab: () => { tab = 'B'; } };
}

describe('C01 原始 HTML 编辑会话', () => {
  it('切页销毁表单，旧按钮无法提交到新文档，连原文相同的节点也不复用草稿', () => {
    const { host, view, editHtml, onChange, switchTab } = setup('<div>A</div>');
    const old = editHtml('<div>A 未提交</div>');
    expect(host.hasPendingRawHtmlEdit()).toBe(true);
    expect(onChange).toHaveBeenCalled();
    switchTab();
    host.setMarkdown('<div>B</div>');
    expect(view.dom.querySelector('textarea')).toBeNull();
    expect(old.textarea.value).toBe('');
    expect(host.hasPendingRawHtmlEdit()).toBe(false);
    const next = editHtml('<div>B 未提交</div>');
    old.save.click();
    expect(host.getMarkdown()).toBe('<div>B</div>\n');
    expect(host.hasPendingRawHtmlEdit()).toBe(true);
    host.setMarkdown('<div>B</div>');
    next.save.click();
    expect(host.getMarkdown()).toBe('<div>B</div>\n');
    expect(host.hasPendingRawHtmlEdit()).toBe(false);
  });

  it('只提交本标签内的编辑，取消和改回原文都不算未保存', () => {
    const { host, editHtml, switchTab } = setup('<div>A</div>\n\n<div>B</div>');
    editHtml('<div>甲</div>');
    editHtml('<div>乙</div>', 1);
    expect(host.commitPendingRawHtmlEdits()).toBe(true);
    expect(host.hasPendingRawHtmlEdit()).toBe(false);
    const saved = '<div>甲</div>\n\n<div>乙</div>\n';
    expect(host.getMarkdown()).toBe(saved);
    editHtml('<div>甲</div>');
    expect(host.hasPendingRawHtmlEdit()).toBe(false);
    host.cancelPendingRawHtmlEdits();
    editHtml('<div>丙</div>');
    host.cancelPendingRawHtmlEdits();
    expect(host.getMarkdown()).toBe(saved);
    editHtml('<div>丁</div>');
    switchTab();
    expect(host.commitPendingRawHtmlEdits()).toBe(false);
    expect(host.getMarkdown()).toBe(saved);
  });

  it('撤销正文不打断无关表单，重做会替换当前块时先保留新输入', () => {
    const { host, view, editHtml } = setup('<div>原稿</div>\n\n正文');
    view.setProps({ handleScrollToSelection: () => true });
    editHtml('<div>第一次</div>').save.click();
    view.dispatch(view.state.tr.insertText('新', 2));
    const { textarea } = editHtml('<div>第二次</div>');
    expect(host.editor.commands.undo()).toBe(true);
    expect(host.getMarkdown()).toBe('<div>第一次</div>\n\n正文\n');
    expect(textarea.value).toBe('<div>第二次</div>');
    expect(host.hasPendingRawHtmlEdit()).toBe(true);
    host.cancelPendingRawHtmlEdits();
    expect(host.editor.commands.undo()).toBe(true);
    editHtml('<div>新分支</div>');
    view.dom.dispatchEvent(new InputEvent('beforeinput', { inputType: 'historyRedo', bubbles: true, cancelable: true }));
    expect(host.getMarkdown()).toBe('<div>新分支</div>\n\n正文\n');
    expect(host.editor.commands.undo()).toBe(true);
    expect(host.getMarkdown()).toBe('<div>原稿</div>\n\n正文\n');
    expect(host.editor.commands.redo()).toBe(true);
    expect(host.getMarkdown()).toBe('<div>新分支</div>\n\n正文\n');
  });

  it('编辑其他段落时保留草稿，原节点被替换时退出编辑', () => {
    const { host, view, editHtml } = setup('<div>A</div>\n\n正文');
    const { save } = editHtml('<div>草稿</div>');
    view.dispatch(view.state.tr.insertText('新', 2));
    expect(host.hasPendingRawHtmlEdit()).toBe(true);
    view.dispatch(view.state.tr.setNodeMarkup(0, undefined, { raw: '<div>外部更新</div>' }));
    save.click();
    expect(host.hasPendingRawHtmlEdit()).toBe(false);
    expect(host.getMarkdown()).toBe('<div>外部更新</div>\n\n新正文\n');
    editHtml('不能带到下一篇');
    host.replaceMarkdownUndoable('<div>替换</div>');
    expect(view.dom.querySelector('textarea')).toBeNull();
  });
});

async function pendingImage(drop = false) {
  const { host, view, switchTab } = setup('甲乙\n\n第二段要保留');
  let finish!: (src: string) => void;
  const save = vi.spyOn(bridge, 'saveAsset').mockImplementation(() => new Promise(resolve => { finish = resolve; }));
  const files = [{ name: '猫.png', type: 'image/png', arrayBuffer: async () => new Uint8Array([1]).buffer }];
  // jsdom 不计算气泡工具栏坐标，选区和正文仍交给真实编辑器处理。
  vi.spyOn(view, 'coordsAtPos').mockReturnValue({ left: 0, right: 1, top: 0, bottom: 20 });
  if (drop) {
    const coords = vi.spyOn(view, 'posAtCoords').mockReturnValue({ pos: 2, inside: 0, affinity: 0 });
    const event = { clientX: 12, clientY: 34, dataTransfer: { files }, preventDefault: vi.fn() } as unknown as DragEvent;
    view.props.handleDrop!.call(view, view, event, undefined!, false);
    expect(coords).toHaveBeenCalledWith({ left: 12, top: 34 });
  } else {
    host.editor.commands.setTextSelection(2);
    const event = { clipboardData: { files }, preventDefault: vi.fn() } as unknown as ClipboardEvent;
    view.props.handlePaste!.call(view, view, event, undefined!);
  }
  await vi.waitFor(() => expect(save).toHaveBeenCalledOnce());
  return { host, view, switchTab, complete: () => {
    const pending = host.waitForImages();
    finish('assets/cat.png');
    return pending;
  } };
}

describe('H01 异步图片', () => {
  it.each([false, true])('插图位置跟随前文修改，后来选中的第二段和选区保持不变，拖放为 %s', async drop => {
    const { host, view, complete } = await pendingImage(drop);
    view.dispatch(view.state.tr.insertText('前', 1));
    host.editor.commands.setTextSelection({ from: 6, to: 12 });
    expect(await complete()).toBe(true);
    expect(host.getMarkdown()).toBe('前甲\n\n![猫.png](assets/cat.png)\n\n乙\n\n第二段要保留\n');
    const { from, to } = view.state.selection;
    expect(view.state.doc.textBetween(from, to)).toBe('第二段要保留');
  });

  it.each(['删除', '切页', '重载'])('%s使插图位置失效后放弃插入', async action => {
    const { host, view, switchTab, complete } = await pendingImage();
    if (action === '删除') view.dispatch(view.state.tr.delete(1, 3));
    if (action === '切页') switchTab();
    if (action === '重载') host.setMarkdown('新稿');
    const before = host.getMarkdown();
    expect(await complete()).toBe(false);
    expect(host.getMarkdown()).toBe(before);
  });
});

// 先改第一段，再对整篇保存和重载，避免把原文缓存误当成序列化结果。
function roundTrip(body: string) {
  const { host, view, onOpenLink } = setup(`第一段\n\n${body}`);
  view.dispatch(view.state.tr.insertText('新', 1));
  const before = host.editor.getJSON();
  const saved = host.getMarkdown();
  expect(saved).toMatch(/^新第一段\n\n/);
  host.setMarkdown(saved);
  return { host, view, before, saved, onOpenLink };
}

it('H02 子目录、锚点和常见协议保留完整地址，危险协议拒绝载入和设置', () => {
  const links = ['docs/guide.md', './docs/guide.md', '../a.md', 'file:///a.md', 'sub/page.html#sec', '#anchor', 'mailto:a@example.org', 'https://example.org', 'http://example.org', '//example.org/docs/test.md', '//static.example.com/文件'];
  const body = links.map(href => `[参考](${href})`).join(' ');
  const { host, view, saved, onOpenLink } = roundTrip(body);
  expect(saved).toContain(body);
  expect([...view.dom.querySelectorAll('a')].map(a => a.getAttribute('href'))).toEqual(links);
  expect([...view.dom.querySelectorAll('a')].every(a => !a.hasAttribute('target') && !a.hasAttribute('rel'))).toBe(true);
  const target = view.dom.querySelector('a[href="//example.org/docs/test.md"]');
  const click = { target, ctrlKey: true, preventDefault: vi.fn() } as unknown as MouseEvent;
  view.props.handleClick!.call(view, view, 1, click);
  expect(onOpenLink).toHaveBeenCalledWith('https://example.org/docs/test.md');
  for (const href of ['javascript:bad', 'java\nscript:bad', 'JaVaScRiPt:bad', 'vbscript:bad', 'data:text/html,bad', 'file://', '//', '///bad', '//bad host/a', '//example.org/\tbad', '\\\\server\\file']) {
    host.editor.commands.setContent(`<p><a href="${href}">危险</a></p>`);
    expect(view.dom.querySelector('a')).toBeNull();
    expect(host.editor.commands.setLink({ href })).toBe(false);
  }
});

it.each([
  ['> $$\n> a+b\n> $$', '> $$\n> a+b\n> $$', 'a+b'],
  ['> $$a+b$$', '> $$\n> a+b\n> $$', 'a+b'],
  ['> [!NOTE]\n> $$\n> a+b\n> $$', '> [!NOTE]\n> $$\n> a+b\n> $$', 'a+b'],
  ['> > $$\n> > x\n> >   + y\n> > $$', '> > $$\n> > x\n> >   + y\n> > $$', 'x\n  + y'],
])('引用公式连续保存重载不多出前缀，原文为 %s', (source, expected, latex) => {
  const { host, saved } = roundTrip(source);
  expect(saved).toBe(`新第一段\n\n${expected}\n`);
  for (let i = 0; i < 2; i++) {
    const formulas: string[] = [];
    host.editor.state.doc.descendants(node => { if (node.type.name === 'mathBlock') formulas.push(node.attrs.latex); });
    expect(formulas).toEqual([latex]);
    expect(host.getMarkdown()).toBe(saved);
    host.setMarkdown(saved);
  }
});

it('感叹号后仍是链接，未配对括号和空格不会截断链接或图片地址', () => {
  const links = String.raw`\![参考](docs/guide.md) \![文字](https://example.org/path) [左](docs/foo\(bar.md) [右](docs/foo\)bar.md) [空格](<docs/a b.md>)`;
  const pictures = String.raw`![左](img/a\(b.png)

![右](img/a\)b.png)

![空格](<img/a b.png>)`;
  const { host, view, before, saved } = roundTrip(`${links}\n\n${pictures}`);
  expect(saved).toContain(String.raw`\![参考](docs/guide.md) \![文字](https://example.org/path)`);
  expect(host.editor.getJSON()).toEqual(before);
  expect([...view.dom.querySelectorAll('a')].map(a => a.getAttribute('href'))).toEqual([
    'docs/guide.md', 'https://example.org/path', 'docs/foo(bar.md', 'docs/foo)bar.md', 'docs/a b.md',
  ]);
  const images: string[] = [];
  host.editor.state.doc.descendants(node => { if (node.type.name === 'image') images.push(node.attrs.src); });
  expect(images).toEqual(['img/a(b.png', 'img/a)b.png', 'img/a b.png']);
  expect(host.getMarkdown()).toBe(saved);
});

it('H03 表格图片、换行、竖线重载后保持行列和内容', () => {
  const { host, view, saved } = roundTrip('|甲|乙|\n|---|---|\n|![猫](cat.png)|丙|\n|甲<br>乙|丙\\|丁|');
  expect(saved).toContain('| ![猫](cat.png) | 丙 |\n| 甲<br>乙 | 丙\\|丁 |');
  const rows = view.dom.querySelectorAll('tr');
  expect(rows).toHaveLength(3);
  for (const row of rows) expect(row.children).toHaveLength(2);
  expect(rows[1].querySelector('img')?.alt).toBe('猫');
  expect(rows[2].querySelectorAll('br')).toHaveLength(1);
  expect(rows[2].lastElementChild?.textContent).toBe('丙|丁');
  expect(host.getMarkdown()).toBe(saved);
});

it('H04 HTML、图片和链接里的美元符号原样保留，正文公式仍可重载', () => {
  const body = '<div>价格 $x$</div>\n\n![价格 $x$](a.png)\n\n[说明](./docs/$x$.md)\n\n公式 $x_1+y$\n\n$$\na*b\n$$';
  const { host, saved } = roundTrip(body);
  expect(saved).not.toContain('@@BLUE_MATH_');
  expect(saved).toContain(body);
  const types: string[] = [];
  host.editor.state.doc.descendants(node => { if (node.type.name.startsWith('math')) types.push(node.type.name); });
  expect(types).toEqual(['mathInline', 'mathBlock']);
});

it('H05 行首和行内转义重载后保持普通正文', () => {
  const literals = ['# 正文', '> 引用', '- 列表', '* 列表', '+ 列表', '1. 列表', '---', '```js', '~~~', '*字面星号*', '_下划线_', '~~删除~~', '`字面代码`', '[说明](docs/guide.md)', '$x$'];
  const body = literals.map(text => text.replace(/[#>+.*_~`[\]$-]/g, '\\$&')).join('\n\n');
  const { host, before } = roundTrip(body);
  expect(host.editor.getJSON()).toEqual(before);
  expect(host.editor.getJSON().content?.slice(1)).toEqual(literals.map(text => ({ type: 'paragraph', content: [{ type: 'text', text }] })));
});

it('H05 普通文本、已有格式、代码、公式和原始 HTML 不多加反斜杠', () => {
  const body = '中文 foo_bar_baz，C#，2 * 3，$5 和 $10 与 $x$，[备注] [参考](docs/guide.md)，C:\\docs\\guide.md\n\n**粗体** *斜体* ~~删除~~ `*代码*` $a_b$\n\n```js\n# *a* $x$\n```\n\n<div># *a* $x$</div>';
  const { saved } = roundTrip(body);
  expect(saved).toContain(body);
});

it('回到正文撤销再重做，第二次 HTML 输入能恢复，主控不会清除草稿', async () => {
  const path = '/notes/a.md';
  const body = (text: string) => `<div>${text}</div>\n\n正文\n`;
  const html = new DOMParser().parseFromString(readFileSync('index.html', 'utf8'), 'text/html');
  document.body.replaceChildren(...html.body.childNodes);
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {} }));
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  vi.stubGlobal('requestAnimationFrame', () => 0);
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
  vi.spyOn(bridge, 'settingsGet').mockResolvedValue({ autoCheckUpdate: false, autoSave: false });
  vi.spyOn(bridge, 'settingsSet').mockResolvedValue(undefined);
  vi.spyOn(bridge, 'consumeStartupFiles').mockResolvedValue([path]);
  vi.spyOn(bridge, 'readTextFile').mockResolvedValue({ path, name: 'a.md', content: body('原稿'), eol: 'LF', encoding: 'utf8', fingerprint: 'a' });
  const draft = vi.spyOn(bridge, 'draftSave').mockResolvedValue(undefined);
  const clear = vi.spyOn(bridge, 'draftClear').mockResolvedValue(undefined);
  const win = window as Window & { __blueV1?: { editor: ReturnType<typeof createBlueEditor>; getMarkdown(): string } };
  const cleanup: (() => void)[] = [];
  for (const target of [window as EventTarget, document as EventTarget]) {
    const add = target.addEventListener.bind(target);
    vi.spyOn(target, 'addEventListener').mockImplementation((event, fn, options) => {
      cleanup.push(() => target.removeEventListener(event, fn, options));
      add(event, fn, options);
    });
  }
  try {
    await import('../../main');
    await vi.waitFor(() => expect(win.__blueV1).toBeTruthy());
    const app = win.__blueV1!;
    const { view } = app.editor.editor;
    view.setProps({ handleScrollToSelection: () => true });
    vi.useFakeTimers();
    const enter = (text: string) => {
      view.dom.querySelector<HTMLButtonElement>('.raw-html-edit-btn')!.click();
      const textarea = view.dom.querySelector('textarea')!;
      textarea.value = `<div>${text}</div>`;
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
      return textarea;
    };
    enter('第一次');
    view.dom.querySelector<HTMLButtonElement>('.raw-html-save')!.click();
    const textarea = enter('第二次');
    expect(document.activeElement).toBe(textarea);
    await vi.advanceTimersByTimeAsync(1600);
    expect(draft).toHaveBeenLastCalledWith(expect.any(String), path, body('第二次'), 'a');
    const id = draft.mock.calls[0][0];
    draft.mockClear();
    clear.mockClear();
    app.editor.editor.commands.setTextSelection(2);
    view.focus();
    expect(document.activeElement).toBe(view.dom);
    const press = (shiftKey: boolean) => view.dom.dispatchEvent(new KeyboardEvent('keydown', {
      key: 'z', code: 'KeyZ', keyCode: 90, ctrlKey: true, shiftKey, bubbles: true, cancelable: true,
    }));
    press(false);
    await vi.advanceTimersByTimeAsync(0);
    expect(app.getMarkdown()).toBe(body('第一次'));
    expect(document.querySelector('.tab-dirty')).not.toBeNull();
    expect(clear).not.toHaveBeenCalled();
    press(true);
    expect(app.getMarkdown()).toBe(body('第二次'));
    expect(app.editor.hasPendingRawHtmlEdit()).toBe(false);
    await vi.advanceTimersByTimeAsync(1600);
    expect(draft).toHaveBeenLastCalledWith(id, path, body('第二次'), 'a');
    expect(clear).not.toHaveBeenCalled();
  } finally {
    win.__blueV1?.editor.destroy();
    delete win.__blueV1;
    cleanup.forEach(fn => fn());
    document.body.replaceChildren();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});
