// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import { editorJsonToMarkdown, markdownToCleanHtml, markdownToEditorHtml, matchSourceBlocks, renderSplitPreview, serializeWithLines } from '../../services/markdown';
import { interpolate, locateScroll, scrollMap, ScrollIntent } from '../splitScroll';

import { markSourceChanged, sourceMirror, clearMirrors } from '../sourceMirror';
import { createSplitScroll } from '../splitScroll';

it('同版复用镜像，改变宽度、字体、折行时重建，暂停保留而关闭释放', () => {
  vi.stubGlobal('ResizeObserver', class { observe() {} });
  const scroll = createSplitScroll([], () => {});
  const src = document.createElement('textarea');
  document.body.append(src);
  src.value = '甲\n乙';
  let width = 500;
  Object.defineProperty(src, 'clientWidth', { get: () => width });
  const create = vi.spyOn(document, 'createRange');
  markSourceChanged(src);
  expect(sourceMirror(src).length).toBe(2);
  const read = vi.spyOn(HTMLTextAreaElement.prototype, 'value', 'get');
  scroll.stop(false);
  sourceMirror(src);
  expect(read).not.toHaveBeenCalled();
  expect(create).toHaveBeenCalledOnce();
  width++;
  sourceMirror(src);
  src.style.fontSize = '17px';
  sourceMirror(src);
  src.wrap = 'off';
  sourceMirror(src);
  expect(create).toHaveBeenCalledTimes(4);
  expect(document.querySelectorAll('div[aria-hidden=true]')).toHaveLength(2);
  scroll.stop();
  expect(document.querySelectorAll('div[aria-hidden=true]')).toHaveLength(0);
  src.remove();
  clearMirrors();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const paragraph = (text: string, type = 'paragraph') => ({ type, content: text ? [{ type: 'text', text }] : [] });

describe('分屏原文坐标', () => {
  it('还原多行公式、连续折叠块、代码、空锚点和表格，导出不变', () => {
    const md = ['# 开头', '', '$$', 'x', '+y', '$$', '', '<details>甲</details>', '<details>乙</details>', '', '```js', '1', '2', '```', '', '<a id="empty"></a>', '', '下文 $a$', '', '|a|b|', '|---|---|', '|1|2|', '', '---', '', '> 引用', '', '- 列表', '', '    ', '# 结尾'].join('\r\n');
    const before = markdownToCleanHtml(md, { renderMath: true });
    const editor = markdownToEditorHtml(md);
    const { fragment, anchors } = renderSplitPreview(md);
    expect(anchors.map(a => [a.element.tagName, a.line])).toEqual([
      ['H1', 0], ['DIV', 2], ['DETAILS', 7], ['DETAILS', 8], ['PRE', 10], ['P', 17], ['DIV', 19], ['HR', 23], ['BLOCKQUOTE', 25], ['UL', 27], ['H1', 30],
    ]);
    expect(anchors[6].element.className).toBe('table-scroll');
    const box = document.createElement('div');
    box.append(fragment);
    expect(box.innerHTML).not.toMatch(/blue-line:|data-source-line|split_marker/);
    expect(box.querySelector('.math-block')?.getAttribute('data-type')).toBe('math-block');
    expect(box.querySelector('.math-inline')?.getAttribute('data-type')).toBe('math-inline');
    expect(box.querySelectorAll('pre > code .hljs-number')).toHaveLength(2);
    expect(markdownToCleanHtml(md, { renderMath: true })).toBe(before);
    expect(markdownToEditorHtml(md)).toBe(editor);
  });
  it('清洗后无可见元素的块不抢占下一段', () => {
    const { anchors } = renderSplitPreview('    code\n\n<script>void 0</script>\n\n正文');
    expect(anchors.map(a => [a.line, a.element.tagName])).toEqual([[0, 'PRE'], [4, 'P']]);
  });
  it('包含嵌套任务与代码的文档装饰后，滚动锚点仍指向实际 DOM', () => {
    const md = ['# 标题', '', '- [x] 父任务', '  - [ ] 子任务', '    - 更深一层', '', '```js', 'const a = 1;', '```', '', '结尾段落'].join('\n');
    const { fragment, anchors } = renderSplitPreview(md, undefined, true);
    const box = document.createElement('div');
    box.append(fragment);
    expect(anchors.map(a => [a.line, a.element.tagName])).toEqual([[0, 'H1'], [2, 'UL'], [6, 'PRE'], [10, 'P']]);
    for (const anchor of anchors) {
      // 每个锚点都真实挂在渲染结果里，且文本/内容对得上源码
      expect(box.contains(anchor.element)).toBe(true);
      expect(anchor.element.textContent || '').not.toBe('');
    }
    expect(anchors[1].element.tagName).toBe('UL');
    expect(anchors[1].element.textContent).toContain('父任务');
    expect(anchors[1].element.textContent).toContain('子任务');
    expect(anchors[1].element.textContent).toContain('更深一层');
    expect(anchors[2].element.querySelector('code .hljs-keyword')?.textContent).toBe('const');
    expect(anchors[3].element.textContent).toBe('结尾段落');
  });
  it('序列化时计算空段、分隔行和图片占用的行数', () => {
    const doc = { content: [paragraph('甲'), paragraph('标题', 'heading'), paragraph('a\nb', 'codeBlock'), paragraph(''), { type: 'image', attrs: { src: 'a' } }, paragraph('乙')] };
    const { markdown, blockLines } = serializeWithLines(doc);
    expect(markdown).toBe(editorJsonToMarkdown(doc));
    expect(blockLines.map(b => [b.index, b.line])).toEqual([[0, 0], [1, 2], [2, 4], [4, 11], [5, 13]]);
  });
  it('跳过重复标题和图片拆段，在下一段恢复匹配', () => {
    const title = paragraph('标题', 'heading');
    const doc = { content: [title, paragraph('甲'), { type: 'image' }, paragraph('乙'), title, paragraph(''), paragraph('后 文')] };
    expect(matchSourceBlocks('# 标题\n\n甲![图](a)乙\n\n# 标题\n\n后文', doc)).toEqual([{ index: 6, line: 6 }]);
  });
});

describe('命中行定位', () => {
  const active = { top: 40, height: 600, scrollTop: 700, scrollHeight: 2500 };
  const follower = { top: 76, height: 564, scrollTop: 0, scrollHeight: 3000 };
  it('公式高度不同，直接按标题行对齐屏幕位置', () => {
    const top = locateScroll({ line: 50, y: 1000 }, [[50, 1470.5]], active, follower);
    expect(top).toBe(1206.5);
    expect(follower.top + 1470.5 - top!).toBe(active.top + 1000 - active.scrollTop);
  });
  it('用相邻行插值，按实际命中位置而非固定参考线对齐', () => {
    expect(locateScroll({ line: 42, y: 960 }, [[40, 1100], [48, 1500]], active, follower)).toBe(976);
  });
  it('上下分屏按视口比例对齐，首尾不越界', () => {
    const stacked = { ...follower, top: 660, height: 400 };
    const hit = { line: 0, y: 1000 };
    expect(locateScroll(hit, [[0, 900]], active, stacked)).toBe(700);
    expect(locateScroll(hit, [[0, 20]], active, stacked)).toBe(0);
    expect(locateScroll(hit, [[0, 2990]], active, stacked)).toBe(2600);
  });
});

describe('双向滚动', () => {
  it('只保留严格递增点，长段内连续插值并在下一段恢复对齐', () => {
    const map = scrollMap([[0, 4], [10, 10], [10, 20], [15, 9], [20, 90], [101, 95]], 100, 100);
    expect(map).toEqual([[0, 0], [10, 10], [20, 90], [100, 100]]);
    expect(interpolate(map, 0, 15)).toBe(50);
    expect(interpolate(map, 1, 50)).toBe(15);
    expect(interpolate(map, 0, 20)).toBe(90);
    expect(interpolate(map, 1, 100)).toBe(100);
    expect(interpolate(map, 0, 0)).toBe(0);
  });
  it('缺锚点按比例，单侧不可滚时不写入', () => {
    expect(interpolate(scrollMap([], 40, 200), 1, 50)).toBe(10);
    expect(interpolate(scrollMap([], 0, 200), 0, 0)).toBeNull();
    expect(interpolate(scrollMap([], 20, -1), 1, 0)).toBeNull();
  });
  it('取整误差不回弹，主动换手立刻取消旧定位', () => {
    const cancel = vi.fn();
    const intent = new ScrollIntent(cancel);
    intent.expected = 41.5;
    expect(intent.accepts(1, 42)).toBe(false);
    expect(intent.expected).toBeNull();
    intent.take(1);
    expect(cancel).toHaveBeenCalledOnce();
    expect(intent.accepts(0, 3)).toBe(false);
    expect(intent.accepts(1, 42)).toBe(true);
  });
});

describe('预览行号锚点', () => {
  it('关闭同步滚动只停联动，预览锚点继续可查；完整重置才清空', () => {
    vi.stubGlobal('ResizeObserver', class { observe() {} });
    const scroll = createSplitScroll([], () => {});
    const second = document.createElement('h2');
    const third = document.createElement('h3');
    scroll.setPreview([{ element: second, line: 4 }, { element: third, line: 8 }]);
    expect(scroll.previewAnchor(4)).toBe(second);
    expect(scroll.previewAnchor(8)).toBe(third);
    expect(scroll.previewAnchor(5)).toBeNull();
    // 关闭同步滚动期间编辑 / 停止联动都不清空预览锚点
    scroll.editing(0);
    scroll.stop(false);
    expect(scroll.previewAnchor(4)).toBe(second);
    expect(scroll.previewAnchor(8)).toBe(third);
    // 预览重新渲染后替换为新节点，旧行号不再残留
    const fresh = document.createElement('h2');
    scroll.setPreview([{ element: fresh, line: 4 }]);
    expect(scroll.previewAnchor(4)).toBe(fresh);
    expect(scroll.previewAnchor(8)).toBeNull();
    // 关闭分屏 / 重置分屏时清空
    scroll.stop();
    expect(scroll.previewAnchor(4)).toBeNull();
    vi.unstubAllGlobals();
  });
});
