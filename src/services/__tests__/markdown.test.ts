import { createBlueEditor } from '../../editor/createEditor';
import { describe, expect, it, vi } from 'vitest';
import type { JSONContent } from '@tiptap/core';
import type { Node as PMNode } from '@tiptap/pm/model';
import {
  decodeRawHtmlB64,
  editorJsonToMarkdown,
  encodeRawHtml,
  isAllowedImage,
  markdownToCleanHtml,
  markdownToEditorHtml,
  renderRawHtmlPreview,
  renderSplitPreview,
  serializeWithLines,
} from '../markdown';
import { resolveLocalPath } from '../../ui/paths';
import { hasActiveImageValidationScope } from '../htmlSanitizer';
import { buildPlatformHtml } from '../publish';

function parseFragment(html: string): DocumentFragment {
  const template = document.createElement('template');
  template.innerHTML = html;
  return template.content;
}

describe('base64 原始 HTML 编解码', () => {
  it('保留中文、换行和引号尖括号', () => {
    const raw = '<details open><summary>标题\n"引号"</summary>\n内容 & <em>斜体</em></details>';
    expect(decodeRawHtmlB64(encodeRawHtml(raw))).toBe(raw);
  });

  it('非法 base64 返回空串', () => {
    expect(decodeRawHtmlB64('不是base64!')).toBe('');
  });
});

describe('Issue #12 括号公式', () => {
  function createMathEditor() {
    const div = () => document.createElement('div');
    return createBlueEditor({
      element: div(), scrollContainer: div(), slashMenuEl: div(), tableBarEl: div(), bubbleBarEl: div(),
      getDocPath: () => null, isTypewriter: () => false, isFocusMode: () => false, getSoftLineBreaks: () => true,
      onChange: vi.fn(), onSelectionChange: vi.fn(), onOpenCard: vi.fn(), onOpenLink: vi.fn(), onToast: vi.fn(),
    });
  }

  it.each([
    ['$10-$20（含税），另有$x^2$', '$10-$20（含税），另有', 'x^2'],
    ['$10-$20，另有$x^2$', '$10-$20，另有', 'x^2'],
    ['$10~$20 元，另有$x$', '$10~$20 元，另有', 'x'],
    ['$10–$20 USD（含税），另有$x^2$', '$10–$20 USD（含税），另有', 'x^2'],
    ['$10～$20（含税）$a+b$', '$10～$20（含税）', 'a+b'],
    ['花费 $5 和 $10 计算 $a+b$', '花费 $5 和 $10 计算 ', 'a+b'],
    ['$1,000.50–$2,000.25, see$x$', '$1,000.50–$2,000.25, see', 'x'],
    ['$20 配合$x^2$', '$20 配合', 'x^2'],
    ['$20，另有$1+1=2$', '$20，另有', '1+1=2'],
    ['$20，另有\\(x^2\\)', '$20，另有', 'x^2'],
    ['$20,$x$', '$20,', 'x'],
    ['$1 + 1 = 2$', '', '1 + 1 = 2'],
    ['$5!$', '', '5!'],
    ['$1,2,3$', '', '1,2,3'],
    ['$2 x$', '', '2 x'],
    ['$2 xy$', '', '2 xy'],
    ['$2 x + 1$', '', '2 x + 1'],
    ['$3.14 r^2$', '', '3.14 r^2'],
    ['$2 \\times 3$', '', '2 \\times 3'],
    ['$$a+b$$', '', 'a+b'],
  ])('价格和数学公式保存重开时保持分开 %s', (source, text, latex) => {
    const host = createMathEditor();
    try {
      host.setMarkdown(source);
      for (const input of [source, host.getMarkdown()]) {
        const root = parseFragment(markdownToEditorHtml(input));
        expect(root.textContent?.trimEnd()).toBe(text.trimEnd());
        expect([...root.querySelectorAll('[data-latex]')].map(el => el.getAttribute('data-latex'))).toEqual([latex]);
      }
    } finally { host.destroy(); }
  });

  it.each(['$ x$', '$x $', '$2^3$4', '$x$1', '$10-$20'])('不合规的美元界定符留在正文 %s', source => {
    const root = parseFragment(markdownToEditorHtml(source));
    expect(root.querySelector('[data-latex]')).toBeNull();
    expect(root.textContent?.trim()).toBe(source);
  });

  it('编辑器里已有的公式紧跟数字，保存重开仍保留公式和数字', () => {
    const saved = editorJsonToMarkdown({ type: 'doc', content: [{ type: 'paragraph', content: [
      { type: 'mathInline', attrs: { latex: '2^3' } }, { type: 'text', text: '4' },
    ] }] });
    const root = parseFragment(markdownToEditorHtml(saved));
    expect(root.querySelector('[data-latex]')?.getAttribute('data-latex')).toBe('2^3');
    expect(root.textContent?.trim()).toBe('4');
  });

  it('未闭合方括号遇到单行公式就停止查找结束符', () => {
    const root = parseFragment(markdownToEditorHtml('\\[\n正文\n\n\\[x\\]\n\n后文\n\\]'));
    expect([...root.querySelectorAll('[data-latex]')].map(el => el.getAttribute('data-latex'))).toEqual(['x']);
    expect(root.textContent).toContain('正文');
    expect(root.textContent).toContain('后文');
  });

  it('多行不等式按完整公式解析并渲染', () => {
    const latex = '0\n<x\n<1';
    const md = `\\[\n${latex}\n\\]`;
    expect(parseFragment(markdownToEditorHtml(md)).querySelector('[data-latex]')?.getAttribute('data-latex')).toBe(latex);
    const rendered = parseFragment(markdownToCleanHtml(md, { renderMath: true }));
    expect(rendered.querySelector('.katex-display annotation')?.textContent).toBe(latex);
  });

  it('原文加载、点击修改块级和行内公式，两轮保存重开保留原界定符', () => {
    const source = String.raw`建议将动作分解为两层策略。

\[
e\sim\pi_\theta(e\mid s)
\]

选择化学键操作。

\[
R\sim\pi_\phi(R\mid s,e)
\]`;
    const popup = document.createElement('div');
    popup.innerHTML = '<div id="math-popover"><span id="math-pop-title"></span><textarea id="math-input"></textarea><div id="math-preview"></div><button id="math-save"></button><button id="math-cancel"></button></div>';
    document.body.append(popup);
    const host = createMathEditor();
    try {
      host.setMarkdown(source);
      expect(host.getMarkdown().trim()).toBe(source);
      const dom = host.editor.view.dom;
      expect(dom.querySelectorAll('.math-block .katex')).toHaveLength(2);
      const edit = (selector: string, value: string) => {
        dom.querySelector<HTMLElement>(selector)!.click();
        popup.querySelector('textarea')!.value = value;
        popup.querySelector<HTMLButtonElement>('#math-save')!.click();
        expect(dom.querySelector(`${selector} annotation`)?.textContent).toBe(value);
      };
      edit('.math-block', 'f(x)');
      const changed = source.replace(String.raw`e\sim\pi_\theta(e\mid s)`, 'f(x)');
      expect(host.getMarkdown().trim()).toBe(changed);
      host.setMarkdown(changed + '\n\n行内 \\(x\\) 和 $y$');
      edit('.math-inline', 'x^2');
      for (let i = 0; i < 2; i++) {
        const saved = host.getMarkdown();
        expect(saved.trim()).toBe(changed + '\n\n行内 \\(x^2\\) 和 $y$');
        host.setMarkdown(saved);
        expect(dom.querySelectorAll('.katex')).toHaveLength(4);
      }
    } finally {
      host.destroy();
      popup.remove();
    }
  });

  it('引用、列表、单行内嵌结束符、行内命令、转义、链接和图片描述', () => {
    const root = parseFragment(markdownToEditorHtml(String.raw`> \[
> a+b
> \]

- 文本
  \[
  a-b
  \]

   \[ x + y \]

\(\left(f(x)\right) < b > c \\) + d\) [\(x\)](url) ![\(y\) $z$](a.png)`));
    expect(root.querySelector('blockquote [data-delim="bracket"]')?.getAttribute('data-latex')).toBe('a+b');
    expect(root.querySelector('li [data-delim="bracket"]')?.getAttribute('data-latex')).toBe('a-b');
    expect(root.querySelector('a [data-delim="paren"]')?.getAttribute('data-latex')).toBe('x');
    expect(root.querySelector('img')?.alt).toBe(String.raw`\(y\) $z$`);
    expect([...root.querySelectorAll('[data-latex]')].map(el => el.getAttribute('data-latex'))).toEqual([
      'a+b', 'a-b', 'x + y', String.raw`\left(f(x)\right) < b > c \\) + d`, 'x',
    ]);
  });

  it('同一行的多对方括号保留中间链接，内部多余界定符不构成公式', () => {
    const root = parseFragment(markdownToEditorHtml(String.raw`\[a\] [正文](url) \[b\]

\[ x\] + y \]

\[a\[b\]`));
    expect(root.querySelector('[data-latex]')).toBeNull();
    expect(root.querySelector('a[href="url"]')?.textContent).toBe('正文');
  });

  it.each(['```js\n\\]\n```', '~~~\n\\]\n~~~', '<div>\n\\]\n</div>', '<!--\n\\]\n-->'])('未闭合公式不跨越 %s', block => {
    const root = parseFragment(markdownToEditorHtml(`\\[\n正文\n\n# 标题\n\n${block}`));
    expect(root.querySelector('[data-latex]')).toBeNull();
    expect(root.querySelector('h1')?.textContent).toBe('标题');
    expect(root.textContent).toContain('正文');
    if (!block.startsWith('<')) expect(root.querySelector('pre code')?.textContent?.trim()).toBe('\\]');
  });

  it('旧段落续行保留字面方括号，独立单行和紧接正文的多行公式仍可识别', () => {
    const root = parseFragment(markdownToEditorHtml(String.raw`第一行
\[foo\]

\[x\]

正文
\[
a < b \\
c < d
\]`));
    expect(root.querySelector('p')?.textContent).toContain('[foo]');
    expect([...root.querySelectorAll('[data-latex]')].map(el => el.getAttribute('data-latex'))).toEqual(['x', 'a < b \\\\\nc < d']);
  });

  it.each([
    ['a\\)+b', '$a\\)+b$'], [String.raw`\verb|\)|+b`, String.raw`$\verb|\)|+b$`],
    ['a\r\n+b', '\\(a +b\\)'], [String.raw`a\\)+b`, String.raw`\(a\\)+b\)`],
    [String.raw`a\$+\)`, String.raw`$a\$+\)$`],
  ])('行内公式编辑后保存重开不截断 %s', (latex, expected) => {
    const saved = editorJsonToMarkdown({ type: 'doc', content: [{ type: 'paragraph', content: [
      { type: 'mathInline', attrs: { delim: 'paren', latex } },
    ] }] });
    expect(saved.trim()).toBe(expected);
    const root = parseFragment(markdownToEditorHtml(saved));
    expect(root.querySelector('[data-latex]')?.getAttribute('data-latex')).toBe(latex.replace('\r\n', ' '));
  });

  it.each([
    ['a% comment\n+b', 'a +b'], ['50\\%\n+1', '50\\% +1'], ['a\\\\% comment\r\n+b', 'a\\\\ +b'],
  ])('行内公式合并换行时只删除未转义的注释 %s', (latex, expected) => {
    const saved = editorJsonToMarkdown({ type: 'doc', content: [{ type: 'paragraph', content: [
      { type: 'mathInline', attrs: { delim: 'paren', latex } },
    ] }] });
    expect(parseFragment(markdownToEditorHtml(saved)).querySelector('[data-latex]')?.getAttribute('data-latex')).toBe(expected);
  });

  it('两种行内界定符都冲突时保留字面源码', () => {
    const latex = String.raw`a\)+$x$+[b](url)`;
    const saved = editorJsonToMarkdown({ type: 'doc', content: [{ type: 'paragraph', content: [
      { type: 'mathInline', attrs: { delim: 'paren', latex } },
    ] }] });
    const root = parseFragment(markdownToEditorHtml(saved));
    expect(root.querySelector('a, [data-latex]')).toBeNull();
    expect(root.querySelector('p')?.textContent).toBe(latex);
  });

  it('双美元冲突时改用方括号', () => {
    const latex = 'a\n$$\nb';
    expect(editorJsonToMarkdown({ type: 'doc', content: [{ type: 'mathBlock', attrs: { latex } }] }).trim())
      .toBe(`\\[\n${latex}\n\\]`);
  });

  it('两种结束符同时冲突时连续保存重开两次都保留正文和下一条公式', () => {
    const host = createMathEditor();
    try {
      host.editor.commands.setContent({ type: 'doc', content: [
        { type: 'mathBlock', attrs: { delim: 'bracket', latex: 'a\n\\]\n$$\nb' } },
        { type: 'paragraph', content: [{ type: 'text', text: '后续正文' }] },
        { type: 'mathBlock', attrs: { latex: 'z' } },
      ] });
      for (let i = 0; i < 2; i++) {
        host.setMarkdown(host.getMarkdown());
        expect(host.editor.getJSON().content?.slice(0, 3)).toMatchObject([
          { type: 'mathBlock', attrs: { latex: 'a\n\\]\n    $$\nb' } },
          { type: 'paragraph', content: [{ text: '后续正文' }] },
          { type: 'mathBlock', attrs: { latex: 'z' } },
        ]);
      }
    } finally {
      host.destroy();
    }
  });

  it('块公式内部单独一行结束符改用双美元，重开保留全文', () => {
    const latex = 'a\n  \\]  \nb';
    const saved = editorJsonToMarkdown({ type: 'doc', content: [{ type: 'mathBlock', attrs: { delim: 'bracket', latex } }] });
    expect(saved.trim()).toBe(`$$\n${latex}\n$$`);
    expect(parseFragment(markdownToEditorHtml(saved)).querySelector('[data-latex]')?.getAttribute('data-latex')).toBe(latex);
  });

  it('代码、HTML、链接地址、双反斜杠、空公式和未闭合公式不吞正文', () => {
    const root = parseFragment(markdownToEditorHtml([
      '```\n\\[x\\] \\(x\\)\n```', '`\\[x\\] \\(x\\)`', '<div>\\(x\\)</div>',
      String.raw`\\(x\)`, String.raw`[\(a](url\))`, String.raw`[文字](a\(x\))`,
      String.raw`\(  \)`, String.raw`\[ \]`, '    \\[x\\]', '\\(跨行\n正文\\)', '\\[\n仍是正文', '# 标题',
    ].join('\n\n')));
    expect(root.querySelector('[data-latex]')).toBeNull();
    expect(root.textContent).toContain('仍是正文');
    expect(root.querySelector('h1')?.textContent).toBe('标题');
    expect(root.querySelectorAll('code')).toHaveLength(3);
  });

  it('未闭合的起始符不抢走后续公式的结束符', () => {
    const root = parseFragment(markdownToEditorHtml(String.raw`\(未闭合 \(x\)

\[
正文

\[
y
\]`));
    expect(root.textContent).toContain('正文');
    expect([...root.querySelectorAll('[data-latex]')].map(el => el.getAttribute('data-latex'))).toEqual(['x', 'y']);
  });

  it('普通段落的字面反斜杠和续行方括号不会变成块公式', () => {
    const lines = [String.raw`\[foo\]`, '[文本](地址) [尾]', String.raw`\[`, '正文', String.raw`\]`];
    const content = lines.flatMap((text, i) => [
      ...(i ? [{ type: 'hardBreak', attrs: { soft: true } }] : []), { type: 'text', text },
    ]);
    const saved = editorJsonToMarkdown({ type: 'doc', content: [{ type: 'paragraph', content }] });
    const root = parseFragment(markdownToEditorHtml(saved));
    expect(root.querySelector('[data-latex]')).toBeNull();
    root.querySelectorAll('br').forEach(el => el.replaceWith('\n'));
    expect(root.querySelector('p')?.textContent).toBe(lines.join('\n'));
  });
});

