import { readFileSync } from 'node:fs';
import { afterEach, expect, it, vi } from 'vitest';
import { AllSelection, EditorState, NodeSelection, Selection } from '@tiptap/pm/state';
import { redoDepth, undoDepth } from '@tiptap/pm/history';
import { createBlueEditor, type EditorHostOptions } from '../createEditor';
import { lowlight } from '../extensions';
import { codeHighlightKey } from '../codeHighlight';
import * as markdown from '../../services/markdown';
import { bridge } from '../../services/bridge';

const hosts: ReturnType<typeof createBlueEditor>[] = [];
afterEach(() => {
  hosts.splice(0).forEach(host => host.destroy());
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function setup(options: Partial<EditorHostOptions> = {}) {
  const div = () => document.createElement('div');
  const scrollContainer = div(), onChange = vi.fn();
  const host = createBlueEditor({
    element: div(), scrollContainer, slashMenuEl: div(), tableBarEl: div(), bubbleBarEl: div(),
    getDocPath: () => '/docs/a.md', isTypewriter: () => false, isFocusMode: () => false,
    onChange, onSelectionChange: vi.fn(), onOpenCard: vi.fn(), onOpenLink: vi.fn(), onToast: vi.fn(), ...options,
  });
  hosts.push(host);
  const { editor } = host;
  vi.spyOn(editor.view, 'coordsAtPos').mockReturnValue({ left: 0, right: 1, top: 0, bottom: 20 });
  return { host, editor, view: editor.view, scrollContainer, onChange };
}

it.each([true, false])('加载结果与旧流程相同，软换行开关为 %s', soft => {
  const getSoftLineBreaks = () => soft;
  const old = setup({ getSoftLineBreaks });
  const { editor, view, host, onChange } = setup({ getSoftLineBreaks });
  const parse = vi.spyOn(markdown, 'markdownToEditorHtml');
  const update = vi.spyOn(view, 'updateState');
  const normalize = vi.spyOn(EditorState.prototype, 'reconfigure');
  const create = vi.spyOn(EditorState, 'create');
  const notify = vi.fn();
  editor.on('update', notify);
  for (const source of [
    '| 甲 | 乙 |\n| --- | --- |\n| **单元格** | [链接](https://example.org) |',
    '| 甲 | 乙 |\n| --- | --- |\n| 一 |\n| 二 | 三 | 四 |',
    'https://example.org \n\n- 列表\n- 第二项', '第一行\n第二行  \n第三行',
    '$x+1$\n\n$$\nx^2\n$$', '![图](a.png)', '<div>原始 HTML</div>',
    '```mermaid\ngraph LR\nA-->B\n```\n', '',
  ]) {
    old.editor.commands.setContent(markdown.markdownToEditorHtml(source), false);
    view.dispatch(editor.state.tr.insertText('旧稿', 1));
    editor.commands.undo();
    view.dispatch(editor.state.tr.setSelection(new AllSelection(editor.state.doc)));
    vi.clearAllMocks();
    expect(host.setMarkdown(source)).toBeGreaterThanOrEqual(0);
    expect(parse).toHaveBeenCalledExactlyOnceWith(source);
    expect(normalize).toHaveBeenCalledOnce();
    const plugins = normalize.mock.calls[0][0].plugins!;
    expect(plugins.length).toBeGreaterThan(0);
    expect(plugins.every(p => !!p.spec.appendTransaction && p.spec.key !== codeHighlightKey
      && !Reflect.get(p, 'key').startsWith('history$'))).toBe(true);
    expect(create).toHaveBeenCalledOnce();
    expect(update).toHaveBeenCalledOnce();
    expect(notify).not.toHaveBeenCalled();
    expect(onChange).not.toHaveBeenCalled();
    expect(editor.getJSON()).toEqual(old.editor.getJSON());
    expect(host.getMarkdown()).toBe(old.host.getMarkdown());
    // 光标优先放进第一个文本块：以原子块开头的文档不能再选中它（空块会渲染出细蓝框）。
    // 纯表格等无文本块文档回退 atStart（此时没有任何可选中的原子块，仍是无害选区）。
    const start = Selection.findFrom(editor.state.doc.resolve(0), 1, true) ?? Selection.atStart(editor.state.doc);
    expect(editor.state.selection.eq(start)).toBe(true);
    expect([undoDepth(editor.state), redoDepth(editor.state)]).toEqual([0, 0]);
    if (source.startsWith('第一行')) expect(view.dom.querySelectorAll('.blue-soft-joined')).toHaveLength(soft ? 0 : 1);
  }
});

it('以原始 HTML 块开头的文档加载后光标在首个文本块，不选中空块', () => {
  const { host, editor, view } = setup();
  host.setMarkdown('<div align="center">\n\n# 标题\n\n</div>');
  const { selection } = editor.state;
  expect(selection instanceof NodeSelection).toBe(false);
  expect(editor.state.doc.resolve(selection.from).parent.type.name).toBe('heading');
  expect(view.dom.querySelector('.raw-html-block.ProseMirror-selectednode')).toBeNull();
  expect(host.getMarkdown()).toBe('<div align="center">\n\n# 标题\n\n</div>\n');
});

it('纯 HTML 原子块文档没有文本块时，未聚焦状态下不绘制选中细蓝框', () => {
  const { host, editor, view } = setup();
  host.setMarkdown('<div align="center">\n\n</div>');
  // 文档里没有任何文本块，选区只能回退选中第一个原子块；刚打开时编辑器未聚焦。
  expect(editor.state.selection).toBeInstanceOf(NodeSelection);
  expect(view.hasFocus()).toBe(false);
  expect(view.dom.classList.contains('ProseMirror-focused')).toBe(false);
  expect(view.dom.querySelector('.raw-html-block.ProseMirror-selectednode')).not.toBeNull();
  expect(host.getMarkdown()).toBe('<div align="center">\n\n</div>\n');
  // 细蓝框只在编辑器聚焦（用户主动点击或键盘选中）时绘制。
  const css = readFileSync('src/styles/app.css', 'utf8');
  expect(css).toMatch(/\.ProseMirror-focused\s+\.raw-html-block\.ProseMirror-selectednode\s*\{/);
  expect(css).not.toMatch(/(^|\n)\s*\.raw-html-block\.ProseMirror-selectednode\s*\{/);
});

it('解析出的表格确实缺格时补齐，裸链接追加标记与旧流程一致', () => {
  const { host, editor } = setup();
  const old = setup();
  const html = '<p>https://example.org</p><table><tr><td>A</td><td>B</td></tr><tr><td>C</td></tr></table>';
  vi.spyOn(markdown, 'markdownToEditorHtml').mockReturnValueOnce(html);
  old.editor.commands.setContent(html, false);
  host.setMarkdown('缺格表格');
  expect(editor.getJSON()).toEqual(old.editor.getJSON());
  expect(editor.state.doc.lastChild!.lastChild!.childCount).toBe(2);
  expect(editor.state.doc.firstChild!.firstChild!.marks.some(mark => mark.type.name === 'link')).toBe(true);
});

it('解析失败仍保留旧状态并恢复编辑通知', () => {
  const { host, editor, onChange } = setup();
  host.setMarkdown('旧稿');
  const previous = editor.state;
  vi.spyOn(markdown, 'markdownToEditorHtml').mockImplementationOnce(() => { throw Error('解析失败'); });
  expect(() => host.setMarkdown('新稿')).toThrow('解析失败');
  expect(editor.state).toBe(previous);
  editor.view.dispatch(editor.state.tr.insertText('字'));
  expect(onChange).toHaveBeenCalledOnce();
});

it('加载 203 块手册只给窗口内 3 块上色，停下不再派发，正文与选区不重算，代码输入防抖一次', () => {
  vi.useFakeTimers();
  const targets: Element[] = [];
  let intersect: (index: number, visible: boolean) => void;
  vi.stubGlobal('IntersectionObserver', class {
    constructor(callback: IntersectionObserverCallback) {
      intersect = (index, visible) => callback([{ target: targets[index], isIntersecting: visible } as IntersectionObserverEntry], this as unknown as IntersectionObserver);
    }
    observe(target: Element) { targets.push(target); }
    unobserve() {}
    disconnect() {}
  });
  const { host, editor, view } = setup();
  const known = vi.spyOn(lowlight, 'highlight');
  const auto = vi.spyOn(lowlight, 'highlightAuto');
  host.setMarkdown('正文\n\n' + '```js\nconst x = 1\n```\n\n'.repeat(203));
  // 大文档首帧不阻塞打开，观察器报告前不预先猜测哪些块可见。
  expect(codeHighlightKey.getState(editor.state)!.find()).toEqual([]);
  const dispatch = vi.spyOn(view, 'dispatch');
  const batches = () => dispatch.mock.calls.filter(([tr]) => tr.getMeta(codeHighlightKey)).length;
  expect(targets).toHaveLength(203);
  vi.advanceTimersByTime(500);
  expect(known).not.toHaveBeenCalled();
  for (const index of [0, 1, 2]) intersect(index, true);
  vi.advanceTimersByTime(100);
  expect(known).toHaveBeenCalledTimes(3);
  expect(targets.filter(target => target.querySelector('pre span'))).toEqual(targets.slice(0, 3));
  expect(batches()).toBe(1);
  vi.advanceTimersByTime(15_000);
  expect(batches()).toBe(1);
  expect(known).toHaveBeenCalledTimes(3);
  expect(auto).not.toHaveBeenCalled();
  known.mockClear();
  view.dispatch(editor.state.tr.insertText('字'));
  expect(known).not.toHaveBeenCalled();
  editor.commands.setTextSelection(editor.state.doc.firstChild!.nodeSize + 1);
  expect(known).not.toHaveBeenCalled();
  view.dispatch(editor.state.tr.insertText('x'));
  // 大文档模式下单个代码块输入走 100ms 防抖，不再同步重算整块。
  expect(known).not.toHaveBeenCalled();
  vi.advanceTimersByTime(100);
  expect(known).toHaveBeenCalledTimes(1);
  expect(auto).not.toHaveBeenCalled();
  intersect(0, false);
  intersect(202, true);
  vi.advanceTimersByTime(1_000);
  expect(known).toHaveBeenCalledTimes(2);
  expect(targets[202].querySelector('pre span')).toBeTruthy();
  expect(targets.slice(3, 202).every(target => !target.querySelector('pre span'))).toBe(true);
}, 20000);

it('同一模式复用修好的树，跨编辑器重新解析，整篇还原仍可撤销', () => {
  const { host, editor } = setup();
  const other = setup();
  host.setMarkdown('原稿');
  const previous = editor.state;
  host.replaceMarkdownUndoable('新版');
  expect(editor.commands.undo()).toBe(true);
  expect(editor.state.doc.eq(previous.doc)).toBe(true);
  const parse = vi.spyOn(markdown, 'markdownToEditorHtml');
  const normalize = vi.spyOn(EditorState.prototype, 'reconfigure');
  host.setMarkdown('原稿', 0, previous.doc);
  expect(editor.state).not.toBe(previous);
  expect(editor.state.doc).toBe(previous.doc);
  expect(parse).not.toHaveBeenCalled();
  expect(normalize).not.toHaveBeenCalled();
  expect(redoDepth(editor.state)).toBe(0);
  other.host.setMarkdown('不同稿', 0, previous.doc);
  expect(parse).toHaveBeenCalledExactlyOnceWith('不同稿');
  expect(other.editor.state.doc.textContent).toBe('不同稿');
});

it('旧帧不能覆盖新滚动位置，暂停后不重复清空，恢复后可编辑', () => {
  const { host, editor, scrollContainer, view, onChange } = setup();
  const frames: FrameRequestCallback[] = [];
  vi.stubGlobal('requestAnimationFrame', (fn: FrameRequestCallback) => frames.push(fn));
  vi.stubGlobal('cancelAnimationFrame', vi.fn());
  host.setMarkdown('旧稿', -3);
  expect(scrollContainer.scrollTop).toBe(0);
  const old = frames.at(-1)!;
  host.setMarkdown('新稿', 25);
  old(1);
  expect(scrollContainer.scrollTop).toBe(25);
  scrollContainer.scrollTop = 42;
  frames.at(-1)!(2);
  expect(scrollContainer.scrollTop).toBe(42);
  const update = vi.spyOn(view, 'updateState');
  host.suspendDocument();
  host.suspendDocument();
  expect(update).toHaveBeenCalledOnce();
  expect(editor.state.doc.eq(editor.schema.topNodeType.createAndFill()!)).toBe(true);
  expect(onChange).not.toHaveBeenCalled();
  host.setMarkdown('继续');
  editor.commands.clearContent();
  expect(undoDepth(editor.state)).toBeGreaterThan(0);
  host.suspendDocument();
  expect(undoDepth(editor.state)).toBe(0);
});

it('暂停前发出的图片请求迟到时不写入下一篇', async () => {
  const { host, view } = setup();
  host.setMarkdown('旧稿');
  let finish!: (path: string) => void;
  const save = vi.spyOn(bridge, 'saveAsset').mockImplementation(() => new Promise(resolve => { finish = resolve; }));
  const files = [{ name: '图.png', type: 'image/png', arrayBuffer: async () => new ArrayBuffer(1) }];
  const event = { clipboardData: { files }, preventDefault: vi.fn() } as unknown as ClipboardEvent;
  view.props.handlePaste!.call(view, view, event, undefined!);
  await vi.waitFor(() => expect(save).toHaveBeenCalledOnce());
  const pending = host.waitForImages();
  host.suspendDocument();
  host.setMarkdown('新稿');
  finish('a.png');
  expect(await pending).toBe(false);
  expect(host.getMarkdown()).toBe('新稿\n');
});

it('正文粘贴在解析前可接管，图片和表单跳过，返回 false 时放行', () => {
  const onLargePaste = vi.fn(() => true);
  const { view } = setup({ onLargePaste });
  const event = new Event('paste', { bubbles: true, cancelable: true });
  const files: File[] = [];
  Object.defineProperty(event, 'clipboardData', { value: { getData: () => '原串\r\n', files } });
  view.dom.dispatchEvent(event);
  expect(event.defaultPrevented).toBe(true);
  expect(onLargePaste).toHaveBeenCalledExactlyOnceWith('原串\r\n', view);
  const paste = view.props.handleDOMEvents!.paste!;
  const check = (target: HTMLElement) => paste.call(view, view, { target, clipboardData: (event as ClipboardEvent).clipboardData } as unknown as ClipboardEvent);
  expect(check(document.createElement('textarea'))).toBe(false);
  expect(check(document.createElement('input'))).toBe(false);
  files.push(new File([], 'a.png', { type: 'image/png' }));
  expect(check(view.dom)).toBe(false);
  expect(onLargePaste).toHaveBeenCalledOnce();
  files.pop();
  onLargePaste.mockReturnValue(false);
  expect(check(view.dom)).toBe(false);
  expect(onLargePaste).toHaveBeenCalledTimes(2);
});

it('只序列化粘贴、拖放和批量候选，接管后不改正文、不发更新', () => {
  const onLargeCandidate = vi.fn(() => true);
  const { host, view, editor, onChange } = setup({ onLargeCandidate });
  const serialize = vi.spyOn(markdown, 'editorJsonToMarkdown');
  host.setMarkdown('稿');
  view.dispatch(editor.state.tr.insertText('字'));
  editor.commands.undo();
  expect(serialize).not.toHaveBeenCalled();
  expect(onLargeCandidate).not.toHaveBeenCalled();
  onChange.mockClear();
  const before = editor.state.doc;
  for (const [key, value] of [['paste', true], ['uiEvent', 'paste'], ['uiEvent', 'drop'], ['blueBulkEdit', true]] as const) {
    const tr = editor.state.tr.insertText('新', 1).setMeta(key, value);
    view.dispatch(tr);
    expect(tr.getMeta('preventUpdate')).toBe(true);
    expect(onLargeCandidate).toHaveBeenLastCalledWith('新稿\n', before);
    expect(editor.state.doc).toBe(before);
  }
  expect(onLargeCandidate).toHaveBeenCalledTimes(4);
  expect(onChange).not.toHaveBeenCalled();
  onLargeCandidate.mockReturnValue(false);
  view.dispatch(editor.state.tr.insertText('新', 1).setMeta('paste', true));
  expect(editor.state.doc.textContent).toBe('新稿');
  expect(onChange).toHaveBeenCalledOnce();
});

// Issue #11：用编辑器实际的按键处理顺序验证两段式全选。
function setupCode(language = 'js', text = 'first\nsecond') {
  const { host, editor, view } = setup();
  host.setMarkdown(`前文\n\n\`\`\`${language}\n${text}\n\`\`\`\n\n后文`);
  const from = editor.state.doc.firstChild!.nodeSize + 1;
  const to = from + editor.state.doc.child(1).content.size;
  editor.commands.setTextSelection(from);
  const press = (key: string, target: HTMLElement = view.dom) => {
    const event = new KeyboardEvent('keydown', { key, ctrlKey: key === 'a', bubbles: true, cancelable: true });
    target.dispatchEvent(event);
    return event.defaultPrevented;
  };
  return { editor, view, from, to, press };
}

it('首块 Mermaid 预览时直接全选全文，展开后先选代码再选全文', () => {
  const { host, editor, view } = setup();
  host.setMarkdown('```mermaid\ngraph LR\nA-->B\n```\n\n后文');
  const pre = view.dom.querySelector('pre')!;
  const selectAll = () => view.dom.dispatchEvent(new KeyboardEvent('keydown', {
    key: 'a', ctrlKey: true, bubbles: true, cancelable: true,
  }));
  view.focus();
  expect(pre.hidden).toBe(true);
  selectAll();
  expect(editor.state.selection).toBeInstanceOf(AllSelection);
  expect(pre.hidden).toBe(true);
  view.dom.querySelector<HTMLButtonElement>('.blue-diagram-toggle')!.click();
  expect(pre.hidden).toBe(false);
  selectAll();
  expect(editor.state.selection).toMatchObject({ from: 1, to: editor.state.doc.firstChild!.nodeSize - 1 });
  selectAll();
  expect(editor.state.selection).toBeInstanceOf(AllSelection);
});

it.each(['js', 'mermaid'])('%s 代码块第一次全选代码，第二次全选全文', language => {
  const { editor, view, from, to, press } = setupCode(language, 'graph LR\nA-->B');
  expect(view.dom.querySelector('pre')!.hidden).toBe(false);
  expect(press('a')).toBe(true);
  expect(editor.state.selection).toMatchObject({ from, to });
  expect(press('a')).toBe(true);
  expect(editor.state.selection).toBeInstanceOf(AllSelection);
});

it.each(['Backspace', 'Delete', '输入'])('全选代码后%s保留代码块和前后正文', key => {
  const { editor, view, press } = setupCode();
  press('a');
  if (key === '输入') view.dispatch(editor.state.tr.insertText('替换'));
  else expect(press(key)).toBe(true);
  const { doc } = editor.state;
  expect(doc.childCount).toBe(3);
  expect(doc.child(0).textContent).toBe('前文');
  expect(doc.child(1)).toMatchObject({ type: { name: 'codeBlock' }, attrs: { language: 'js' } });
  expect(doc.child(1).textContent).toBe(key === '输入' ? '替换' : '');
  expect(doc.child(2).textContent).toBe('后文');
});

it('空代码块直接全选全文', () => {
  const { editor, press } = setupCode('js', '');
  expect(editor.state.selection.$from.parent.type.name).toBe('codeBlock');
  expect(editor.state.selection.$from.parent.content.size).toBe(0);
  press('a');
  expect(editor.state.selection).toBeInstanceOf(AllSelection);
});

it('跨行部分选区扩至整块，跨出代码块则全选全文', () => {
  const { editor, from, to, press } = setupCode();
  editor.commands.setTextSelection({ from: from + 2, to: to - 2 });
  press('a');
  expect(editor.state.selection).toMatchObject({ from, to });
  editor.commands.setTextSelection({ from, to: to + 2 });
  press('a');
  expect(editor.state.selection).toBeInstanceOf(AllSelection);
});

it('语言选择按钮和搜索框的全选不改变编辑器选区', () => {
  const { editor, view, press } = setupCode();
  const before = editor.state.selection;
  for (const selector of ['.code-lang-btn', '.code-lang-search']) {
    expect(press('a', view.dom.querySelector<HTMLElement>(selector)!)).toBe(false);
    expect(editor.state.selection.eq(before)).toBe(true);
  }
});

it('失焦状态下切换文档会清除编辑器内残留的原生选中高亮', () => {
  const { host, editor } = setup();
  document.body.appendChild(editor.view.dom);
  try {
    host.setMarkdown('# 第一篇\n\n选中测试内容');
    const range = document.createRange();
    range.selectNodeContents(editor.view.dom);
    const domSel = window.getSelection()!;
    domSel.removeAllRanges();
    domSel.addRange(range);
    expect(domSel.isCollapsed).toBe(false);
    host.setMarkdown('# 第二篇\n\n全新文档内容');
    expect(domSel.rangeCount).toBe(0);
  } finally {
    editor.view.dom.remove();
  }
});
