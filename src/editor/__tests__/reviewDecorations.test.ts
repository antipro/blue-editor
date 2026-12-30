import { afterEach, describe, expect, it, vi } from 'vitest';
import { Editor } from '@tiptap/core';
import StarterKit from '@tiptap/starter-kit';
import { TextSelection } from '@tiptap/pm/state';
import { undoDepth } from '@tiptap/pm/history';
import { editorJsonToMarkdown } from '../../services/markdown';
import { computeReviewDiff, createReviewAnnotation } from '../../services/reviewStore';
import { createReviewDecorationsPlugin, reviewSelection, scrollToReviewHunk, setReviewDecorationState } from '../reviewDecorations';

let editor: Editor;
afterEach(() => { editor?.destroy(); vi.restoreAllMocks(); });
function setup(content = '<h2>方案</h2><p>今天<strong>读稿</strong>。</p>') {
  editor = new Editor({ extensions: [StarterKit], content });
  editor.registerPlugin(createReviewDecorationsPlugin());
  return editor.view;
}
const markdown = () => editorJsonToMarkdown(editor.getJSON());

describe('纯视图审阅', () => {
  it('跨格式选取，渲染高亮和可点击编号，清除后原文、序列化和撤销栈都不变', () => {
    const view = setup();
    const doc = view.state.doc, text = markdown();
    const from = doc.firstChild!.nodeSize + 1;
    const selection = reviewSelection(view, text, from, from + 4)!;
    expect(selection.plain).toBe('今天读稿');
    expect(text.slice(selection.start, selection.end)).toBe('今天**读稿');
    const ann = createReviewAnnotation(text, selection.start, selection.end, '再精简');
    const onSelectAnnotation = vi.fn();
    setReviewDecorationState(view, { readOnly: true, text, annotations: [ann], onSelectAnnotation });
    const pin = view.dom.querySelector<HTMLButtonElement>('.review-pin')!;
    expect(pin.textContent).toBe('①');
    pin.click();
    expect(onSelectAnnotation).toHaveBeenCalledWith(ann.id);
    expect(Array.from(view.dom.querySelectorAll('.review-quote')).map(n => n.textContent).join('')).toBe('今天读稿');
    expect(markdown()).toBe(text);
    setReviewDecorationState(view, { readOnly: false });
    expect(view.dom.querySelector('.review-quote, .review-pin')).toBeNull();
    expect(view.state.doc).toBe(doc);
    expect(markdown()).toBe(text);
    expect(undoDepth(view.state)).toBe(0);
  });
  it('行内显示新增、已删和焦点，能滚动到纯删除段落，不改变正文', () => {
    const view = setup('<p>请读 report。</p><p>结束</p>');
    const text = '请读 report。\n结束', doc = view.state.doc, original = markdown();
    const { hunks } = computeReviewDiff('请读 draft。\n已删一段\n结束', text);
    setReviewDecorationState(view, { readOnly: true, text, hunks, activeHunkId: hunks[1].id });
    expect(view.dom.querySelector('.review-insert')?.textContent).toBe('report');
    expect(view.dom.querySelector('.review-delete')?.textContent).toBe('draft');
    const removed = view.dom.querySelector<HTMLElement>('.review-delete.review-current')!;
    expect(removed.textContent).toContain('已删一段');
    removed.scrollIntoView = vi.fn();
    expect(scrollToReviewHunk(view, hunks[1].id)).toBe(true);
    expect(removed.scrollIntoView).toHaveBeenCalledOnce();
    expect(scrollToReviewHunk(view, '不存在')).toBe(false);
    expect(markdown()).toBe(original);
    setReviewDecorationState(view, { readOnly: true });
    expect(view.state.doc).toBe(doc);
    expect(view.dom.querySelector('.review-widget, .review-insert')).toBeNull();
    expect(markdown()).toBe(original);
  });
  it('只读时拒绝写入与伪装成解锁的写入，允许选区、滚动标记和独立解锁', () => {
    const view = setup('<p>原稿</p>');
    const changed = vi.fn();
    editor.on('update', changed);
    setReviewDecorationState(view, { readOnly: true });
    expect(view.editable).toBe(false);
    view.dispatch(view.state.tr.insertText('错误', 1));
    view.dispatch(view.state.tr.delete(1, 3).setMeta('blueReview$', { readOnly: false }));
    expect(view.state.doc.textContent).toBe('原稿');
    expect(changed).not.toHaveBeenCalled();
    const result = view.state.applyTransaction(view.state.tr.setSelection(TextSelection.create(view.state.doc, 1, 3)).scrollIntoView());
    expect(result.transactions).toHaveLength(1);
    expect(result.state.selection.to).toBe(3);
    setReviewDecorationState(view, { readOnly: false });
    expect(view.editable).toBe(true);
    view.dispatch(view.state.tr.insertText('新', 1));
    expect(view.state.doc.textContent).toBe('新原稿');
  });
  it('一段无法对应时保留其他可靠位置，不把被改的原句误标到残留的重复句上', () => {
    const view = setup('<p>A &amp; B</p><p>第一处：新句。</p><p>第二处：原句。</p>');
    const text = 'A &amp; B\n第一处：新句。\n第二处：原句。';
    const old = text.replace('新句', '原句');
    const first = old.indexOf('原句'), second = old.lastIndexOf('原句');
    const annotations = [first, second].map(start => createReviewAnnotation(old, start, start + 2, '请改写'));
    setReviewDecorationState(view, { readOnly: true, text, annotations, updatedAnnotationIds: new Set([annotations[0].id]) });
    expect(view.dom.querySelectorAll('.review-pin')).toHaveLength(1);
    expect(view.dom.querySelector('.review-pin')?.textContent).toBe('②');
    expect(view.dom.querySelector('.review-quote')?.textContent).toBe('原句');
  });
  it('M1 十二个实体段失败只跳过对应段落，前后的批注高亮和选区仍可用', () => {
    const rows = ['开头', ...Array.from({ length: 12 }, (_, i) => `段${i} &amp; 内容`), '末段'];
    const view = setup(rows.map(row => `<p>${row}</p>`).join(''));
    const text = rows.join('\n\n');
    const annotations = [0, text.indexOf('末段')].map(start => createReviewAnnotation(text, start, start + 2, '原文'));
    setReviewDecorationState(view, { readOnly: true, text, annotations });
    expect(Array.from(view.dom.querySelectorAll('.review-quote')).map(n => n.textContent)).toEqual(['开头', '末段']);
    const end = view.state.doc.content.size - 1;
    expect(reviewSelection(view, text, end - 2, end)).toEqual({ start: text.length - 2, end: text.length, plain: '末段' });
    expect(reviewSelection(view, text, 5, 7)).toBeNull();
  });
  it('不显示已失效或存在歧义的高亮', () => {
    const view = setup('<p>原稿原稿</p>');
    const ann = createReviewAnnotation('原稿', 0, 2, '注意');
    setReviewDecorationState(view, { readOnly: true, annotations: [ann, { ...ann, quote: '改写' }] });
    expect(view.dom.querySelector('.review-pin')).toBeNull();
  });
});
