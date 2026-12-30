import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearJumpFlash, createFlashInterruptions, flashJumpTargets, flashSourceLine } from '../jumpFlash';
import { clearMirrors, sourceMirror } from '../sourceMirror';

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
/** 模拟旧版 WebKit 的 Range 行为：行首/续行起点同时返回上一行与当前行两个矩形 */
function mockOldWebKitRanges(rowOf: (offset: number) => number, rowHeight = 23.6, glyphTop = 4) {
  const rectAt = (row: number) => new DOMRect(0, glyphTop + row * rowHeight, 7, 16);
  stubRange('getClientRects', function (this: Range) {
    const off = this.startOffset;
    const row = rowOf(off);
    const prev = off > 0 ? rowOf(off - 1) : row;
    return prev < row ? [rectAt(prev), rectAt(row)] : [rectAt(row)];
  });
  stubRange('getBoundingClientRect', function (this: Range) {
    const rects = this.getClientRects() as unknown as DOMRect[];
    const top = Math.min(...rects.map(r => r.top));
    const bottom = Math.max(...rects.map(r => r.bottom));
    return new DOMRect(0, top, 7, bottom - top);
  });
}

function geometrySource(value: string, opts: {
  clientHeight?: number;
  scrollTop?: number;
  lineHeight?: string;
  borderTop?: number;
} = {}) {
  const src = document.createElement('textarea');
  src.value = value;
  src.wrap = 'soft';
  src.style.padding = '28px 32px';
  src.style.lineHeight = opts.lineHeight ?? '23.6px';
  src.style.fontSize = '14px';
  if (opts.borderTop !== undefined) src.style.borderTop = `${opts.borderTop}px solid red`;
  document.body.append(src);
  Object.defineProperty(src, 'clientHeight', { configurable: true, value: opts.clientHeight ?? 744 });
  Object.defineProperty(src, 'clientWidth', { configurable: true, value: 1118 });
  let scrollTop = opts.scrollTop ?? 0;
  Object.defineProperty(src, 'scrollTop', { configurable: true, get: () => scrollTop, set: (v: number) => { scrollTop = v; } });
  src.getBoundingClientRect = () => new DOMRect(248, 44, 1118, 744);
  return src;
}