describe('markdownToEditorHtml', () => {
  it('转换常见语法为 TipTap 语义节点', () => {
    const markdown = [
      '# 标题',
      '',
      '**粗体** *斜体* ~~删除线~~',
      '',
      '> 普通引用',
      '',
      '> [!NOTE]',
      '> 提示内容',
      '',
      '- 项目一',
      '  - 嵌套项',
      '',
      '1. 第一',
      '2. 第二',
      '',
      '- [ ] 待办',
      '- [x] 完成',
      '',
      '| A | B |',
      '| --- | --- |',
      '| 1 | 2 |',
      '',
      '```ts',
      'const count = 1;',
      '```',
      '',
      '行内 $x^2$ 与块级公式：',
      '',
      '$$',
      'a+b',
      '$$',
      '',
      '![图片](https://example.com/a.png)',
      '',
      '[链接](https://example.com)',
    ].join('\n');

    const root = parseFragment(markdownToEditorHtml(markdown));

    expect(root.querySelector('h1')?.textContent).toBe('标题');
    expect(root.querySelector('strong')?.textContent).toBe('粗体');
    expect(root.querySelector('em')?.textContent).toBe('斜体');
    expect(root.querySelector('s')?.textContent).toBe('删除线');
    expect(root.querySelector('blockquote')?.textContent).toContain('普通引用');

    const callout = root.querySelector('div[data-type="callout"]');
    expect(callout?.getAttribute('data-kind')).toBe('note');
    expect(callout?.textContent).toContain('提示内容');

    expect(root.querySelector('ul li ul li')?.textContent).toBe('嵌套项');
    expect(root.querySelectorAll('ol > li')).toHaveLength(2);

    const taskList = root.querySelector('ul[data-type="taskList"]');
    expect(taskList).not.toBeNull();
    expect(taskList?.querySelectorAll('li[data-type="taskItem"]')).toHaveLength(2);
    expect(taskList?.querySelector('li[data-checked="true"]')?.textContent).toBe('完成');
    expect(taskList?.querySelector('li[data-checked="false"]')?.textContent).toBe('待办');

    expect(root.querySelectorAll('table th')).toHaveLength(2);
    expect(root.querySelector('table td')?.textContent).toBe('1');
    expect(root.querySelector('pre code')?.textContent).toContain('const count = 1;');

    expect(root.querySelector('span[data-type="math-inline"]')?.getAttribute('data-latex')).toBe('x^2');
    expect(root.querySelector('div[data-type="math-block"]')?.getAttribute('data-latex')).toBe('a+b');
    expect(root.querySelector('img')?.getAttribute('src')).toBe('https://example.com/a.png');
    expect(root.querySelector('a')?.getAttribute('href')).toBe('https://example.com');
  });

  it('代码块和行内代码里的美元符号不会识别成公式', () => {
    const markdown = [
      '```js',
      'const price = $5; // <tag> & "quote"',
      '```',
      '',
      '`a $b$ c`',
    ].join('\n');

    const root = parseFragment(markdownToEditorHtml(markdown));
    expect(root.querySelector('pre code')?.textContent).toContain('const price = $5; // <tag> & "quote"');
    expect(root.textContent).toContain('a $b$ c');
    expect(root.querySelector('[data-type="math-inline"]')).toBeNull();
    expect(root.querySelector('[data-type="math-block"]')).toBeNull();
  });

  it.each([
    ['价格 $5，执行 `$HOME`', 'code', '$HOME'],
    ['价格 $5，执行 ``a`$HOME``', 'code', 'a`$HOME'],
    ['价格 $5 和 [链接](docs/$x$.md)', 'a', '链接'],
    ['价格 $5 和 [链接](a.md "$标题$")', 'a', '链接'],
    ['价格 $5 和 <https://example.org/$x$.md>', 'a', 'https://example.org/$x$.md'],
    ['价格 $5 和 ![图片](images/$x$.png)', 'img', ''],
    ['价格 $5，执行 `echo`，再看 $a+b$', 'code', 'echo'],
  ])('价格不能越过代码、链接或图片与其他美元符号配对 %s', (source, tag, text) => {
    const root = parseFragment(markdownToEditorHtml(source));
    expect(root.textContent).toContain('价格 $5');
    expect(root.querySelector(tag)?.textContent).toBe(text);
    if (tag === 'img') expect(root.querySelector('img')?.getAttribute('src')).toBe('images/$x$.png');
    expect([...root.querySelectorAll('[data-latex]')].map(el => el.getAttribute('data-latex')))
      .toEqual(source.includes('$a+b$') ? ['a+b'] : []);
  });

  it('链接内的价格不与地址配对，普通方括号不影响公式', () => {
    const root = parseFragment(markdownToEditorHtml('[$5](docs/$x$.md) 和 $a[0]+b$'));
    expect(root.querySelector('a')?.textContent).toBe('$5');
    expect(root.querySelector('a')?.getAttribute('href')).toBe('docs/$x$.md');
    expect(root.querySelector('[data-latex]')?.getAttribute('data-latex')).toBe('a[0]+b');
  });

  it('HTML 块里的多行美元符号、图片地址和说明都按原文保留', () => {
    const raw = '<div>\n$$\n价格 $x$\n$$\n</div>';
    const markdown = `${raw}\n\n![价格 $a_b$](img/$x$.png)\n\n[链接](docs/$x$.md)\n\n$z_1 < z_2$`;
    const root = parseFragment(markdownToEditorHtml(markdown));
    expect(decodeRawHtmlB64(root.querySelector('[data-raw-b64]')!.getAttribute('data-raw-b64')!).trimEnd()).toBe(raw);
    expect(root.querySelector('img')?.alt).toBe('价格 $a_b$');
    expect(root.querySelector('img')?.getAttribute('src')).toBe('img/$x$.png');
    expect(root.querySelector('a')?.getAttribute('href')).toBe('docs/$x$.md');
    expect([...root.querySelectorAll('[data-latex]')].map(el => el.getAttribute('data-latex'))).toEqual(['z_1 < z_2']);
  });

  it('行内原始 HTML 被转义，空串保持为空', () => {
    expect(markdownToEditorHtml('')).toBe('');

    const root = parseFragment(markdownToEditorHtml('文本 <span onclick="alert(1)">原始</span>'));
    expect(root.querySelector('span')).toBeNull();
    expect(root.textContent).toContain('<span onclick="alert(1)">原始</span>');
  });
});

describe('editorJsonToMarkdown', () => {
  const doc: JSONContent = {
    type: 'doc',
    content: [
      { type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: '小节' }] },
      {
        type: 'paragraph',
        content: [
          { type: 'text', text: '中文 ' },
          { type: 'text', text: '加粗', marks: [{ type: 'bold' }] },
          { type: 'text', text: ' 与 ' },
          {
            type: 'text',
            text: '文档',
            marks: [{ type: 'link', attrs: { href: 'https://example.com/guide' } }],
          },
        ],
      },
      {
        type: 'taskList',
        content: [
          {
            type: 'taskItem',
            attrs: { checked: true },
            content: [{ type: 'paragraph', content: [{ type: 'text', text: '已完成' }] }],
          },
        ],
      },
      {
        type: 'table',
        content: [
          {
            type: 'tableRow',
            content: [
              { type: 'tableHeader', content: [{ type: 'paragraph', content: [{ type: 'text', text: '名称' }] }] },
              { type: 'tableHeader', content: [{ type: 'paragraph', content: [{ type: 'text', text: '值' }] }] },
            ],
          },
          {
            type: 'tableRow',
            content: [
              { type: 'tableCell', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'A' }] }] },
              { type: 'tableCell', content: [{ type: 'paragraph', content: [{ type: 'text', text: '1' }] }] },
            ],
          },
        ],
      },
      { type: 'mathBlock', attrs: { latex: 'x=1' } },
    ],
  };

  it('序列化 ProseMirror JSON 为 Markdown 并可再次解析', () => {
    const markdown = editorJsonToMarkdown(doc);

    expect(markdown).toBe(
      [
        '## 小节',
        '',
        '中文 **加粗** 与 [文档](https://example.com/guide)',
        '',
        '- [x] 已完成',
        '',
        '| 名称 | 值 |',
        '| --- | --- |',
        '| A | 1 |',
        '',
        '$$',
        'x=1',
        '$$',
        '',
      ].join('\n')
    );

    const root = parseFragment(markdownToCleanHtml(markdown));
    expect(root.querySelector('h2')?.textContent).toBe('小节');
    expect(root.querySelector('strong')?.textContent).toBe('加粗');
    expect(root.querySelector('a')?.getAttribute('href')).toBe('https://example.com/guide');
    expect(root.querySelector('table')?.textContent).toContain('名称');
  });

  it('换行后的行首和相邻的格式符号单独判断，普通变量和乘法保持原样', () => {
    const saved = editorJsonToMarkdown({ content: [{ type: 'paragraph', content: [
      { type: 'text', text: '*' },
      { type: 'text', text: '粗体', marks: [{ type: 'bold' }] },
      { type: 'text', text: '，foo_bar_baz 和 2 * 3' },
      { type: 'hardBreak' },
      { type: 'text', text: '# 正文，_foo_bar_，C:\\work\\doc' },
    ] }] });
    expect(saved).toBe('\\***粗体**，foo_bar_baz 和 2 * 3  \n\\# 正文，\\_foo_bar\\_，C:\\work\\doc\n');
    const root = parseFragment(markdownToEditorHtml(saved));
    expect(root.querySelector('strong')?.textContent).toBe('粗体');
    expect(root.querySelector('h1,em')).toBeNull();
  });

  it('旧节点的数字和布尔属性仍能按原值写出', () => {
    const saved = editorJsonToMarkdown({ content: [
      { type: 'image', attrs: { alt: 0, src: false, title: true } },
      { type: 'image', attrs: { alt: false, src: 123, title: 0 } },
      { type: 'paragraph', content: [
        { type: 'text', text: '链接', marks: [{ type: 'link', attrs: { href: 0, title: false } }] },
      ] },
    ] });
    expect(saved).toBe('![0](false "true")\n\n![false](123 "0")\n\n[链接](0 "false")\n');
  });

  it('带空格和括号的原始链接及图片地址都能重新解析', () => {
    const saved = editorJsonToMarkdown({ content: [
      { type: 'paragraph', content: [{ type: 'text', text: '文档', marks: [{ type: 'link', attrs: { href: 'docs/a b(.md' } }] }] },
      { type: 'image', attrs: { alt: '图', src: 'img/a b).png' } },
    ] });
    expect(saved).toBe('[文档](<docs/a b(.md>)\n\n![图](<img/a b).png>)\n');
    const root = parseFragment(markdownToEditorHtml(saved));
    expect(root.querySelector('a')!.getAttribute('href')).toBe('docs/a b(.md');
    expect(root.querySelector('img')!.getAttribute('src')).toBe('img/a b).png');
  });

  it('任务前缀后保留数字和井号', () => {
    const saved = editorJsonToMarkdown({ content: [{ type: 'taskList', content: ['1. 测试', '# 文档'].map(text => ({
      type: 'taskItem', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }],
    })) }] });
    expect(saved).toBe('- [ ] 1. 测试\n- [ ] # 文档\n');
    const root = parseFragment(markdownToEditorHtml(saved));
    expect([...root.querySelectorAll('li')].map(item => item.textContent)).toEqual(['1. 测试', '# 文档']);
  });

  it('空文档返回空串，图片宽度属性不影响 Markdown 输出', () => {
    expect(editorJsonToMarkdown({ type: 'doc', content: [] })).toBe('');
    expect(
      editorJsonToMarkdown({
        type: 'doc',
        content: [
          {
            type: 'image',
            attrs: { src: 'https://example.com/p.png', alt: '图', width: 320 },
          },
        ],
      })
    ).toBe('![图](https://example.com/p.png)\n');
  });
});

