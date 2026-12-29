import { afterEach, expect, it, vi } from 'vitest';
import { undoDepth } from '@tiptap/pm/history';
import { CellSelection } from '@tiptap/pm/tables';
import type { Transaction } from '@tiptap/pm/state';
import { createBlueEditor, type EditorHostOptions } from '../createEditor';
import { looksLikeMarkdown } from '../markdownPaste';
import { isBulkEdit } from '../codeHighlight';
import { bridge } from '../../services/bridge';
import * as markdown from '../../services/markdown';

const hosts: ReturnType<typeof createBlueEditor>[] = [];
afterEach(() => {
  hosts.splice(0).forEach(host => host.destroy());
  vi.restoreAllMocks();
});

function setup(options: Partial<EditorHostOptions> = {}) {
  const div = () => document.createElement('div');
  const onToast = vi.fn();
  const host = createBlueEditor({
    element: div(), scrollContainer: div(), slashMenuEl: div(), tableBarEl: div(), bubbleBarEl: div(),
    getDocPath: () => '/docs/a.md', isTypewriter: () => false, isFocusMode: () => false,
    onChange: vi.fn(), onSelectionChange: vi.fn(), onOpenCard: vi.fn(), onOpenLink: vi.fn(), onToast, ...options,
  });
  hosts.push(host);
  const { editor } = host;
  const { view } = editor;
  vi.spyOn(view, 'coordsAtPos').mockReturnValue({ left: 0, right: 1, top: 0, bottom: 20 });
  function paste(text: string, { html = '', mode = '', plain = false, files = [] as File[] } = {}) {
    const formats: Record<string, string> = {
      'text/plain': text, 'text/html': html, 'vscode-editor-data': mode && JSON.stringify({ mode }),
    };
    // 让 ProseMirror 自己根据按键状态选择纯文本或 HTML 分支。
    if (plain) view.dom.dispatchEvent(new KeyboardEvent('keydown', { key: 'V', keyCode: 86, ctrlKey: true, shiftKey: true }));
    const event = Object.assign(new Event('paste', { bubbles: true, cancelable: true }), {
      clipboardData: { getData: (type: string) => formats[type] || '', files },
    });
    view.dom.dispatchEvent(event);
    if (plain) view.dom.dispatchEvent(new KeyboardEvent('keyup', { key: 'Shift', keyCode: 16 }));
    editor.state.doc.check();
    return event.defaultPrevented;
  }
  return { host, editor, view, paste, onToast };
}

const table = '| 甲 | 乙 |\n| --- | --- |\n| 一 | 二 |';
const code = '```js\nconst n = 1\n```';

it.each([
  ['1) 第一项', 'orderedList'], ['标题\n===', 'heading'], ['\\[x+y\\]', 'mathBlock'], ['\\[\nx+y\n\\]', 'mathBlock'],
  ['# 标题', 'heading'], ['###### 标题', 'heading'], ['> 引用', 'blockquote'],
  ['> [!NOTE]\n> 说明', 'callout'], ['- 甲\n- 乙', 'bulletList'], ['* 甲', 'bulletList'],
  ['+ 甲', 'bulletList'], ['1. 甲', 'orderedList'], ['- [ ] 甲\n- [x] 乙', 'taskList'],
  [table, 'table'], ['甲 | 乙\n:-- | --:\n一 | 二', 'table'], ['| 甲 |\n| --- |\n| 一 |', 'table'], [code, 'codeBlock'],
  ['~~~js\nconst n = 1', 'codeBlock'], ['---', 'horizontalRule'], ['***', 'horizontalRule'],
  ['___', 'horizontalRule'], ['$$x^2$$', 'mathBlock'], ['$$\nx^2\n$$', 'mathBlock'],
])('空段落粘贴 %s 不多出空行', (source, type) => {
  const { editor, paste } = setup();
  expect(paste(source)).toBe(true);
  expect(editor.state.doc.childCount).toBe(1);
  expect(editor.state.doc.firstChild.type.name).toBe(type);
  if (type === 'taskList') expect(editor.state.doc.firstChild.lastChild.attrs.checked).toBe(true);
});

it.each(['NOTE', 'TIP', 'IMPORTANT', 'WARNING', 'CAUTION'])('空段落粘贴 > [!%s]（单独或带正文）识别为对应提示框', (kind) => {
  expect(looksLikeMarkdown(`> [!${kind}]`)).toBe(true);
  for (const source of [`> [!${kind}]`, `> [!${kind}]\n> 正文内容`, `> [!${kind.toLowerCase()}]\n> 小写标记`]) {
    const { editor, paste } = setup();
    expect(paste(source)).toBe(true);
    expect(editor.state.doc.childCount).toBe(1);
    const node = editor.state.doc.firstChild;
    expect(node.type.name).toBe('callout');
    expect(node.attrs.kind).toBe(kind.toLowerCase());
    expect(node.textContent).toBe(source.includes('正文') ? '正文内容' : source.includes('小写') ? '小写标记' : '');
  }
});

