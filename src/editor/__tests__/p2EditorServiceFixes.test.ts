import { readFileSync } from 'node:fs';
import { TextSelection } from '@tiptap/pm/state';
import { bridge } from '../../services/bridge';
import { afterEach, expect, it, vi } from 'vitest';
import { buildPrintHtml } from '../../services/publish';
import { applyCnTypographyToEditor, polishCnText } from '../../services/typography';
import { createBlueEditor } from '../createEditor';

let host: ReturnType<typeof createBlueEditor> | undefined;
afterEach(() => {
  host?.destroy();
  host = undefined;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function setup(markdown: string) {
  const div = () => document.createElement('div');
  const tableBarEl = div(), bubbleBarEl = div();
  host = createBlueEditor({
    element: div(), scrollContainer: div(), slashMenuEl: div(), tableBarEl, bubbleBarEl,
    getDocPath: () => null, isTypewriter: () => false, isFocusMode: () => false,
    onChange: vi.fn(), onSelectionChange: vi.fn(), onOpenCard: vi.fn(), onOpenLink: vi.fn(), onToast: vi.fn(),
  });
  host.setMarkdown(markdown);
  const { editor } = host;
  editor.view.setProps({ handleScrollToSelection: () => true });
  return { host, editor, tableBarEl, bubbleBarEl };
}

function roundTrip(body: string, expected = body) {
  const { host, editor } = setup(`首段\n\n${body}`);
  editor.view.dispatch(editor.state.tr.insertText('改', 1));
  const before = editor.getJSON();
  const saved = host.getMarkdown();
  expect(saved).toBe(`改首段\n\n${expected}\n`);
  for (let round = 0; round < 2; round++) {
    host.setMarkdown(saved);
    expect(editor.getJSON()).toEqual(before);
    expect(host.getMarkdown()).toBe(saved);
  }
  return editor;
}

it('M01 排版只替换词表自己的词条', () => {
  const text = 'constructor toString valueOf hasOwnProperty';
  expect(polishCnText(text)).toEqual({ text, count: 0 });
  expect(polishCnText(`${text} github`)).toEqual({ text: `${text} GitHub`, count: 1 });
});

it('M02 排版保留加粗和代码边界，能一步撤销', () => {
  const { editor, host } = setup('正文 **中文github** 正文 `const`中文github');
  const before = editor.getJSON();
  expect(applyCnTypographyToEditor(editor)).toBe(4);
  expect(host.getMarkdown()).toBe('正文 **中文 GitHub** 正文 `const`中文 GitHub\n');
  expect(editor.commands.undo()).toBe(true);
  expect(editor.getJSON()).toEqual(before);
});

it.each([
  '0. 起始\n1. 第一\n   - 子项\n     - 孙项',
  '9. 九\n   - 子项\n10. 十\n    - 子项\n\n    第二段',
  '- 项目\n\n  第二段\n\n  第三段',
  '10. 第一行  \n    第二行\n\n    第二段',
])('M03 重载保留列表起始值、层级、段落和续行 %s', source => {
  roundTrip(source);
});

it.each([
  ['- [ ] 甲\n\n- [x] 乙', '- [ ] 甲\n- [x] 乙'],
  ['- [ ] **甲**\n- [X] 乙', '- [ ] **甲**\n- [x] 乙'],
  ['- [ ] 甲\n  - [x] 乙\n\n  - [ ] 丙', '- [ ] 甲\n  - [x] 乙\n  - [ ] 丙'],
])('M04 松散、紧凑、嵌套任务每项只保留一个复选框 %s', (source, expected) => {
  const editor = roundTrip(source, expected);
  const checked: boolean[] = [];
  editor.state.doc.descendants(node => {
    if (node.type.name === 'taskItem') checked.push(node.attrs.checked);
  });
  expect(checked).toEqual(expected.split('\n').map(line => line.includes('[x]')));
});

it('M04 普通列表中的代码和嵌套任务不会把父项变成任务', () => {
  roundTrip('- `[x] 示例`\n  - [ ] 任务');
});

it('M14 图片和链接的标题保留引号、反斜线和前导零，没标题时不加引号', () => {
  const title = String.raw`说明 \"原文\" \\ 路径`;
  const editor = roundTrip(`[链接](docs/a.md "${title}") [普通](b.md)\n\n![图](p.png "${title}")\n\n![编号](q.png "001")\n\n![普通](r.png)`);
  expect(editor.view.dom.querySelector('a')?.title).toBe('说明 "原文" \\ 路径');
  expect(editor.view.dom.querySelector('a[href="b.md"]')?.getAttribute('title')).toBe('Ctrl/Cmd + 点击打开文档');
});

const images = ['![图](123)', '![001](001)', '![图](0)', '![图](false)', '![true](1.5)', '![0](true)'];

it('R1 图片地址、说明和链接地址始终按字符串读取', () => {
  const editor = roundTrip([...images, '[数字](001) [布尔](false)'].join('\n\n'));
  const { doc } = editor.state;
  // 行内图片各自独占一个段落。
  expect(images.map((_, i) => {
    const image = doc.child(i + 1).firstChild!;
    return [image.attrs.alt, image.attrs.src];
  })).toEqual([
    ['图', '123'], ['001', '001'], ['图', '0'], ['图', 'false'], ['true', '1.5'], ['0', 'true'],
  ]);
  expect(doc.lastChild!.firstChild!.marks[0].attrs.href).toBe('001');
  expect(doc.lastChild!.lastChild!.marks[0].attrs.href).toBe('false');
});

it.each([
  ['- [x] 任务\n\n  2. 子项', 'taskList', 2],
  ['- 任务\n\n  0. 子项', 'bulletList', 0],
  ['1. 任务\n\n   3. 子项', 'orderedList', 3],
] as const)('R2 保留段落后的有序子列表 %s', (source, parent, start) => {
  const list = roundTrip(source).state.doc.child(1);
  expect(list.type.name).toBe(parent);
  const item = list.firstChild!;
  expect(item.firstChild!.type.name).toBe('paragraph');
  expect(item.child(1).type.name).toBe('orderedList');
  expect(item.child(1).attrs.start).toBe(start);
  expect(item.child(1).firstChild!.textContent).toBe('子项');
});

it('R2 段落后的分隔线和备注留在同一列表项内', () => {
  const list = roundTrip('1. 任务\n\n   ---\n\n   备注').state.doc.child(1);
  expect(list.type.name).toBe('orderedList');
  expect(list.firstChild!.toJSON().content).toMatchObject([
    { type: 'paragraph', content: [{ text: '任务' }] }, { type: 'horizontalRule' },
    { type: 'paragraph', content: [{ text: '备注' }] },
  ]);
});

it.each([
  ['[$x$](a.md "标题")', 'a.md'],
  ['[公式 $x$](a.md "标题")', 'a.md'],
  ['\\![$x$](docs/guide.md "标题")', 'docs/guide.md'],
  ['[**公式 $x$** 说明](a.md "标题")', 'a.md'],
])('R3 文字和公式保留共同的链接与标题 %s', (source, href) => {
  const paragraph = roundTrip(source).state.doc.child(1);
  const linked = paragraph.content.content.filter(node => node.text !== '!');
  const math = linked.find(node => node.type.name === 'mathInline');
  expect(math?.attrs.latex).toBe('x');
  if (source.startsWith('\\!')) expect(paragraph.firstChild!.text).toBe('!');
  if (source.includes('**')) expect(math!.marks.some(mark => mark.type.name === 'bold')).toBe(true);
  for (const node of linked) {
    expect(node.marks.find(mark => mark.type.name === 'link')?.attrs).toMatchObject({ href, title: '标题' });
  }
});

it.each([
  ['价格 $5，执行 `$HOME`', 'code', '$HOME'],
  ['价格 \\$5，执行 `$HOME`', 'code', '$HOME'],
  ['价格 $5，执行 ``a`$HOME``', 'code', 'a`$HOME'],
  ['价格 $5 和 [链接](docs/$x$.md)', 'link', '链接'],
  ['价格 \\$5 和 [链接](docs/$x$.md)', 'link', '链接'],
])('R4 价格后仍是代码或链接 %s', (source, mark, text) => {
  const expected = source.replace(/^价格 \\?\$5/, '价格 \\$5');
  const paragraph = roundTrip(source, expected).state.doc.child(1);
  expect(paragraph.childCount).toBe(2);
  const price = paragraph.child(0), tail = paragraph.child(1);
  expect(price.type.name).toBe('text');
  expect(price.text).toBe(mark === 'code' ? '价格 $5，执行 ' : '价格 $5 和 ');
  expect(price.marks).toHaveLength(0);
  expect(tail.type.name).toBe('text');
  expect(tail.text).toBe(text);
  expect(tail.marks.map(m => m.type.name)).toEqual([mark]);
  if (mark === 'link') expect(tail.marks[0].attrs.href).toBe('docs/$x$.md');
});

it('R4 同段加粗的价格不会把前面的价格变成公式', () => {
  const paragraph = roundTrip('价格 \\$5 和 **\\$10**').state.doc.child(1);
  expect(paragraph.textContent).toBe('价格 $5 和 $10');
  expect(paragraph.lastChild!.marks.map(mark => mark.type.name)).toEqual(['bold']);
});

it('R4 正常行内公式、块公式和引用公式重载后保持原样', () => {
  const doc = roundTrip('公式 $a+b$\n\n$$\nx+y\n$$\n\n> $$\n> a+b\n> $$').state.doc;
  expect(doc.child(1).lastChild!.type.name).toBe('mathInline');
  expect(doc.child(2).type.name).toBe('mathBlock');
  expect(doc.child(3).firstChild!.type.name).toBe('mathBlock');
});

function press(el: Element) {
  el.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
}

it('M06 链接栏只为裸域名补协议，拒绝危险地址后仍可继续修改', () => {
  const { editor, bubbleBarEl } = setup('参考');
  vi.spyOn(editor.view, 'coordsAtPos').mockReturnValue({ left: 50, right: 55, top: 60, bottom: 75 });
  editor.commands.setTextSelection({ from: 1, to: 3 });
  const link = bubbleBarEl.querySelector('button[title="插入或编辑链接"]')!;
  const input = bubbleBarEl.querySelector('input')!;
  const apply = bubbleBarEl.querySelector('.bubble-link-row .active')!;
  for (const href of ['README.md', './docs/guide.md', '../a.md', 'docs/guide.md', 'notes.MARKDOWN#页', 'a.txt?x=1',
    '//example.org/a.md', '#标题', 'https://example.org', 'mailto:a@example.org', 'example.com/path', 'www.example.org:443/b.md']) {
    press(link);
    input.value = href;
    press(apply);
    const expected = /^(example\.com|www\.)/.test(href) ? `https://${href}` : href;
    expect(editor.view.dom.querySelector('a')?.getAttribute('href')).toBe(expected);
  }
  press(link);
  const report = vi.spyOn(input, 'reportValidity');
  input.value = 'javascript:bad';
  press(apply);
  expect(report).toHaveBeenCalledOnce();
  expect(input.value).toBe('javascript:bad');
  expect(input.parentElement?.classList.contains('hidden')).toBe(false);
  input.value = 'README.md';
  press(apply);
  expect(editor.view.dom.querySelector('a')?.getAttribute('href')).toBe('README.md');
});

it.each([true, false])('M07 切到另一张可见表需重新确认，工具栏已刷新为 %s', refreshed => {
  vi.useFakeTimers();
  const { host, editor, tableBarEl } = setup('|甲|\n|---|\n|一|\n\n过渡\n\n|乙|\n|---|\n|二|');
  const { view } = editor;
  const tables = view.dom.querySelectorAll('table');
  expect(tables).toHaveLength(2);
  tables.forEach((table, i) => vi.spyOn(table, 'getBoundingClientRect').mockReturnValue(new DOMRect(40, 100 + i * 150, 320, 80)));
  const del = tableBarEl.querySelector('button[title="删除整个表格"]')!;
  host.refreshFloatingTools();
  expect(tableBarEl.classList.contains('hidden')).toBe(false);
  press(del);
  expect(del.textContent).toBe('确认删表？');
  let second = 0;
  editor.state.doc.descendants((node, pos) => { if (node.text === '乙') second = pos; });
  if (refreshed) {
    editor.commands.setTextSelection(second);
    expect(del.textContent).toBe('删表');
  } else {
    // 跳过选区回调，模拟按钮被按下时界面仍显示上一张表的确认状态。
    const tr = view.state.tr.setSelection(TextSelection.create(view.state.doc, second));
    view.updateState(view.state.apply(tr));
  }
  press(del);
  expect(view.dom.querySelectorAll('table')).toHaveLength(2);
  expect(del.textContent).toBe('确认删表？');
  vi.advanceTimersByTime(2500);
  expect(del.textContent).toBe('删表');
  press(del);
  press(del);
  expect(view.dom.querySelectorAll('table')).toHaveLength(1);
  expect(view.dom.querySelector('table')?.textContent).toContain('甲');
});

it.each(['error', 'abort'])('M13 Windows 打印图片读取触发 %s 后仍能输出其余图片', async event => {
  const dom = document.createElement('div');
  const src = 'http://asset.localhost/a.png';
  dom.innerHTML = `<img src="${src}"><img src="http://asset.localhost/b.png">`;
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, blob: async () => new Blob(['a'], { type: 'image/png' }) })));
  const read = vi.spyOn(FileReader.prototype, 'readAsDataURL').mockImplementationOnce(function (this: FileReader) {
    queueMicrotask(() => this.dispatchEvent(new ProgressEvent(event)));
  });
  const html = await buildPrintHtml('打印', '', null, dom);
  expect(read).toHaveBeenCalledTimes(2);
  expect(html).toContain(`src="${src}"`);
  expect(html).toContain('src="data:image/png;base64,YQ=="');
});