describe('markdownToCleanHtml 与原始 HTML 预览', () => {
  it('仅按需渲染行内与块级公式，保留代码里的美元符号', () => {
    const md = '行内 $x$ 和 `$y$`\n\n$$a^2$$\n\n$$\nb^2\n$$\n\n```\n$z$\n```';
    expect(markdownToCleanHtml(md)).not.toContain('katex');
    const root = parseFragment(markdownToCleanHtml(md, { renderMath: true }));
    expect(root.querySelectorAll('.katex')).toHaveLength(3);
    expect(root.querySelectorAll('.katex-display')).toHaveLength(2);
    expect(root.querySelector('code')?.textContent).toBe('$y$');
    expect(root.querySelector('pre')?.textContent).toContain('$z$');
  });
  it('details 内的 Markdown 正文会渲染且整体经过消毒', () => {
    const root = parseFragment(
      markdownToCleanHtml('<details open><summary>标题</summary>\n\n**加粗正文**\n</details>')
    );
    const details = root.querySelector('details');
    expect(details?.hasAttribute('open')).toBe(true);
    expect(details?.querySelector('summary')?.textContent).toBe('标题');
    expect(details?.querySelector('strong')?.textContent).toBe('加粗正文');
  });

  it('原始 HTML 预览拦截危险属性', () => {
    const html = renderRawHtmlPreview(
      '<details><summary>标题</summary>\n\n![图](x.png "onerror=alert(1)")\n</details>'
    );
    expect(html).toContain('raw-details-body');
    expect(html).toContain('<img');
  });

  it('支持图片地址解析回调，空串保持为空', () => {
    expect(markdownToCleanHtml('')).toBe('');
    const html = markdownToCleanHtml('<img src="images/a.png" alt="图">', {
      resolveImgSrc: (src) => `asset:///docs/${src}`,
    });
    expect(html).toContain('src="asset:///docs/images/a.png"');
  });

  it('连续徽章段落去掉软换行横排，正文段落软换行不受影响', () => {
    const html = markdownToCleanHtml('![a](1.png)\n![b](2.png)\n![c](3.png)\n\n甲\n乙', { softLineBreaks: true });
    const root = parseFragment(html);
    const badge = [...root.querySelectorAll('p')].find(p => p.querySelectorAll('img').length === 3)!;
    expect(badge.querySelectorAll('br')).toHaveLength(0);
    // 相邻徽章之间保留一个空格间距。
    expect([...badge.childNodes].filter(n => n.nodeType === 3 && n.nodeValue === ' ')).toHaveLength(2);
    const body = [...root.querySelectorAll('p')].find(p => p.textContent === '甲乙')!;
    expect(body.querySelectorAll('br')).toHaveLength(1);
  });

  it('被空行拆开的居中区域收进同一容器，文字与徽章都居中', () => {
    const md = '<div align="center">\n\n# 标题\n\n![a](1.png)\n![b](2.png)\n\n</div>\n\n正文';
    const root = parseFragment(markdownToCleanHtml(md, { softLineBreaks: true }));
    const wrap = root.querySelector('div[align="center"]') as HTMLElement;
    expect(wrap).toBeTruthy();
    expect(wrap.style.textAlign).toBe('center');
    expect(wrap.querySelector('h1')?.textContent).toBe('标题');
    expect(wrap.querySelectorAll('img')).toHaveLength(2);
    // 未被包裹的正文保持原位。
    expect([...root.children].at(-1)?.textContent).toBe('正文');
  });

  it('文档中的多个居中区域各自收拢', () => {
    const md = [
      '<div align="center">\n\n![a](1.png)\n![b](2.png)\n\n</div>',
      '',
      '# 正文标题',
      '',
      '<div align="center">\n\n![c](3.png)\n\n</div>',
      '',
      '结尾',
    ].join('\n');
    const root = parseFragment(markdownToCleanHtml(md, { softLineBreaks: true }));
    const wraps = root.querySelectorAll('div[align="center"]');
    expect(wraps).toHaveLength(2);
    expect(wraps[0].querySelectorAll('img')).toHaveLength(2);
    expect(wraps[1].querySelectorAll('img')).toHaveLength(1);
    // 区域外的内容保持原顺序与居中无关。
    expect(root.querySelector('h1')?.parentNode).toBe(root);
    expect([...root.children].at(-1)?.textContent).toBe('结尾');
  });

  it('前缀属性 data-align 不触发居中，与编辑器判定一致', () => {
    const md = '<div data-align="center">\n\n内容\n\n</div>\n\n正文';
    const root = parseFragment(markdownToCleanHtml(md, { softLineBreaks: true }));
    expect(root.querySelector('div[align="center"]')).toBeNull();
  });

  it('闭合标签与开标签不同名时被忽略，居中区域延续', () => {
    const md = '<div align="center">\n\n甲\n\n</center>\n\n乙\n\n</div>\n\n丙';
    const root = parseFragment(markdownToCleanHtml(md, { softLineBreaks: true }));
    const wrap = root.querySelector('div[align="center"]') as HTMLElement;
    expect(wrap).toBeTruthy();
    expect(wrap.textContent).toContain('甲');
    expect(wrap.textContent).toContain('乙');
    expect([...root.children].at(-1)?.textContent).toBe('丙');
  });

  it('单个图片段落不参与横排合并', () => {
    const root = parseFragment(markdownToCleanHtml('![a](1.png)', { softLineBreaks: true }));
    const p = root.querySelector('p')!;
    expect(p.querySelectorAll('img')).toHaveLength(1);
    expect(p.querySelectorAll('br')).toHaveLength(0);
  });

  it.each([
    '<div title="align=center">',
    '<div title="a align=center b">',
    '<div data-align="center">',
    '<p data-align="center">',
  ])('属性值里出现 align=center 的普通标签 %s 不会被误判为居中', (open) => {
    const md = [open, '', '内容', '', '</div>', '', '正文'].join('\n');
    const root = parseFragment(markdownToCleanHtml(md, { softLineBreaks: true }));
    expect(root.querySelector('div[align="center"]')).toBeNull();
    expect(root.textContent).toContain('内容');
    expect(root.textContent).toContain('正文');
  });

  it.each([
    ['<div align="center">', '</div>'],
    ["<div align='center'>", '</DIV>'],
    ['<div align=center>', '</div >'],
    ['<DIV ALIGN="CENTER">', '</DIV>'],
    ['<div title="a > b" align="center">', '</div>'],
    ['<center>', '</CENTER>'],
    ['<p align="center">', '</p>'],
  ])('合法居中标签 %s ... %s 均可识别并收拢中间内容', (open, close) => {
    const md = [open, '', '# 标题', '', '正文', '', close, '', '外面'].join('\n');
    const root = parseFragment(markdownToCleanHtml(md, { softLineBreaks: true }));
    const wrap = root.querySelector('div[align="center"]') as HTMLElement;
    expect(wrap).toBeTruthy();
    expect(wrap.style.textAlign).toBe('center');
    expect(wrap.querySelector('h1')?.textContent).toBe('标题');
    expect(wrap.textContent).toContain('正文');
    expect([...root.children].at(-1)?.textContent).toBe('外面');
  });

  it.each(['<div align="center"/>', '<div align="center" />', '<center />'])(
    '自闭合标签 %s 不会开启居中区域', (open) => {
      const md = [open, '', '内容', '', '</div>', '', '外面'].join('\n');
      const root = parseFragment(markdownToCleanHtml(md, { softLineBreaks: true }));
      const content = [...root.querySelectorAll('p')].find((p) => p.textContent === '内容')!;
      const outside = [...root.querySelectorAll('p')].find((p) => p.textContent === '外面')!;
      expect(content).toBeTruthy();
      expect(outside).toBeTruthy();
      expect(content.closest('[align="center"], center')).toBeNull();
      expect(outside.closest('[align="center"], center')).toBeNull();
      expect(root.querySelector('div[style]')).toBeNull();
    });

  it('未闭合的居中标签不会把后文包进居中容器', () => {
    const md = '<div align="center">\n\n甲\n\n乙\n\n丙';
    const root = parseFragment(markdownToCleanHtml(md, { softLineBreaks: true }));
    expect(root.querySelector('div[style]')).toBeNull();
    for (const text of ['甲', '乙', '丙']) {
      const p = [...root.querySelectorAll('p')].find((el) => el.textContent === text);
      expect(p, text).toBeTruthy();
      expect(p!.closest('[align="center"], center'), text).toBeNull();
    }
  });

  it('嵌套普通 div 不会提前结束外层居中 div，外层仍完整收拢', () => {
    const md = [
      '<div align="center">', '', '居中一', '', '<div>', '', '内层普通', '', '</div>', '', '仍在居中', '', '</div>', '', '外部',
    ].join('\n');
    const root = parseFragment(markdownToCleanHtml(md, { softLineBreaks: true }));
    const wraps = root.querySelectorAll('div[align="center"]');
    expect(wraps).toHaveLength(1);
    const wrap = wraps[0] as HTMLElement;
    expect(wrap.textContent).toContain('居中一');
    expect(wrap.textContent).toContain('内层普通');
    expect(wrap.textContent).toContain('仍在居中');
    expect([...root.children].at(-1)?.textContent).toBe('外部');
  });

  it('代码块和行内代码里的居中标签不生效', () => {
    const md = ['```html', '<div align="center">', '```', '', '`<center>` 文字', '', '正文'].join('\n');
    const root = parseFragment(markdownToCleanHtml(md, { softLineBreaks: true }));
    expect(root.querySelector('div[align="center"]')).toBeNull();
    expect(root.querySelector('pre code')?.textContent).toContain('<div align="center">');
    expect(root.textContent).toContain('<center> 文字');
  });

  it('居中区域保留原标签 id 与分屏各行的锚点，段落间换行文本不丢失', () => {
    const md = '<div align="center" id="intro">\n\n# 甲\n\n乙\n\n</div>\n\n丙';
    const { fragment, anchors } = renderSplitPreview(md, undefined, true);
    const wrap = fragment.querySelector('div[align="center"]') as HTMLElement;
    expect(wrap).toBeTruthy();
    expect(wrap.id).toBe('intro');
    expect(wrap.getAttribute('align')).toBe('center');
    expect(wrap.style.textAlign).toBe('center');
    const byLine = new Map(anchors.map((a) => [a.line, a.element]));
    // 标题和段落的锚点各自指向内部对应元素，而不是全部漂移到后面的丙。
    expect(byLine.get(2)?.tagName).toBe('H1');
    expect(byLine.get(2)?.textContent).toBe('甲');
    expect(byLine.get(4)?.tagName).toBe('P');
    expect(byLine.get(4)?.textContent).toBe('乙');
    expect(wrap.contains(byLine.get(2)!)).toBe(true);
    expect(wrap.contains(byLine.get(4)!)).toBe(true);
    expect(byLine.get(8)?.tagName).toBe('P');
    expect(byLine.get(8)?.textContent).toBe('丙');
    // 段落间的换行文本随块一起搬进容器，纯文本不会把甲乙粘在一起。
    expect(fragment.textContent).toContain('甲\n乙');
    expect(markdownToCleanHtml(md, { softLineBreaks: true })).toContain('id="intro"');
  });

  it.each(['wechat', 'zhihu', 'juejin'] as const)('%s 复制纯文本保留居中区域段落间换行，不把甲乙粘连', (platform) => {
    const md = '<div align="center" id="intro">\n\n# 甲\n\n乙\n\n</div>\n\n丙';
    const { plain } = buildPlatformHtml(md, platform, 'blue', true);
    expect(plain).toContain('甲\n乙');
    expect(plain).not.toContain('甲乙');
  });

  it('居中容器继承原开始标签属性时过滤危险属性，只保留白名单属性', () => {
    const md = '<div align="center" id="intro" dir="rtl" lang="zh" title="说明" onclick="alert(1)" onmouseover="steal()" style="background:url(javascript:alert(1))">\n\n甲\n\n</div>';
    const html = markdownToCleanHtml(md, { softLineBreaks: true });
    const wrap = parseFragment(html).querySelector('div[align="center"]') as HTMLElement;
    expect(wrap).toBeTruthy();
    expect(wrap.id).toBe('intro');
    expect(wrap.getAttribute('dir')).toBe('rtl');
    expect(wrap.getAttribute('lang')).toBe('zh');
    expect(wrap.getAttribute('title')).toBe('说明');
    expect(wrap.hasAttribute('onclick')).toBe(false);
    expect(wrap.hasAttribute('onmouseover')).toBe(false);
    expect(wrap.getAttribute('style')).toBe('text-align:center');
    expect(html.toLowerCase()).not.toContain('javascript:');
    expect(html.toLowerCase()).not.toContain('onclick');
    expect(html.toLowerCase()).not.toContain('onmouseover');
  });

  it('center 标签上的合法属性同样继承到居中容器', () => {
    const md = '<center id="hero" dir="rtl">\n\n甲\n\n</center>';
    const wrap = parseFragment(markdownToCleanHtml(md, { softLineBreaks: true })).querySelector('div[align="center"]') as HTMLElement;
    expect(wrap).toBeTruthy();
    expect(wrap.id).toBe('hero');
    expect(wrap.getAttribute('dir')).toBe('rtl');
  });

  it('双空格硬换行保留 <br>，整段不参与徽章横排', () => {
    const md = '![a](1.png)  \n![b](2.png)';
    for (const softLineBreaks of [true, false]) {
      const html = markdownToCleanHtml(md, { softLineBreaks });
      const p = parseFragment(html).querySelector('p')!;
      expect(p.querySelectorAll('img')).toHaveLength(2);
      expect(p.querySelectorAll('br')).toHaveLength(1);
      expect(html).not.toContain('data-blue-soft-break');
    }
  });

  it('反斜杠硬换行保留 <br>，整段不参与徽章横排', () => {
    const md = '![a](1.png)\\\n![b](2.png)';
    const html = markdownToCleanHtml(md, { softLineBreaks: true });
    const p = parseFragment(html).querySelector('p')!;
    expect(p.querySelectorAll('img')).toHaveLength(2);
    expect(p.querySelectorAll('br')).toHaveLength(1);
    expect(html).not.toContain('data-blue-soft-break');
  });

  it('显式 <br> 保留，不参与徽章横排', () => {
    const md = '![a](1.png)<br>![b](2.png)';
    const html = markdownToCleanHtml(md, { softLineBreaks: true });
    const p = parseFragment(html).querySelector('p')!;
    expect(p.querySelectorAll('img')).toHaveLength(2);
    expect(p.querySelectorAll('br')).toHaveLength(1);
    expect(html).not.toContain('data-blue-soft-break');
  });

  it('原始 HTML 的 <p><img><br><img></p> 保留原样', () => {
    const md = '<p><img src="1.png" alt="a"><br><img src="2.png" alt="b"></p>';
    for (const softLineBreaks of [true, false, undefined]) {
      const html = markdownToCleanHtml(md, { softLineBreaks });
      const p = parseFragment(html).querySelector('p')!;
      expect(p.querySelectorAll('img')).toHaveLength(2);
      expect(p.querySelectorAll('br')).toHaveLength(1);
      expect(html).not.toContain('data-blue-soft-break');
    }
  });

  it('软换行与硬换行混排时整段保留原样', () => {
    const md = '![a](1.png)\n![b](2.png)  \n![c](3.png)';
    const html = markdownToCleanHtml(md, { softLineBreaks: true });
    const p = parseFragment(html).querySelector('p')!;
    expect(p.querySelectorAll('img')).toHaveLength(3);
    expect(p.querySelectorAll('br')).toHaveLength(2);
    expect(html).not.toContain('data-blue-soft-break');
  });
});