it.each([
  ['**粗体**', 'strong', '粗体'], ['__粗体__', 'strong', '粗体'], ['~~删除~~', 's', '删除'],
  ['*斜体*', 'em', '斜体'], ['`npm test`', 'code', 'npm test'],
  ['\\(x+y\\)', '.math-inline', ''], ['[官网](https://example.com)', 'a', '官网'], ['$E=mc^2$', '.math-inline', ''],
])('在句中粘贴 %s，保留前后文字和插入点', (source, selector, text) => {
  const { editor, host, view, paste } = setup();
  host.setMarkdown('甲乙');
  editor.commands.setTextSelection(2);
  const parser = vi.spyOn(view.props, 'clipboardTextParser');
  paste(source);
  expect(parser.mock.results[0].value).toMatchObject({ openStart: 1, openEnd: 1 });
  expect(editor.state.doc.childCount).toBe(1);
  expect(editor.state.doc.textContent).toBe(`甲${text}乙`);
  expect(view.dom.querySelector(selector)).toBeTruthy();
  expect(editor.state.selection.from).toBe(2 + (text.length || 1));
});

it.each(['# 标题', '- 项目', '> 引用', table, code, '# 标题\r\n\r\n正文'])('在句中粘贴块级内容 %s，前后各留一段', source => {
  const { host, editor, paste } = setup();
  host.setMarkdown('甲乙');
  editor.commands.setTextSelection(2);
  paste(source);
  const { doc } = editor.state;
  expect(doc.firstChild.textContent).toBe('甲');
  expect(doc.lastChild.textContent).toBe('乙');
  expect(doc.childCount).toBe(source.includes('正文') ? 4 : 3);
  expect(editor.state.selection.$from.parentOffset).toBe(0);
  expect(editor.state.selection.$from.parent.textContent).toBe('乙');
});

it('在标题开头粘贴另一标题，保存重开后只有两个非空标题', () => {
  const { editor, host, paste } = setup();
  host.setMarkdown('# abc');
  paste('# H');
  expect(host.getMarkdown().trim()).toBe('# H\n\n# abc');
  host.setMarkdown(host.getMarkdown());
  expect(editor.state.doc.childCount).toBe(2);
  expect(editor.state.doc.lastChild.textContent).toBe('abc');
});

it.each(['- abc', '- [x] abc', '- 前项\n- abc', '- [ ] 前项\n- [x] abc'])('在 %s 的 abc 开头粘贴多块，重开后保留原列表项', source => {
  const { editor, host, paste } = setup();
  host.setMarkdown(source);
  editor.state.doc.descendants((node, pos) => {
    if (node.isText && node.text === 'abc') editor.commands.setTextSelection(pos);
  });
  paste('# H\n\n- L');
  const check = () => {
    const { doc } = editor.state;
    const items: string[] = [];
    doc.descendants(node => {
      if (node.type.name === 'listItem' || node.type.name === 'taskItem') {
        expect(node.firstChild.type.name).toBe('paragraph');
        items.push(node.firstChild.textContent);
        if (node.firstChild.textContent === 'abc') {
          expect(node.type.name).toBe(source.includes('[x]') ? 'taskItem' : 'listItem');
          if (source.includes('[x]')) expect(node.attrs.checked).toBe(true);
        }
      }
    });
    expect(items).toEqual(source.includes('前项') ? ['前项', 'L', 'abc'] : ['L', 'abc']);
    expect(host.getHeadings().map(h => h.text)).toEqual(['H']);
  };
  check();
  host.setMarkdown(host.getMarkdown());
  check();
});

