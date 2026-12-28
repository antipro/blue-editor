import { afterEach, expect, it, vi } from 'vitest';
import { AllSelection, TextSelection } from '@tiptap/pm/state';
import { CellSelection } from '@tiptap/pm/tables';
import { bridge } from '../../services/bridge';
import { createBlueEditor } from '../createEditor';
import { SlashMenuController } from '../slash';

const hosts: ReturnType<typeof createBlueEditor>[] = [];

afterEach(() => {
  hosts.splice(0).forEach(host => host.destroy());
  vi.restoreAllMocks();
});

function setup(source: string, canInsertImage?: () => boolean) {
  const div = () => document.createElement('div');
  const bubbleBarEl = div(), slashMenuEl = div();
  const onCard = vi.fn();
  const host = createBlueEditor({
    element: div(), scrollContainer: div(), tableBarEl: div(), bubbleBarEl, slashMenuEl,
    getDocPath: () => '/docs/a.md', isTypewriter: () => false, isFocusMode: () => false, canInsertImage,
    onChange: vi.fn(), onSelectionChange: vi.fn(), onOpenCard: onCard, onOpenLink: vi.fn(), onToast: vi.fn(),
  });
  hosts.push(host);
  const { editor } = host;
  const { view } = editor;
  view.setProps({ handleScrollToSelection: () => true });
  vi.spyOn(view, 'coordsAtPos').mockReturnValue({ left: 0, right: 1, top: 0, bottom: 20 });
  host.setMarkdown(source);
  function key(key: string, shiftKey = false) {
    const event = new KeyboardEvent('keydown', { key, shiftKey, bubbles: true, cancelable: true });
    view.dom.dispatchEvent(event);
    editor.state.doc.check();
    return event.defaultPrevented;
  }
  function select(anchor: number, head = anchor) {
    view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, anchor, head)));
  }
  function copy() {
    const values = new Map<string, string>();
    const clipboardData = { setData: (type: string, text: string) => values.set(type, text) };
    const event = Object.assign(new Event('copy', { bubbles: true, cancelable: true }), { clipboardData });
    view.dom.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
    return values.get('text/plain');
  }
  return { host, editor, view, select, key, copy, slashMenuEl, bubbleBarEl, onCard };
}

it('代码块内 Tab 在光标处插空格，Shift+Tab 只删行首缩进', () => {
  const { view, select, key } = setup('```js\n  abc\nxyz\n```');
  select(4);
  expect(key('Tab')).toBe(true);
  expect(view.state.doc.textContent).toBe('  a  bc\nxyz\n');
  expect(view.state.selection.from).toBe(6);
  expect(key('Tab', true)).toBe(true);
  expect(view.state.doc.textContent).toBe('a  bc\nxyz\n');
  expect(view.state.selection.from).toBe(4);
  expect(key('Tab', true)).toBe(true);
  expect(view.state.doc.textContent).toBe('a  bc\nxyz\n');
});

it.each([true, false])('代码块多行缩进可整次撤销，末尾行首不参与，反向选择 %s', reverse => {
  const { editor, select, key } = setup('```\nabc\ndef\nghi\n```');
  select(reverse ? 9 : 2, reverse ? 2 : 9);
  expect(key('Tab')).toBe(true);
  expect(editor.state.doc.textContent).toBe('  abc\n  def\nghi\n');
  expect(editor.state.selection.anchor).toBe(reverse ? 13 : 4);
  expect(editor.state.selection.head).toBe(reverse ? 4 : 13);
  expect(key('Tab', true)).toBe(true);
  expect(editor.state.doc.textContent).toBe('abc\ndef\nghi\n');
  expect(editor.state.selection.anchor).toBe(reverse ? 9 : 2);
  expect(editor.state.selection.head).toBe(reverse ? 2 : 9);
  // ProseMirror 在重做时把光标移到改动末尾，选区保持要在按键后立即检查。
  expect(editor.commands.undo()).toBe(true);
  expect(editor.state.doc.textContent).toBe('  abc\n  def\nghi\n');
  expect(editor.commands.redo()).toBe(true);
  expect(editor.state.doc.textContent).toBe('abc\ndef\nghi\n');
});

