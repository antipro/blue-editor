import { createBlueEditor } from '../../editor/createEditor';
import { describe, expect, it, vi } from 'vitest';
import type { JSONContent } from '@tiptap/core';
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

  it.each([['NOTE', '说明'], ['TIP', '提示'], ['WARNING', '注意'], ['IMPORTANT', '重点']])('识别嵌套 %s，保留正文换行，锚点仍指向原行', (kind, label) => {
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

  it('纯净 HTML 与分屏预览默认保留可见的 [x]/[ ]，仅显式开启时才转为任务节点', () => {
    const clean = markdownToCleanHtml(md);
    expect(clean).toContain('[x] 复核');
    expect(clean).toContain('[ ] 复核');
    expect(clean).not.toContain('data-type="taskList"');
    expect(clean).not.toContain('data-checked');

    const { fragment } = renderSplitPreview(md);
    expect(fragment.textContent).toContain('[x] 复核');
    expect(fragment.textContent).toContain('[ ] 复核');
    expect(fragment.querySelector('ul[data-type="taskList"]')).toBeNull();

    const upgraded = parseFragment(markdownToCleanHtml(md, { upgradeTasks: true }));
    expect(upgraded.querySelector('ul[data-type="taskList"]')).not.toBeNull();
    expect(upgraded.querySelector('li[data-checked="true"]')?.textContent).toBe('复核');
    expect(upgraded.querySelector('li[data-checked="false"]')?.textContent).toBe('复核');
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