it.each([
  '- 父项\n  - [x] abc',
  '- [ ] 父项\n  - [ ] 前项\n  - [x] abc\n  - [ ] 后项',
  '1. 父项\n   - 子项\n     - [x] abc',
  '- [x] 父项\n  - abc',
])('在子列表 abc 开头粘贴多块，连存两次仍保留层级、勾选和正文 %s', source => {
  const { host, editor, paste } = setup();
  host.setMarkdown(source);
  let start = 0;
  editor.state.doc.descendants((node, pos) => { if (node.text === 'abc') start = pos; });
  expect(start).toBeGreaterThan(0);
  editor.commands.setTextSelection(start);
  const before = editor.state.doc;
  const { depth } = editor.state.selection.$from;
  paste('# H\n\n- L');
  const pasted = editor.state.doc;
  expect(editor.commands.undo()).toBe(true);
  expect(editor.state.doc.eq(before)).toBe(true);
  expect(editor.commands.redo()).toBe(true);
  for (let round = 0; round <= 2; round++) {
    if (round) host.setMarkdown(host.getMarkdown());
    const { doc } = editor.state;
    doc.check();
    const blocks: string[] = [];
    doc.descendants((node, pos) => {
      if (node.isTextblock) {
        expect(node.content.size).toBeGreaterThan(0);
        blocks.push(node.textContent);
      }
      if (node.text === 'abc') {
        const here = doc.resolve(pos);
        expect(here.depth).toBe(depth);
        expect(here.node(-1).type.name).toBe(source.includes('[x] abc') ? 'taskItem' : 'listItem');
        if (source.includes('[x] abc')) expect(here.node(-1).attrs.checked).toBe(true);
      }
    });
    expect(blocks.slice(blocks.indexOf('H'), blocks.indexOf('H') + 3)).toEqual(['H', 'L', 'abc']);
    if (source.includes('[x] abc')) expect(doc.eq(pasted)).toBe(true);
  }
});

it('在父任务开头粘贴普通列表，保存重开后子任务正文里的 [ ] 不会被再次解析', () => {
  const { host, editor, paste } = setup();
  host.setMarkdown('- [x] abc\n  - [x] [ ] 子项');
  editor.commands.setTextSelection(3);
  expect(editor.state.selection.$from.parent.textContent).toBe('abc');
  paste('# H\n\n- L');
  for (const reopen of [false, true]) {
    if (reopen) host.setMarkdown(host.getMarkdown());
    const { doc } = editor.state;
    expect(doc.child(1).type.name).toBe('bulletList');
    const parent = doc.lastChild.firstChild;
    expect(parent.firstChild.textContent).toBe('abc');
    expect(parent.attrs.checked).toBe(true);
    expect(parent.lastChild.type.name).toBe('taskList');
    const child = parent.lastChild.firstChild;
    expect(child.attrs.checked).toBe(true);
    expect(child.firstChild.textContent).toBe('[ ] 子项');
  }
});

it.each(['', '> ', '- ', '* ', '+ ', '1. ', '1) ', '> - > 1. ', '- > + ', '>> '])('容器 %s 内没有使用的引用定义保留完整文字', prefix => {
  const { host, paste, editor } = setup();
  paste(`${prefix}[1]: 作者名`);
  expect(editor.state.doc.textContent).toContain('[1]: 作者名');
  host.setMarkdown(host.getMarkdown());
  expect(editor.state.doc.textContent).toContain('[1]: 作者名');
});

it.each(['', '> ', '- ', '1. ', '> - '])('容器 %s 内被使用的引用定义照常生成链接', prefix => {
  const { view, paste } = setup();
  paste(`[资料][ref]\n\n${prefix}[REF]: https://example.org`);
  expect(view.dom.querySelector('a')?.textContent).toBe('资料');
  expect(view.dom.querySelector('a')?.getAttribute('href')).toBe('https://example.org');
});

it.each(['[ref]: https://example.org', '[1]: 作者名'])('未使用的引用定义 %s 不会在粘贴和保存重开时消失', line => {
  const { editor, host, paste } = setup();
  paste(`**第一行**\n\n${line}`);
  expect(editor.state.doc.textContent).toContain(line);
  host.setMarkdown(host.getMarkdown());
  expect(editor.state.doc.textContent).toContain(line);
});

it('代码围栏里的引用和列表符号保持原样，只保护正文中的作者名', () => {
  const { paste, view } = setup();
  const source = '> [1]: 原始代码\n- [2]: 示例';
  paste(`\`\`\`md\n${source}\n\`\`\`\n\n> [3]: 作者名`);
  expect(view.dom.querySelector('pre code')?.textContent.trim()).toBe(source);
  expect(view.dom.querySelector('blockquote')?.textContent).toBe('[3]: 作者名');
});

it.each(['```md\n[1]: 作者名\n```', '~~~\n[1]: 作者名\n~~~', '`[1]: 作者名`'])('代码中有相同定义也要保留引用块内的作者名 %s', code => {
  const { host, paste, view } = setup();
  paste(`${code}\n\n> [1]: 作者名`);
  for (const reopen of [false, true]) {
    if (reopen) host.setMarkdown(host.getMarkdown());
    expect(view.dom.querySelector('code')?.textContent.trim()).toBe('[1]: 作者名');
    expect(view.dom.querySelector('blockquote')?.textContent).toBe('[1]: 作者名');
  }
});

it('引用标签和定义中的连续空白按一个空格匹配，保存重开仍保留链接', () => {
  const { host, paste, view, editor } = setup();
  paste('[资料][说明  一]\n\n[说明 一]: https://example.org');
  for (const reopen of [false, true]) {
    if (reopen) host.setMarkdown(host.getMarkdown());
    expect(editor.state.doc.textContent).toBe('资料');
    expect(view.dom.querySelector('a')?.getAttribute('href')).toBe('https://example.org');
  }
});