it('代码块按行反缩进，分别去掉一个制表符、一个或两个空格，保留选区', () => {
  const { view, select, key } = setup('```\n\ta\n b\n   c\n```');
  select(1, view.state.doc.firstChild.nodeSize - 1);
  key('Tab', true);
  expect(view.state.doc.textContent).toBe('a\nb\n c\n');
  expect(view.state.selection.from).toBe(1);
  expect(view.state.selection.to).toBe(8);
  select(5, 7);
  key('Tab', true);
  expect(view.state.doc.textContent).toBe('a\nb\nc\n');
  expect(view.state.selection.to).toBe(6);
});

it('表头和表格正文的 /math 插入行内公式，保存重开后仍可编辑', () => {
  const { host, editor, view, select, key } = setup('| /math |\n| --- |\n| /math |');
  for (const selector of ['th', 'td']) {
    let end = 0;
    editor.state.doc.descendants((node, pos) => {
      if (node.text === '/math' && !end) end = pos + node.nodeSize;
    });
    select(end);
    expect(key('Enter')).toBe(true);
    expect(view.dom.querySelector(`${selector} .math-inline`)).toBeTruthy();
  }
  expect(host.getMarkdown()).toContain('$E = mc^2$');
  host.setMarkdown(host.getMarkdown());
  expect(view.dom.querySelectorAll('table .math-inline')).toHaveLength(2);
  expect(view.dom.querySelector('.math-block')).toBeNull();
  host.setMarkdown('/math');
  select(6);
  key('Enter');
  expect(view.state.doc.firstChild.type.name).toBe('mathBlock');
});

it.each(['setCodeBlock', 'toggleCodeBlock', '/code'])('%s 把段落里所有行内公式保留为源码', command => {
  const source = '价钱 $a+b$ 元和 $c$';
  const { editor, view, select, key } = setup(command === '/code' ? `${source} /code` : source);
  if (command === '/code') {
    select(view.state.doc.firstChild.nodeSize - 1);
    expect(key('Enter')).toBe(true);
  } else if (command === 'setCodeBlock') {
    expect(editor.commands.setCodeBlock()).toBe(true);
  } else {
    select(2, 3);
    expect(editor.commands.toggleCodeBlock()).toBe(true);
  }
  expect(view.state.doc.firstChild.type.name).toBe('codeBlock');
  expect(view.state.doc.textContent.trim()).toBe(source);
});

it.each(['', '- ', '1. ', '- [x] ', '> ', '- 父项\n  - ', '- [ ] 父项\n  - [x] '])('在 %s 内回车执行 /code 保留公式源码和光标', prefix => {
  const { view, select, key, host } = setup(`${prefix}$x$ /code`);
  let end = 0;
  view.state.doc.descendants((node, pos) => {
    if (node.text?.endsWith('/code')) end = pos + node.nodeSize;
  });
  expect(end).toBeGreaterThan(0);
  select(end);
  expect(key('Enter')).toBe(true);
  const { $from } = view.state.selection;
  expect($from.parent.type.name).toBe('codeBlock');
  expect($from.parent.textContent.trim()).toBe('$x$');
  expect($from.parentOffset).toBe($from.parent.content.size);
  expect(host.getMarkdown()).not.toContain('/code');
  if (prefix === '> ') expect(view.state.doc.firstChild.type.name).toBe('blockquote');
  if (prefix.includes('父项')) expect(view.state.doc.firstChild.firstChild.firstChild.textContent).toBe('父项');
});

it.each(['setCodeBlock', 'toggleCodeBlock'] as const)('列表中间用 %s 转换公式，不影响相邻项和子项，可一步撤销', command => {
  const { editor, view, select } = setup('- 前项\n- 甲 $x$ 和 $y$\n  - 子项\n- 后项');
  const before = view.state.doc;
  before.descendants((node, pos) => { if (node.text?.startsWith('甲')) select(pos); });
  expect(editor.commands[command]()).toBe(true);
  view.state.doc.check();
  expect(view.state.selection.$from.parent.type.name).toBe('codeBlock');
  expect(view.state.doc.textContent).toBe('前项甲 $x$ 和 $y$子项后项');
  expect(editor.commands.undo()).toBe(true);
  expect(view.state.doc.eq(before)).toBe(true);
});

it('跨段转代码块时保留每段公式，有图片则整次拒绝且公式不变', () => {
  const { host, editor, view, select } = setup('甲 $x$\n\n乙 $y$');
  select(1, view.state.doc.content.size - 1);
  expect(editor.commands.setCodeBlock()).toBe(true);
  expect(view.state.doc.firstChild.textContent).toBe('甲 $x$');
  expect(view.state.doc.lastChild.textContent).toBe('乙 $y$');
  host.setMarkdown('$x$ ![图](a.png)');
  const before = view.state.doc;
  expect(editor.commands.toggleCodeBlock()).toBe(false);
  expect(view.state.doc.eq(before)).toBe(true);
});