describe('文档软换行', () => {
  const soft = { type: 'hardBreak', attrs: { soft: true } };
  const text = (text: string) => ({ type: 'text', text });
  it('只处理段内换行，旧调用保留原始 LF 和提示标签', () => {
    const md = '甲\n乙<br/>\n丙<br><br>丁  \n戊';
    expect(markdownToCleanHtml(md)).toBe('<p>甲\n乙<br>\n丙<br><br>丁<br>\n戊</p>\n');
    expect(markdownToCleanHtml('> [!TIP]\n> 正文')).toContain('[!TIP]\n正文');
    expect(markdownToCleanHtml(md, { softLineBreaks: true })).toContain('甲<br>乙<br>丙<br><br>丁<br>\n戊');
    expect(markdownToCleanHtml(md, { softLineBreaks: false })).toContain('甲 乙<br>丙<br><br>丁<br>\n戊');
    const html = parseFragment(markdownToEditorHtml(md));
    expect(html.querySelectorAll('br')).toHaveLength(5);
    expect(html.querySelectorAll('br[data-blue-soft="1"]')).toHaveLength(1);
  });

  it.each(['# 题', '- 项', '1. 项', '2) 项', '> 引', '--', '===', '```js', '  ~~~', '   ---', '   # 题', '  1. 项', ' > 引', '   - 项'])('续行 %s 不改变段落结构', line => {
    const doc = { content: [{ type: 'paragraph', content: [text('甲'), soft, text(line)] }] };
    const markdown = editorJsonToMarkdown(doc);
    expect(markdown).toContain('\\');
    expect(serializeWithLines(doc).markdown).toBe(markdown);
    const parsed = parseFragment(markdownToEditorHtml(markdown));
    expect(parsed.firstElementChild?.tagName).toBe('P');
    expect(parsed.childElementCount).toBe(1);
    expect(parsed.querySelector('p')?.textContent).toBe(`甲${line}`);
    expect(parsed.querySelectorAll('br[data-blue-soft]')).toHaveLength(1);
  });

  it('换行实体仅在行内生效，转义、代码、公式和地址仍保留原意', () => {
    const md = '甲<br>&#10;乙\\&#10; `&#10;` $&#10;$ [链接](https://a.cn/\\&#10;)\n\n```txt\n&#10;\n```';
    const rich = parseFragment(markdownToEditorHtml(md));
    expect(rich.querySelectorAll('br')).toHaveLength(2);
    expect(rich.querySelectorAll('br[data-blue-soft]')).toHaveLength(1);
    expect(rich.querySelector('p')?.textContent).toContain('甲乙&#10; &#10;');
    expect(rich.querySelector('[data-latex]')?.getAttribute('data-latex')).toBe('&#10;');
    expect(rich.querySelector('a')?.getAttribute('href')).toBe('https://a.cn/&#10;');
    expect(rich.querySelector('pre')?.textContent).toBe('&#10;\n');
  });

  it('跨行链接、粗体中的行首按实际包装符转义，尾空格和反斜线不生成硬换行', () => {
    for (const marks of [[{ type: 'bold' }], [{ type: 'link', attrs: { href: 'https://a.cn' } }]]) {
      const content = [text('甲  '), soft, text('1. 乙\\'), soft, text('# 题')].map(n => ({ ...n, marks }));
      const saved = editorJsonToMarkdown({ content: [{ type: 'paragraph', content }] });
      expect(saved).toContain('甲&#32;&#32;\n1\\. 乙\\\\\n\\# 题');
      expect(parseFragment(markdownToEditorHtml(saved)).querySelectorAll('br[data-blue-soft]')).toHaveLength(2);
    }
  });

  it('R2-H3 段首段尾、连续硬换行和单元格内分段用 BR，单元格软换行用实体', () => {
    const br = { type: 'hardBreak' };
    const p = { type: 'paragraph', content: [br, text('甲'), br, br, text('乙'), br] };
    expect(editorJsonToMarkdown({ content: [p] })).toBe('<br>甲<br><br>乙<br>\n');
    const cell = { type: 'tableCell', content: [
      { type: 'paragraph', content: [text('甲'), soft, text('乙'), br, text('丙')] },
      { type: 'paragraph', content: [text('丁')] },
    ] };
    const table = { type: 'table', content: [{ type: 'tableRow', content: [cell] }] };
    expect(editorJsonToMarkdown({ content: [table] })).toBe('| 甲&#10;乙<br>丙<br>丁 |\n| --- |\n');
  });

  it.each([['NOTE', '说明'], ['TIP', '提示'], ['WARNING', '注意'], ['IMPORTANT', '重点'], ['CAUTION', '警示']])('识别嵌套 %s，保留正文换行，锚点仍指向原行', (kind, label) => {
    const md = `> [!${kind}]\n> 甲\n> 乙\n>\n> > [!TIP]  \n> > 内文\n\n末段`;
    const rich = parseFragment(markdownToEditorHtml(md));
    expect(rich.querySelectorAll('[data-type="callout"]')).toHaveLength(2);
    expect(rich.querySelector('p')?.innerHTML).toBe('甲<br data-blue-soft="1">乙');
    for (const on of [true, false]) {
      const { fragment, anchors } = renderSplitPreview(md, undefined, on);
      expect(anchors.map(a => a.line)).toEqual([0, 7]);
      expect(anchors[0].element).toBe(fragment.firstElementChild);
      expect(fragment.querySelector('.callout-head')?.textContent).toBe(label);
      expect(fragment.querySelectorAll('.callout-head')).toHaveLength(2);
      expect(fragment.querySelector('p')?.innerHTML).toBe(on ? '甲<br>乙' : '甲 乙');
      expect(fragment.querySelector('.callout-box .callout-box p')?.innerHTML).toBe('内文');
    }
  });

  it('五种提示框（含小写 [!caution]）解析与 Markdown 保存往返无损', () => {
    for (const kind of ['NOTE', 'TIP', 'WARNING', 'IMPORTANT', 'CAUTION']) {
      for (const written of [kind, kind.toLowerCase()]) {
        const md = `> [!${written}]\n> 正文第一行\n>\n> 正文第二行`;
        const rich = parseFragment(markdownToEditorHtml(md));
        const box = rich.querySelector('[data-type="callout"]');
        expect(box?.getAttribute('data-kind')).toBe(kind.toLowerCase());
        const saved = editorJsonToMarkdown({
          content: [{
            type: 'callout',
            attrs: { kind: kind.toLowerCase() },
            content: [
              { type: 'paragraph', content: [{ type: 'text', text: '正文第一行' }] },
              { type: 'paragraph', content: [{ type: 'text', text: '正文第二行' }] },
            ],
          }],
        });
        expect(saved).toBe(`> [!${kind}]\n> 正文第一行\n>\n> 正文第二行\n`);
        const again = parseFragment(markdownToEditorHtml(saved));
        expect(again.querySelector('[data-type="callout"]')?.getAttribute('data-kind')).toBe(kind.toLowerCase());
      }
    }
    expect(parseFragment(markdownToCleanHtml('> [!CAUTION]\n> 警示内容', { softLineBreaks: true })).querySelector('.callout-head')?.textContent).toBe('警示');
  });

  it('提示框首节点为分隔线时保存补空引用行，重新解析仍是提示框加分隔线', () => {
    const saved = editorJsonToMarkdown({
      content: [{
        type: 'callout',
        attrs: { kind: 'caution' },
        content: [{ type: 'horizontalRule' }],
      }],
    });
    expect(saved).toBe('> [!CAUTION]\n>\n> ---\n');
    const rich = parseFragment(markdownToEditorHtml(saved));
    const box = rich.querySelector('[data-type="callout"]');
    expect(box?.getAttribute('data-kind')).toBe('caution');
    expect(box?.querySelector('hr')).not.toBeNull();

    const div = () => document.createElement('div');
    const host = createBlueEditor({
      element: div(), scrollContainer: div(), slashMenuEl: div(), tableBarEl: div(), bubbleBarEl: div(),
      getDocPath: () => null, isTypewriter: () => false, isFocusMode: () => false,
      onChange: vi.fn(), onSelectionChange: vi.fn(), onOpenCard: vi.fn(), onOpenLink: vi.fn(), onToast: vi.fn(),
    });
    try {
      host.setMarkdown(saved);
      const first = host.editor.state.doc.firstChild;
      expect(first?.type.name).toBe('callout');
      expect(first?.attrs.kind).toBe('caution');
      expect(first?.child(0).type.name).toBe('horizontalRule');
      expect(host.getMarkdown()).toBe(saved);
    } finally { host.destroy(); }
  });

  it('提示框首节点为非 1 起始的有序列表时保存补空引用行，重开仍为有序列表', () => {
    const saved = editorJsonToMarkdown({
      content: [{
        type: 'callout',
        attrs: { kind: 'caution' },
        content: [{
          type: 'orderedList',
          attrs: { start: 3 },
          content: [
            { type: 'listItem', content: [{ type: 'paragraph', content: [{ type: 'text', text: '要点' }] }] },
            { type: 'listItem', content: [{ type: 'paragraph', content: [{ type: 'text', text: '第二项' }] }] },
          ],
        }],
      }],
    });
    expect(saved).toBe('> [!CAUTION]\n>\n> 3. 要点\n> 4. 第二项\n');
    const rich = parseFragment(markdownToEditorHtml(saved));
    const box = rich.querySelector('[data-type="callout"]');
    expect(box?.getAttribute('data-kind')).toBe('caution');
    expect(box?.querySelector('ol')?.getAttribute('start')).toBe('3');
    expect([...box!.querySelectorAll('li')].map(li => li.textContent)).toEqual(['要点', '第二项']);

    const div = () => document.createElement('div');
    const host = createBlueEditor({
      element: div(), scrollContainer: div(), slashMenuEl: div(), tableBarEl: div(), bubbleBarEl: div(),
      getDocPath: () => null, isTypewriter: () => false, isFocusMode: () => false,
      onChange: vi.fn(), onSelectionChange: vi.fn(), onOpenCard: vi.fn(), onOpenLink: vi.fn(), onToast: vi.fn(),
    });
    try {
      host.setMarkdown('> [!CAUTION]\n>\n> 3. 要点\n> 4. 第二项');
      const first = host.editor.state.doc.firstChild;
      expect(first?.type.name).toBe('callout');
      expect(first?.attrs.kind).toBe('caution');
      expect(first?.child(0).type.name).toBe('orderedList');
      expect(first?.child(0).attrs.start).toBe(3);
      expect(host.getMarkdown()).toBe(saved);
    } finally { host.destroy(); }
  });

  it('提示框首块有序列表即使从 1 开始且首项为空，保存补空引用行且重开保持列表结构', () => {
    const saved = editorJsonToMarkdown({
      content: [{
        type: 'callout',
        attrs: { kind: 'caution' },
        content: [{
          type: 'orderedList',
          attrs: { start: 1 },
          content: [
            { type: 'listItem', content: [{ type: 'paragraph' }] },
            { type: 'listItem', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'body' }] }] },
          ],
        }],
      }],
    });
    expect(saved).toBe('> [!CAUTION]\n>\n> 1. \n> 2. body\n');
    const rich = parseFragment(markdownToEditorHtml(saved));
    const box = rich.querySelector('[data-type="callout"]');
    expect(box?.getAttribute('data-kind')).toBe('caution');
    expect(box?.querySelectorAll('ol > li')).toHaveLength(2);
    expect(box?.querySelectorAll('ol > li')[1].textContent).toBe('body');
  });

  it('普通引用中的字面 [!TIP][abc] 经实体转义保存后重开仍为普通引用且不丢字', () => {
    const div = () => document.createElement('div');
    const host = createBlueEditor({
      element: div(), scrollContainer: div(), slashMenuEl: div(), tableBarEl: div(), bubbleBarEl: div(),
      getDocPath: () => null, isTypewriter: () => false, isFocusMode: () => false,
      onChange: vi.fn(), onSelectionChange: vi.fn(), onOpenCard: vi.fn(), onOpenLink: vi.fn(), onToast: vi.fn(),
    });
    try {
      host.setMarkdown('> \\[!TIP][abc]');
      expect(host.editor.state.doc.firstChild?.type.name).toBe('blockquote');
      expect(host.editor.state.doc.firstChild?.textContent).toBe('[!TIP][abc]');
      const saved = host.getMarkdown();
      host.setMarkdown(saved);
      expect(host.editor.state.doc.firstChild?.type.name).toBe('blockquote');
      expect(host.editor.state.doc.firstChild?.textContent).toBe('[!TIP][abc]');
    } finally { host.destroy(); }
  });

  it('普通引用块首行是字面 [!CAUTION] 后跟硬换行/图片/公式/行内代码时保存重开仍是普通引用块且内容无损', () => {
    const div = () => document.createElement('div');
    const createHost = () => createBlueEditor({
      element: div(), scrollContainer: div(), slashMenuEl: div(), tableBarEl: div(), bubbleBarEl: div(),
      getDocPath: () => null, isTypewriter: () => false, isFocusMode: () => false,
      onChange: vi.fn(), onSelectionChange: vi.fn(), onOpenCard: vi.fn(), onOpenLink: vi.fn(), onToast: vi.fn(),
    });
    const cases: Array<{ name: string; content: JSONContent[]; saved: string; verify: (p: PMNode) => void }> = [
      {
        name: '硬换行',
        content: [
          { type: 'text', text: '[!CAUTION]' },
          { type: 'hardBreak' },
          { type: 'text', text: '后续' },
        ],
        saved: '> \\[!CAUTION]  \n> 后续\n',
        verify: (p) => {
          expect(p.childCount).toBe(3);
          expect(p.child(0).textContent).toBe('[!CAUTION]');
          expect(p.child(1).type.name).toBe('hardBreak');
          expect(p.child(2).textContent).toBe('后续');
        },
      },
      {
        name: '图片',
        content: [
          { type: 'text', text: '[!CAUTION]' },
          { type: 'image', attrs: { src: 'https://a.cn/x.png', alt: '图' } },
        ],
        saved: '> \\[!CAUTION]![图](https://a.cn/x.png)\n',
        verify: (p) => {
          expect(p.childCount).toBe(2);
          expect(p.child(0).textContent).toBe('[!CAUTION]');
          expect(p.child(1).type.name).toBe('image');
          expect(p.child(1).attrs.src).toBe('https://a.cn/x.png');
          expect(p.child(1).attrs.alt).toBe('图');
        },
      },
      {
        name: '行内公式',
        content: [
          { type: 'text', text: '[!CAUTION]' },
          { type: 'mathInline', attrs: { latex: 'x^2' } },
        ],
        saved: '> \\[!CAUTION]$x^2$\n',
        verify: (p) => {
          expect(p.childCount).toBe(2);
          expect(p.child(0).textContent).toBe('[!CAUTION]');
          expect(p.child(1).type.name).toBe('mathInline');
          expect(p.child(1).attrs.latex).toBe('x^2');
        },
      },
      {
        name: '行内代码',
        content: [
          { type: 'text', text: '[!CAUTION]' },
          { type: 'text', text: 'code', marks: [{ type: 'code' }] },
        ],
        saved: '> \\[!CAUTION]`code`\n',
        verify: (p) => {
          expect(p.childCount).toBe(2);
          expect(p.child(0).textContent).toBe('[!CAUTION]');
          expect(p.child(1).textContent).toBe('code');
          expect(p.child(1).marks.some(mark => mark.type.name === 'code')).toBe(true);
        },
      },
    ];
    for (const { name, content, saved, verify } of cases) {
      const host = createHost();
      try {
        host.editor.commands.setContent({ type: 'doc', content: [{ type: 'blockquote', content: [{ type: 'paragraph', content }] }] });
        const markdown = host.getMarkdown();
        expect(markdown, name).toBe(saved);
        for (const html of [
          markdownToEditorHtml(markdown),
          markdownToCleanHtml(markdown, { softLineBreaks: true }),
          markdownToCleanHtml(markdown),
        ]) {
          expect(html, name).not.toContain('data-type="callout"');
          expect(html, name).not.toContain('callout-head');
          expect(html, name).not.toContain('data-literal-callout');
        }
        host.setMarkdown(markdown);
        const first = host.editor.state.doc.firstChild!;
        expect(first.type.name, name).toBe('blockquote');
        expect(first.childCount, name).toBe(1);
        const paragraph = first.child(0);
        expect(paragraph.type.name, name).toBe('paragraph');
        verify(paragraph);
        expect(host.getMarkdown(), name).toBe(saved);
      } finally { host.destroy(); }
    }
  });

  it('普通引用开头的 [!CAUTION](网址) 保存重开后仍是链接', () => {
    const href = 'https://example.test/guide';
    const saved = editorJsonToMarkdown({
      content: [{ type: 'blockquote', content: [{ type: 'paragraph', content: [
        { type: 'text', text: '!CAUTION', marks: [{ type: 'link', attrs: { href } }] },
      ] }] }],
    });
    const rich = parseFragment(markdownToEditorHtml(saved));
    expect(rich.querySelector('blockquote a')?.getAttribute('href')).toBe(href);
    expect(saved).toBe(`> [!CAUTION](${href})\n`);
  });

  it('普通引用有前导空段落时，首个可见段落的字面标记也不会变成提示框', () => {
    const saved = editorJsonToMarkdown({
      content: [{ type: 'blockquote', content: [
        { type: 'paragraph' },
        { type: 'paragraph', content: [{ type: 'text', text: '[!CAUTION] 说明文字' }] },
      ] }],
    });
    const rich = parseFragment(markdownToEditorHtml(saved));
    expect(rich.querySelector('blockquote p')?.textContent).toBe('[!CAUTION] 说明文字');
  });

  it('源码显式转义的字面标记与真正提示框互不干扰', () => {
    const literal = parseFragment(markdownToEditorHtml('> \\[!CAUTION]<br>\n> 后续'));
    const bq = literal.querySelector('blockquote');
    expect(bq?.hasAttribute('data-literal-callout')).toBe(false);
    expect(literal.querySelector('[data-type="callout"]')).toBeNull();
    expect(bq?.querySelector('p br')).not.toBeNull();
    expect(bq?.textContent).toContain('[!CAUTION]');
    expect(bq?.textContent).toContain('后续');

    const genuine = parseFragment(markdownToEditorHtml('> [!CAUTION]\n> 警示内容'));
    expect(genuine.querySelector('[data-type="callout"]')?.getAttribute('data-kind')).toBe('caution');

    const nested = parseFragment(markdownToEditorHtml('> [!NOTE]\n> > \\[!TIP] 字面\n> > 内文'));
    const outer = nested.querySelector('[data-type="callout"]');
    expect(outer?.getAttribute('data-kind')).toBe('note');
    expect(outer?.querySelector('blockquote')?.textContent).toContain('[!TIP] 字面');
    expect(outer?.querySelector('blockquote [data-type="callout"]')).toBeNull();

    const div = () => document.createElement('div');
    const host = createBlueEditor({
      element: div(), scrollContainer: div(), slashMenuEl: div(), tableBarEl: div(), bubbleBarEl: div(),
      getDocPath: () => null, isTypewriter: () => false, isFocusMode: () => false,
      onChange: vi.fn(), onSelectionChange: vi.fn(), onOpenCard: vi.fn(), onOpenLink: vi.fn(), onToast: vi.fn(),
    });
    try {
      // 源码里显式写 <br> 的字面标记重开后硬换行同样不丢
      host.setMarkdown('> \\[!CAUTION]<br>\n> 后续');
      const literalFirst = host.editor.state.doc.firstChild!;
      expect(literalFirst.type.name).toBe('blockquote');
      const literalParagraph = literalFirst.child(0);
      expect(literalParagraph.childCount).toBe(3);
      expect(literalParagraph.child(0).textContent).toBe('[!CAUTION]');
      expect(literalParagraph.child(1).type.name).toBe('hardBreak');
      expect(literalParagraph.child(2).textContent).toBe('后续');

      host.setMarkdown('> [!CAUTION]\n> 警示内容');
      expect(host.editor.state.doc.firstChild?.type.name).toBe('callout');
      const saved = host.getMarkdown();
      expect(saved).toBe('> [!CAUTION]\n> 警示内容\n');
      host.setMarkdown(saved);
      expect(host.editor.state.doc.firstChild?.type.name).toBe('callout');
      expect(host.editor.state.doc.firstChild?.attrs.kind).toBe('caution');
      expect(host.getMarkdown()).toBe(saved);
    } finally { host.destroy(); }
  });

  it('折叠正文随偏好刷新，公式、图表和代码的源码不变', () => {
    const raw = '<details><summary>详情</summary>甲\n乙</details>';
    expect(renderRawHtmlPreview(raw, undefined, false)).toContain('甲 乙');
    expect(renderRawHtmlPreview(raw, undefined, true)).toContain('甲<br>乙');
    const md = '```mermaid\ngraph TD\nA-->B\n```\n\n$$\nx\n+y\n$$\n\n`甲` $x$';
    expect(markdownToCleanHtml(md, { renderMath: true, softLineBreaks: true })).toBe(markdownToCleanHtml(md, { renderMath: true, softLineBreaks: false }));
  });

  it('行内公式含 \\verb 内字面百分号与换行时不截断内容', () => {
    for (const delim of ['paren', 'dollar'] as const) {
      const attrs = delim === 'paren' ? { latex: '\\verb|50%|+x\n+1', delim: 'paren' } : { latex: '\\verb*+50%++x\n+1' };
      const saved = editorJsonToMarkdown({ content: [{ type: 'paragraph', content: [{ type: 'mathInline', attrs }] }] });
      const expectedLatex = delim === 'paren' ? '\\verb|50%|+x +1' : '\\verb*+50%++x +1';
      expect(saved).toBe(delim === 'paren' ? `\\(${expectedLatex}\\)\n` : `$${expectedLatex}$\n`);
      const parsed = parseFragment(markdownToEditorHtml(saved));
      const node = parsed.querySelector('[data-type="math-inline"]');
      expect(node?.getAttribute('data-latex')).toBe(expectedLatex);
    }
  });
});