it('作者名和真正的参考链接混排，保存后保留引用块、列表与链接', () => {
  const { host, view, paste } = setup();
  paste('[资料][ref]\n\n> - [1]: 作者名\n\n[ref]: https://example.org');
  for (const reopen of [false, true]) {
    if (reopen) host.setMarkdown(host.getMarkdown());
    expect(view.dom.querySelector('blockquote li')?.textContent).toBe('[1]: 作者名');
    expect(view.dom.querySelector('a')?.getAttribute('href')).toBe('https://example.org');
  }
});

it('代码里的同名标签不算引用，作者名依然可见', () => {
  const { editor, paste } = setup();
  paste('`[1]` [资料](https://example.org)\n\n[1]: 作者名');
  expect(editor.state.doc.textContent).toContain('[1]: 作者名');
});

it('波浪线围栏内的标签不使用正文定义，同一批粘贴中的图片引用仍生效', () => {
  const { paste, view } = setup();
  paste('~~~md\n[1]\n~~~\n\n![图片][图  一]\n\n[图 一]: assets/a.png\n\n> [1]: 作者名');
  expect(view.dom.querySelector('img[src]')?.getAttribute('src')).toBe('/docs/assets/a.png');
  expect(view.dom.querySelector('blockquote')?.textContent).toBe('[1]: 作者名');
});

it('已引用的定义仍能生成链接', () => {
  const { view, paste } = setup();
  paste('**第一行** [资料][ref]\n\n[ref]: https://example.org');
  expect(view.dom.querySelector('a')?.getAttribute('href')).toBe('https://example.org');
});

it.each([
  ['**你好！**接着**再见！**继续', '你好！接着再见！继续'],
  ['前文**你好！**接着**再见！**继续', '前文你好！接着再见！继续'],
  ['前文__你好！__接着__再见！__继续', '前文你好！接着再见！继续'],
  ['**你好！**接着**再见！**继续 `**不加粗**`', '你好！接着再见！继续 **不加粗**'],
  ['**你好！**接着`**不加粗**`然后**再见！**继续', '你好！接着**不加粗**然后再见！继续'],
  ['**你好！**接着**再见！**继续**结束**', '你好！接着再见！继续结束'],
])('连续加粗从左到右配对，保留行内代码 %s', (source, text) => {
  const { host, paste, view, editor } = setup();
  paste(source);
  for (const reopen of [false, true]) {
    if (reopen) host.setMarkdown(host.getMarkdown());
    expect(editor.state.doc.textContent).toBe(text);
    const expected = ['你好！', '再见！'];
    if (text.endsWith('结束')) expected.push('结束');
    expect([...view.dom.querySelectorAll('strong')].map(el => el.textContent)).toEqual(expected);
    if (source.includes('`')) expect(view.dom.querySelector('code')?.textContent).toBe('**不加粗**');
  }
});

it.each([false, true])('转义星号和中文加粗内容相同，保存重开后仍是普通文字，转义段在前 %s', first => {
  const { host, paste, view, editor } = setup();
  const escaped = String.raw`\*\*你好！\*\*`;
  const bold = '**你好！**接着**再见！**继续';
  paste((first ? [escaped, bold] : [bold, escaped]).join('\n\n'));
  for (const reopen of [false, true]) {
    if (reopen) host.setMarkdown(host.getMarkdown());
    expect(editor.state.doc.child(first ? 0 : 1).textContent).toBe('**你好！**');
    expect(editor.state.doc.child(first ? 1 : 0).textContent).toBe('你好！接着再见！继续');
    expect([...view.dom.querySelectorAll('strong')].map(el => el.textContent)).toEqual(['你好！', '再见！']);
    expect(host.getMarkdown()).toContain(escaped);
  }
});

it('同段的转义星号、多个反引号包住的代码和围栏代码都按原样保留', () => {
  const { host, paste, view, editor } = setup();
  const literal = '**你好！**接着';
  const escaped = String.raw`\*\*你好！\*\*接着`;
  paste(`${escaped} ${literal} \`\`示例\`${literal}\`\`\n\n> ~~~md\n> ${literal}\n> ~~~`);
  for (const reopen of [false, true]) {
    if (reopen) host.setMarkdown(host.getMarkdown());
    expect(editor.state.doc.firstChild.textContent).toBe(`${literal} 你好！接着 示例\`${literal}`);
    expect([...view.dom.querySelectorAll('strong')].map(el => el.textContent)).toEqual(['你好！']);
    expect(view.dom.querySelector('blockquote pre code')?.textContent.trim()).toBe(literal);
  }
});