it.each([{ isComposing: true }, { keyCode: 229 }])('编辑原始 HTML 时按 Esc 只取消输入法候选，%o', init => {
  const { host, view } = setup('<div>旧</div>');
  view.dom.querySelector<HTMLButtonElement>('.raw-html-edit-btn')!.click();
  const textarea = view.dom.querySelector('textarea')!;
  textarea.value = '<div>未提交</div>';
  textarea.dispatchEvent(new Event('input', { bubbles: true }));
  const escape = (extra: KeyboardEventInit) => new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true, ...extra });
  const event = escape(init);
  textarea.dispatchEvent(event);
  expect(event.defaultPrevented).toBe(false);
  expect(host.hasPendingRawHtmlEdit()).toBe(true);
  expect(textarea.value).toBe('<div>未提交</div>');
  textarea.dispatchEvent(escape({}));
  expect(host.hasPendingRawHtmlEdit()).toBe(false);
  expect(host.getMarkdown().trim()).toBe('<div>旧</div>');
});

it('表头和正文都读取对齐，样式优先于 align，非法值不输出样式', () => {
  const { editor, view } = setup('');
  editor.commands.setContent('<table><tr><th align="RIGHT" style="text-align:center">甲</th><th>乙</th></tr>'
    + '<tr><td align=" LEFT ">一</td><td style="text-align:justify">二</td></tr></table>');
  const rows = editor.getJSON().content[0].content;
  expect(rows.flatMap(row => row.content.map(cell => cell.attrs.textAlign))).toEqual(['center', null, 'left', null]);
  const cells = [...view.dom.querySelectorAll<HTMLElement>('th, td')];
  expect(cells.map(el => el.style.textAlign)).toEqual(['center', '', 'left', '']);
  const rendered = view.dom.querySelector('table')!.cloneNode(true) as HTMLTableElement;
  document.body.append(rendered);
  try {
    expect(getComputedStyle(rendered.rows[0].cells[0]).textAlign).toBe('center');
  } finally {
    rendered.remove();
  }
});

it('读取 Markdown 表格的左右和居中对齐，供保存时使用', () => {
  const { host, editor } = setup('| 甲 | 乙 | 丙 | 丁 |\n| :--- | :---: | ---: | --- |\n| 一 | 二 | 三 | 四 |');
  for (const reopen of [false, true]) {
    if (reopen) host.setMarkdown(host.getMarkdown());
    for (const row of editor.getJSON().content[0].content) {
      expect(row.content.map(cell => cell.attrs.textAlign)).toEqual(['left', 'center', 'right', null]);
    }
  }
});

it('只有文首代码块最开头的空选区按上箭头才新增正文，不改动代码和语言', () => {
  const { editor, view, select, key } = setup('```js\na\nb\n```');
  // jsdom 没有光标行框，跳过 gapcursor 依赖的浏览器排版测量。
  vi.spyOn(view, 'endOfTextblock').mockReturnValue(false);
  const block = editor.state.doc.firstChild;
  select(3);
  key('ArrowUp');
  select(1, 2);
  key('ArrowUp');
  expect(view.state.doc.childCount).toBe(1);
  select(1);
  expect(key('ArrowUp')).toBe(true);
  expect(view.state.doc.firstChild.type.name).toBe('paragraph');
  expect(view.state.doc.lastChild.eq(block)).toBe(true);
  expect(view.state.selection.from).toBe(1);
  select(3);
  key('ArrowUp');
  expect(view.state.doc.childCount).toBe(2);
  expect(editor.commands.undo()).toBe(true);
  expect(view.state.doc.childCount).toBe(1);
});

it('行内代码中的 /h1 不打开菜单，主动关闭代码格式后允许打开', () => {
  const { editor, view, select, slashMenuEl } = setup('`/h1`');
  select(4);
  expect(slashMenuEl.classList.contains('hidden')).toBe(true);
  const menu = new SlashMenuController(slashMenuEl, editor);
  menu.update();
  expect(menu.isOpen()).toBe(false);
  view.dispatch(view.state.tr.setStoredMarks([]));
  menu.update();
  expect(menu.isOpen()).toBe(true);
});

