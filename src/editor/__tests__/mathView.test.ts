import { afterEach, expect, it, vi } from 'vitest';
import { Editor } from '@tiptap/core';
import StarterKit from '@tiptap/starter-kit';
import katex from 'katex';
import { MathBlock, MathInline } from '../extensions';

let editor: Editor | undefined;

afterEach(() => {
  editor?.destroy();
  editor = undefined;
  vi.restoreAllMocks();
});

function setup() {
  editor = new Editor({
    extensions: [StarterKit, MathInline, MathBlock],
    content: '<p>前文<span data-type="math-inline" data-latex="x+1"></span>后文</p>' +
      '<div data-type="math-block" data-latex="a^2+b^2"></div>',
  });
  return editor;
}

function findPos(ed: Editor, name: 'mathInline' | 'mathBlock'): number {
  let found = -1;
  ed.state.doc.descendants((node, pos) => {
    if (node.type.name === name) found = pos;
  });
  return found;
}

it('MathInline 仅属性变化而 latex 未变时跳过 katex.render，latex 改变才重绘', () => {
  const render = vi.spyOn(katex, 'render');
  const ed = setup();
  expect(render.mock.calls.length).toBeGreaterThanOrEqual(2);
  render.mockClear();

  const pos = findPos(ed, 'mathInline');
  const attrs = ed.state.doc.nodeAt(pos)!.attrs;
  // 仅 delim 属性变化（latex 不变）也会触发 NodeView.update，此时不得重复渲染。
  ed.view.dispatch(ed.state.tr.setNodeMarkup(pos, undefined, { ...attrs, delim: 'paren' }));
  expect(render).not.toHaveBeenCalled();

  // 修改公式内容后才重新调用 KaTeX，且行内公式使用 displayMode=false。
  ed.view.dispatch(ed.state.tr.setNodeMarkup(pos, undefined, { ...attrs, delim: 'paren', latex: 'x+2' }));
  expect(render).toHaveBeenCalledTimes(1);
  expect(render.mock.calls[0][0]).toBe('x+2');
  expect(render.mock.calls[0][2]).toMatchObject({ displayMode: false });
  const dom = ed.view.nodeDOM(pos) as HTMLElement;
  expect(dom.classList.contains('math-inline')).toBe(true);
  expect(dom.textContent).toContain('x');
});

it('MathBlock 仅属性变化而 latex 未变时跳过 katex.render，latex 改变才重绘', () => {
  const render = vi.spyOn(katex, 'render');
  const ed = setup();
  render.mockClear();

  const pos = findPos(ed, 'mathBlock');
  const attrs = ed.state.doc.nodeAt(pos)!.attrs;
  ed.view.dispatch(ed.state.tr.setNodeMarkup(pos, undefined, { ...attrs, delim: 'bracket' }));
  expect(render).not.toHaveBeenCalled();

  ed.view.dispatch(ed.state.tr.setNodeMarkup(pos, undefined, { ...attrs, delim: 'bracket', latex: 'c^2+d^2' }));
  expect(render).toHaveBeenCalledTimes(1);
  expect(render.mock.calls[0][0]).toBe('c^2+d^2');
  expect(render.mock.calls[0][2]).toMatchObject({ displayMode: true });
  const dom = ed.view.nodeDOM(pos) as HTMLElement;
  expect(dom.classList.contains('math-block')).toBe(true);
});