it('表格单元格和链接里的行内代码不改成字符实体', () => {
  const { paste, view } = setup();
  const literal = '**你好！**接着';
  paste(`[\`${literal}\`](https://example.org)\n\n| 说明 |\n| --- |\n| \`${literal}\` |`);
  expect([...view.dom.querySelectorAll('code')].map(el => el.textContent)).toEqual([literal, literal]);
});

it('单独粘贴紧跟正文的中文加粗时，星号不出现在正文里', () => {
  const { editor, host, view, paste } = setup();
  paste('**你好！**接着');
  expect(editor.state.doc.textContent).toBe('你好！接着');
  expect(view.dom.querySelector('strong')?.textContent).toBe('你好！');
  expect(host.getMarkdown()).not.toContain('\\*');
});

it('中文标点后紧接正文，保留加粗和后缀，代码里的星号不变', () => {
  const { editor, host, view, paste } = setup();
  paste('**你好！**接着 `**原样！**接着`');
  for (const reopen of [false, true]) {
    if (reopen) host.setMarkdown(host.getMarkdown());
    expect(editor.state.doc.textContent).toBe('你好！接着 **原样！**接着');
    expect(view.dom.querySelector('strong')?.textContent).toBe('你好！');
    expect(view.dom.querySelector('code')?.textContent).toBe('**原样！**接着');
  }
});

it('多段粘贴沿用文档解析和高亮调度，和前后的输入各自撤销', () => {
  const { editor, host, paste, view } = setup();
  const source = `# 标题\n\n${code}\n\n**说明**`;
  const changes: Transaction[] = [];
  editor.on('transaction', ({ transaction }) => { if (transaction.docChanged) changes.push(transaction); });
  paste(source);
  expect(changes).toHaveLength(1);
  expect(isBulkEdit(changes[0])).toBe(true);
  expect(editor.state.doc.childCount).toBe(3);
  expect(editor.state.doc.child(1).attrs.language).toBe('js');
  const result = host.getMarkdown();
  expect(result.trim()).toBe(source);
  editor.commands.undo();
  expect(editor.isEmpty).toBe(true);
  editor.commands.redo();
  expect(host.getMarkdown()).toBe(result);
  host.setMarkdown('');
  view.dispatch(editor.state.tr.insertText('前'));
  paste('**中**');
  view.dispatch(editor.state.tr.insertText('后'));
  expect(undoDepth(editor.state)).toBe(3);
  editor.commands.undo();
  expect(editor.state.doc.textContent).toBe('前中');
  editor.commands.undo();
  expect(editor.state.doc.textContent).toBe('前');
});

it('普通文字、路径、算式、编号和网址不交给 Markdown 解析器', () => {
  const { host, editor, paste } = setup();
  const parse = vi.spyOn(markdown, 'markdownToEditorHtml');
  for (const text of ['普通文字', '第一段\n\n第二段', '#123', '#ff0000', '#标签', '#28', 'a_b_c', 'foo_bar_baz',
    '$10-$20', '约 $10.5–$20.5', 'my_var_name', '2 * 3 * 4', 'a * b', 'a*b*c', 'C:\\Users\\name\\file.txt', 'https://example.com/a/**b**']) {
    expect(looksLikeMarkdown(text), text).toBe(false);
    host.setMarkdown('');
    parse.mockClear();
    paste(text);
    expect(parse, text).not.toHaveBeenCalled();
    expect(editor.state.doc.textBetween(0, editor.state.doc.content.size, '\n\n'), text).toBe(text);
  }
});

it.each(['', 'markdown'])('粘贴单个网址仍可给选中文字加链接，来源 %s', mode => {
  const { editor, host, paste, view } = setup();
  host.setMarkdown('选中文字');
  editor.commands.setTextSelection({ from: 1, to: 5 });
  paste('https://example.com', { mode });
  expect(editor.state.doc.textContent).toBe('选中文字');
  expect(view.dom.querySelector('a')?.getAttribute('href')).toBe('https://example.com');
});

it.each(['', 'markdown', 'plaintext'])('识别带颜色和换行的编辑器源码，来源 %s', mode => {
  const { editor, paste, view } = setup();
  const html = '<meta charset="utf-8"><div style="white-space: pre"><div><span style="color: red">#</span>&nbsp;标题</div><br><div>**说明**</div></div>';
  paste('# 标题\r\n\r\n**说明**', { html, mode });
  expect(editor.state.doc.childCount).toBe(2);
  expect(view.dom.querySelector('h1')?.textContent).toBe('标题');
  expect(view.dom.querySelector('strong')?.textContent).toBe('说明');
});