describe('jumpFlash 大纲跳转高亮', () => {
  beforeEach(() => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] }));
  afterEach(() => {
    clearJumpFlash();
    clearMirrors();
    vi.useRealTimers();
    restoreRanges();
    vi.restoreAllMocks();
    document.body.innerHTML = '';
  });

  const makeEl = () => {
    const div = document.createElement('div');
    document.body.append(div);
    return div;
  };

  it('着色后停留约 800ms，再 400ms 淡出移除', () => {
    const target = makeEl();
    flashJumpTargets([target]);
    expect(target.classList.contains('jump-flash')).toBe(true);
    vi.advanceTimersByTime(800);
    expect(target.classList.contains('jump-flash-out')).toBe(true);
    vi.advanceTimersByTime(400);
    expect(target.classList.contains('jump-flash')).toBe(false);
    expect(target.classList.contains('jump-flash-out')).toBe(false);
  });

  it('手动滚动立即清除（跳转自身的滚动在宽限期内不打断）', () => {
    const target = makeEl();
    flashJumpTargets([target]);
    window.dispatchEvent(new Event('scroll'));
    expect(target.classList.contains('jump-flash')).toBe(true);
    vi.advanceTimersByTime(150);
    window.dispatchEvent(new Event('scroll'));
    expect(target.classList.contains('jump-flash')).toBe(false);
    vi.advanceTimersByTime(2000);
    expect(target.classList.contains('jump-flash-out')).toBe(false);
  });

  it('输入（编辑）立即清除', () => {
    const target = makeEl();
    flashJumpTargets([target]);
    document.dispatchEvent(new Event('input', { bubbles: true }));
    expect(target.classList.contains('jump-flash')).toBe(false);
  });

  it('150ms 宽限期内真实滚轮、触摸、按下指针立即清除', () => {
    for (const type of ['wheel', 'touchmove', 'pointerdown']) {
      const target = makeEl();
      flashJumpTargets([target]);
      vi.advanceTimersByTime(50);
      window.dispatchEvent(new Event(type));
      expect(target.classList.contains('jump-flash'), type).toBe(false);
      vi.advanceTimersByTime(2000);
      expect(target.classList.contains('jump-flash-out'), type).toBe(false);
      target.remove();
    }
  });

  it('滚动按键立即清除，回车等触发跳转的按键不误伤', () => {
    for (const key of ['PageUp', 'PageDown', 'Home', 'End', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', ' ']) {
      const target = makeEl();
      flashJumpTargets([target]);
      vi.advanceTimersByTime(30);
      window.dispatchEvent(new KeyboardEvent('keydown', { key }));
      expect(target.classList.contains('jump-flash'), key).toBe(false);
      target.remove();
      vi.advanceTimersByTime(1300);
    }
    const target = makeEl();
    flashJumpTargets([target]);
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'j' }));
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'PageDown', isComposing: true }));
    expect(target.classList.contains('jump-flash')).toBe(true);
  });

  it('打断监听成对注册与移除，正常结束和提前打断都不泄漏', () => {
    const live = new Set<string>();
    const ids = new WeakMap<object, number>();
    let seq = 0;
    const lid = (listener: object) => {
      let id = ids.get(listener);
      if (!id) ids.set(listener, id = ++seq);
      return id;
    };
    const captureOf = (options?: boolean | AddEventListenerOptions) =>
      typeof options === 'boolean' ? options : !!options?.capture;
    const track = (target: Window | Document, name: string) => {
      const add = target.addEventListener.bind(target);
      const remove = target.removeEventListener.bind(target);
      vi.spyOn(target, 'addEventListener').mockImplementation((type, listener, options) => {
        live.add(`${name}:${type}:${captureOf(options)}:${lid(listener as object)}`);
        add(type, listener, options);
      });
      vi.spyOn(target, 'removeEventListener').mockImplementation((type, listener, options) => {
        live.delete(`${name}:${type}:${captureOf(options)}:${lid(listener as object)}`);
        remove(type, listener, options);
      });
    };
    track(window, 'window');
    track(document, 'document');

    const target = makeEl();
    flashJumpTargets([target]);
    expect(live.size).toBe(6);
    window.dispatchEvent(new Event('wheel'));
    expect(live.size).toBe(0);

    flashJumpTargets([target]);
    expect(live.size).toBe(6);
    vi.advanceTimersByTime(1200);
    expect(live.size).toBe(0);

    const stop = vi.fn();
    const interrupts = createFlashInterruptions(stop);
    expect(live.size).toBe(6);
    interrupts.start();
    window.dispatchEvent(new Event('pointerdown'));
    expect(stop).toHaveBeenCalledOnce();
    interrupts.dispose();
    expect(live.size).toBe(0);
  });

  it('连点重播：旧目标清除、新目标重新计时', () => {
    const first = makeEl();
    const second = makeEl();
    flashJumpTargets([first]);
    vi.advanceTimersByTime(500);
    flashJumpTargets([second]);
    expect(first.classList.contains('jump-flash')).toBe(false);
    expect(second.classList.contains('jump-flash')).toBe(true);
    vi.advanceTimersByTime(800);
    expect(second.classList.contains('jump-flash-out')).toBe(true);
    vi.advanceTimersByTime(400);
    expect(second.classList.contains('jump-flash-out')).toBe(false);
  });

  it('空目标列表不产生任何副作用', () => {
    flashJumpTargets([null, undefined]);
    expect(document.querySelectorAll('.jump-flash').length).toBe(0);
  });

  it('临时元素（removeOnStop）在淡出后从 DOM 移除', () => {
    const band = document.createElement('div');
    document.body.append(band);
    flashJumpTargets([{ el: band, ephemeral: true }]);
    vi.advanceTimersByTime(1200);
    expect(band.isConnected).toBe(false);
    expect(document.querySelectorAll('.jump-flash').length).toBe(0);
  });

  it('源码色带：无真实布局时跳过（无精确锚点不硬造）', () => {
    const src = document.createElement('textarea');
    document.body.append(src);
    expect(flashSourceLine(src, 0)).toBeNull();
    expect(document.querySelectorAll('.jump-flash-band').length).toBe(0);
  });

  it('无换行末行标题色带高度为正，等于单视觉行高度而非 0', () => {
    const value = '# First\n\n## End';
    mockOldWebKitRanges(logicalRow(value));
    const src = geometrySource(value);
    const pos = value.indexOf('## End');
    const mirror = sourceMirror(src);
    expect(mirror.offset(value.length)).toBeCloseTo(mirror.line(2), 5);
    const band = flashSourceLine(src, pos)!;
    expect(band).not.toBeNull();
    expect(parseFloat(band.style.top)).toBeCloseTo(44 + 28 + 2 * 23.6, 5);
    expect(parseFloat(band.style.height)).toBeCloseTo(23.6, 5);
  });

  it('长折行标题只高亮首个视觉行，不被整段标题高度撑开', () => {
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
    const src = geometrySource(value);
    const band = flashSourceLine(src, headingStart)!;
    expect(band).not.toBeNull();
    expect(parseFloat(band.style.top)).toBeCloseTo(44 + 28 + 2 * 23.6, 5);
    expect(parseFloat(band.style.height)).toBeCloseTo(23.6, 5);
    // 落在标题中间的偏移也映射到标题首个视觉行
    const mid = flashSourceLine(src, headingStart + 20)!;
    expect(parseFloat(mid.style.top)).toBeCloseTo(44 + 28 + 2 * 23.6, 5);
    expect(parseFloat(mid.style.height)).toBeCloseTo(23.6, 5);
  });

  it('色带严格裁切到 textarea 可视区间，完全不可见时跳过', () => {
    const value = '# First\n\n## End';
    mockOldWebKitRanges(logicalRow(value));
    const pos = value.indexOf('## End');
    const rawTop = 44 + 28 + 2 * 23.6; // 119.2
    // 可视区 [44, 134)，色带 [119.2, 142.8) 底部被裁切
    const clippedBottom = geometrySource(value, { clientHeight: 90 });
    const b1 = flashSourceLine(clippedBottom, pos)!;
    expect(parseFloat(b1.style.top)).toBeCloseTo(rawTop, 5);
    expect(parseFloat(b1.style.height)).toBeCloseTo(134 - rawTop, 5);
    clearJumpFlash(); clearMirrors(); document.body.innerHTML = '';
    // 可视区 [44, 52.8) 顶部被裁切
    const clippedTop = geometrySource(value, { scrollTop: 90 });
    const b2 = flashSourceLine(clippedTop, pos)!;
    expect(parseFloat(b2.style.top)).toBeCloseTo(44, 5);
    expect(parseFloat(b2.style.height)).toBeCloseTo(rawTop + 23.6 - 90 - 44, 5);
    clearJumpFlash(); clearMirrors(); document.body.innerHTML = '';
    // 完全在下方 / 上方时返回 null
    expect(flashSourceLine(geometrySource(value, { clientHeight: 60 }), pos)).toBeNull();
    clearMirrors(); document.body.innerHTML = '';
    expect(flashSourceLine(geometrySource(value, { scrollTop: 300 }), pos)).toBeNull();
  });

  it('line-height 为 normal 时用镜像内单行高度兜底', () => {
    const value = '# Solo';
    mockOldWebKitRanges(logicalRow(value));
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this.textContent === 'M') return new DOMRect(0, 0, 10, 22);
      return new DOMRect(0, 0, 0, 0);
    });
    const src = geometrySource(value, { lineHeight: 'normal' });
    const mirror = sourceMirror(src);
    expect(mirror.lineHeight).toBe(22);
    const band = flashSourceLine(src, 0)!;
    expect(band).not.toBeNull();
    expect(parseFloat(band.style.height)).toBeCloseTo(22, 5);
  });

  it('有边框时可视区与色带起点都计入上边框高度', () => {
    const value = '# Solo';
    mockOldWebKitRanges(logicalRow(value));
    const src = geometrySource(value, { borderTop: 4 });
    const band = flashSourceLine(src, 0)!;
    expect(band).not.toBeNull();
    expect(parseFloat(band.style.top)).toBeCloseTo(44 + 4 + 28, 5);
    expect(parseFloat(band.style.height)).toBeCloseTo(23.6, 5);
  });
});