describe('行内本地路径与代码边界', () => {
  function createEditor(markdown: string) {
    const div = () => document.createElement('div');
    const host = createBlueEditor({
      element: div(), scrollContainer: div(), slashMenuEl: div(), tableBarEl: div(), bubbleBarEl: div(),
      getDocPath: () => '/docs/a.md', isTypewriter: () => false, isFocusMode: () => false, getSoftLineBreaks: () => true,
      onChange: vi.fn(), onSelectionChange: vi.fn(), onOpenCard: vi.fn(), onOpenLink: vi.fn(), onToast: vi.fn(),
    });
    host.setMarkdown(markdown);
    return host;
  }

  function imageSources(host: ReturnType<typeof createBlueEditor>): unknown[] {
    const out: unknown[] = [];
    host.editor.state.doc.descendants(node => { if (node.type.name === 'image') out.push(node.attrs.src); });
    return out;
  }

  function editTwice(source: string, check: (host: ReturnType<typeof createEditor>, saved: string) => void) {
    const host = createEditor(`前言\n\n${source}`);
    try {
      for (let round = 1; round <= 2; round++) {
        host.editor.view.dispatch(host.editor.state.tr.insertText('改', 1));
        const saved = host.getMarkdown();
        expect(saved).toContain(`${'改'.repeat(round)}前言`);
        host.setMarkdown(saved);
        check(host, saved);
      }
    } finally {
      host.destroy();
    }
  }

  it.each([
    ['用 ` 开始\n```js\nconst keep = 42;\n```\n用 ` 结束', 'js', 'const keep = 42;'],
    ['  ~~~md\n`<details>示例</details>`\n  ~~~', 'md', '`<details>示例</details>`'],
    ['  ~~~md\n<details>示例</details>\n  ~~~', 'md', '<details>示例</details>'],
    ['  ```html\n<details>\n<summary>标题</summary>\n正文\n</details>\n  ```', 'html', '<details>\n<summary>标题</summary>\n正文\n</details>'],
  ])('围栏外的反引号和围栏内的 HTML 不改变代码块 %#', (source, lang, body) => {
    editTwice(source, (host, saved) => {
      expect(saved).toContain(`\`\`\`${lang}\n${body}\n\`\`\``);
      expect(saved).not.toContain('@@BLUE_');
      const nodes = host.editor.getJSON().content!;
      expect(nodes.filter(n => n.type === 'codeBlock')).toMatchObject([{ content: [{ text: `${body}\n` }] }]);
      expect(nodes.some(n => n.type === 'rawHtmlBlock')).toBe(false);
    });
  });

  it.each(['[链接](target.md "``") ', '\\`'])('标题或转义反引号不影响跨行代码 %s', prefix => {
    editTwice(prefix + '``示例 `code` 与\n![示例](a b.png)``', (host, saved) => {
      expect(saved).toContain('``示例 `code` 与 ![示例](a b.png)``');
      expect(saved).not.toContain('<a b.png>');
      expect(imageSources(host)).toEqual([]);
      expect(host.editor.view.dom.querySelector('code')?.textContent).toBe('示例 `code` 与 ![示例](a b.png)');
      if (prefix.startsWith('[')) expect(saved).toContain('[链接](target.md "``")');
    });
  });

  it('两侧单元格里的反引号不会挡住中间的图片', () => {
    editTwice('| 甲 | 乙 | 丙 |\n| --- | --- | --- |\n| ` | ![外部](c d.png) | ` |', (host, saved) => {
      expect(saved).toContain('| ` | ![外部](<c d.png>) | ` |');
      expect(imageSources(host)).toEqual(['c d.png']);
      expect(host.editor.view.dom.querySelector('td:nth-child(2) img')).toBeTruthy();
    });
  });

  it('转义说明、行内样式、标题和本地路径在重开后仍能识别', () => {
    const source = [
      `![图\\]**一**](/Users/alice/Library/Application Support/a (1).png '说明)一')`,
      '![图二](C:\\My Pics\\b.webp?x=1#part "图\\"二")',
      '[**笔记**](./my notes/a.md#第二节 "``")',
      '[盘符](C:\\Docs\\b.txt)',
    ].join('\n\n');
    editTwice(source, (host, saved) => {
      expect(imageSources(host)).toEqual(['/Users/alice/Library/Application Support/a (1).png', 'C:/My Pics/b.webp?x=1#part']);
      expect(saved).toContain('![图\\]一](</Users/alice/Library/Application Support/a (1).png> "说明)一")');
      expect(saved).toContain('![图二](<C:/My Pics/b.webp?x=1#part> "图\\"二")');
      expect(saved).toContain('[**笔记**](<./my notes/a.md#第二节> "``")');
      expect(saved).toContain('[盘符](C:/Docs/b.txt)');
    });
  });

  it('不把含空格的普通说明、错误扩展名和非本地协议当成本地路径', () => {
    const source = ['![不是图](这里有 空格 说明)', '![不是图](图片 说明.txt)',
      ...['javascript:', 'vbscript:', 'data:text/html,', 'https://host/', '//host/'].flatMap(prefix =>
        [`![图](${prefix}a b.png)`, `[链接](${prefix}a b.md)`]),
    ].join('\n\n');
    editTwice(source, (host) => {
      expect(host.editor.view.dom.querySelector('a, img')).toBeNull();
      expect(host.editor.state.doc.textContent).toContain(source.replace(/\n/g, ''));
    });
  });

  it('分屏预览中的图片和后续段落保留源码行号', () => {
    const source = '用 ` 开始\n```js\nconst keep = 42;\n```\n用 ` 结束\n\n![图](a b.png)\n\n[后文](my doc.md)';
    const { fragment, anchors } = renderSplitPreview(source);
    expect(anchors.map(a => a.line)).toEqual([0, 1, 4, 6, 8]);
    expect(fragment.querySelector('img')?.getAttribute('src')).toBe('a b.png');
    expect(fragment.querySelector('a')?.getAttribute('href')).toBe('my doc.md');
  });

  it.each([
    ['列表内围栏', '前言\n\n- ~~~md\n  ![示例](a b.png)\n  ~~~'],
    ['引用内围栏', '前言\n\n> ~~~md\n> ![示例](a b.png)\n> ~~~'],
    ['跨行反引号代码', '前言\n\n`第一行\n![示例](a b.png)`'],
    ['跨行双反引号代码', '前言\n\n``第一行\n![示例](a b.png)``'],
    ['跨行双反引号代码内嵌成对单反引号', '前言\n\n``示例 `code` 与\n![示例](a b.png)``'],
    ['跨行双反引号代码内嵌起始单反引号', '前言\n\n``用 ` 作为符号\n![示例](a b.png)``'],
  ])('%s：编辑别处再保存重开两轮，示例路径保持不变', (_name, source) => {
    const host = createEditor(source);
    try {
      expect(host.getMarkdown()).toContain('![示例](a b.png)');
      expect(host.getMarkdown()).not.toContain('<a b.png>');
      for (let round = 0; round < 2; round++) {
        host.editor.view.dispatch(host.editor.state.tr.insertText('改', 1));
        const saved = host.getMarkdown();
        expect(saved).toContain('改');
        expect(saved).toContain('![示例](a b.png)');
        expect(saved).not.toContain('<a b.png>');
        host.setMarkdown(saved);
      }
      expect(host.getMarkdown()).toContain('![示例](a b.png)');
    } finally {
      host.destroy();
    }
  });

  it.each([
    ['- ~~~md\n  ![示例](a b.png)\n  ~~~', 'md'],
    ['* ~~~\n  ![示例](a b.png)\n  ~~~', ''],
    ['+ ```\n  ![示例](a b.png)\n  ```', ''],
    ['1. ~~~\n   ![示例](a b.png)\n   ~~~', ''],
    ['> ```\n> ![示例](a b.png)\n> ```', ''],
    ['   ~~~\n   ![示例](a b.png)\n   ~~~', ''],
  ])('各种容器标记的围栏代码块都保留示例路径原文 %#', (source, lang) => {
    const html = markdownToEditorHtml(source);
    expect(html).not.toContain('<a b.png>');
    const code = parseFragment(html).querySelector('pre code');
    expect(code?.textContent).toContain('![示例](a b.png)');
    if (lang) expect(code?.className).toContain(`language-${lang}`);
  });

  it('转义方括号提示语后紧跟的图片仍是图片，两轮保存重开不失效', () => {
    const host = createEditor('前言\n\n\\[提示\\] 下面是图片\n\n![示例](a b.png)');
    try {
      expect(imageSources(host)).toEqual(['a b.png']);
      for (let round = 0; round < 2; round++) {
        host.editor.view.dispatch(host.editor.state.tr.insertText('改', 1));
        const saved = host.getMarkdown();
        expect(saved).toContain('下面是图片');
        expect(saved).toContain('![示例](<a b.png>)');
        expect(saved).not.toContain('!\\[示例\\]');
        host.setMarkdown(saved);
        expect(imageSources(host)).toEqual(['a b.png']);
      }
    } finally {
      host.destroy();
    }
  });

  it.each([
    '- 项目\n\n  ~~~md\n  <details>示例</details>\n  ~~~',
    '> ```html\n> <details>示例</details>\n> ```',
    '    <details>示例</details>',
  ])('列表、引用和缩进代码里的 HTML 两轮保存后仍是代码 %#', source => {
    editTwice(source, (host, saved) => {
      expect(saved).toContain('<details>示例</details>');
      expect(host.editor.view.dom.querySelector('pre code')?.textContent).toContain('<details>示例</details>');
    });
  });

  it('代码内的空锚点和代码外的详情块都不影响分屏行号', () => {
    const source = '前言\n\n   ~~~md\n<a id="demo"></a>\n   ~~~\n\n<details>\n正文\n</details>\n\n后文';
    const { fragment, anchors } = renderSplitPreview(source);
    expect(anchors.map(a => a.line)).toEqual([0, 2, 6, 10]);
    expect(fragment.querySelector('pre code')?.textContent).toContain('<a id="demo"></a>');
    expect(fragment.querySelector('details')?.textContent).toContain('正文');
  });

  it.each([
    ['', 'file:///C:/photos/one%20photo%2Epng'],
    ['图', 'file:///C:/photos/a.heic'],
    ['图', 'file://server/share/x.png'],
    ['图', 'file:///C:/photos/icon.svg#blue'],
    ['图', 'file:///C:/photos/a.png?v=1#top'],
  ])('两轮保存重开后保留图片说明和完整地址 %s %s', (alt, src) => {
    const source = `![${alt}](${src})`;
    editTwice(source, (host, saved) => {
      expect(saved).toContain(source);
      expect(imageSources(host)).toEqual([src]);
    });
  });

  it('拒绝无效文件地址和控制字符', () => {
    for (const src of ['file://', 'file:///a\tb.png', 'file:///a%00b.png', 'file://bad host/share/x.png']) {
      expect(isAllowedImage(src)).toBe(false);
    }
  });

  it('file:// 图片里的 %23 与 %2520 只解码一次，两轮保存重开仍准确指向原文件', () => {
    const source = [
      '前言',
      '',
      '![井号](file:///D:/Pics/A%23B.png)',
      '',
      '![百分号](file:///D:/Pics/A%2520B.png)',
      '',
      '![带空格](file:///D:/My%20Pics/A%23B.png)',
      '',
      '![问号](file:///D:/Pics/A%3FB.png)',
    ].join('\n');
    const expectedSrcs = ['file:///D:/Pics/A%23B.png', 'file:///D:/Pics/A%2520B.png', 'file:///D:/My%20Pics/A%23B.png', 'file:///D:/Pics/A%3FB.png'];
    const expectedPaths = ['D:\\Pics\\A#B.png', 'D:\\Pics\\A%20B.png', 'D:\\My Pics\\A#B.png', 'D:\\Pics\\A?B.png'];
    const host = createEditor(source);
    try {
      expect(imageSources(host)).toEqual(expectedSrcs);
      for (let round = 0; round < 2; round++) {
        host.editor.view.dispatch(host.editor.state.tr.insertText('改', 1));
        const saved = host.getMarkdown();
        expect(saved).toContain(source.slice('前言'.length));
        host.setMarkdown(saved);
        expect(imageSources(host)).toEqual(expectedSrcs);
        expect((imageSources(host) as string[]).map(src => resolveLocalPath('/docs/a.md', src))).toEqual(expectedPaths);
      }
    } finally {
      host.destroy();
    }
  });

  it('单行转义方括号提示语不会吞掉后面的含空格图片', () => {
    const root = parseFragment(markdownToCleanHtml('\\[提示\\] 下面是图片\n\n![示例](a b.png)'));
    expect(root.querySelector('img')?.getAttribute('src')).toBe('a b.png');
    expect(root.textContent).toContain('[提示] 下面是图片');
  });

  it('双反引号跨行代码内嵌单反引号时，代码外的普通含空格图片照常显示与保存', () => {
    const source = '前言\n\n``示例 `code` 与\n![示例](a b.png)``\n\n![普通](a b.png)';
    const host = createEditor(source);
    try {
      // 代码里的示例保持原文（不转图片），代码外的普通图片正常渲染并带尖括号序列化
      expect(imageSources(host)).toEqual(['a b.png']);
      for (let round = 0; round < 2; round++) {
        host.editor.view.dispatch(host.editor.state.tr.insertText('改', 1));
        const saved = host.getMarkdown();
        // 行内代码里的换行按渲染规则变为空格，图片路径原文不能带尖括号
        expect(saved).toContain('``示例 `code` 与 ![示例](a b.png)``');
        expect(saved).not.toContain('<a b.png>``');
        expect(saved).not.toContain('<a b.png>)``');
        expect(saved).toContain('![普通](<a b.png>)');
        host.setMarkdown(saved);
        expect(imageSources(host)).toEqual(['a b.png']);
      }
    } finally {
      host.destroy();
    }
  });

  it('Clean HTML 中的 file:// 图片路径只解码一次并保留保留字符', () => {
    const root = parseFragment(markdownToCleanHtml('![井号](file:///D:/Pics/A%23B.png)\n\n![百分号](file:///D:/Pics/A%2520B.png)'));
    const srcs = [...root.querySelectorAll('img')].map(img => img.getAttribute('src'));
    expect(srcs).toEqual(['file:///D:/Pics/A%23B.png', 'file:///D:/Pics/A%2520B.png']);
    expect(srcs.map(src => resolveLocalPath('/docs/a.md', src || ''))).toEqual(['D:\\Pics\\A#B.png', 'D:\\Pics\\A%20B.png']);
  });
});