it('识别 pre 包装和没有 HTML 的 VS Code 文本，保留程序源码原有语言', () => {
  const { host, editor, paste } = setup();
  paste('## 第一节', { html: '<pre><span>## 第一节</span></pre>', mode: 'markdown' });
  expect(editor.state.doc.firstChild.attrs.level).toBe(2);
  host.setMarkdown('');
  paste('# 标题', { mode: 'markdown' });
  expect(editor.state.doc.firstChild.type.name).toBe('heading');
  host.setMarkdown('');
  paste('# 注释', { mode: 'python' });
  expect(editor.state.doc.firstChild.attrs.language).toBe('python');
  expect(editor.state.doc.textContent).toBe('# 注释');
});

it('网页、应用内部和办公软件提供的语义 HTML 保持原样', () => {
  const { host, editor, paste, view } = setup();
  const parse = vi.spyOn(markdown, 'markdownToEditorHtml');
  for (const html of [
    '<h2># 标题</h2>', '<strong># 标题</strong>', '<b># 标题</b>', '<i># 标题</i>', '<em># 标题</em>',
    '<a href="https://example.org"># 标题</a>', '<p class="MsoNormal"># 标题</p>', '<code># 标题</code>',
    '<ul><li># 标题</li></ul>', '<blockquote># 标题</blockquote>', '<table><tr><td># 标题</td></tr></table>',
    '<span data-pm-slice="0 0 []"># 标题</span>', '<div data-blue-diagram="mermaid"># 标题</div>',
    '<div data-callout="tip"># 标题</div>', '<div data-type="callout"># 标题</div>', '<div data-lark-id="1"># 标题</div>',
    '<div># 标题<img src="a.png"></div>', '<span>其他文字</span>',
  ]) {
    host.setMarkdown('');
    parse.mockClear();
    paste('# 标题', { html, mode: 'markdown' });
    expect(parse, html).not.toHaveBeenCalled();
    expect(editor.state.doc.textContent, html).toBe(html.includes('其他') ? '其他文字' : '# 标题');
    expect(view.dom.querySelector('h1, pre'), html).toBeNull();
  }
});

it.each([
  ['font-family: monospace; font-weight: 700', 'strong'],
  ['white-space: pre; font-style: italic', 'em'],
  ['font-family: monospace; text-decoration: line-through', 's'],
])('无 VS Code 元数据的网页保留样式 %s', (style, tag) => {
  const { host, view, paste } = setup();
  const html = `<span style="${style}"># 网页</span>`;
  paste('# 网页', { html });
  expect(view.dom.querySelector('h1')).toBeNull();
  expect(view.dom.querySelector(tag)?.textContent).toBe('# 网页');
  host.setMarkdown('');
  paste('# 网页', { html, mode: 'markdown' });
  expect(view.dom.querySelector('h1')?.textContent).toBe('网页');
});

it('网页的 pre-wrap 粗体与无编辑器元数据的 pre 不转成标题', () => {
  const { editor, view, paste, host } = setup();
  paste('# 网页', { html: '<span style="white-space: pre-wrap;font-weight:700"># 网页</span>' });
  expect(view.dom.querySelector('strong')?.textContent).toBe('# 网页');
  host.setMarkdown('');
  paste('# 注释', { html: '<pre># 注释</pre>' });
  expect(editor.state.doc.firstChild.type.name).toBe('codeBlock');
  expect(editor.state.doc.textContent).toBe('# 注释');
});

it('仅用样式表示粗体的网页保留格式，带样式的算式保留乘号', () => {
  const { host, view, paste, editor } = setup();
  paste('# 原样', { html: '<span style="font-weight: 700"># 原样</span>' });
  expect(view.dom.querySelector('strong')?.textContent).toBe('# 原样');
  host.setMarkdown('');
  paste('2 * 3 * 4', { html: '<span style="color: red">2 * 3 * 4</span>' });
  expect(editor.state.doc.textContent).toBe('2 * 3 * 4');
});

it('直接调用纯文本粘贴接口不触发 TipTap 的二次转换', () => {
  const { editor, view } = setup();
  view.pasteText('**原样**', new Event('paste') as ClipboardEvent);
  expect(editor.state.doc.textContent).toBe('**原样**');
});

it('用 Markdown 替换选区时，链接文字本身是网址也照常替换', () => {
  const { host, editor, paste, view } = setup();
  host.setMarkdown('甲原文乙');
  editor.commands.setTextSelection({ from: 2, to: 4 });
  paste('[https://example.com](https://example.org)');
  expect(editor.state.doc.textContent).toBe('甲https://example.com乙');
  expect(view.dom.querySelector('a')?.getAttribute('href')).toBe('https://example.org');
  editor.commands.undo();
  expect(editor.state.doc.textContent).toBe('甲原文乙');
});