it('R1、R3 主控只改首段，草稿、自动保存和 Ctrl+S 都写出完整图片和公式链接', async () => {
  const path = '/notes/a.md';
  const body = ['首段', ...images, '[$x$](a.md "标题")', '[公式 $x$](a.md "标题")', '\\![$x$](docs/guide.md "标题")'].join('\n\n');
  const html = new DOMParser().parseFromString(readFileSync('index.html', 'utf8'), 'text/html');
  document.body.replaceChildren(...html.body.childNodes);
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {} }));
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  vi.stubGlobal('requestAnimationFrame', () => 0);
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
  vi.spyOn(bridge, 'settingsGet').mockResolvedValue({ autoCheckUpdate: false, autoSave: true });
  vi.spyOn(bridge, 'settingsSet').mockResolvedValue(undefined);
  vi.spyOn(bridge, 'consumeStartupFiles').mockResolvedValue([path]);
  vi.spyOn(bridge, 'readTextFile').mockResolvedValue({ path, name: 'a.md', content: body, eol: 'LF', encoding: 'utf8', fingerprint: 'a' });
  vi.spyOn(bridge, 'draftList').mockResolvedValue([]);
  vi.spyOn(bridge, 'draftClear').mockResolvedValue(undefined);
  const draft = vi.spyOn(bridge, 'draftSave').mockResolvedValue(undefined);
  const write = vi.spyOn(bridge, 'writeTextFile').mockResolvedValue({ fingerprint: 'b', snapshotStatus: 'saved' });
  const win = window as Window & { __blueV1?: { editor: ReturnType<typeof createBlueEditor> } };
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
    const { view } = win.__blueV1!.editor.editor;
    view.setProps({ handleScrollToSelection: () => true });
    vi.useFakeTimers();
    view.dispatch(view.state.tr.insertText('改', 1));
    await vi.advanceTimersByTimeAsync(1500);
    expect(draft).toHaveBeenLastCalledWith(expect.any(String), path, `改${body}\n`, 'a');
    await vi.advanceTimersByTimeAsync(500);
    expect(write).toHaveBeenLastCalledWith(path, `改${body}\n`, 'LF', expect.objectContaining({ saveMode: 'auto' }));
    view.dispatch(view.state.tr.insertText('再', 1));
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 's', ctrlKey: true }));
    await vi.advanceTimersByTimeAsync(0);
    expect(write).toHaveBeenLastCalledWith(path, `再改${body}\n`, 'LF', expect.objectContaining({ saveMode: 'manual' }));
    expect(document.querySelector('.tab-dirty')).toBeNull();
  } finally {
    win.__blueV1?.editor.destroy();
    delete win.__blueV1;
    cleanup.forEach(fn => fn());
    document.body.replaceChildren();
  }
});