describe('任务列表完成状态', () => {
  const md = '- [x] 复核\n- [ ] 复核';

  it('纯净 HTML 默认保留可见的 [x]/[ ]，upgradeTasks 保留裸任务节点供长图导出使用，decorateTasks 封装只读复选框', () => {
    const clean = markdownToCleanHtml(md);
    expect(clean).toContain('[x] 复核');
    expect(clean).toContain('[ ] 复核');
    expect(clean).not.toContain('data-type="taskList"');
    expect(clean).not.toContain('data-checked');

    const upgraded = parseFragment(markdownToCleanHtml(md, { upgradeTasks: true }));
    expect(upgraded.querySelector('ul[data-type="taskList"]')).not.toBeNull();
    expect(upgraded.querySelector('input[type="checkbox"]')).toBeNull();
    expect(upgraded.querySelector('li[data-checked="true"]')?.textContent).toBe('复核');
    expect(upgraded.querySelector('li[data-checked="false"]')?.textContent).toBe('复核');

    const decorated = markdownToCleanHtml(md, { decorateTasks: true });
    expect(decorated).toContain('data-type="taskList"');
    expect(decorated).toContain('checked="checked"');
    expect(decorated).not.toContain('[x] 复核');
    expect(decorated).not.toContain('[ ] 复核');
  });

  it('renderSplitPreview 将待办项渲染为带只读复选框的 taskList 并剥离字面 [ ] / [x]', () => {
    const nestedMd = ['- [ ] 试试敲 `/` 唤出菜单', '- [x] 纯前端极速架构', '  - [ ] 嵌套待办'].join('\n');
    const { fragment } = renderSplitPreview(nestedMd, undefined, true);
    const rootList = fragment.querySelector('ul[data-type="taskList"]')!;
    expect(rootList).not.toBeNull();
    const items = [...rootList.querySelectorAll('li[data-type="taskItem"]')];
    expect(items).toHaveLength(3);

    const first = items[0];
    expect(first.getAttribute('data-checked')).toBe('false');
    const firstInput = first.querySelector(':scope > label > input[type="checkbox"]') as HTMLInputElement;
    expect(firstInput).not.toBeNull();
    expect(firstInput.disabled).toBe(true);
    expect(firstInput.checked).toBe(false);
    expect(first.querySelector(':scope > div')?.textContent?.trim()).toBe('试试敲 / 唤出菜单');

    const second = items[1];
    expect(second.getAttribute('data-checked')).toBe('true');
    const secondInput = second.querySelector(':scope > label > input[type="checkbox"]') as HTMLInputElement;
    expect(secondInput.checked).toBe(true);
    expect(secondInput.hasAttribute('checked')).toBe(true);
    expect(second.querySelector(':scope > div')?.textContent).not.toContain('[x]');

    const nested = items[2];
    expect(nested.getAttribute('data-checked')).toBe('false');
    expect(nested.querySelector(':scope > div')?.textContent?.trim()).toBe('嵌套待办');
  });

  it('renderSplitPreview 为代码块输出 .hljs-* 高亮，并为公式补充 math-block / math-inline 类', () => {
    const sample = [
      '行内 $E=mc^2$',
      '',
      '$$',
      'x + y = 1',
      '$$',
      '',
      '```typescript',
      "const msg = 'hi';",
      '```',
    ].join('\n');
    const { fragment } = renderSplitPreview(sample, undefined, true);
    expect(fragment.querySelector('.math-inline')?.getAttribute('data-type')).toBe('math-inline');
    expect(fragment.querySelector('.math-block')?.getAttribute('data-type')).toBe('math-block');
    expect(fragment.querySelector('pre > code .hljs-keyword')?.textContent).toBe('const');
    expect(fragment.querySelector('pre > code .hljs-string')?.textContent).toBe("'hi'");
  });
  it('已完成父任务含未完成子任务时，带完成态正文容器的节点不包含子列表', () => {
    const nestedMd = ['- [x] 父任务', '  - [ ] 子任务', '- [x] 另一项'].join('\n');
    const { fragment } = renderSplitPreview(nestedMd, undefined, true);
    const rootList = fragment.querySelector('ul[data-type="taskList"]')!;
    const parent = rootList.querySelector(':scope > li[data-checked="true"]')!;
    const body = parent.querySelector(':scope > div > .task-body');
    expect(body).not.toBeNull();
    expect(body?.textContent).toContain('父任务');
    expect(body?.textContent).not.toContain('子任务');
    expect(body?.querySelector('ul, ol')).toBeNull();
    // 子列表在 .task-body 外面、li 的直接内容容器里，且保持未完成
    const nestedList = parent.querySelector(':scope > div > ul[data-type="taskList"]');
    expect(nestedList).not.toBeNull();
    const child = nestedList!.querySelector(':scope > li')!;
    expect(child.getAttribute('data-checked')).toBe('false');
    expect(child.querySelector(':scope > div > .task-body')?.textContent?.trim()).toBe('子任务');
    expect(child.querySelector(':scope > label > input')?.hasAttribute('checked')).toBe(false);
    // 正文顺序与原文一致
    const text = (parent.textContent || '').replace(/\s+/g, '');
    expect(text.indexOf('父任务')).toBeLessThan(text.indexOf('子任务'));
  });

  it('已完成任务内嵌引用块（含未完成子任务）与代码块时，.task-body 只包本任务段落且保持节点顺序', () => {
    const richMd = [
      '- [x] 首段',
      '',
      '  > 引用说明',
      '  >',
      '  > - [ ] 引用里的子任务',
      '',
      '  ```js',
      '  const a = 1;',
      '  ```',
      '',
      '  后续段落',
    ].join('\n');
    // 分屏预览与单文件 HTML 导出共用 decorateTaskLists，两条路径都核对
    const { fragment } = renderSplitPreview(richMd, undefined, true);
    const exported = parseFragment(markdownToCleanHtml(richMd, { decorateTasks: true }));
    for (const root of [fragment, exported]) {
      const parent = root.querySelector('ul[data-type="taskList"] > li[data-checked="true"]')!;
      const content = parent.querySelector(':scope > div')!;
      const bodies = [...content.querySelectorAll(':scope > .task-body')];
      expect(bodies).toHaveLength(2);
      expect(bodies[0].textContent?.trim()).toBe('首段');
      expect(bodies[1].textContent?.trim()).toBe('后续段落');
      // .task-body 绝不包裹引用块、代码块或列表
      for (const body of bodies) {
        expect(body.querySelector('blockquote, pre, ul, ol, table')).toBeNull();
      }
      // 引用块与代码块原样留在 .task-body 外面
      const quote = content.querySelector(':scope > blockquote')!;
      const pre = content.querySelector(':scope > pre')!;
      expect(quote).not.toBeNull();
      expect(pre).not.toBeNull();
      expect(quote.closest('.task-body')).toBeNull();
      expect(pre.closest('.task-body')).toBeNull();
      expect(pre.textContent).toContain('const a = 1;');
      // 引用块里的未完成子任务保持未完成，且没有 .task-body 祖先（不会被祖先删除线划掉）
      const child = quote.querySelector('ul[data-type="taskList"] > li[data-checked="false"]')!;
      expect(child).not.toBeNull();
      expect(child.closest('.task-body')).toBeNull();
      const childBody = child.querySelector(':scope > div > .task-body')!;
      expect(childBody.textContent?.trim()).toBe('引用里的子任务');
      expect(childBody.parentElement?.closest('.task-body')).toBeNull();
      expect(child.querySelector(':scope > label > input')?.hasAttribute('checked')).toBe(false);
      // 节点顺序与原文一致
      const order = [...content.children].map((el) => (el.matches('.task-body') ? `body:${el.textContent?.trim()}` : el.tagName));
      expect(order).toEqual(['body:首段', 'BLOCKQUOTE', 'PRE', 'body:后续段落']);
    }
  });

  it('代码高亮前后文本完全一致：未知语言、空块、超长块、累计预算、Mermaid 与跨行字符串', () => {
    const unknown = '```not-a-real-lang\nconst a = 1;\n```';
    const empty = '```js\n```';
    const tooLong = '```js\n' + 'const x = "长字符串";\n'.repeat(3000) + '```';
    const chunk = '```js\n' + 'const y = 2;\n'.repeat(3000) + '```';
    const mermaid = '```mermaid\ngraph TD\n  A["标题"] --> B["另一节点"]\n```';
    const multi = '```js\nconst s = `第一行\n  第二行`;\n```';
    const md = [unknown, empty, tooLong, chunk, chunk, chunk, mermaid, multi].join('\n\n');
    const plainRoot = parseFragment(markdownToCleanHtml(md, { renderMath: true }));
    const highlightedRoot = parseFragment(markdownToCleanHtml(md, { renderMath: true, highlightCode: true }));
    const plainCodes = [...plainRoot.querySelectorAll('pre > code')].map((el) => el.textContent);
    const highlightedCodes = [...highlightedRoot.querySelectorAll('pre > code')].map((el) => el.textContent);
    expect(plainCodes).toHaveLength(8);
    expect(highlightedCodes).toEqual(plainCodes);
    expect(highlightedCodes[0]).toBe('const a = 1;\n');
    expect(highlightedCodes[1]).toBe('');
    expect(highlightedCodes[2]?.length).toBeGreaterThan(50_000);
    expect(highlightedCodes[6]).toContain('A["标题"]');
    expect(highlightedCodes[7]).toBe('const s = `第一行\n  第二行`;\n');
    // 未知语言、超长块、Mermaid 不产生高亮；跨行字符串高亮后文本不变
    const first = highlightedRoot.querySelectorAll('pre > code')[0];
    expect(first.querySelector('.hljs-keyword, .hljs-string')).toBeNull();
    expect(highlightedRoot.querySelectorAll('pre > code')[2].querySelector('.hljs-keyword')).toBeNull();
    expect(highlightedRoot.querySelectorAll('pre > code')[6].querySelector('.hljs-keyword')).toBeNull();
    const multiCode = highlightedRoot.querySelectorAll('pre > code')[7];
    expect(multiCode.querySelector('.hljs-string')?.textContent).toBe('`第一行\n  第二行`');
    // 累计预算：两个 3 万字符块之后预算见底，第三块保留转义纯文本
    const chunkCodes = [...highlightedRoot.querySelectorAll('pre > code')].slice(3, 6);
    expect(chunkCodes[0].querySelector('.hljs-keyword')).not.toBeNull();
    expect(chunkCodes[1].querySelector('.hljs-keyword')).not.toBeNull();
    expect(chunkCodes[2].querySelector('.hljs-keyword')).toBeNull();
  });
});

describe('data:image base64 快速通道与图片校验作用域', () => {
  const largePayload = 'QUJD'.repeat(30_000);

  it('标准 data:image base64 原样输出（含大写协议头与超长图片），不因编码改写地址', () => {
    const src = `data:image/png;base64,${largePayload}`;
    const root = parseFragment(markdownToEditorHtml(`![大图](${src})`));
    expect(root.querySelector('img')?.getAttribute('src')).toBe(src);
    const clean = parseFragment(markdownToCleanHtml(`![大图](${src})`));
    expect(clean.querySelector('img')?.getAttribute('src')).toBe(src);

    const upper = `DATA:IMAGE/WEBP;BASE64,${largePayload}`;
    const upperRoot = parseFragment(markdownToEditorHtml(`![大写](${upper})`));
    expect(upperRoot.querySelector('img')?.getAttribute('src')).toBe(upper);

    for (const type of ['png', 'jpeg', 'gif', 'webp']) {
      const small = `data:image/${type};base64,AQID`;
      expect(parseFragment(markdownToEditorHtml(`![图](${small})`)).querySelector('img')?.getAttribute('src'), type).toBe(small);
    }
  });

  it('危险协议与非法 data 地址仍按原规则拦截，不会因快速通道被放行', () => {
    const blocked = [
      'javascript:alert(1)',
      'data:text/html;base64,AAAA',
      'data:image/svg+xml;base64,AAAA',
      'data:image/png,AAAA',
      'data:image/png;base64,AA-A',
      'data:image/png;base64,AA==AA',
      'data:image/png;base64,AAA===',
      'data:image/png;base64,====',
      'data:image/png;base64,A',
    ];
    for (const src of blocked) {
      expect(isAllowedImage(src), src).toBe(false);
      const html = markdownToEditorHtml(`![图](${src})`);
      expect(parseFragment(html).querySelector('img'), src).toBeNull();
      expect(parseFragment(markdownToCleanHtml(`<img src="${src}">`)).querySelector('img[src]'), src).toBeNull();
      expect(parseFragment(markdownToEditorHtml(`<img src="${src}">`)).querySelector('img'), src).toBeNull();
    }
    const escaped = parseFragment(markdownToCleanHtml(`<a href="javascript:alert(1)">x</a>`));
    expect(escaped.querySelector('a[href]')).toBeNull();
  });

  it('markdownToEditorHtml 与 setMarkdown 结束后图片校验作用域立即释放', () => {
    expect(hasActiveImageValidationScope()).toBe(false);
    const src = `data:image/jpeg;base64,${'QUJD'.repeat(2_000)}`;
    const html = markdownToEditorHtml(`![图](${src})`);
    expect(html).toContain('data:image/jpeg;base64,');
    expect(hasActiveImageValidationScope()).toBe(false);

    const div = () => document.createElement('div');
    const host = createBlueEditor({
      element: div(), scrollContainer: div(), slashMenuEl: div(), tableBarEl: div(), bubbleBarEl: div(),
      getDocPath: () => null, isTypewriter: () => false, isFocusMode: () => false,
      onChange: vi.fn(), onSelectionChange: vi.fn(), onOpenCard: vi.fn(), onOpenLink: vi.fn(), onToast: vi.fn(),
    });
    try {
      host.setMarkdown(`前文\n\n![图](${src})\n\n后文`);
      expect(hasActiveImageValidationScope()).toBe(false);
      expect(host.getMarkdown()).toContain(src);
      // 再次解析非法 data 地址后作用域也不会残留。
      markdownToEditorHtml('![坏](data:image/svg+xml;base64,AAAA)');
      expect(hasActiveImageValidationScope()).toBe(false);
    } finally {
      host.destroy();
    }
  });
});