it.each(['', '<div>**原文**</div>', '<h1>标题</h1>'])('纯文本快捷键不转换星号或 VS Code 代码块，HTML 为 %s', html => {
  const { editor, paste, view } = setup();
  paste('**原文**', { plain: true, html, mode: 'markdown' });
  expect(editor.state.doc.textContent).toBe('**原文**');
  expect(view.dom.querySelector('strong, h1, pre')).toBeNull();
  paste('**加粗**');
  expect(view.dom.querySelector('strong')?.textContent).toBe('加粗');
});

it('代码块、行内代码和刚切到行内代码时保留原文，审阅时不改稿', () => {
  const { host, editor, paste, view } = setup();
  host.setMarkdown(code);
  const originalCode = editor.state.doc.firstChild.textContent;
  paste('# 标题\r\n**内容**', { html: '<h1>标题</h1>' });
  expect(editor.state.doc.firstChild.textContent).toBe(`# 标题\n**内容**${originalCode}`);
  host.setMarkdown('`甲乙`');
  editor.commands.setTextSelection(2);
  paste('**内容**', { html: '<div>**内容**</div>' });
  expect(view.dom.querySelector('code')?.textContent).toBe('甲**内容**乙');
  host.setMarkdown('');
  editor.commands.toggleCode();
  paste('# 标题');
  expect(view.dom.querySelector('code')?.textContent).toBe('# 标题');
  host.setReviewReadOnly(true);
  const doc = editor.state.doc;
  paste('## 不该插入');
  expect(editor.state.doc).toBe(doc);
});

it.each(['', '<h1>标题</h1><ul><li>L</li></ul>'])('完整选中行内代码粘贴多块，保留一个代码片段，HTML 为 %s', html => {
  const { editor, host, view, paste } = setup();
  host.setMarkdown('a`code`b');
  editor.commands.setTextSelection({ from: 2, to: 6 });
  const source = '\r\n# 标题\n\n- L\r\n';
  paste(source, { html });
  for (const reopen of [false, true]) {
    const saved = host.getMarkdown();
    expect(saved).not.toContain('&#10;');
    if (reopen) host.setMarkdown(saved);
    expect(editor.state.doc.childCount).toBe(1);
    expect(editor.state.doc.textContent).toBe('a# 标题 - Lb');
    expect(view.dom.querySelector('code')?.textContent).toBe('# 标题 - L');
  }
});

it('行内代码光标处粘贴多块只留空格，只粘贴换行不会误删选区', () => {
  const { editor, host, paste, view } = setup();
  host.setMarkdown('`甲乙`');
  editor.commands.setTextSelection(2);
  paste('# H\n\n- L');
  expect(host.getMarkdown()).not.toContain('&#10;');
  host.setMarkdown(host.getMarkdown());
  expect(view.dom.querySelector('code')?.textContent).toBe('甲# H - L乙');
  editor.commands.setTextSelection({ from: 1, to: 3 });
  paste('\r\n\n');
  expect(view.dom.querySelector('code')?.textContent).toBe('甲# H - L乙');
});

it.each(['普通', '**加粗**'])('行内代码末尾明确关掉代码格式后粘贴 %s，不带回代码样式', source => {
  const { editor, host, view, paste } = setup();
  host.setMarkdown('a`code`b');
  editor.commands.setTextSelection(6);
  view.dispatch(editor.state.tr.setStoredMarks([]));
  paste(source);
  expect(view.dom.querySelector('code')?.textContent).toBe('code');
  expect(editor.state.doc.textContent).toBe(`acode${source.replaceAll('*', '')}b`);
  if (source.includes('*')) expect(view.dom.querySelector('strong')?.textContent).toBe('加粗');
});

it('单元格支持行内格式，块级内容逐行保留，图表提示且不写入', () => {
  const { host, editor, paste, view, onToast } = setup();
  host.setMarkdown(table);
  paste('**粗体** [链接](https://example.org) `代码`');
  expect(view.dom.querySelector('th strong')?.textContent).toBe('粗体');
  expect(view.dom.querySelector('th a')?.textContent).toBe('链接');
  expect(view.dom.querySelector('th code')?.textContent).toBe('代码');
  for (const source of [table, '# 标题', code, '- 列表\n- 第二项']) {
    host.setMarkdown(table);
    paste(source);
    expect(view.dom.querySelector('th table, th h1, th pre, th ul')).toBeNull();
    const cell = editor.state.doc.firstChild.firstChild.firstChild;
    expect(cell.textBetween(0, cell.content.size, '\n')).toBe(`${source}甲`);
    expect(host.getMarkdown()).toContain('乙');
  }
  host.setMarkdown(table);
  const before = editor.state.doc;
  const diagram = '```mermaid\ngraph LR\nA-->B\n```';
  for (const html of ['', `<pre>${diagram}</pre>`]) {
    paste(diagram, { html, mode: 'markdown' });
    expect(editor.state.doc).toBe(before);
  }
  expect(onToast).toHaveBeenCalledTimes(2);
  expect(onToast).toHaveBeenCalledWith('请把光标移到正文再粘贴图表');
});

