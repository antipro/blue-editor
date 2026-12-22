import { describe, expect, it, vi } from 'vitest';
import { Editor, Node as TipTapNode } from '@tiptap/core';
import StarterKit from '@tiptap/starter-kit';
import Link from '@tiptap/extension-link';
import {
  applyCnTypographyToEditor,
  countDocumentWords,
  polishCnText,
} from '../typography';

describe('polishCnText', () => {
  it('修正中英文间距、半角标点和术语大小写', () => {
    const result = polishCnText('我用github写Python,顺便说一句:API很好用!');
    expect(result.text).toBe('我用 GitHub 写 Python，顺便说一句：API 很好用！');
    expect(result.count).toBeGreaterThan(0);
  });

  it('裸 URL 中的冒号、字母和斜杠保持不变', () => {
    const url = 'https://example.com/a:b?x=1,y=2';
    expect(polishCnText(`参考 ${url} 说明`).text).toBe(`参考 ${url} 说明`);
    expect(polishCnText('拼接 https://example.com/a:b?x=1,y=2 结束').text).toContain(url);
  });

  it('纯文本函数只保护裸 URL，不解析 Markdown 结构', () => {
    expect(polishCnText('参见 https://example.com/a?x=1,y=2 结束').text).toBe(
      '参见 https://example.com/a?x=1,y=2 结束'
    );
    expect(polishCnText('普通中文').text).toBe('普通中文');
  });

  it('空串与无需修正文本保持原样且计数为零', () => {
    expect(polishCnText('')).toEqual({ text: '', count: 0 });
    expect(polishCnText('已经是正确的中文。')).toEqual({ text: '已经是正确的中文。', count: 0 });
  });
});

const mathInline = TipTapNode.create({
  name: 'mathInline',
  group: 'inline',
  inline: true,
  atom: true,
  parseDOM: [{ tag: 'span[data-type="math-inline"]' }],
  renderDOM: () => ['span', { 'data-type': 'math-inline' }, 0],
});

const mathBlock = TipTapNode.create({
  name: 'mathBlock',
  group: 'block',
  inline: false,
  atom: true,
  parseDOM: [{ tag: 'div[data-type="math-block"]' }],
  renderDOM: () => ['div', { 'data-type': 'math-block' }, 0],
});

describe('applyCnTypographyToEditor', () => {
  it('只修正普通文本，跳过代码块、行内代码、公式和链接', () => {
    const editor = new Editor({
      extensions: [StarterKit, Link, mathInline, mathBlock],
      content: [
        '<p>我用github写Python</p>',
        '<p>代码<code>github,python</code>结束</p>',
        '<pre><code>github,python</code></pre>',
        '<p>公式<span data-type="math-inline"></span>结束</p>',
        '<div data-type="math-block"></div>',
        '<p><a href="https://example.com">github,python</a></p>',
      ].join(''),
    });
    const dispatch = vi.spyOn(editor.view, 'dispatch');

    const count = applyCnTypographyToEditor(editor);

    expect(count).toBeGreaterThan(0);
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(editor.state.doc.child(0).textContent).toBe('我用 GitHub 写 Python');
    expect(editor.state.doc.child(1).textContent).toBe('代码github,python结束');
    expect(editor.state.doc.child(2).textContent).toBe('github,python');
    expect(editor.state.doc.child(3).textContent).toBe('公式结束');
    expect(editor.state.doc.child(4).textContent).toBe('github,python');
    editor.destroy();
  });

  it('无需修改时不派发事务', () => {
    const editor = new Editor({
      extensions: [StarterKit, Link, mathInline, mathBlock],
      content: '<p>已经是正确的中文。</p>',
    });
    const dispatch = vi.spyOn(editor.view, 'dispatch');

    expect(applyCnTypographyToEditor(editor)).toBe(0);
    expect(dispatch).not.toHaveBeenCalled();
    editor.destroy();
  });
});

describe('countDocumentWords', () => {
  it('统计中文字与英文词并折算阅读分钟', () => {
    expect(countDocumentWords('中文 five words，中文')).toEqual({ chars: 6, minutes: 1 });
    expect(countDocumentWords('   ')).toEqual({ chars: 0, minutes: 1 });
  });

  /** 改造前的旧多遍正则实现，作为逐字符单遍循环的等价性基准。 */
  function legacyCountDocumentWords(text: string): { chars: number; minutes: number } {
    const clean = text.replace(/\s+/g, ' ').trim();
    if (!clean) return { chars: 0, minutes: 1 };
    const cjk = (clean.match(/[\u4e00-\u9fff\u3400-\u4dbf]/g) || []).length;
    const words = (clean.replace(/[\u4e00-\u9fff\u3400-\u4dbf]/g, ' ').match(/[A-Za-z0-9_]+/g) || []).length;
    const total = cjk + words;
    const minutes = Math.max(1, Math.ceil(total / 380));
    return { chars: total, minutes };
  }

  it('中英文/数字/下划线/标点/空白/扩展区汉字/代理对与旧算法逐一等价', () => {
    const samples = [
      '', ' ', '\n\n\t  \u00a0\u3000', '。，！？——……', 'hello world', '中文 five words，中文',
      '你好world你好123', 'abc_def ghi__jkl', 'foo-bar baz.qux', '汉字\u3400扩展区\uf900兼容区',
      '😀表情😀test😀', '１２３全角ＡＢＣ', 'a\u0000b\u200bc', 'one\ntwo\r\nthree\tfour',
      '中文English混合123_456文本', '___ 123 456abc def_', 'e\u0301 café naïve',
      'a'.repeat(379), 'a '.repeat(380), '中'.repeat(380), '中'.repeat(381),
      `${'word '.repeat(379)}尾`, `${'汉字'.repeat(400)} and words_123`,
    ];
    for (const sample of samples) {
      expect(countDocumentWords(sample), JSON.stringify(sample.slice(0, 30))).toEqual(legacyCountDocumentWords(sample));
    }
  });

  it('大文档单遍计数与旧算法完全一致且覆盖 380 字/分钟边界', () => {
    let seed = 20261221;
    const next = () => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return seed;
    };
    const pieces = [
      '中文', '排版', '测试', '文档', '蓝色', '\u3400', '\uf900',
      'hello', 'world', 'Code', 'API', 'snake_case', '123', '456',
      ' ', '\n', '\t', '，', '。', '!', '?', '-', '_', '😀', 'Ａ', '.', '/',
    ];
    let text = '';
    for (let i = 0; i < 40000; i++) text += pieces[next() % pieces.length];
    expect(text.length).toBeGreaterThan(50_000);
    expect(countDocumentWords(text)).toEqual(legacyCountDocumentWords(text));
    for (const count of [1, 379, 380, 381, 760, 761, 1000]) {
      const sample = `词${'a '.repeat(count - 1)}`;
      expect(countDocumentWords(sample)).toEqual(legacyCountDocumentWords(sample));
      expect(countDocumentWords(sample).minutes).toBe(Math.max(1, Math.ceil(count / 380)));
    }
  });
});
