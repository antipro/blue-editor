import { afterEach, expect, it, vi } from 'vitest';
import { strFromU8, unzipSync } from 'fflate';
import { loadEngine, renderDiagram } from '../../services/mermaid.worker';
import { cleanDiagram } from '../../services/mermaidSvg';
import { exportDocxBytes } from '../../services/publish';
import * as png from '../../services/mermaidPng';
import { closeHistory, undoDepth } from '@tiptap/pm/history';
import { createBlueEditor } from '../createEditor';
import { lowlight } from '../extensions';
import { insertMermaid, MERMAID_EXAMPLE } from '../mermaidInsert';
import * as markdownService from '../../services/markdown';
import * as engine from '../../services/mermaid';
import * as colors from '../../services/mermaidTheme';
import * as diagramExport from '../../services/diagramExport';
import * as viewer from '../../ui/diagramViewer';
import { clampDiagramZoom, diagramScale, stepDiagramZoom } from '../../services/mermaidZoom';

const md = '```MeRmAiD\nflowchart LR\n A-->B\n```';
const frame = { svg: '<svg xmlns="http://www.w3.org/2000/svg"><text>测试帧</text></svg>', width: 20, height: 10, diagramType: 'flowchart' };
let host: ReturnType<typeof createBlueEditor>;
function setup(text = md, withToast = true) {
  vi.useFakeTimers();
  let tab = '1';
  const onChange = vi.fn(), onToast = vi.fn();
  const render = vi.spyOn(engine, 'renderMermaid').mockResolvedValue({ ok: true, frame });
  const theme = { key: '浅色', variables: {} };
  vi.spyOn(colors, 'readDiagramTheme').mockReturnValue(theme);
  const subscribe = vi.spyOn(colors, 'subscribeDiagramTheme').mockReturnValue(vi.fn());
  const div = () => document.createElement('div');
  const element = document.body.appendChild(div());
  host = createBlueEditor({ element, scrollContainer: div(), slashMenuEl: div(), tableBarEl: div(), bubbleBarEl: div(),
    getDocPath: () => null, getTabId: () => tab, isTypewriter: () => false, isFocusMode: () => false,
    onChange, onSelectionChange: vi.fn(), onOpenCard: vi.fn(), onOpenLink: vi.fn(),
    onToast: withToast ? onToast : undefined as unknown as (msg: string) => void });
  host.setMarkdown(text);
  const { editor } = host;
  // jsdom 没有文字布局，记录 ProseMirror 的滚动请求，实际位置在浏览器里验证。
  const scrollToCaret = vi.fn(() => true);
  editor.view.setProps({ handleScrollToSelection: scrollToCaret });
  const dom = editor.view.dom;
  const pre = dom.querySelector('pre')!;
  const toggle = dom.querySelector<HTMLButtonElement>('.blue-diagram-toggle');
  return { dom, pre, toggle, editor, scrollToCaret, onChange, onToast, render, switchTab: () => { tab = '2'; },
    changeTheme: (variables: Record<string, string> = {}) => subscribe.mock.calls[0][0]({ key: '深色', variables }) };
}
afterEach(() => {
  host?.destroy();
  document.body.replaceChildren();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function selectText(text: string) {
  const { editor } = host;
  let from = -1;
  editor.state.doc.descendants((node, pos) => { if (node.text === text) from = pos; });
  expect(from).toBeGreaterThan(0);
  editor.commands.setTextSelection(from + text.length);
  return { from, to: from + text.length };
}

it.each(['空格', '非空格', '表头', '跨段复制', '图表标记', '纯文本反引号', '纯文本波浪线',
  'VS Code 空格', 'VS Code 非空格', 'VS Code 表头', 'span 空格'])(
  '%s 粘贴图表时保留选区和表格，保存重开不串行', kind => {
    const { dom, editor, onToast, onChange } = setup(kind === '跨段复制' ? `开头\n\n${md}\n\n结尾` : md);
    const data = new Map<string, string>();
    const clipboardData = {
      files: [], clearData: () => data.clear(), setData: (key: string, value: string) => data.set(key, value),
      getData: (key: string) => data.get(key) ?? '',
    };
    const dispatch = (type: string) => dom.dispatchEvent(Object.assign(new Event(type, { bubbles: true, cancelable: true }), { clipboardData }));
    if (kind.startsWith('VS Code')) {
      data.set('text/plain', MERMAID_EXAMPLE);
      data.set('vscode-editor-data', JSON.stringify({ mode: 'mermaid' }));
    } else if (kind === 'span 空格') {
      data.set('text/html', `<pre><span class="language-mermaid">${MERMAID_EXAMPLE}</span></pre>`);
    } else if (kind.startsWith('纯文本')) data.set('text/plain', kind.endsWith('波浪线') ? md.replaceAll('```', '~~~~') : md);
    else if (kind === '图表标记') data.set('text/html', '<div data-blue-diagram="mermaid">图表</div>');
    else {
      editor.commands.selectAll();
      dispatch('copy');
      expect(data.get('text/html')).toMatch(/language-mermaid/i);
      if (kind === '跨段复制') expect(data.get('text/html')).toMatch(/开头[\s\S]*结尾/);
    }
    const left = kind === '空格' || kind.endsWith(' 空格') ? '' : '前后';
    host.setMarkdown(`| 甲乙 | 丙 |\n| --- | --- |\n| ${left} | 末尾 |`);
    if (!left) {
      editor.state.doc.descendants((node, pos) => {
        if (node.type.name === 'tableCell' && !node.textContent) editor.commands.setTextSelection(pos + 2);
      });
    } else {
      const { from } = selectText(kind.endsWith('表头') ? '甲乙' : left);
      editor.commands.setTextSelection(kind === '跨段复制' ? { from, to: from + 1 } : from + 1);
    }
    const { doc, selection } = editor.state;
    onChange.mockClear();
    expect(dispatch('paste')).toBe(false);
    expect(onToast).toHaveBeenCalledExactlyOnceWith('请把光标移到正文再粘贴图表');
    expect(onChange).not.toHaveBeenCalled();
    expect(editor.state.selection.eq(selection)).toBe(true);
    expect(editor.state.doc).toBe(doc);
    const saved = host.getMarkdown();
    host.setMarkdown(saved);
    expect(editor.state.doc.eq(doc)).toBe(true);
    expect([...dom.querySelectorAll('tr')].map(row => [...row.cells].map(cell => cell.textContent))).toEqual([['甲乙', '丙'], [left, '末尾']]);
    if (kind === 'VS Code 空格' || kind === 'span 空格') {
      host.setMarkdown('');
      expect(dispatch('paste')).toBe(false);
      expect(editor.state.doc.firstChild?.type.name).toBe('codeBlock');
      expect(editor.state.doc.firstChild?.attrs.language).toBe('mermaid');
      expect(editor.state.doc.firstChild?.textContent).toBe(MERMAID_EXAMPLE);
      expect(onToast).toHaveBeenCalledTimes(1);
    }
  });

it.each(['甲乙', '前后'])('直接向 %s 写入图表的事务也会被拒绝', text => {
  const { editor, onChange, onToast } = setup('| 甲乙 | 丙 |\n| --- | --- |\n| 前后 | 末尾 |');
  const { from } = selectText(text);
  editor.commands.setTextSelection(from + 1);
  const { doc, selection, schema, tr } = editor.state;
  const diagram = schema.nodes.codeBlock.create({ language: 'MeRmAiD' }, schema.text(MERMAID_EXAMPLE));
  editor.view.dispatch(tr.replaceSelectionWith(diagram));
  expect(editor.state.doc).toBe(doc);
  expect(editor.state.selection.eq(selection)).toBe(true);
  expect(onChange).not.toHaveBeenCalled();
  expect(onToast).toHaveBeenCalledExactlyOnceWith('请把光标移到正文再粘贴图表');
});

it('载入旧表格内的图表后可编辑、删除、撤销和恢复，但不能再插入相同图表', () => {
  vi.spyOn(markdownService, 'markdownToEditorHtml').mockReturnValueOnce(
    '<table><tbody><tr><td><pre><code class="language-mermaid">原图</code></pre></td></tr></tbody></table>');
  const { editor, onToast } = setup('旧文档');
  const { from } = selectText('原图');
  editor.view.dispatch(editor.state.tr.insertText('改', from));
  expect(editor.state.doc.textContent).toBe('改原图');
  const pos = from - 1;
  const diagram = editor.state.doc.nodeAt(pos)!;
  expect(diagram.type.name).toBe('codeBlock');
  editor.view.dispatch(closeHistory(editor.state.tr).delete(pos, pos + diagram.nodeSize));
  expect(editor.state.doc.textContent).toBe('');
  expect(editor.commands.undo()).toBe(true);
  expect(editor.state.doc.textContent).toBe('改原图');
  expect(editor.commands.redo()).toBe(true);
  expect(editor.state.doc.textContent).toBe('');
  editor.commands.undo();
  expect(onToast).not.toHaveBeenCalled();
  editor.view.dispatch(editor.state.tr.insert(pos, diagram));
  expect(editor.state.doc.textContent).toBe('改原图');
  expect(onToast).toHaveBeenCalledTimes(1);
});

it('单元格普通文字的物理换行保存为换行标签', () => {
  const { editor, dom } = setup('| 甲 | 乙 |\n| --- | --- |\n| 前后 | 末尾 |');
  const { from } = selectText('前后');
  editor.view.dispatch(editor.state.tr.insertText('\n', from + 1));
  const saved = host.getMarkdown();
  expect(saved).toContain('前<br>后');
  host.setMarkdown(saved);
  expect(dom.querySelectorAll('tr')).toHaveLength(2);
  expect([...dom.querySelectorAll('td')].map(cell => cell.textContent)).toEqual(['前后', '末尾']);
  expect(host.getMarkdown()).toBe(saved);
});

it.each(['甲', '前后'])('表格中的 %s 拒绝命令和斜杠插图，重开及 Word 保留原表和正文图', async text => {
  const { editor, dom } = setup('| 甲 | 乙 |\n| --- | --- |\n| 前后 | 末尾 |\n\n' + md);
  const failed = vi.fn();
  dom.addEventListener('blue-diagram-insert-failed', failed);
  const range = selectText(text);
  editor.commands.setTextSelection(range.from + 1);
  expect(insertMermaid(editor)).toBe(false);
  editor.commands.insertContent('/mermaid');
  const { selection, doc } = editor.state;
  expect(insertMermaid(editor, { from: selection.from - 8, to: selection.to })).toBe(false);
  expect(failed).toHaveBeenCalledTimes(2);
  expect(editor.state.selection.eq(selection)).toBe(true);
  expect(editor.state.doc).toBe(doc);
  const markdown = host.getMarkdown();
  expect(markdown).toContain('/mermaid');
  host.setMarkdown(markdown);
  expect(dom.querySelectorAll('tr')).toHaveLength(2);
  expect(dom.querySelectorAll('table pre')).toHaveLength(0);
  expect(dom.querySelectorAll('[data-blue-diagram]')).toHaveLength(1);
  expect(host.getMarkdown()).toBe(markdown);
  vi.useRealTimers();
  const bytes = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII='), c => c.charCodeAt(0));
  vi.spyOn(png, 'diagramPng').mockResolvedValue({ bytes, width: 1, height: 1 });
  const xml = strFromU8(unzipSync(await exportDocxBytes(host.getMarkdown(), null))['word/document.xml']);
  expect(xml.match(/<w:tr>/g)).toHaveLength(2);
  expect(xml).toContain('/mermaid');
  expect(xml).toContain('w:drawing');
});

it.each(['```mermaid', '~~~MeRmAiD'])('表格中手写 %s 和语言下拉都不能建图', fence => {
  const { editor, dom } = setup('| 甲 | 乙 |\n| --- | --- |\n| 前后 | 末尾 |');
  selectText('前后');
  editor.commands.setTextSelection({ from: editor.state.selection.from - 2, to: editor.state.selection.from });
  editor.commands.insertContent(fence);
  const pos = editor.state.selection.from;
  editor.view.someProp('handleTextInput', fn => fn(editor.view, pos, pos, ' ', () => editor.state.tr));
  expect(editor.state.selection.$from.parent.type.name).toBe('paragraph');
  expect(editor.state.selection.$from.parent.textContent).toBe(fence);
  editor.commands.setCodeBlock({ language: 'js' });
  const scroll = HTMLElement.prototype.scrollIntoView;
  HTMLElement.prototype.scrollIntoView = vi.fn();
  try {
    dom.querySelector<HTMLButtonElement>('td .code-lang-btn').click();
    const opt = [...dom.querySelectorAll('.code-lang-opt')].find(el => el.textContent.includes('Mermaid'));
    opt.dispatchEvent(new MouseEvent('mousedown'));
    expect(editor.state.selection.$from.parent.attrs.language).toBe('js');
    expect(dom.querySelector('[data-blue-diagram]')).toBeNull();
  } finally { HTMLElement.prototype.scrollIntoView = scroll; }
});

it.each([true, false])('整篇恢复及撤销重做只显示当前版本的图，初始有效 %s', async valid => {
  const real = await loadEngine();
  // 先等真实引擎加载插件并绘制完两版，再用虚拟时钟控制编辑器的防抖。
  const draw = async (source: string): Promise<engine.DiagramResult> => {
    const result = await renderDiagram(real, source, colors.paperDiagramTheme(), Date.now());
    if (result.ok === false) return result;
    const { svg, width, height, diagramType } = result.frame;
    return { ok: true, frame: { ...cleanDiagram(svg, width, height), diagramType } };
  };
  const broken = md.replace('A-->B', 'X[未核对');
  const goodResult = await draw('flowchart LR\n A-->B');
  const badResult = await draw('flowchart LR\n X[未核对');
  expect(badResult).toMatchObject({ ok: false, reason: 'syntax' });
  const { editor, dom, render } = setup('开始');
  render.mockImplementation(async source => source.includes('未核对') ? badResult : goodResult);
  const check = async (ok: boolean) => {
    await vi.advanceTimersByTimeAsync(300);
    expect(host.getMarkdown()).toContain(ok ? 'A-->B' : '未核对');
    expect(!!dom.querySelector('.blue-diagram svg')).toBe(ok);
    if (!ok) {
      expect(dom.querySelector('pre').hidden).toBe(false);
      if (badResult.ok === false) expect(dom.querySelector('.blue-diagram-status').textContent).toBe(badResult.message);
    }
  };
  host.setMarkdown(valid ? md : broken);
  await check(valid);
  host.replaceMarkdownUndoable(valid ? broken : md);
  await check(!valid);
  expect(editor.commands.undo()).toBe(true);
  await check(valid);
  expect(editor.commands.redo()).toBe(true);
  await check(!valid);
});

it('只认完整语言名，大小写均为纯文本', () => {
  for (const lang of ['mermaid', 'MeRmAiD', 'MERMAID']) {
    expect(engine.isMermaidLanguage(lang)).toBe(true);
    expect(lowlight.registered(lang)).toBe(true);
    expect(lowlight.highlight(lang, 'A{color:red}').children).toEqual([{ type: 'text', value: 'A{color:red}' }]);
  }
  for (const lang of ['mmd', 'mermaid2', 'mermaid-js', null]) expect(engine.isMermaidLanguage(lang)).toBe(false);
});
it('首块默认看图，点图编辑，完成时选中唯一的块，换肤不写入历史', async () => {
  const { editor, dom, pre, toggle, onChange, changeTheme, render } = setup();
  await vi.advanceTimersByTimeAsync(0);
  expect(pre.hidden).toBe(true);
  expect(dom.querySelector('[data-blue-diagram="mermaid"] > pre > code')).toBe(pre.firstChild);
  dom.querySelector<HTMLElement>('.blue-diagram')!.click();
  expect(pre.hidden).toBe(false);
  toggle.click();
  expect(pre.hidden).toBe(true);
  expect(editor.state.selection.from).toBe(0);
  expect(document.activeElement).toBe(toggle);
  changeTheme();
  await vi.advanceTimersByTimeAsync(0);
  expect(render.mock.calls.at(-1)[1].theme.key).toBe('深色');
  expect(dom.querySelector('.blue-diagram svg')).toBeTruthy();
  expect(host.getMarkdown()).not.toContain('测试帧');
  expect(undoDepth(editor.state)).toBe(0);
  expect(onChange).not.toHaveBeenCalled();
});
it.each(['点图', '编辑按钮'])('%s 和重复进入先聚焦，再把插入点放到可见的源码里', async entry => {
  const { editor, dom, pre, toggle, scrollToCaret } = setup('前言\n\n' + md);
  await vi.advanceTimersByTimeAsync(0);
  const code = pre.querySelector('code')!;
  const preview = dom.querySelector<HTMLElement>('.blue-diagram')!;
  const target = entry === '点图' ? preview : toggle;
  const focused: boolean[] = [];
  editor.on('transaction', ({ transaction }) => {
    if (transaction.selectionSet && !pre.hidden) focused.push(editor.view.hasFocus());
  });
  for (let i = 0; i < 2; i++) {
    expect(pre.hidden).toBe(true);
    target.focus();
    target.click();
    expect(pre.hidden).toBe(false);
    expect(document.activeElement).toBe(dom);
    expect(editor.view.hasFocus()).toBe(true);
    const sel = window.getSelection()!;
    expect(sel.rangeCount).toBe(1);
    expect(sel.isCollapsed).toBe(true);
    expect(code.contains(sel.anchorNode)).toBe(true);
    expect(code.contains(sel.focusNode)).toBe(true);
    expect(sel.anchorOffset).toBe(0);
    expect(scrollToCaret).toHaveBeenCalledTimes(i + 1);
    toggle.click();
  }
  expect(focused).toEqual([true, true]);
  expect(undoDepth(editor.state)).toBe(0);
});

it.each(['.blue-diagram', '.blue-diagram-toggle'])('通过 %s 切到第二张图，先折叠第一张的长源码再滚到光标', entry => {
  const long = md.replace(' A-->B', ' %% 注释\n'.repeat(38) + ' A-->B');
  const { dom, editor, scrollToCaret } = setup(`${long}\n\n${md}`);
  const [first, second] = dom.querySelectorAll('pre');
  const [open, next] = dom.querySelectorAll<HTMLElement>(entry);
  open.click();
  expect(first.hidden).toBe(false);
  expect(second.hidden).toBe(true);
  const atScroll: boolean[][] = [];
  scrollToCaret.mockImplementation(() => {
    atScroll.push([first.hidden, second.hidden, second.contains(window.getSelection()!.anchorNode)]);
    return true;
  });
  next.click();
  expect(atScroll).toEqual([[true, false, true]]);
  expect(editor.state.selection.from).toBe(editor.state.doc.firstChild.nodeSize + 1);
  expect(undoDepth(editor.state)).toBe(0);
});

it('重复点图时保留源码中的插入点，选中文字时收起到选区活动端', () => {
  const { editor, dom, pre, scrollToCaret } = setup();
  const preview = dom.querySelector<HTMLElement>('.blue-diagram')!;
  preview.click();
  editor.commands.setTextSelection(5);
  preview.click();
  expect(window.getSelection()!.anchorOffset).toBe(4);
  editor.commands.setTextSelection({ from: 3, to: 8 });
  preview.click();
  const sel = window.getSelection()!;
  expect(sel.isCollapsed).toBe(true);
  expect(sel.anchorNode).toBe(pre.querySelector('code')!.firstChild);
  expect(sel.anchorOffset).toBe(7);
  expect(editor.state.selection.from).toBe(8);
  expect(scrollToCaret).toHaveBeenCalledTimes(3);
});

it('点图不抢焦点，拖动预览或横向滚动条不展开源码', () => {
  const { dom, pre } = setup();
  const preview = dom.querySelector<HTMLElement>('.blue-diagram')!;
  Object.defineProperties(preview, { clientWidth: { value: 200 }, clientHeight: { value: 100 } });
  const press = (y: number) => {
    preview.dispatchEvent(new PointerEvent('pointerdown', { clientX: 10, clientY: y }));
    return preview.dispatchEvent(new MouseEvent('mousedown', { clientX: 10, clientY: y, cancelable: true }));
  };
  const click = (y: number) => preview.dispatchEvent(new MouseEvent('click', { clientX: 10, clientY: y }));
  expect(press(102)).toBe(true);
  click(102);
  expect(pre.hidden).toBe(true);
  expect(press(20)).toBe(false);
  preview.dispatchEvent(new PointerEvent('pointermove', { clientX: 25, clientY: 20 }));
  click(20);
  expect(pre.hidden).toBe(true);
  expect(press(20)).toBe(false);
  click(20);
  expect(pre.hidden).toBe(false);
});

it('查找切换和关闭只清除临时展开，移出光标折叠', () => {
  const { editor, dom, pre, toggle } = setup(md + '\n\n' + md + '\n\n结尾');
  const next = editor.state.doc.firstChild.nodeSize + 1;
  const scroll = HTMLElement.prototype.scrollIntoView;
  HTMLElement.prototype.scrollIntoView = vi.fn();
  try {
    host.showFindMatch({ from: 1, to: 4 });
    expect(pre.hidden).toBe(false);
    host.showFindMatch({ from: next, to: next + 3 });
    expect(pre.hidden).toBe(true);
    expect(dom.querySelectorAll('pre')[1].hidden).toBe(false);
    toggle.click();
    host.showFindMatch(null);
    expect(pre.hidden).toBe(false);
    expect(dom.querySelectorAll('pre')[1].hidden).toBe(true);
    editor.commands.setTextSelection(editor.state.doc.content.size - 1);
    expect(pre.hidden).toBe(true);
  } finally { HTMLElement.prototype.scrollIntoView = scroll; }
});
it('中文组合输入先展开，结束后等待 260ms，保存和撤销只含源码', async () => {
  const { editor, dom, pre, render } = setup();
  await vi.advanceTimersByTimeAsync(0);
  dom.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
  expect(pre.hidden).toBe(false);
  editor.commands.insertContent('中文');
  await vi.advanceTimersByTimeAsync(500);
  expect(render).toHaveBeenCalledTimes(1);
  dom.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
  await vi.advanceTimersByTimeAsync(259);
  expect(render).toHaveBeenCalledTimes(1);
  expect(host.getMarkdown()).toContain('中文');
  await vi.advanceTimersByTimeAsync(1);
  expect(render).toHaveBeenCalledTimes(2);
  editor.commands.undo();
  expect(host.getMarkdown()).not.toMatch(/中文|svg|测试帧/);
});
it('180ms 后才显示等待提示，暂停后不回写，恢复时重新绘制', async () => {
  const { render, dom, pre } = setup();
  render.mockImplementationOnce(() => new Promise(() => {}));
  await vi.advanceTimersByTimeAsync(179);
  const status = dom.querySelector('.blue-diagram-status');
  expect(status.textContent).toBe('');
  await vi.advanceTimersByTimeAsync(1);
  expect(status.textContent).toBe('正在绘图…');
  host.pauseDiagrams();
  expect(render.mock.calls[0][1].signal.aborted).toBe(true);
  host.setMarkdown(md);
  await vi.advanceTimersByTimeAsync(0);
  expect(dom.querySelector('.blue-diagram svg')).toBeTruthy();
  expect(pre.hidden).toBe(true);
});
it('跨块选区只临时显示源码，恢复历史后不复用旧帧', async ({ onTestFinished }) => {
  if (!Range.prototype.getBoundingClientRect) {
    Object.defineProperty(Range.prototype, 'getBoundingClientRect', {
      configurable: true, value: () => new DOMRect(),
    });
    onTestFinished(() => { Reflect.deleteProperty(Range.prototype, 'getBoundingClientRect'); });
  }
  const { editor, dom, pre, render } = setup(md + '\n\n结尾');
  await vi.advanceTimersByTimeAsync(0);
  // jsdom 不实现文字范围的布局测量，跨段选区会触发浮动工具栏定位。
  vi.spyOn(editor.view, 'coordsAtPos').mockReturnValue({ left: 0, right: 0, top: 0, bottom: 0 });
  editor.commands.setTextSelection({ from: 2, to: editor.state.doc.content.size - 1 });
  expect(pre.hidden).toBe(false);
  editor.commands.setTextSelection(editor.state.doc.content.size - 1);
  expect(pre.hidden).toBe(true);
  render.mockResolvedValue({ ok: false, reason: 'syntax', message: '请检查' });
  host.replaceMarkdownUndoable(md.replace('A-->B', '错误'));
  await vi.advanceTimersByTimeAsync(0);
  expect(dom.querySelector('.blue-diagram svg')).toBeNull();
  expect(dom.querySelector('pre').hidden).toBe(false);
});
it('从长图源码首行插图，先折叠旧源码再定位新图一次', () => {
  const source = md.replace(' A-->B', ' A-->B\n'.repeat(39).trimEnd());
  const { editor, dom, pre, toggle } = setup(source + '\n\n正文'.repeat(45));
  toggle.click();
  expect(pre.hidden).toBe(false);
  expect(editor.state.selection.from).toBe(1);
  const scroll = HTMLElement.prototype.scrollIntoView;
  const calls: unknown[] = [];
  HTMLElement.prototype.scrollIntoView = function (options) {
    calls.push([this, pre.hidden, this.hidden, options]);
  };
  try {
    expect(insertMermaid(editor)).toBe(true);
    const next = dom.querySelectorAll('pre')[1];
    expect(calls).toEqual([[next, true, false, { block: 'nearest', inline: 'nearest' }]]);
    expect(next.querySelector('code')!.contains(window.getSelection()!.anchorNode)).toBe(true);
  } finally { HTMLElement.prototype.scrollIntoView = scroll; }
});
it('空段插入后即使光标坐标没有变化也展开源码，再滚到插入点', () => {
  const { editor, dom } = setup('');
  const scroll = HTMLElement.prototype.scrollIntoView;
  const revealed: HTMLElement[] = [];
  HTMLElement.prototype.scrollIntoView = function () {
    if (!this.hidden) revealed.push(this);
  };
  try {
    expect(insertMermaid(editor)).toBe(true);
    const pre = dom.querySelector('pre')!;
    expect(revealed).toContain(pre);
    expect(pre.hidden).toBe(false);
    // 图标化后状态语义在 aria-label 上（编辑中 = 完成）。
    expect(dom.querySelector('.blue-diagram-toggle').getAttribute('aria-label')).toBe('完成');
    expect(editor.view.hasFocus()).toBe(true);
    expect(pre.querySelector('code')!.contains(window.getSelection()!.anchorNode)).toBe(true);
  } finally { HTMLElement.prototype.scrollIntoView = scroll; }
});
it.each(['```MeRmAiD', '~~~MERMAID'])('手写 %s 保留拼写并展开', fence => {
  const { editor, dom } = setup('');
  editor.commands.insertContent(fence);
  const pos = editor.state.selection.from;
  editor.view.someProp('handleTextInput', fn => fn(editor.view, pos, pos, ' ', () => editor.state.tr));
  expect(editor.state.doc.firstChild.attrs.language).toBe(fence.slice(3));
  expect(dom.querySelector('.blue-diagram-toggle').getAttribute('aria-label')).toBe('完成');
});
it('中文搜索不追加自定义语言，重复选择保持混写和原文', () => {
  const { dom, onChange } = setup();
  const scroll = HTMLElement.prototype.scrollIntoView;
  HTMLElement.prototype.scrollIntoView = vi.fn();
  try {
    dom.querySelector<HTMLButtonElement>('.code-lang-btn').click();
    const input = dom.querySelector('input');
    input.value = '流程图';
    input.dispatchEvent(new Event('input'));
    const options = dom.querySelectorAll('.code-lang-opt');
    expect(options).toHaveLength(1);
    expect(options[0].textContent).toBe('Mermaid 流程图');
    options[0].dispatchEvent(new MouseEvent('mousedown'));
    expect(onChange).not.toHaveBeenCalled();
    expect(host.editor.state.doc.firstChild.attrs.language).toBe('MeRmAiD');
  } finally { HTMLElement.prototype.scrollIntoView = scroll; }
});
it('普通语言互转保留正文，切回时移除所有图表控件', () => {
  const { editor, dom, pre } = setup(md.replace('MeRmAiD', 'text'));
  const text = pre.textContent;
  editor.commands.updateAttributes('codeBlock', { language: 'mermaid' });
  expect(dom.querySelector('.blue-diagram-toggle')?.getAttribute('aria-label')).toBe('完成');
  editor.commands.updateAttributes('codeBlock', { language: 'plaintext' });
  expect(dom.querySelector('[data-blue-diagram], .blue-diagram')).toBeNull();
  expect(pre.hidden).toBe(false);
  expect(pre.textContent).toBe(text);
});
it('出错保留同块旧图，换标签后清空，迟到的结果不覆盖新文档', async () => {
  const { editor, dom, render, switchTab } = setup();
  await vi.advanceTimersByTimeAsync(0);
  render.mockResolvedValue({ ok: false, reason: 'syntax', message: '第 2 行附近的写法有误，请检查' });
  editor.commands.insertContent('错');
  await vi.advanceTimersByTimeAsync(260);
  expect(dom.querySelector('.blue-diagram svg')).toBeTruthy();
  expect(dom.querySelector('.blue-diagram-status').textContent).toContain('图表还没更新');
  let resolve: (result: engine.DiagramResult) => void;
  render.mockImplementationOnce(() => new Promise(done => { resolve = done; }));
  editor.commands.insertContent('旧');
  await vi.advanceTimersByTimeAsync(260);
  switchTab();
  host.setMarkdown(md);
  resolve({ ok: true, frame });
  await vi.advanceTimersByTimeAsync(0);
  expect(dom.querySelector('.blue-diagram svg')).toBeNull();
  expect(dom.querySelector('pre').hidden).toBe(false);
  expect(dom.querySelector('.blue-diagram-status').textContent).toContain('第 2 行');
});

it.each(['ctrlKey', 'metaKey'] as const)('图表预览上按 %s 滚轮只缩放图表，不拦截普通滚动也不改正文字号', async modifier => {
  const { dom } = setup();
  await vi.advanceTimersByTimeAsync(0);
  const preview = dom.querySelector<HTMLElement>('.blue-diagram')!;
  const zoomText = dom.querySelector('.blue-diagram-zoom-val')!;
  const bubbled = vi.fn();
  dom.addEventListener('wheel', bubbled);
  const send = (init: WheelEventInit) => {
    const event = new WheelEvent('wheel', { bubbles: true, cancelable: true, ...init });
    const notCanceled = preview.dispatchEvent(event);
    return { event, notCanceled };
  };
  expect(zoomText.textContent).toBe('100%');
  const modify = modifier === 'ctrlKey' ? { ctrlKey: true } : { metaKey: true };
  const zoomIn = send({ deltaY: -100, ...modify });
  expect(zoomIn.notCanceled).toBe(false);
  expect(zoomIn.event.defaultPrevented).toBe(true);
  expect(bubbled).not.toHaveBeenCalled();
  expect(zoomText.textContent).toBe('120%');
  // deltaY 为 0 时仍拦住默认行为与冒泡，但不修改缩放比例。
  const zero = send({ deltaY: 0, ...modify });
  expect(zero.event.defaultPrevented).toBe(true);
  expect(bubbled).not.toHaveBeenCalled();
  expect(zoomText.textContent).toBe('120%');
  // 未按 Ctrl/⌘ 的普通滚轮继续冒泡交给外层滚动。
  const normal = send({ deltaY: 100 });
  expect(normal.event.defaultPrevented).toBe(false);
  expect(bubbled).toHaveBeenCalledTimes(1);
  expect(zoomText.textContent).toBe('120%');
});

it('同一代码块反复切换 Mermaid 与普通语言不会累积布局监听器', () => {
  const { editor, dom } = setup('```js\nconst a = 1\n```');
  const wrap = dom.querySelector<HTMLElement>('.code-block-wrap')!;
  const active = new Set<EventListenerOrEventListenerObject>();
  const add = EventTarget.prototype.addEventListener.bind(wrap);
  const remove = EventTarget.prototype.removeEventListener.bind(wrap);
  wrap.addEventListener = ((type: string, listener: EventListenerOrEventListenerObject | null, options?: AddEventListenerOptions | boolean) => {
    if (type === 'blue-diagram-layout' && listener) active.add(listener);
    add(type, listener, options);
  }) as typeof wrap.addEventListener;
  wrap.removeEventListener = ((type: string, listener: EventListenerOrEventListenerObject | null, options?: EventListenerOptions | boolean) => {
    if (type === 'blue-diagram-layout' && listener) active.delete(listener);
    remove(type, listener, options);
  }) as typeof wrap.removeEventListener;
  for (let round = 0; round < 3; round++) {
    editor.commands.updateAttributes('codeBlock', { language: 'mermaid' });
    expect(active.size).toBe(1);
    editor.commands.updateAttributes('codeBlock', { language: 'plaintext' });
    expect(active.size).toBe(0);
  }
});

// jsdom 不计算布局，手动给定预览区可用宽度并去掉内边距，让适宽比例按真实容器计算。
function sizePreview(dom: HTMLElement) {
  const preview = dom.querySelector<HTMLElement>('.blue-diagram')!;
  Object.defineProperties(preview, {
    clientWidth: { value: 600, configurable: true },
    clientHeight: { value: 100, configurable: true },
  });
  preview.style.padding = '0px';
  return preview;
}

async function wideSetup(width = 12000) {
  const ctx = setup();
  ctx.render.mockResolvedValue({ ok: true, frame: { ...frame, width, height: 1000 } });
  const preview = sizePreview(ctx.dom);
  await vi.advanceTimersByTimeAsync(0);
  const zoomValue = ctx.dom.querySelector('.blue-diagram-zoom-val')!;
  const act = (name: 'fit' | 'in' | 'out') => {
    [...ctx.dom.querySelectorAll<HTMLButtonElement>('.blue-diagram-zoom button')]
      .find(button => button.dataset.act === name)!.click();
  };
  return { ...ctx, preview, zoomValue, act };
}

it('缩放计算支持传入更小的下限，默认下限仍为 20%', () => {
  const box = document.createElement('div');
  expect(clampDiagramZoom(0.05)).toBe(0.2);
  expect(clampDiagramZoom(0.01, 0.05)).toBe(0.05);
  expect(diagramScale(box, 100, 0.05)).toBe(0.2);
  expect(diagramScale(box, 100, 0.05, 0.01)).toBe(0.05);
  expect(stepDiagramZoom(0.05, -1)).toBe(0.2);
  expect(stepDiagramZoom(0.05, -1, 0.05)).toBe(0.05);
  expect(stepDiagramZoom(0.05, 1, 0.05)).toBeCloseTo(0.06);
});

it('超宽图适宽后点缩小保持比例不反向放大，点放大逐级递增，可一键回到适宽', async () => {
  const { preview, zoomValue, act } = await wideSetup();
  expect(zoomValue.textContent).toBe('5%');
  expect(preview.querySelector('svg')!.style.width).toBe('600px');
  act('out');
  expect(zoomValue.textContent).toBe('5%');
  act('in');
  expect(zoomValue.textContent).toBe('6%');
  act('in');
  expect(zoomValue.textContent).toBe('7%');
  act('out');
  expect(zoomValue.textContent).toBe('6%');
  act('fit');
  expect(zoomValue.textContent).toBe('5%');
});

it('适宽不低于 20% 的普通图仍保持 20% 最小缩放', async () => {
  const { zoomValue, act } = await wideSetup(1000);
  expect(zoomValue.textContent).toBe('60%');
  for (let i = 0; i < 12; i++) act('out');
  expect(zoomValue.textContent).toBe('20%');
  act('in');
  expect(zoomValue.textContent).toBe('24%');
});

it('切换标签或整篇重置时缩放回到适宽，同一标签内改源码保留手动比例', async () => {
  const { dom, switchTab } = await wideSetup();
  const zoomText = () => dom.querySelector('.blue-diagram-zoom-val')!.textContent;
  const act = (name: 'in' | 'out') => {
    [...dom.querySelectorAll<HTMLButtonElement>('.blue-diagram-zoom button')]
      .find(button => button.dataset.act === name)!.click();
  };
  expect(zoomText()).toBe('5%');
  act('in');
  expect(zoomText()).toBe('6%');
  // 同一标签内只改图表源码：保留手动调好的比例。
  host.setMarkdown(md.replace('A-->B', 'A-->C'));
  sizePreview(dom);
  await vi.advanceTimersByTimeAsync(300);
  expect(zoomText()).toBe('6%');
  // 切换到别的标签再载入：回到适宽。
  switchTab();
  host.setMarkdown(md);
  sizePreview(dom);
  await vi.advanceTimersByTimeAsync(300);
  expect(zoomText()).toBe('5%');
  // 同一标签内整篇重置：也回到适宽。
  act('in');
  expect(zoomText()).toBe('6%');
  host.replaceMarkdownUndoable(md);
  sizePreview(dom);
  await vi.advanceTimersByTimeAsync(300);
  expect(zoomText()).toBe('5%');
});

// 准备可拖拽平移的预览区：在内部子元素上按下才视为拖图内容，并记录指针捕获调用。
function panEnv() {
  const ctx = setup();
  const preview = ctx.dom.querySelector<HTMLElement>('.blue-diagram')!;
  const target = document.createElement('span');
  preview.appendChild(target);
  const captured = new Set<number>();
  const setPointerCapture = vi.fn((id: number) => { captured.add(id); });
  const releasePointerCapture = vi.fn((id: number) => { captured.delete(id); });
  const hasPointerCapture = vi.fn((id: number) => captured.has(id));
  Object.assign(preview, { setPointerCapture, releasePointerCapture, hasPointerCapture });
  const pointer = (type: string, on: Element, init: PointerEventInit = {}) => on.dispatchEvent(
    new PointerEvent(type, { bubbles: true, pointerId: 1, button: 0, clientX: 100, clientY: 100, ...init }));
  const click = (init: MouseEventInit = {}) => preview.dispatchEvent(
    new MouseEvent('click', { bubbles: true, clientX: 100, clientY: 100, ...init }));
  return { ...ctx, preview, target, captured, setPointerCapture, releasePointerCapture, hasPointerCapture, pointer, click };
}

it('拖拽超过 5px 松手后的 click 被吞掉不进入编辑，再次单击正常进入；不同 pointerId 的事件被忽略', () => {
  const env = panEnv();
  const { preview, target, pre, pointer, click } = env;
  pointer('pointerdown', target, { pointerId: 7 });
  // 其它指针的移动与松手不影响当前拖拽。
  pointer('pointermove', preview, { pointerId: 8, clientX: 140 });
  expect(env.setPointerCapture).not.toHaveBeenCalled();
  pointer('pointermove', preview, { pointerId: 7, clientX: 140 });
  expect(env.setPointerCapture).toHaveBeenCalledWith(7);
  pointer('pointerup', preview, { pointerId: 8, clientX: 140 });
  expect(env.releasePointerCapture).not.toHaveBeenCalled();
  pointer('pointerup', preview, { pointerId: 7, clientX: 140 });
  expect(env.releasePointerCapture).toHaveBeenCalledWith(7);
  // 松手后补发的 lostpointercapture 不能清掉刚设置的 click 抑制。
  pointer('lostpointercapture', preview, { pointerId: 7 });
  click();
  expect(pre.hidden).toBe(true);
  // 新的一次普通单击仍正常进入源码编辑。
  pointer('pointerdown', target, { pointerId: 7 });
  click();
  expect(pre.hidden).toBe(false);
});

it.each(['pointercancel', 'lostpointercapture'] as const)(
  '拖拽中触发 %s 会结束拖拽并释放捕获，之后普通单击仍可进入源码编辑', async cancel => {
    const env = panEnv();
    const { preview, target, pre, pointer, click } = env;
    pointer('pointerdown', target);
    pointer('pointermove', preview, { clientX: 140 });
    expect(env.setPointerCapture).toHaveBeenCalledWith(1);
    pointer(cancel, preview);
    expect(env.releasePointerCapture).toHaveBeenCalledWith(1);
    click();
    expect(pre.hidden).toBe(false);
  });

it('拖拽中窗口失焦会结束拖拽并释放捕获，不残留按下状态', () => {
  const env = panEnv();
  const { preview, target, pre, pointer, click } = env;
  pointer('pointerdown', target);
  pointer('pointermove', preview, { clientX: 140 });
  expect(env.setPointerCapture).toHaveBeenCalledWith(1);
  window.dispatchEvent(new Event('blur'));
  expect(env.releasePointerCapture).toHaveBeenCalledWith(1);
  // 失焦收尾不会触发 click 抑制，回到窗口后的普通单击直接进入编辑。
  click();
  expect(pre.hidden).toBe(false);
  // 已结束的拖拽收不到后续 pointerup，也不会抛错或改变状态。
  expect(() => pointer('pointerup', preview)).not.toThrow();
});

it('图表头部有查看大图与导出 PNG 按钮，不放进预览区，随渲染完成显隐', async () => {
  const { dom, pre, editor, render } = setup();
  let finish!: (result: engine.DiagramResult) => void;
  render.mockImplementationOnce(() => new Promise(done => { finish = done; }));
  const head = dom.querySelector('.code-block-head')!;
  const actions = head.querySelector<HTMLElement>('.blue-diagram-actions')!;
  expect(actions).toBeTruthy();
  // 按钮在头部，不在预览区，也不复用缩放控件的 data-act。
  expect(dom.querySelector('.blue-diagram')!.querySelector('.blue-diagram-actions')).toBeNull();
  const buttons = [...actions.querySelectorAll<HTMLButtonElement>('button')];
  expect(buttons).toHaveLength(2);
  expect(buttons.map(button => button.getAttribute('aria-label'))).toEqual(['查看大图', '导出 PNG']);
  expect(buttons[0].title).toBe('查看大图（可导出 SVG / PNG）');
  expect(buttons[1].title).toBe('导出 PNG');
  expect(buttons[0].querySelector('svg')).toBeTruthy();
  expect(buttons[1].querySelector('svg')).toBeTruthy();
  expect(buttons.every(button => !button.dataset.act)).toBe(true);
  expect(dom.querySelectorAll('.blue-diagram-zoom [data-act]')).toHaveLength(3);
  // 按钮阻止 mousedown 抢焦点。
  const down = new MouseEvent('mousedown', { bubbles: true, cancelable: true });
  buttons[0].dispatchEvent(down);
  expect(down.defaultPrevented).toBe(true);
  const downExport = new MouseEvent('mousedown', { bubbles: true, cancelable: true });
  buttons[1].dispatchEvent(downExport);
  expect(downExport.defaultPrevented).toBe(true);
  // 渲染尚未完成时与缩放控件一起隐藏。
  expect(actions.classList.contains('hidden')).toBe(true);
  expect(dom.querySelector('.blue-diagram-zoom')!.classList.contains('hidden')).toBe(true);
  await vi.advanceTimersByTimeAsync(0);
  expect(actions.classList.contains('hidden')).toBe(true);
  finish({ ok: true, frame });
  await vi.advanceTimersByTimeAsync(0);
  expect(actions.classList.contains('hidden')).toBe(false);
  expect(pre.hidden).toBe(true);
  // 出错但保留旧图时按钮仍可用。
  render.mockResolvedValueOnce({ ok: false, reason: 'syntax', message: '写法有误' });
  editor.commands.insertContent('错');
  await vi.advanceTimersByTimeAsync(260);
  expect(actions.classList.contains('hidden')).toBe(false);
});

it('点查看大图用导出优先级重取干净帧并带主题底色打开弹窗，不进入编辑', async () => {
  const { dom, pre, editor, render, changeTheme, onToast } = setup();
  changeTheme({ background: '#182740' });
  await vi.advanceTimersByTimeAsync(0);
  const actions = dom.querySelector<HTMLElement>('.blue-diagram-actions')!;
  const [viewButton] = [...actions.querySelectorAll<HTMLButtonElement>('button')];
  render.mockClear();
  const open = vi.spyOn(viewer, 'openDiagramViewer').mockReturnValue(true);
  const docBefore = editor.state.doc;
  const selectionBefore = editor.state.selection;
  viewButton.click();
  await vi.advanceTimersByTimeAsync(0);
  expect(render).toHaveBeenCalledWith('flowchart LR\n A-->B\n', expect.objectContaining({
    priority: 'export', theme: expect.objectContaining({ variables: { background: '#182740' } }),
  }));
  expect(open).toHaveBeenCalledTimes(1);
  const arg = open.mock.calls[0][0];
  expect(arg.frame).toBe(frame);
  expect(arg.bgColor).toBe('#182740');
  expect(arg.owner).toBeTruthy();
  expect(pre.hidden).toBe(true);
  expect(editor.state.doc).toBe(docBefore);
  expect(editor.state.selection.eq(selectionBefore)).toBe(true);
  // 取帧失败时给出提示且不打开弹窗。
  open.mockClear();
  render.mockResolvedValueOnce({ ok: false, reason: 'syntax', message: '写法有误' });
  viewButton.click();
  await vi.advanceTimersByTimeAsync(0);
  expect(open).not.toHaveBeenCalled();
  expect(onToast).toHaveBeenLastCalledWith('图表暂时无法预览，请稍后重试');
  expect(pre.hidden).toBe(true);
});

it('点导出 PNG 调用保存服务，通过 onToast 提示结果并防止连点', async () => {
  const { dom, pre, render, changeTheme, onToast } = setup();
  changeTheme({ background: '#182740' });
  await vi.advanceTimersByTimeAsync(0);
  const actions = dom.querySelector<HTMLElement>('.blue-diagram-actions')!;
  const exportButton = actions.querySelectorAll<HTMLButtonElement>('button')[1];
  let finish!: (value: 'saved' | 'cancelled') => void;
  const save = vi.spyOn(diagramExport, 'saveDiagramFile').mockImplementation(
    () => new Promise<'saved' | 'cancelled'>(done => { finish = done; }));
  render.mockClear();
  exportButton.click();
  exportButton.click();
  await vi.advanceTimersByTimeAsync(0);
  expect(render).toHaveBeenCalledWith('flowchart LR\n A-->B\n', expect.objectContaining({ priority: 'export' }));
  expect(save).toHaveBeenCalledTimes(1);
  expect(save).toHaveBeenCalledWith('png', frame, '#182740');
  expect(exportButton.disabled).toBe(true);
  expect(pre.hidden).toBe(true);
  finish('saved');
  await vi.advanceTimersByTimeAsync(0);
  expect(onToast).toHaveBeenLastCalledWith('PNG 图片已保存');
  expect(exportButton.disabled).toBe(false);
  expect(dom.querySelector<HTMLElement>('.blue-diagram-status')!.textContent).toBe('');
  save.mockResolvedValueOnce('cancelled');
  exportButton.click();
  await vi.advanceTimersByTimeAsync(0);
  expect(onToast).toHaveBeenLastCalledWith('已取消导出');
  save.mockRejectedValueOnce(new Error('文件名需要以 .png 结尾，请加上扩展名后重试'));
  exportButton.click();
  await vi.advanceTimersByTimeAsync(0);
  expect(onToast).toHaveBeenLastCalledWith('文件名需要以 .png 结尾，请加上扩展名后重试');
  expect(exportButton.disabled).toBe(false);
});

it('导出 PNG 取帧期间切到其它标签或内容变化后放弃保存，绝不弹出旧图的保存框', async () => {
  // 切换标签 / 重新载入文档后旧图表块被销毁或暂停，迟到的取帧结果不能再打开保存对话框。
  {
    const { dom, render, switchTab } = setup();
    await vi.advanceTimersByTimeAsync(0);
    const exportButton = dom.querySelector<HTMLElement>('.blue-diagram-actions')!
      .querySelectorAll<HTMLButtonElement>('button')[1];
    let finish!: (result: engine.DiagramResult) => void;
    render.mockImplementationOnce(() => new Promise(done => { finish = done; }));
    const save = vi.spyOn(diagramExport, 'saveDiagramFile').mockResolvedValue('saved');
    exportButton.click();
    await vi.advanceTimersByTimeAsync(0);
    expect(save).not.toHaveBeenCalled();
    switchTab();
    host.setMarkdown(md);
    await vi.advanceTimersByTimeAsync(0);
    finish({ ok: true, frame });
    await vi.advanceTimersByTimeAsync(0);
    expect(save).not.toHaveBeenCalled();
    expect(exportButton.disabled).toBe(false);
    host.destroy();
  }
  // 同一标签内改动了图表源码：旧帧取回时源码已经变化，同样放弃保存。
  {
    const { dom, editor, render } = setup();
    await vi.advanceTimersByTimeAsync(0);
    const exportButton = dom.querySelector<HTMLElement>('.blue-diagram-actions')!
      .querySelectorAll<HTMLButtonElement>('button')[1];
    let finish!: (result: engine.DiagramResult) => void;
    render.mockImplementationOnce(() => new Promise(done => { finish = done; }));
    const save = vi.spyOn(diagramExport, 'saveDiagramFile').mockResolvedValue('saved');
    exportButton.click();
    await vi.advanceTimersByTimeAsync(0);
    editor.commands.insertContent(' %% 新注释');
    await vi.advanceTimersByTimeAsync(300);
    finish({ ok: true, frame });
    await vi.advanceTimersByTimeAsync(0);
    expect(save).not.toHaveBeenCalled();
    expect(exportButton.disabled).toBe(false);
  }
});

it('未接入 onToast 时在图表状态栏短暂显示导出结果，3 秒后清空', async () => {
  const { dom, render } = setup(md, false);
  await vi.advanceTimersByTimeAsync(0);
  const actions = dom.querySelector<HTMLElement>('.blue-diagram-actions')!;
  const exportButton = actions.querySelectorAll<HTMLButtonElement>('button')[1];
  const status = dom.querySelector<HTMLElement>('.blue-diagram-status')!;
  const save = vi.spyOn(diagramExport, 'saveDiagramFile').mockResolvedValueOnce('saved');
  exportButton.click();
  await vi.advanceTimersByTimeAsync(0);
  expect(render).toHaveBeenCalled();
  expect(save).toHaveBeenCalledWith('png', frame, undefined);
  expect(status.textContent).toBe('PNG 图片已保存');
  await vi.advanceTimersByTimeAsync(2999);
  expect(status.textContent).toBe('PNG 图片已保存');
  await vi.advanceTimersByTimeAsync(1);
  expect(status.textContent).toBe('');
  save.mockResolvedValueOnce('cancelled');
  exportButton.click();
  await vi.advanceTimersByTimeAsync(0);
  expect(status.textContent).toBe('已取消导出');
  save.mockRejectedValueOnce(new Error('文件名需要以 .png 结尾，请加上扩展名后重试'));
  exportButton.click();
  await vi.advanceTimersByTimeAsync(0);
  expect(status.textContent).toBe('文件名需要以 .png 结尾，请加上扩展名后重试');
});

it('暂停或销毁时关闭自己打开的大图弹窗，并清理新增按钮和事件', async () => {
  const { dom, render } = setup();
  await vi.advanceTimersByTimeAsync(0);
  const actions = dom.querySelector<HTMLElement>('.blue-diagram-actions')!;
  const viewButton = actions.querySelector<HTMLButtonElement>('button')!;
  const open = vi.spyOn(viewer, 'openDiagramViewer').mockReturnValue(true);
  const close = vi.spyOn(viewer, 'closeDiagramViewerIfOwner').mockImplementation(() => {});
  viewButton.click();
  await vi.advanceTimersByTimeAsync(0);
  expect(open).toHaveBeenCalledTimes(1);
  const owner = open.mock.calls[0][0].owner;
  expect(owner).toBeTruthy();
  close.mockClear();
  host.pauseDiagrams();
  expect(close).toHaveBeenCalledWith(owner);
  close.mockClear();
  host.destroy();
  expect(close).toHaveBeenCalledWith(owner);
  expect(dom.querySelector('.blue-diagram-actions')).toBeNull();
  expect(dom.querySelector('[data-blue-diagram]')).toBeNull();
  expect(actions.onmousedown).toBeNull();
  expect(viewButton.onclick).toBeNull();
  render.mockClear();
  viewButton.click();
  await vi.advanceTimersByTimeAsync(0);
  expect(render).not.toHaveBeenCalled();
  expect(open).toHaveBeenCalledTimes(1);
});
