import { readFileSync } from 'node:fs';
import { NodeSelection } from '@tiptap/pm/state';
import { CellSelection } from '@tiptap/pm/tables';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createBlueEditor } from '../createEditor';
import { codeBlockImageBlockedEvent } from '../extensions';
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
  const onToast = vi.fn();
  const slashMenuEl = div();
  const host = createBlueEditor({
    element: div(), scrollContainer: div(), slashMenuEl, tableBarEl: div(), bubbleBarEl: div(),
    getDocPath: () => '/docs/a.md', getTabId: () => tab,
    isTypewriter: () => false, isFocusMode: () => false,
    onChange, onSelectionChange: vi.fn(), onOpenCard: vi.fn(), onOpenLink, onToast,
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
  return { host, view, onChange, onOpenLink, onToast, slashMenuEl, editHtml, switchTab: () => { tab = 'B'; } };
}

/** 按文档顺序收集表格里每个单元格节点的起始位置和文字 */
function cellPositions(editor: ReturnType<typeof createBlueEditor>['editor']) {
  const cells: Array<{ pos: number; text: string }> = [];
  editor.state.doc.descendants((node, pos) => {
    if (node.type.name === 'tableCell' || node.type.name === 'tableHeader') {
      cells.push({ pos, text: node.textContent });
    }
  });
  return cells;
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

describe('H1 含图片段落转代码块', () => {
  const message = '当前段落包含图片，不能直接转为代码块，请另起一段后再试';
  const imageSource = '![pic](a.png) caption\n';
  const imageNodes = (host: ReturnType<typeof createBlueEditor>) => {
    const out: Array<{ src: unknown; alt: unknown }> = [];
    host.editor.state.doc.descendants(node => {
      if (node.type.name === 'image') out.push({ src: node.attrs.src, alt: node.attrs.alt });
    });
    return out;
  };

  it.each(['toggleCodeBlock', 'setCodeBlock', '斜杠 /code'])('%s 被拒绝并完整保留图片与文字', action => {
    const slash = action === '斜杠 /code';
    const { host, view, onToast, slashMenuEl } = setup(slash ? '![pic](a.png) caption /code' : imageSource.trimEnd());
    const { editor } = host;
    vi.spyOn(view, 'coordsAtPos').mockReturnValue({ left: 0, right: 0, top: 0, bottom: 0 } as DOMRect);
    const { nodeSize } = editor.state.doc.firstChild!;
    editor.commands.setTextSelection(nodeSize - 1);
    if (action === 'toggleCodeBlock') {
      expect(editor.commands.toggleCodeBlock()).toBe(false);
    } else if (action === 'setCodeBlock') {
      expect(editor.commands.setCodeBlock()).toBe(false);
    } else {
      expect(slashMenuEl.classList.contains('hidden')).toBe(false);
      expect(slashMenuEl.textContent).toContain('代码块');
      view.dom.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
      expect(editor.state.doc.firstChild!.textContent).not.toContain('/code');
      expect(editor.state.doc.firstChild!.textContent).toContain('caption');
    }
    expect(onToast).toHaveBeenCalledExactlyOnceWith(message);
    expect(editor.state.doc.firstChild!.type.name).toBe('paragraph');
    expect(imageNodes(host)).toEqual([{ src: 'a.png', alt: 'pic' }]);
    expect(editor.state.doc.textContent).toContain('caption');
    if (slash) expect(host.getMarkdown()).toContain('![pic](a.png) caption');
    else expect(host.getMarkdown()).toBe(imageSource);
  });

  it('跨段选区覆盖含图片段落、直接选中图片节点也拒绝转换', () => {
    const { host, view, onToast } = setup('第一段\n\n![pic](a.png) caption\n\n第三段');
    const { editor } = host;
    vi.spyOn(view, 'coordsAtPos').mockReturnValue({ left: 0, right: 0, top: 0, bottom: 0 } as DOMRect);
    const positions: number[] = [];
    editor.state.doc.descendants((node, pos) => {
      if (node.isTextblock) positions.push(pos);
    });
    editor.commands.setTextSelection({ from: positions[0] + 2, to: positions[2] + 2 });
    expect(editor.commands.toggleCodeBlock()).toBe(false);
    expect(onToast).toHaveBeenLastCalledWith(message);
    expect(imageNodes(host)).toEqual([{ src: 'a.png', alt: 'pic' }]);
    expect(host.getMarkdown()).toBe('第一段\n\n![pic](a.png) caption\n\n第三段\n');
    // 直接选中图片节点自身同样不能转代码块
    let imagePos = -1;
    editor.state.doc.descendants((node, pos) => {
      if (node.type.name === 'image') imagePos = pos;
    });
    view.dispatch(view.state.tr.setSelection(NodeSelection.create(view.state.doc, imagePos)));
    expect(editor.state.selection).toBeInstanceOf(NodeSelection);
    expect(editor.commands.toggleCodeBlock()).toBe(false);
    expect(imageNodes(host)).toEqual([{ src: 'a.png', alt: 'pic' }]);
    expect(onToast).toHaveBeenCalledTimes(2);
  });

  it('普通无图段落仍可正常转成代码块并切回段落', () => {
    const { host, onToast } = setup('普通文字');
    const { editor } = host;
    editor.commands.setTextSelection(2);
    expect(editor.commands.toggleCodeBlock()).toBe(true);
    expect(editor.state.doc.firstChild!.type.name).toBe('codeBlock');
    expect(editor.state.doc.firstChild!.textContent).toBe('普通文字');
    expect(editor.commands.toggleCodeBlock()).toBe(true);
    expect(editor.state.doc.firstChild!.type.name).toBe('paragraph');
    expect(editor.commands.setCodeBlock({ language: 'js' })).toBe(true);
    expect(editor.state.doc.firstChild!.type.name).toBe('codeBlock');
    expect(editor.state.doc.firstChild!.attrs.language).toBe('js');
    expect(onToast).not.toHaveBeenCalled();
  });

  it.each([
    ['```', ' '], ['```mermaid', ' '], ['```mermaid', '\n'], ['~~~mermaid', ' '], ['~~~mermaid', '\n'],
    ['```MeRmAiD', ' '], ['~~~MeRmAiD', '\n'], ['~~~js', ' '],
  ])('H1-A 带图段落首输入 %s 加 %j 不会转代码块，保留图片和输入且只提示一次', (fence, gap) => {
    const { host, view, onToast } = setup(imageSource.trimEnd());
    const { editor } = host;
    const blocked = vi.fn();
    view.dom.addEventListener(codeBlockImageBlockedEvent, blocked);
    // 在段落最前面输入围栏符号（图片仍在同一段落里），再触发末尾空格或回车。
    editor.commands.insertContentAt(1, fence);
    editor.commands.setTextSelection(1 + fence.length);
    const pos = editor.state.selection.from;
    view.someProp('handleTextInput', fn => fn(view, pos, pos, gap, () => editor.state.tr));
    expect(editor.state.doc.firstChild!.type.name).toBe('paragraph');
    expect(editor.state.doc.firstChild!.textContent).toContain(fence);
    expect(imageNodes(host)).toEqual([{ src: 'a.png', alt: 'pic' }]);
    expect(blocked).toHaveBeenCalledTimes(1);
    expect(onToast).toHaveBeenCalledExactlyOnceWith(message);
  });

  it('H1-B 表格正向多格选区含图片时，setCodeBlock、toggleCodeBlock 和 Mod-Alt-c 全部拒绝并保留原文', () => {
    const { host, view, onToast } = setup('| 左列 | 右列 |\n| --- | --- |\n| ![pic](a.png) text | 普通文字 |');
    const { editor } = host;
    const blocked = vi.fn();
    view.dom.addEventListener(codeBlockImageBlockedEvent, blocked);
    const selectCells = () => {
      const cells = cellPositions(editor);
      // 从左格（含图片）向正右方选到右格，主选区落在右格。
      view.dispatch(view.state.tr.setSelection(CellSelection.create(view.state.doc, cells[2].pos, cells[3].pos)));
      expect(editor.state.selection).toBeInstanceOf(CellSelection);
      expect(editor.state.selection.ranges).toHaveLength(2);
    };
    const before = editor.state.doc;
    selectCells();
    expect(editor.commands.setCodeBlock()).toBe(false);
    selectCells();
    expect(editor.commands.toggleCodeBlock()).toBe(false);
    selectCells();
    view.dom.dispatchEvent(new KeyboardEvent('keydown', {
      key: 'c', code: 'KeyC', keyCode: 67, ctrlKey: true, altKey: true, bubbles: true, cancelable: true,
    }));
    expect(blocked).toHaveBeenCalledTimes(3);
    expect(onToast).toHaveBeenCalledTimes(3);
    expect(onToast).toHaveBeenLastCalledWith(message);
    // 文档、图片、单元格文字都原样保留。
    expect(editor.state.doc).toBe(before);
    expect(imageNodes(host)).toEqual([{ src: 'a.png', alt: 'pic' }]);
    const cells = cellPositions(editor);
    expect(cells[2].text).toContain('text');
    expect(cells[3].text).toBe('普通文字');
    editor.state.doc.descendants((node) => {
      if (node.type.name === 'tableCell') expect(node.firstChild!.type.name).toBe('paragraph');
    });
  });

  it('H1-B 表格选区不含图片时仍可正常转成代码块', () => {
    const { host, view, onToast } = setup('| 左列 | 右列 |\n| --- | --- |\n| 甲 | 乙 |');
    const { editor } = host;
    let cells = cellPositions(editor);
    view.dispatch(view.state.tr.setSelection(CellSelection.create(editor.state.doc, cells[2].pos, cells[3].pos)));
    expect(editor.commands.setCodeBlock()).toBe(true);
    expect(onToast).not.toHaveBeenCalled();
    cells = cellPositions(editor);
    expect(editor.state.doc.resolve(cells[2].pos).nodeAfter!.firstChild!.type.name).toBe('codeBlock');
    expect(editor.state.doc.resolve(cells[3].pos).nodeAfter!.firstChild!.type.name).toBe('codeBlock');

    // 单格选区且该格无图时，同一表格另一格有图片也不影响正常转换。
    host.setMarkdown('| 左列 | 右列 |\n| --- | --- |\n| ![pic](a.png) text | 普通文字 |');
    cells = cellPositions(editor);
    editor.commands.setTextSelection(cells[3].pos + 2);
    expect(editor.state.selection.ranges).toHaveLength(1);
    expect(editor.commands.toggleCodeBlock()).toBe(true);
    expect(onToast).not.toHaveBeenCalled();
    expect(imageNodes(host)).toEqual([{ src: 'a.png', alt: 'pic' }]);
    expect(cellPositions(editor)[2].text).toContain('text');
    expect(editor.state.doc.resolve(cells[3].pos).nodeAfter!.firstChild!.type.name).toBe('codeBlock');
  });
});

it('H2 复制行内代码与图片混排选区保留图片，纯行内代码仍只写纯文本', () => {
  const { host, view } = setup('`abc`![pic](a.png)`xyz`');
  const { editor } = host;
  vi.spyOn(view, 'coordsAtPos').mockReturnValue({ left: 0, right: 0, top: 0, bottom: 0 } as DOMRect);
  const copy = (from: number, to: number) => {
    const data = new Map<string, string>();
    const clipboardData = {
      files: [], clearData: () => data.clear(), setData: (key: string, value: string) => data.set(key, value),
      getData: (key: string) => data.get(key) ?? '',
    };
    editor.commands.setTextSelection({ from, to });
    const event = Object.assign(new Event('copy', { bubbles: true, cancelable: true }), { clipboardData });
    view.dom.dispatchEvent(event);
    return { data, prevented: event.defaultPrevented };
  };
  const mixed = copy(1, editor.state.doc.firstChild!.nodeSize - 1);
  expect(mixed.prevented).toBe(true);
  const html = mixed.data.get('text/html') ?? '';
  expect(html).toContain('<img');
  expect(html).toContain('a.png');
  expect(html).toContain('abc');
  expect(html).toContain('xyz');
  expect(mixed.data.get('text/plain')).toContain('abc');
  expect(mixed.data.get('text/plain')).toContain('xyz');

  host.setMarkdown('`abc`');
  const pure = copy(1, editor.state.doc.firstChild!.nodeSize - 1);
  expect(pure.prevented).toBe(true);
  expect(pure.data.get('text/html')).toBe('');
  expect(pure.data.get('text/plain')).toBe('abc');
});

it('H2-A 表格正向多格复制保留图片和行内代码等全部单元格内容', () => {
  const { host, view } = setup('| 左列 | 右列 |\n| --- | --- |\n| ![pic](a.png) left | `abc` |');
  const { editor } = host;
  const cells = cellPositions(editor);
  // 从左格（含图片）向正右方选到右格（含行内代码），主选区落在右格。
  view.dispatch(view.state.tr.setSelection(CellSelection.create(editor.state.doc, cells[2].pos, cells[3].pos)));
  expect(editor.state.selection).toBeInstanceOf(CellSelection);
  expect(editor.state.selection.ranges).toHaveLength(2);
  const data = new Map<string, string>();
  const clipboardData = {
    files: [], clearData: () => data.clear(), setData: (key: string, value: string) => data.set(key, value),
    getData: (key: string) => data.get(key) ?? '',
  };
  const event = Object.assign(new Event('copy', { bubbles: true, cancelable: true }), { clipboardData });
  view.dom.dispatchEvent(event);
  expect(event.defaultPrevented).toBe(true);
  const html = data.get('text/html') ?? '';
  expect(html).toContain('<img');
  expect(html).toContain('a.png');
  expect(html).toContain('left');
  expect(html).toContain('abc');
  const plain = data.get('text/plain') ?? '';
  expect(plain).toContain('left');
  expect(plain).toContain('abc');
});

describe('M4 原始 HTML 居中区域配对', () => {
  const centered = (host: ReturnType<typeof createBlueEditor>) =>
    [...host.editor.view.dom.children].map(el => el.classList.contains('blue-align-center'));

  it('内层普通 </div> 不会提前关闭外层居中 div，所有居中区域内的块保持居中', () => {
    const source = [
      '<div align="center">', '居中一', '<div>', '内层普通', '</div>', '仍在居中', '</div>', '外部',
    ].join('\n\n');
    const { host } = setup(source);
    expect(centered(host)).toEqual([false, true, true, true, true, true, false, false]);
    expect(host.getMarkdown()).toBe(`${source}\n`);
  });

  it('不同名的闭合标签不会关闭居中 div', () => {
    const source = ['<div align="center">', '段一', '</p>', '段二', '</div>', '外面'].join('\n\n');
    const { host } = setup(source);
    expect(centered(host)).toEqual([false, true, true, true, false, false]);
    expect(host.getMarkdown()).toBe(`${source}\n`);
  });

  it.each(['<div data-align="center">', '<div class="x" data-align="center">', '<p data-align="center">'])(
    '前缀属性 %s 不会被误判为居中', open => {
      const source = [open, '普通段', '</div>'].join('\n\n');
      const { host } = setup(source);
      expect(centered(host)).toEqual([false, false, false]);
      expect(host.getMarkdown()).toBe(`${source}\n`);
    });

  it.each(['<div align="center" />', '<div align="center"/>', '<p align="center" />', '<center />'])(
    '自闭合标签 %s 不开启居中区域', open => {
      const source = [open, '普通段', '</div>'].join('\n\n');
      const { host } = setup(source);
      expect(centered(host)).toEqual([false, false, false]);
      expect(host.getMarkdown()).toBe(`${source}\n`);
    });

  it('未闭合的居中 div 不会让后文整篇居中', () => {
    const source = ['<div align="center">', '第一段', '第二段'].join('\n\n');
    const { host } = setup(source);
    expect(centered(host)).toEqual([false, false, false]);
    expect(host.getMarkdown()).toBe(`${source}\n`);
  });

  it.each([
    ['<div align="center">', '</div>'],
    ["<div align='center'>", '</div>'],
    ['<div align=center>', '</div>'],
    ['<div id="top" class="hero" align="center">', '</div>'],
    ['<DIV ALIGN="CENTER">', '</DIV>'],
    ['<p align="center" class="lead">', '</p>'],
    ['<CENTER class="hero">', '</CENTER>'],
  ])('大小写、单双引号、无引号和附加属性 %s 均正常居中且原文不变', (open, close) => {
    const source = [open, '居中段落', close, '外面'].join('\n\n');
    const { host } = setup(source);
    expect(centered(host)).toEqual([false, true, false, false]);
    expect(host.getMarkdown()).toBe(`${source}\n`);
  });

  it.each(['<div title="align=center">', '<div title="a align=center b">', '<div title="a > align=center">'])(
    '属性值里出现 align=center 的普通 %s 不会被误判为居中', open => {
      const source = [open, '普通段', '</div>'].join('\n\n');
      const { host } = setup(source);
      expect(centered(host)).toEqual([false, false, false]);
      expect(host.getMarkdown()).toBe(`${source}\n`);
    });

  it('属性值内含 > 的合法居中标签也能识别，闭合标签允许尾随空格', () => {
    const source = ['<div title="a > b" align="center">', '居中段落', '</div >', '外面'].join('\n\n');
    const { host } = setup(source);
    expect(centered(host)).toEqual([false, true, false, false]);
    expect(host.getMarkdown()).toBe(`${source}\n`);
  });

  it('自闭合与未闭合的居中标签不会把后文纳入居中', () => {
    for (const open of ['<div align="center"/>', '<div align="center" />', '<center />', '<div align="center">']) {
      const source = [open, '普通段', '后文'].join('\n\n');
      const { host } = setup(source);
      expect(centered(host), open).toEqual([false, false, false]);
    }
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
    // 行内图片跟文字同段：选区改成动态定位第二段，避免依赖具体位置。
    let second = { from: 0, to: 0 };
    host.editor.state.doc.descendants((node, pos) => {
      if (node.isTextblock && node.textContent === '第二段要保留') second = { from: pos + 1, to: pos + 1 + node.content.size };
    });
    host.editor.commands.setTextSelection(second);
    expect(await complete()).toBe(true);
    expect(host.getMarkdown()).toBe('前甲![猫.png](assets/cat.png)乙\n\n第二段要保留\n');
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
  const cellImg = rows[1].querySelector('img[src]') as HTMLImageElement | null;
  expect(cellImg?.alt).toBe('猫');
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

describe('H1 内层开标签与正文同块的居中配对', () => {
  const centered = (host: ReturnType<typeof createBlueEditor>) =>
    [...host.editor.view.dom.children].map(el => el.classList.contains('blue-align-center'));
  const centeredParagraphs = (host: ReturnType<typeof createBlueEditor>) =>
    [...host.editor.view.dom.querySelectorAll('p.blue-align-center')].map(el => el.textContent);

  it('内层 <div>\\n内层\\n 与正文同块时仍入栈，甲/内层/乙居中，丙不居中', () => {
    const source = [
      '<div align=center>', '', '甲', '', '<div>', '内层', '', '</div>', '', '乙', '', '</div>', '', '丙',
    ].join('\n');
    const { host, view } = setup(source);
    expect(centered(host)).toEqual([false, true, true, true, true, false, false]);
    expect(centeredParagraphs(host)).toEqual(['甲', '乙']);
    expect(view.dom.querySelector('.raw-html-block.blue-align-center')?.textContent).toContain('内层');
    expect(view.dom.textContent).toContain('丙');
    expect(host.getMarkdown()).toBe(`${source}\n`);
  });

  it('外层居中未闭合时，内层普通标签消耗闭标签，甲/内层/后文都不居中', () => {
    const source = [
      '<div align=center>', '', '甲', '', '<div>', '内层', '', '后文', '', '</div>',
    ].join('\n');
    const { host, view } = setup(source);
    expect(centered(host)).toEqual([false, false, false, false, false]);
    expect(view.dom.querySelectorAll('.blue-align-center')).toHaveLength(0);
    for (const text of ['甲', '内层', '后文']) expect(view.dom.textContent).toContain(text);
    expect(host.getMarkdown()).toBe(`${source}\n`);
  });

  it('注释与 <pre> 块里的伪标签不干扰外层居中配对', () => {
    for (const pseudo of ['<!-- <div> -->', '<pre><div></pre>']) {
      const source = [
        '<div align="center">', '', '甲', '', pseudo, '', '乙', '', '</div>', '', '丙',
      ].join('\n');
      const { host } = setup(source);
      expect(centered(host), pseudo).toEqual([false, true, true, true, false, false]);
      expect(centeredParagraphs(host), pseudo).toEqual(['甲', '乙']);
      expect(host.getMarkdown()).toBe(`${source}\n`);
    }
  });

  it('同块自平衡的 <div>内层</div> 不会提前关闭外层居中', () => {
    const source = [
      '<div align="center">', '', '甲', '', '<div>内层</div>', '', '乙', '', '</div>', '', '丙',
    ].join('\n');
    const { host } = setup(source);
    expect(centered(host)).toEqual([false, true, true, true, false, false]);
    expect(centeredParagraphs(host)).toEqual(['甲', '乙']);
    expect(host.getMarkdown()).toBe(`${source}\n`);
  });

  it('连续结束标签 </div>\\n</div> 同块时正确关闭内层与外层，不弄丢也不越界', () => {
    const source = [
      '<div align=center>', '', '甲', '', '<div>', '内层', '', '</div>', '</div>', '', '乙',
    ].join('\n');
    const { host, view } = setup(source);
    // 结束块同时关闭内层普通 div 与外层居中 div，乙在区域外。
    expect(view.dom.children).toHaveLength(5);
    expect(centered(host)).toEqual([false, true, true, false, false]);
    expect(centeredParagraphs(host)).toEqual(['甲']);
    expect(view.dom.textContent).toContain('乙');
    expect(host.getMarkdown()).toBe(`${source}\n`);
  });

  it('嵌套居中区域共用连续结束块时内外两层都居中', () => {
    const source = [
      '<div align=center>', '', '甲', '', '<div align=center>', '', '乙', '', '</div>', '</div>', '', '丙',
    ].join('\n');
    const { host } = setup(source);
    expect(centered(host)).toEqual([false, true, true, true, false, false]);
    expect(centeredParagraphs(host)).toEqual(['甲', '乙']);
    expect(host.getMarkdown()).toBe(`${source}\n`);
  });

  it('开标签与文字同块时文字不丢且不误把后文居中', () => {
    const source = ['<div align=center>', '甲', '', '乙', '', '</div>', '', '丙'].join('\n');
    const { host, view } = setup(source);
    expect(centered(host)).toEqual([false, false, false, false]);
    for (const text of ['甲', '乙', '丙']) expect(view.dom.textContent).toContain(text);
    expect(host.getMarkdown()).toBe(`${source}\n`);
  });
});

describe('details 独立块内的代码示例不干扰外层居中配对', () => {
  const centered = (host: ReturnType<typeof createBlueEditor>) =>
    [...host.editor.view.dom.children].map(el => el.classList.contains('blue-align-center'));
  const centeredParagraphs = (host: ReturnType<typeof createBlueEditor>) =>
    [...host.editor.view.dom.querySelectorAll('p.blue-align-center')].map(el => el.textContent);
  const sourceOf = (body: string) => [
    '<div align=center>', '', '甲', '', '<details><summary>示例</summary>', '', body, '', '</details>', '', '乙', '', '</div>', '', '丙',
  ].join('\n');

  it.each([
    ['围栏代码', '```html\n<div>\n```'],
    ['行内代码', '`<div>`'],
  ])('%s：甲、折叠块、乙居中，丙不居中，折叠与代码完整且回写原文一致', (_name, body) => {
    const source = sourceOf(body);
    const { host, view } = setup(source);
    expect(centered(host)).toEqual([false, true, true, true, false, false]);
    expect(centeredParagraphs(host)).toEqual(['甲', '乙']);
    const blocks = [...view.dom.querySelectorAll('.raw-html-block')] as HTMLElement[];
    expect(blocks).toHaveLength(3);
    expect(blocks[0].classList.contains('blue-align-center')).toBe(false);
    expect(blocks[2].classList.contains('blue-align-center')).toBe(false);
    const detailsBlock = blocks[1];
    expect(detailsBlock.classList.contains('blue-align-center')).toBe(true);
    const details = detailsBlock.querySelector('details');
    expect(details).toBeTruthy();
    expect(details?.querySelector('summary')?.textContent).toBe('示例');
    expect(details?.querySelector('code')?.textContent).toContain('<div>');
    if (body.startsWith('```')) expect(details?.querySelector('pre code')).toBeTruthy();
    else expect(details?.querySelector('p code')).toBeTruthy();
    expect(view.dom.textContent).toContain('丙');
    expect(host.getMarkdown()).toBe(`${source}\n`);
  });

  it.each([
    ['围栏代码', '```html\n</details>\n<div>\n```'],
    ['行内代码', '`</details>`\n\n<div>'],
  ])('details 内%s里的伪 </details> 不会提前结束隔离，外层居中不丢', (_name, body) => {
    const source = sourceOf(body);
    const { host, view } = setup(source);
    expect(centered(host)).toEqual([false, true, true, true, false, false]);
    expect(centeredParagraphs(host)).toEqual(['甲', '乙']);
    expect(view.dom.textContent).toContain('丙');
    expect(host.getMarkdown()).toBe(`${source}\n`);
  });

  it.each([
    '<pre><!-- </pre><div> --></pre>',
    '<pre><span title="</pre>"><div></span></pre>',
  ])('伪标签块 %s 不把内部 <div> 入栈，外层居中区域完整', (pseudo) => {
    const source = ['<div align="center">', '', '甲', '', pseudo, '', '乙', '', '</div>', '', '丙'].join('\n');
    const { host, view } = setup(source);
    expect(centered(host)).toEqual([false, true, true, true, false, false]);
    expect(centeredParagraphs(host)).toEqual(['甲', '乙']);
    expect(view.dom.textContent).toContain('丙');
    expect(host.getMarkdown()).toBe(`${source}\n`);
  });
});