it('复制跨段选区时纯文本中保留两种公式和原始 HTML，金句卡保留行内公式', () => {
  const { view, copy, select, bubbleBarEl, onCard } = setup('值 $a+b$ 元\n\n$$x^2$$\n\n<div>原文</div>');
  view.dispatch(view.state.tr.setSelection(new AllSelection(view.state.doc)));
  expect(copy()).toBe('值 $a+b$ 元\n\n$$x^2$$\n\n<div>原文</div>');
  select(1, view.state.doc.firstChild.nodeSize - 1);
  bubbleBarEl.querySelector<HTMLButtonElement>('button[title="用选中文字生成分享卡片"]')!.click();
  expect(onCard).toHaveBeenCalledWith('值 $a+b$ 元');
});

it('复制多格选区时保留各自的行内公式', () => {
  const { view, copy } = setup('| 甲 | 乙 |\n| --- | --- |\n| $x$ | $y$ |');
  const cells: number[] = [];
  view.state.doc.descendants((node, pos) => { if (node.type.name === 'tableCell') cells.push(pos); });
  view.dispatch(view.state.tr.setSelection(CellSelection.create(view.state.doc, cells[0], cells[1])));
  expect(copy()).toBe('$x$\n\n$y$');
});

it('权限拒绝或插入位置无效时返回 false，不读图也不写正文', () => {
  const canInsertImage = vi.fn(() => false);
  const { host, view } = setup('原文', canInsertImage);
  const before = view.state.doc;
  const arrayBuffer = vi.fn(async () => new ArrayBuffer(8));
  const image = { type: 'image/png', name: 'a.png', arrayBuffer } as unknown as File;
  expect(host.insertImageFiles([image])).toBe(false);
  expect(canInsertImage).toHaveBeenCalledOnce();
  canInsertImage.mockReturnValue(true);
  expect(host.insertImageFiles([image], before.content.size + 1)).toBe(false);
  expect(arrayBuffer).not.toHaveBeenCalled();
  expect(view.state.doc).toBe(before);
});

it.each(['读取', '保存', '销毁'])('在图片%s期间切只读或销毁，异步返回后不写正文', async stage => {
  const { host, view } = setup('原文');
  const before = view.state.doc;
  let release: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const save = vi.spyOn(bridge, 'saveAsset').mockImplementation(async () => {
    await gate;
    return 'assets/image.png';
  });
  const image = { type: 'image/png', name: 'image.png', arrayBuffer: async () => {
    if (stage === '读取') await gate;
    return new ArrayBuffer(8);
  } } as File;
  expect(host.insertImageFiles([image])).toBe(true);
  if (stage !== '读取') await vi.waitFor(() => expect(save).toHaveBeenCalledOnce());
  if (stage === '销毁') {
    hosts.splice(hosts.indexOf(host), 1);
    host.destroy();
    expect(host.insertImageFiles([image])).toBe(false);
  } else host.setReviewReadOnly(true);
  const pending = host.waitForImages();
  release();
  expect(await pending).toBe(false);
  if (stage === '读取') expect(save).not.toHaveBeenCalled();
  expect(view.state.doc).toBe(before);
});

it('插图接口跳过非图片和只读文档，支持指定位置和当前光标', async () => {
  const { host, view, select } = setup('甲乙');
  const save = vi.spyOn(bridge, 'saveAsset').mockResolvedValue('assets/image.png');
  const image = { type: 'image/png', name: 'image.png', arrayBuffer: async () => new ArrayBuffer(8) } as File;
  const text = new File([], 'a.txt', { type: 'text/plain' });
  expect(host.insertImageFiles([])).toBe(false);
  expect(host.insertImageFiles([text])).toBe(false);
  host.setReviewReadOnly(true);
  expect(host.insertImageFiles([image])).toBe(false);
  expect(save).not.toHaveBeenCalled();
  host.setReviewReadOnly(false);
  expect(host.insertImageFiles([text, image], 2)).toBe(true);
  expect(await host.waitForImages()).toBe(true);
  expect(view.state.doc.nodeAt(2)?.type.name).toBe('image');
  select(4);
  expect(host.insertImageFiles([image])).toBe(true);
  expect(await host.waitForImages()).toBe(true);
  expect(view.state.doc.nodeAt(4)?.type.name).toBe('image');
  expect(save).toHaveBeenCalledTimes(2);
});