describe('H1 内层开标签与正文同块的居中配对', () => {
  const sampleA = [
    '<div align=center>', '', '甲', '', '<div>', '内层', '', '</div>', '', '乙', '', '</div>', '', '丙',
  ].join('\n');
  const sampleB = [
    '<div align=center>', '', '甲', '', '<div>', '内层', '', '后文', '', '</div>',
  ].join('\n');

  it('样例 A：markdownToCleanHtml 收拢甲、内层、乙，丙留在居中容器外', () => {
    const root = parseFragment(markdownToCleanHtml(sampleA, { softLineBreaks: true }));
    const wrap = root.querySelector('div[style*="text-align:center"]') as HTMLElement;
    expect(wrap).toBeTruthy();
    expect(wrap.style.textAlign).toBe('center');
    const pA = [...root.querySelectorAll('p')].find(p => p.textContent === '甲')!;
    const pB = [...root.querySelectorAll('p')].find(p => p.textContent === '乙')!;
    const pC = [...root.querySelectorAll('p')].find(p => p.textContent === '丙')!;
    const inner = [...root.querySelectorAll('div')].find(el => el.textContent?.trim() === '内层')!;
    expect(pA && pB && pC && inner).toBeTruthy();
    expect(wrap.contains(pA)).toBe(true);
    expect(wrap.contains(inner)).toBe(true);
    expect(wrap.contains(pB)).toBe(true);
    expect(wrap.contains(pC)).toBe(false);
    expect(pC.parentNode).toBe(root);
    expect(root.textContent).toContain('丙');
  });

  it('样例 A：分屏渲染居中、锚点对应原文行号且文字顺序不丢', () => {
    const { fragment, anchors } = renderSplitPreview(sampleA, undefined, true);
    const wrap = fragment.querySelector('div[style*="text-align:center"]') as HTMLElement;
    expect(wrap).toBeTruthy();
    const byLine = new Map(anchors.map(a => [a.line, a.element]));
    expect(byLine.get(2)?.textContent).toBe('甲');
    expect(byLine.get(4)?.textContent?.trim()).toBe('内层');
    expect(byLine.get(9)?.textContent).toBe('乙');
    expect(byLine.get(13)?.textContent).toBe('丙');
    expect(wrap.contains(byLine.get(2)!)).toBe(true);
    expect(wrap.contains(byLine.get(4)!)).toBe(true);
    expect(wrap.contains(byLine.get(9)!)).toBe(true);
    expect(wrap.contains(byLine.get(13)!)).toBe(false);
    const text = fragment.textContent || '';
    expect(text.indexOf('甲')).toBeLessThan(text.indexOf('内层'));
    expect(text.indexOf('内层')).toBeLessThan(text.indexOf('乙'));
    expect(text.indexOf('乙')).toBeLessThan(text.indexOf('丙'));
  });

  it.each(['wechat', 'zhihu', 'juejin'] as const)('样例 A：%s 发布保留居中容器、全部文字与顺序', (platform) => {
    const { html, plain } = buildPlatformHtml(sampleA, platform, 'blue', true);
    expect(html).toMatch(/text-align:\s*center/);
    for (const text of ['甲', '内层', '乙', '丙']) expect(plain, text).toContain(text);
    expect(plain.indexOf('甲')).toBeLessThan(plain.indexOf('内层'));
    expect(plain.indexOf('内层')).toBeLessThan(plain.indexOf('乙'));
    expect(plain.indexOf('乙')).toBeLessThan(plain.indexOf('丙'));
  });

  it('样例 B：外层居中未闭合时全篇不居中，文字不丢', () => {
    const html = markdownToCleanHtml(sampleB, { softLineBreaks: true });
    const root = parseFragment(html);
    expect(root.querySelector('div[style*="text-align"]')).toBeNull();
    for (const text of ['甲', '内层', '后文']) {
      const el = [...root.querySelectorAll('p, div')].find(node => node.children.length === 0 && node.textContent?.trim() === text);
      expect(el, text).toBeTruthy();
      expect(el!.closest('div[style*="text-align"], center'), text).toBeNull();
    }
    expect(root.textContent).toContain('甲');
    expect(root.textContent).toContain('内层');
    expect(root.textContent).toContain('后文');
    const { fragment } = renderSplitPreview(sampleB, undefined, true);
    expect(fragment.querySelector('div[style*="text-align"]')).toBeNull();
    expect(fragment.textContent).toContain('后文');
  });

  it.each(['<!-- <div> -->', '<pre><div></pre>', '<code><div></code>'])('伪标签块 %s 不干扰外层居中配对', (pseudo) => {
    const md = ['<div align="center">', '', '甲', '', pseudo, '', '乙', '', '</div>', '', '丙'].join('\n');
    const root = parseFragment(markdownToCleanHtml(md, { softLineBreaks: true }));
    const wrap = root.querySelector('div[style*="text-align:center"]') as HTMLElement;
    expect(wrap).toBeTruthy();
    expect(wrap.textContent).toContain('甲');
    expect(wrap.textContent).toContain('乙');
    expect([...root.children].at(-1)?.textContent).toBe('丙');
  });

  it('同块自平衡 <div>内层</div> 不会提前关闭外层居中', () => {
    const md = ['<div align="center">', '', '甲', '', '<div>内层</div>', '', '乙', '', '</div>', '', '丙'].join('\n');
    const root = parseFragment(markdownToCleanHtml(md, { softLineBreaks: true }));
    const wrap = root.querySelector('div[style*="text-align:center"]') as HTMLElement;
    expect(wrap).toBeTruthy();
    expect(wrap.textContent).toContain('甲');
    expect(wrap.querySelector('div')?.textContent?.trim()).toBe('内层');
    expect(wrap.textContent).toContain('乙');
    expect([...root.children].at(-1)?.textContent).toBe('丙');
  });

  it('连续结束标签 </div>\\n</div> 同块时正确关闭内层和外层', () => {
    const md = ['<div align=center>', '', '甲', '', '<div>', '内层', '', '</div>', '</div>', '', '乙'].join('\n');
    const root = parseFragment(markdownToCleanHtml(md, { softLineBreaks: true }));
    const wraps = root.querySelectorAll('div[style*="text-align:center"]');
    expect(wraps).toHaveLength(1);
    const wrap = wraps[0] as HTMLElement;
    expect(wrap.textContent).toContain('甲');
    expect(wrap.textContent).toContain('内层');
    expect(wrap.textContent).not.toContain('乙');
    expect([...root.children].at(-1)?.textContent).toBe('乙');
  });

  it('嵌套居中区域共用连续结束块时内外两层容器都保留', () => {
    const md = ['<div align=center>', '', '甲', '', '<div align=center>', '', '乙', '', '</div>', '</div>', '', '丙'].join('\n');
    const root = parseFragment(markdownToCleanHtml(md, { softLineBreaks: true }));
    const wraps = root.querySelectorAll('div[style*="text-align:center"]');
    expect(wraps).toHaveLength(2);
    const outer = wraps[0] as HTMLElement;
    const inner = wraps[1] as HTMLElement;
    expect(outer.contains(inner)).toBe(true);
    expect(outer.textContent).toContain('甲');
    expect(inner.textContent).toContain('乙');
    expect(outer.textContent).not.toContain('丙');
    expect([...root.children].at(-1)?.textContent).toBe('丙');
  });

  it('开标签与正文同块时文字不丢、白名单属性保留、分屏锚点正常', () => {
    const md = ['<div align=center id="hero" onclick="alert(1)">', '甲', '', '乙', '', '</div>', '', '丙'].join('\n');
    const html = markdownToCleanHtml(md, { softLineBreaks: true });
    const root = parseFragment(html);
    const rawDiv = root.querySelector('div[align="center"]') as HTMLElement;
    expect(rawDiv).toBeTruthy();
    expect(rawDiv.id).toBe('hero');
    expect(rawDiv.hasAttribute('onclick')).toBe(false);
    expect(rawDiv.textContent).toContain('甲');
    expect(html.toLowerCase()).not.toContain('onclick');
    expect(root.textContent).toContain('乙');
    expect(root.textContent).toContain('丙');
    expect(root.querySelector('div[style*="text-align"]')).toBeNull();
    const { anchors } = renderSplitPreview(md, undefined, true);
    const byLine = new Map(anchors.map(a => [a.line, a.element]));
    expect(byLine.get(0)?.textContent).toContain('甲');
    expect(byLine.get(3)?.textContent).toBe('乙');
    expect(byLine.get(7)?.textContent).toBe('丙');
  });
});

describe('details 独立块内的代码示例不干扰外层居中配对', () => {
  const sourceOf = (body: string) => [
    '<div align=center>', '', '甲', '', '<details><summary>示例</summary>', '', body, '', '</details>', '', '乙', '', '</div>', '', '丙',
  ].join('\n');
  const bodies: Array<[string, string]> = [
    ['围栏代码', '```html\n<div>\n```'],
    ['行内代码', '`<div>`'],
  ];
  const centeredWrap = (root: ParentNode) => root.querySelector('div[style*="text-align:center"]') as HTMLElement | null;

  it.each(bodies)('%s：markdownToCleanHtml 收拢甲、折叠块、乙，丙留在容器外，折叠块与代码完整', (_name, body) => {
    const md = sourceOf(body);
    const root = parseFragment(markdownToCleanHtml(md, { softLineBreaks: true }));
    const wrap = centeredWrap(root);
    expect(wrap).toBeTruthy();
    const list = [...root.querySelectorAll('p')];
    const pA = list.find(p => p.textContent === '甲')!;
    const pB = list.find(p => p.textContent === '乙')!;
    const pC = list.find(p => p.textContent === '丙')!;
    const details = root.querySelector('details')!;
    expect(pA && pB && pC && details).toBeTruthy();
    expect(wrap!.contains(pA)).toBe(true);
    expect(wrap!.contains(details)).toBe(true);
    expect(wrap!.contains(pB)).toBe(true);
    expect(wrap!.contains(pC)).toBe(false);
    expect(pC.parentNode).toBe(root);
    expect(details.querySelector('summary')?.textContent).toBe('示例');
    expect(details.querySelector('code')?.textContent).toContain('<div>');
    if (body.startsWith('```')) expect(details.querySelector('pre code')).toBeTruthy();
    else expect(details.querySelector('p code')).toBeTruthy();
    expect(root.textContent).toContain('丙');
  });

  it.each(bodies)('%s：长图正文（upgradeTasks）同样居中并保留折叠块与代码', (_name, body) => {
    const md = sourceOf(body);
    const root = parseFragment(markdownToCleanHtml(md, { renderMath: true, softLineBreaks: true, upgradeTasks: true }));
    const wrap = centeredWrap(root);
    const details = root.querySelector('details')!;
    expect(wrap).toBeTruthy();
    expect(details).toBeTruthy();
    expect(wrap!.contains(details)).toBe(true);
    expect(wrap!.textContent).toContain('甲');
    expect(wrap!.textContent).toContain('乙');
    expect(wrap!.textContent).not.toContain('丙');
    expect(details.querySelector('summary')?.textContent).toBe('示例');
    expect(details.querySelector('code')?.textContent).toContain('<div>');
  });

  it.each(bodies)('%s：分屏渲染居中、锚点对应原文行号且文字顺序不丢', (_name, body) => {
    const md = sourceOf(body);
    const { fragment, anchors } = renderSplitPreview(md, undefined, true);
    const wrap = centeredWrap(fragment);
    expect(wrap).toBeTruthy();
    const lines = md.split('\n');
    const lineOf = (text: string) => lines.findIndex(line => line.trim() === text);
    const byLine = new Map(anchors.map(a => [a.line, a.element]));
    const pA = byLine.get(lineOf('甲'));
    const pB = byLine.get(lineOf('乙'));
    const pC = byLine.get(lineOf('丙'));
    expect(pA?.textContent).toBe('甲');
    expect(pB?.textContent).toBe('乙');
    expect(pC?.textContent).toBe('丙');
    expect(wrap!.contains(pA!)).toBe(true);
    expect(wrap!.contains(pB!)).toBe(true);
    expect(wrap!.contains(pC!)).toBe(false);
    expect(wrap!.querySelector('details')?.textContent).toContain('示例');
    expect(wrap!.querySelector('details code')?.textContent).toContain('<div>');
    const text = fragment.textContent || '';
    expect(text.indexOf('甲')).toBeLessThan(text.indexOf('示例'));
    expect(text.indexOf('示例')).toBeLessThan(text.indexOf('乙'));
    expect(text.indexOf('乙')).toBeLessThan(text.indexOf('丙'));
  });

  it.each(bodies)('%s：公众号、知乎、掘金发布保留居中容器、折叠块、代码与文字顺序', (_name, body) => {
    const md = sourceOf(body);
    for (const platform of ['wechat', 'zhihu', 'juejin'] as const) {
      const { html, plain } = buildPlatformHtml(md, platform, 'blue', true);
      const root = parseFragment(html);
      const wrap = centeredWrap(root);
      expect(wrap, platform).toBeTruthy();
      expect(wrap!.querySelector('details')?.textContent, platform).toContain('示例');
      expect(wrap!.querySelector('details code')?.textContent, platform).toContain('<div>');
      expect(html, platform).toMatch(/text-align:\s*center/);
      for (const text of ['甲', '示例', '乙', '丙']) expect(plain, `${platform} ${text}`).toContain(text);
      expect(plain.indexOf('甲')).toBeLessThan(plain.indexOf('示例'));
      expect(plain.indexOf('示例')).toBeLessThan(plain.indexOf('乙'));
      expect(plain.indexOf('乙')).toBeLessThan(plain.indexOf('丙'));
      expect(plain).toContain('<div>');
    }
  });

  it.each([
    ['围栏代码', '```html\n</details>\n<div>\n```'],
    ['行内代码', '`</details>`\n\n<div>'],
  ])('details 内%s里的伪 </details> 不会提前结束隔离，外层仍居中', (_name, body) => {
    const md = sourceOf(body);
    const root = parseFragment(markdownToCleanHtml(md, { softLineBreaks: true }));
    const wrap = centeredWrap(root);
    expect(wrap).toBeTruthy();
    expect(wrap!.textContent).toContain('甲');
    expect(wrap!.textContent).toContain('示例');
    expect(wrap!.textContent).toContain('乙');
    expect(wrap!.textContent).not.toContain('丙');
    expect([...root.children].at(-1)?.textContent).toBe('丙');
  });

  it.each([
    '<pre><!-- </pre><div> --></pre>',
    '<pre><span title="</pre>"><div></span></pre>',
  ])('伪标签块 %s 不把内部 <div> 入栈，外层仍居中', (pseudo) => {
    const md = ['<div align="center">', '', '甲', '', pseudo, '', '乙', '', '</div>', '', '丙'].join('\n');
    const root = parseFragment(markdownToCleanHtml(md, { softLineBreaks: true }));
    const wrap = centeredWrap(root);
    expect(wrap).toBeTruthy();
    expect(wrap!.textContent).toContain('甲');
    expect(wrap!.textContent).toContain('乙');
    expect(wrap!.textContent).not.toContain('丙');
    expect([...root.children].at(-1)?.textContent).toBe('丙');
  });
});