it('选中多个单元格时继续按表格插件的规则填充', () => {
  const { editor, host, paste, view } = setup();
  host.setMarkdown(table);
  const cells: number[] = [];
  editor.state.doc.descendants((node, pos) => { if (node.type.name === 'tableCell') cells.push(pos); });
  view.dispatch(editor.state.tr.setSelection(CellSelection.create(editor.state.doc, cells[0], cells[1])));
  paste('**新内容**');
  expect(view.dom.querySelectorAll('td strong')).toHaveLength(2);
});

it('大粘贴优先拦截，图片文件照常保存，混合图文继续走 HTML', async () => {
  const onLargePaste = vi.fn(() => true);
  const { editor, paste, host, view } = setup({ onLargePaste });
  const parse = vi.spyOn(markdown, 'markdownToEditorHtml');
  paste('# 标题\n' + 'x'.repeat(2 * 1024 * 1024));
  expect(editor.isEmpty).toBe(true);
  const save = vi.spyOn(bridge, 'saveAsset').mockResolvedValue('assets/a.png');
  const files = [{ type: 'image/png', name: 'a.png', arrayBuffer: async () => new ArrayBuffer(8) } as File];
  paste('', { files });
  expect(await host.waitForImages()).toBe(true);
  expect(save).toHaveBeenCalledOnce();
  paste('# 标题', { files, html: '<p>原图<img src="assets/b.png"></p>' });
  expect(view.dom.querySelectorAll('img[src]')).toHaveLength(2);
  expect(editor.state.doc.textContent).toBe('原图');
  expect(save).toHaveBeenCalledOnce();
  expect(onLargePaste).toHaveBeenCalledOnce();
  expect(parse).not.toHaveBeenCalled();
});

it('图表和只读检查拦截后，同步调用纯文本和 HTML 粘贴只写本次内容', () => {
  const { editor, view, paste, host } = setup();
  const event = () => new Event('paste') as ClipboardEvent;
  host.setMarkdown(table);
  paste('```mermaid\ngraph LR\n```');
  view.pasteText('**原文**', event());
  expect(editor.state.doc.textContent).toBe('**原文**甲乙一二');
  host.setReviewReadOnly(true);
  view.pasteText('只读', event());
  host.setReviewReadOnly(false);
  view.pasteHTML('<strong>新</strong>', event());
  expect(view.dom.querySelector('strong')?.textContent).toBe('新');
  expect(editor.state.doc.textContent).toBe('**原文**新甲乙一二');
});

it('带文件的纯文本粘贴结束后不把临时内容带给下一次同步粘贴', () => {
  const { editor, view, paste } = setup();
  const files = [new File([], 'a.png', { type: 'image/png' })];
  paste('# 保留', { files, plain: true, html: '<img src="a.png">' });
  view.pasteHTML('<strong>下一次</strong>', new Event('paste') as ClipboardEvent);
  expect(view.dom.querySelector('strong')?.textContent).toBe('下一次');
  expect(editor.state.doc.textContent).toBe('# 保留下一次');
});

it('相对图片按当前文档目录显示，危险链接和图片不生效', () => {
  let path = '/docs/a.md';
  const { host, paste, view } = setup({ getDocPath: () => path });
  paste('![图片](assets/a.png) [危险](javascript:alert(1)) ![危险](javascript:alert(2))');
  expect(view.dom.querySelector('a')).toBeNull();
  expect(view.dom.querySelectorAll('img[src]')).toHaveLength(1);
  expect(view.dom.querySelector('img[src]')?.getAttribute('src')).toBe('/docs/assets/a.png');
  path = '/other/a.md';
  host.refreshImages();
  expect(view.dom.querySelector('img[src]')?.getAttribute('src')).toBe('/other/assets/a.png');
  expect(host.getMarkdown()).toContain('![图片](assets/a.png)');
});

it('紧排混排的普通列表与任务列表粘贴后分别渲染为普通项和勾选任务项', () => {
  const { editor, host, paste, view } = setup();
  paste('- 第一项\n- [x] 已完成任务');
  expect(editor.state.doc.childCount).toBe(2);
  expect(editor.state.doc.firstChild.type.name).toBe('bulletList');
  expect(editor.state.doc.lastChild.type.name).toBe('taskList');
  expect(editor.state.doc.lastChild.firstChild.attrs.checked).toBe(true);
  expect(view.dom.querySelectorAll('ul[data-type="taskList"] > li[data-checked="true"]')).toHaveLength(1);
  expect(host.getMarkdown()).toBe('- 第一项\n\n- [x] 已完成任务\n');
});
