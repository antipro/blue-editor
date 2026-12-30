// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { clearMirrors, sourceMirror } from '../sourceMirror';

// 按逻辑行号估算字符所在的视觉行；测试里不含真实折行时一行就是一行
const logicalRow = (value: string) => (offset: number) => value.slice(0, Math.max(0, offset)).split('\n').length - 1;

const savedRange = new Map<string, PropertyDescriptor | undefined>();
function stubRange(name: string, fn: (this: Range) => unknown) {
  if (!savedRange.has(name)) savedRange.set(name, Object.getOwnPropertyDescriptor(Range.prototype, name));
  Object.defineProperty(Range.prototype, name, { configurable: true, writable: true, value: fn });
}
function restoreRanges() {
  for (const [name, desc] of savedRange) {
    if (desc) Object.defineProperty(Range.prototype, name, desc);
    else delete (Range.prototype as unknown as Record<string, unknown>)[name];
  }
  savedRange.clear();
}
/** 模拟旧版 WebKit：行首字符的 Range 同时返回上一行末尾矩形与当前行矩形，合并矩形会落到上一行 */
function mockOldWebKitRanges(rowOf: (offset: number) => number, rowHeight = 23) {
  const glyphTop = 4;
  const rectAt = (row: number) => new DOMRect(0, glyphTop + row * rowHeight, 7, 16);
  stubRange('getClientRects', function (this: Range) {
    const off = this.startOffset;
    const row = rowOf(off);
    const prev = off > 0 ? rowOf(off - 1) : row;
    return prev < row ? [rectAt(prev), rectAt(row)] : [rectAt(row)];
  });
  // 旧内核的合并矩形取并集，正是需要被绕开的错误值
  stubRange('getBoundingClientRect', function (this: Range) {
    const rects = this.getClientRects() as unknown as DOMRect[];
    const top = Math.min(...rects.map(r => r.top));
    const bottom = Math.max(...rects.map(r => r.bottom));
    return new DOMRect(0, top, 7, bottom - top);
  });
}

function makeSource(value: string) {
  const src = document.createElement('textarea');
  src.value = value;
  src.wrap = 'soft';
  src.style.padding = '28px 32px';
  src.style.lineHeight = '23px';
  src.style.fontSize = '14px';
  document.body.append(src);
  Object.defineProperty(src, 'clientHeight', { configurable: true, value: 600 });
  Object.defineProperty(src, 'clientWidth', { configurable: true, value: 1000 });
  Object.defineProperty(src, 'scrollTop', { configurable: true, value: 0 });
  src.getBoundingClientRect = () => new DOMRect(100, 44, 1000, 600);
  return src;
}

afterEach(() => {
  clearMirrors();
  document.body.innerHTML = '';
  restoreRanges();
  vi.restoreAllMocks();
});

describe('sourceMirror 行位测量', () => {
  it('旧版 WebKit 行首返回两个矩形时取最后一个有效矩形，空行与末行都不偏行', () => {
    const value = '# First\n\n## Second\n\n## Third\n\n## Last';
    mockOldWebKitRanges(logicalRow(value));
    const src = makeSource(value);
    const mirror = sourceMirror(src);
    // 0: First / 1: 空行 / 2: Second / 3: 空行 / 4: Third / 5: 空行 / 6: Last（无结尾换行）
    expect(mirror.line(0)).toBe(28);
    expect(mirror.line(1)).toBe(28 + 23);
    expect(mirror.line(2)).toBe(28 + 46);
    expect(mirror.line(3)).toBe(28 + 69);
    expect(mirror.line(4)).toBe(28 + 92);
    expect(mirror.line(5)).toBe(28 + 115);
    expect(mirror.line(6)).toBe(28 + 138);
    // 无结尾换行时末尾位置量最后一个字符所在行，不再回退成 0 或负数
    expect(mirror.offset(value.length)).toBeCloseTo(mirror.line(6), 5);
    expect(mirror.line(7)).toBeCloseTo(mirror.line(6), 5);
  });

  it('有结尾换行时最后一行是空行，末尾偏移指向该空行', () => {
    const value = '# First\n\n## Last\n';
    mockOldWebKitRanges(logicalRow(value));
    const src = makeSource(value);
    const mirror = sourceMirror(src);
    expect(mirror.length).toBe(4);
    expect(mirror.line(0)).toBe(28);
    expect(mirror.line(1)).toBe(28 + 23);
    expect(mirror.line(2)).toBe(28 + 46);
    expect(mirror.line(3)).toBe(28 + 69);
    expect(mirror.offset(value.length)).toBeCloseTo(mirror.line(3), 5);
  });

  it('折行标题之后的逻辑行落到实际视觉行，换行续行也给整行起点', () => {
    const before = '# First\n\n';
    const heading = '### Long' + 'Q'.repeat(40);
    const value = before + heading + '\n\n## After';
    const headingStart = before.length;
    const headingEnd = headingStart + heading.length;
    const rowOf = (off: number) => {
      if (off < before.length) return off <= 7 ? 0 : 1;
      if (off < headingEnd) return 2 + Math.floor((off - headingStart) / 8);
      if (off === headingEnd) return 7;
      if (off === headingEnd + 1) return 8;
      return 9;
    };
    mockOldWebKitRanges(rowOf);
    const src = makeSource(value);
    const mirror = sourceMirror(src);
    expect(mirror.line(0)).toBe(28);
    expect(mirror.line(1)).toBe(28 + 23);
    expect(mirror.line(2)).toBe(28 + 46); // 标题首个视觉行
    expect(mirror.line(3)).toBe(28 + 23 * 8); // 标题占 6 个视觉行，后面是空行
    expect(mirror.line(4)).toBe(28 + 23 * 9);
    // 折行续行（视觉行起点）也取当前行而非上一行
    expect(mirror.offset(headingStart + 8)).toBe(28 + 23 * 3);
  });

  it('保留 textarea 计算样式里的 overflow-wrap，仅缺失时兜底 break-word', () => {
    const styleFor = (overflowWrap: string) => {
      const map: Record<string, string> = {
        'padding-left': '32px', 'padding-right': '32px', 'padding-top': '28px',
        'line-height': '23px', 'font-size': '14px', 'overflow-wrap': overflowWrap,
      };
      return {
        paddingLeft: '32px', paddingTop: '28px', paddingRight: '32px',
        getPropertyValue: (name: string) => map[name] ?? '',
      } as unknown as CSSStyleDeclaration;
    };
    const mirror = () => document.querySelector<HTMLElement>('div[aria-hidden="true"]')!;
    const current = vi.spyOn(window, 'getComputedStyle');

    const normal = makeSource('abc');
    current.mockReturnValue(styleFor('normal'));
    sourceMirror(normal);
    expect(mirror().style.getPropertyValue('overflow-wrap')).toBe('normal');
    clearMirrors();
    document.body.innerHTML = '';

    const missing = makeSource('abc');
    current.mockReturnValue(styleFor(''));
    sourceMirror(missing);
    expect(mirror().style.getPropertyValue('overflow-wrap')).toBe('break-word');
    clearMirrors();
    document.body.innerHTML = '';

    const noWrap = makeSource('abc');
    noWrap.wrap = 'off';
    current.mockReturnValue(styleFor(''));
    sourceMirror(noWrap);
    expect(mirror().style.getPropertyValue('overflow-wrap')).toBe('');
  });
});