describe('普通围栏代码含引用前缀的 ``` 行不干扰外层居中与 Markdown 回写', () => {
  const body = '```html\n> ```\n<div>\n```';
  const markdown = [
    '<div align=center>', '', '甲', '',
    '<details><summary>示例</summary>', '', body, '', '</details>', '',
    '乙', '', '</div>', '', '丙',
  ].join('\n');

  it('markdownToCleanHtml 保留外层居中容器、折叠块与围栏代码原文', () => {
    const root = parseFragment(markdownToCleanHtml(markdown, { softLineBreaks: true }));
    const wraps = root.querySelectorAll('div[style*="text-align:center"]');
    expect(wraps).toHaveLength(1);
    const wrap = wraps[0] as HTMLElement;
    expect(wrap.textContent).toContain('甲');
    expect(wrap.textContent).toContain('示例');
    expect(wrap.textContent).toContain('乙');
    expect(wrap.textContent).not.toContain('丙');
    const details = wrap.querySelector('details')!;
    expect(details).toBeTruthy();
    expect(details.querySelector('summary')?.textContent).toBe('示例');
    expect(details.querySelector('pre code')?.textContent).toContain('> ```\n<div>');
    const pC = [...root.querySelectorAll('p')].find(p => p.textContent === '丙')!;
    expect(pC).toBeTruthy();
    expect(wrap.contains(pC)).toBe(false);
  });

  it('编辑器编辑别处再保存重开两轮，详情块、代码与居中标记均保持原样', () => {
    const div = () => document.createElement('div');
    const host = createBlueEditor({
      element: div(), scrollContainer: div(), slashMenuEl: div(), tableBarEl: div(), bubbleBarEl: div(),
      getDocPath: () => null, isTypewriter: () => false, isFocusMode: () => false, getSoftLineBreaks: () => true,
      onChange: vi.fn(), onSelectionChange: vi.fn(), onOpenCard: vi.fn(), onOpenLink: vi.fn(), onToast: vi.fn(),
    });
    try {
      host.setMarkdown(markdown);
      for (let round = 1; round <= 2; round++) {
        host.editor.view.dispatch(host.editor.state.tr.insertText('改', 1));
        const saved = host.getMarkdown();
        expect((saved.match(/^改$/gm) ?? []).length).toBe(round);
        expect(saved).toContain('甲');
        expect(saved).toContain(body);
        expect(saved).toContain('<div align=center>');
        expect(saved).toContain('</div>');
        expect(saved).toContain('丙');
        host.setMarkdown(saved);
      }
      expect(host.getMarkdown()).toContain(body);
      expect(host.editor.view.dom.querySelector('details pre code')?.textContent).toContain('> ```\n<div>');
    } finally {
      host.destroy();
    }
  });
});
describe('markdownToEpubFragment EPUB 专用解析', () => {
  it('被拒绝的图片生成无地址无 alt 的标记，不泄露原 alt 与地址，也不碰代码与转义示例', async () => {
    const { markdownToEpubFragment } = await import('../markdown');
    const md = [
      '![TOKEN_A](//invalid.test/x?a=b)',
      '',
      '![TOKEN_B](javascript:bad)',
      '',
      '![TOKEN_C](data:image/svg+xml;base64,AAA)',
      '',
      '![TOKEN_D]()',
      '',
      '![TOKEN_E](<> "标题")',
      '',
      '![TOKEN_F][bad]',
      '',
      '![TOKEN_G][]',
      '',
      '![TOKEN_H]',
      '',
      '<img src="javascript:bad" alt="TOKEN_I">',
      '',
      '<img src="https://cdn.test/x.png?sig=SECRET" alt="TOKEN_J">',
      '',
      '![TOKEN_K](javascript:bad "title")',
      '',
      '![正常](https://cdn.test/ok.png?sig=OK "标题")',
      '',
      '转义 \\![TOKEN_L](javascript:bad)',
      '',
      '`![TOKEN_M](javascript:bad)`',
      '',
      '[bad]: javascript:bad?x=1',
      '[TOKEN_G]: //invalid.test/g.png?a=b',
      '[TOKEN_H]: javascript:bad?h=1',
    ].join('\n');
    const fragment = markdownToEpubFragment(md, false);
    const html = [...fragment.childNodes].map((n) => (n.nodeType === 1 ? (n as Element).outerHTML : '')).join('');
    expect(html).not.toContain('TOKEN_A');
    expect(html).not.toContain('TOKEN_B');
    expect(html).not.toContain('TOKEN_C');
    expect(html).not.toContain('TOKEN_D');
    expect(html).not.toContain('TOKEN_E');
    expect(html).not.toContain('TOKEN_F');
    expect(html).not.toContain('TOKEN_G');
    expect(html).not.toContain('TOKEN_H');
    expect(html).not.toContain('TOKEN_K');
    expect(html).not.toContain('javascript:bad?x=1');
    expect(html).not.toContain('invalid.test');
    // 原始 HTML 的 <img> 也会进入同一资源阶段：非法 src 被移除，合法 src 保留，alt 由后续净化剥离
    const rawImgs = [...fragment.querySelectorAll('img')].filter((img) => img.hasAttribute('alt'));
    expect(rawImgs.map((img) => img.getAttribute('alt'))).toEqual(['TOKEN_I', 'TOKEN_J']);
    expect(rawImgs[0].hasAttribute('src')).toBe(false);
    expect(rawImgs[1].getAttribute('src')).toContain('cdn.test/x.png');
    const imgs = [...fragment.querySelectorAll('img')].filter((img) => !img.hasAttribute('alt'));
    expect(imgs.length).toBeGreaterThanOrEqual(10);
    for (const img of imgs) {
      expect(img.hasAttribute('title')).toBe(false);
    }
    const valid = imgs.find((img) => (img.getAttribute('src') || '').includes('ok.png'));
    expect(valid).toBeTruthy();
    const code = fragment.querySelector('code');
    expect(code?.textContent).toBe('![TOKEN_M](javascript:bad)');
    expect(fragment.textContent).toContain('TOKEN_L');
  });

  it('折叠块继承正文图片和链接，局部定义不传给同级块', async () => {
    const { markdownToEpubFragment } = await import('../markdown');
    const blocks = ['一', '二'].map((label, index) => `<details><summary>${label}</summary>\n\n![图][p] [链接][l] [局部][x]\n\n${index ? '' : '[x]: https://local.test/x\n[p]: https://ignored.test/p\n\n'}</details>`);
    const fragment = markdownToEpubFragment([...blocks, '[p]: https://cdn.test/p.png\n[l]: https://example.org/link'].join('\n\n'), false);
    expect([...fragment.querySelectorAll('img')].map(img => img.getAttribute('src'))).toEqual(Array(2).fill('https://cdn.test/p.png'));
    expect(fragment.querySelectorAll('a[href="https://example.org/link"]')).toHaveLength(2);
    expect(fragment.querySelectorAll('a[href="https://local.test/x"]')).toHaveLength(1);
  });

  it('正文和同级折叠块的脚注分别使用定义处的图片和链接', async () => {
    const { markdownToEpubFragment } = await import('../markdown');
    const blocks = ['a', 'b'].map(id => [
      `<details><summary>${id}</summary>`, `见[^${id}]`,
      `[^${id}]: ![图][p] [参考][q] ![外图][pic] [外链][url]`,
      `[p]: ${id}.png\n[q]: https://example.org/${id}`, '</details>',
    ].join('\n\n'));
    const fragment = markdownToEpubFragment([...blocks, '正文[^main]', '[^main]: ![外图][pic] [外链][url]',
      '[pic]: main.png\n[url]: https://example.org/main'].join('\n\n'), false);
    for (const id of ['a', 'b', 'main']) {
      const note = fragment.querySelector(`[data-epub-footnote="${id}"]`)!;
      const ids = id === 'main' ? [id] : [id, 'main'];
      expect([...note.querySelectorAll('img')].map(img => img.getAttribute('src'))).toEqual(ids.map(i => `${i}.png`));
      for (const i of ids) expect(note.querySelector(`a[href="https://example.org/${i}"]`)).toBeTruthy();
    }
  });

  it('只给 EPUB 保留表题和合法有符号整数列表编号', async () => {
    const { markdownToEpubFragment, markdownToCleanHtml } = await import('../markdown');
    const md = '<div><table><caption id="cap">表</caption><tr><td>值</td></tr></table>' + ['5', '-2', '0', '2.5', '5a', '1000000000', '-1000000000'].map(n => `<ol start="${n}"><li>内容</li></ol>`).join('') + '</div>';
    const fragment = markdownToEpubFragment(md, false);
    expect(fragment.querySelector('caption')?.id).toBe('cap');
    expect([...fragment.querySelectorAll('ol[start]')].map(el => el.getAttribute('start'))).toEqual(['5', '-2', '0']);
    expect(markdownToCleanHtml(md)).not.toMatch(/<caption| start=/);
  });

  it('脚注定义在前或在后均可解析，按首次引用编号，支持重复定义、未定义引用与未引用定义', async () => {
    const { markdownToEpubFragment } = await import('../markdown');
    const md = [
      '定义在后[^later] 和[^1]。',
      '',
      '再次[^1] 未定义[^missing]。',
      '',
      '[^1]: 第一条 **加粗**',
      '    第二行 ![图](https://cdn.test/f.png?sig=SECRET)',
      '',
      '[^later]: 后置定义',
      '',
      '[^1]: 重复定义正文',
      '',
      '[^unused]: 未引用定义内容',
    ].join('\n');
    const fragment = markdownToEpubFragment(md, false);
    const refs = [...fragment.querySelectorAll('sup[data-epub-noteref]')];
    expect(refs.map((ref) => ref.getAttribute('data-epub-noteref'))).toEqual(['later', '1', '1']);
    expect(refs.map((ref) => ref.textContent)).toEqual(['1', '2', '2']);
    const container = fragment.querySelector('[data-epub-footnotes]');
    expect(container).not.toBeNull();
    const asides = [...container!.querySelectorAll('aside[data-epub-footnote]')];
    expect(asides.map((el) => el.getAttribute('data-epub-footnote'))).toEqual(['later', '1']);
    const firstBody = asides[1];
    expect(firstBody.querySelector('strong')?.textContent).toBe('加粗');
    expect(firstBody.querySelector('br')).not.toBeNull();
    expect(firstBody.querySelector('img')?.getAttribute('src')).toBe('https://cdn.test/f.png?sig=SECRET');
    expect(fragment.textContent).toContain('[^1]: 重复定义正文');
    expect(fragment.textContent).toContain('[^unused]: 未引用定义内容');
    expect(fragment.textContent).toContain('[^missing]');
    expect(fragment.querySelectorAll('sup[data-epub-noteref]')).toHaveLength(3);
  });

  it('脚注定义正文禁用递归脚注，图片仍进入资源阶段', async () => {
    const { markdownToEpubFragment } = await import('../markdown');
    const md = '引用[^a]\n\n[^a]: 见 [^b] 和 ![图](https://cdn.test/a.png)\n\n[^b]: 另一条';
    const fragment = markdownToEpubFragment(md, false);
    const refs = [...fragment.querySelectorAll('sup[data-epub-noteref]')];
    expect(refs).toHaveLength(1);
    expect(refs[0].getAttribute('data-epub-noteref')).toBe('a');
    const aside = fragment.querySelector('aside[data-epub-footnote="a"]')!;
    expect(aside.textContent).toContain('[^b]');
    expect(aside.querySelector('img')?.getAttribute('src')).toBe('https://cdn.test/a.png');
  });

  it('保留公式占位而不生成通用双层 KaTeX 输出', async () => {
    const { markdownToEpubFragment } = await import('../markdown');
    const fragment = markdownToEpubFragment('行内 $x^2$ 与块公式：\n\n$$ \\frac{a}{b} $$', false);
    expect(fragment.querySelector('.katex')).toBeNull();
    expect(fragment.querySelector('.katex-html')).toBeNull();
    const placeholders = [...fragment.querySelectorAll('[data-latex]')];
    expect(placeholders.map((el) => el.getAttribute('data-latex'))).toEqual(['x^2', '\\frac{a}{b}']);
    expect(placeholders[1].getAttribute('data-type')).toBe('math-block');
  });

  it('details 展开为 callout，summary 转首段加粗，嵌套 details 递归展开并保留公式与图片', async () => {
    const { markdownToEpubFragment } = await import('../markdown');
    const md = [
      '前文',
      '',
      '<details open><summary>外层标题</summary>',
      '外层正文 **粗体** $x^2$',
      '',
      '<details><summary>内层标题</summary>',
      '内层正文 ![图](https://cdn.test/in.png)',
      '',
      '</details>',
      '</details>',
      '',
      '后文',
    ].join('\n');
    const fragment = markdownToEpubFragment(md, false);
    expect(fragment.querySelector('details, summary')).toBeNull();
    const callouts = [...fragment.querySelectorAll('div.callout')];
    expect(callouts).toHaveLength(2);
    expect(callouts[0].querySelector('p > strong')?.textContent).toBe('外层标题');
    expect(callouts[1].querySelector('p > strong')?.textContent).toBe('内层标题');
    expect(callouts[0].querySelector(':scope > p ~ .raw-details-body strong')?.textContent).toBe('粗体');
    expect(fragment.querySelectorAll('[data-latex]')).toHaveLength(1);
    expect(fragment.querySelector('img')?.getAttribute('src')).toBe('https://cdn.test/in.png');
    expect(fragment.textContent).toContain('后文');
  });

  it('任务清单静态为勾选符号，表格不包 table-scroll', async () => {
    const { markdownToEpubFragment } = await import('../markdown');
    const fragment = markdownToEpubFragment('- [x] 完成\n- [ ] 待办\n\n| 甲 | 乙 |\n| --- | --- |\n| 1 | 2 |', false);
    expect(fragment.querySelector('input')).toBeNull();
    const list = fragment.querySelector('ul.tasks')!;
    expect(list).not.toBeNull();
    expect(list.querySelectorAll('li')).toHaveLength(2);
    expect(list.textContent).toContain('☑ 完成');
    expect(list.textContent).toContain('☐ 待办');
    expect(fragment.querySelector('.table-scroll')).toBeNull();
    expect(fragment.querySelector('table')).not.toBeNull();
  });

  it('EPUB 解析不污染普通渲染结果', async () => {
    const { markdownToEpubFragment } = await import('../markdown');
    const md = '![TOKEN](//invalid.test/x?a=b)\n\n$x^2$';
    markdownToEpubFragment(md, false);
    const normal = markdownToCleanHtml(md, { renderMath: true, softLineBreaks: false });
    expect(normal).toContain('TOKEN');
    expect(normal).toContain('class="katex"');
  });
});
