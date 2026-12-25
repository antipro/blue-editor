import { afterEach, describe, expect, it, vi } from 'vitest';
import { attachOverlayScrollbar } from '../overlayScrollbar';

function setup(): HTMLElement {
  const el = document.createElement('div');
  document.body.append(el);
  attachOverlayScrollbar(el);
  return el;
}

afterEach(() => {
  document.body.innerHTML = '';
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function mockLayout(el: HTMLElement, opts: {
  elTop?: number; elLeft?: number; elWidth?: number; elHeight: number;
  hostWidth?: number; hostHeight?: number;
  clientHeight: number; scrollHeight: number; scrollTop?: number;
}) {
  const host = el.parentElement!;
  const rect = (top: number, left: number, width: number, height: number) =>
    ({ top, left, width, height, right: left + width, bottom: top + height, x: left, y: top, toJSON: () => ({}) }) as DOMRect;
  vi.spyOn(host, 'getBoundingClientRect').mockReturnValue(rect(0, 0, opts.hostWidth ?? 800, opts.hostHeight ?? 600));
  vi.spyOn(el, 'getBoundingClientRect').mockReturnValue(rect(opts.elTop ?? 0, opts.elLeft ?? 0, opts.elWidth ?? 760, opts.elHeight));
  Object.defineProperty(el, 'clientHeight', { value: opts.clientHeight, configurable: true });
  Object.defineProperty(el, 'scrollHeight', { value: opts.scrollHeight, configurable: true });
  const state = { scrollTop: opts.scrollTop ?? 0 };
  Object.defineProperty(el, 'scrollTop', {
    configurable: true,
    get: () => state.scrollTop,
    set: (value: number) => { state.scrollTop = value; },
  });
  return state;
}

function pointer(type: string, props: { pointerId?: number; clientY?: number; button?: number } = {}): Event {
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'pointerId', { value: props.pointerId ?? 1 });
  Object.defineProperty(event, 'clientY', { value: props.clientY ?? 0 });
  Object.defineProperty(event, 'button', { value: props.button ?? 0 });
  return event;
}

describe('attachOverlayScrollbar', () => {
  it('挂载 overlay-scroll 类，指示条创建在滚动容器的父元素上，重复挂载只创建一次', () => {
    const el = setup();
    expect(el.classList.contains('overlay-scroll')).toBe(true);
    expect(el.dataset.overlayScroll).toBe('1');
    expect(document.body.classList.contains('overlay-thumb-host')).toBe(true);
    expect(document.querySelectorAll('.overlay-thumb')).toHaveLength(1);
    attachOverlayScrollbar(el);
    expect(document.querySelectorAll('.overlay-thumb')).toHaveLength(1);
  });

  it('滚动时挂 is-scrolling，静止 800ms 后摘除（指示条随之淡出）', () => {
    vi.useFakeTimers();
    const el = setup();
    const thumb = document.querySelector<HTMLElement>('.overlay-thumb')!;
    el.dispatchEvent(new Event('scroll'));
    expect(el.classList.contains('is-scrolling')).toBe(true);
    expect(thumb.style.opacity).toBe('0');
    vi.advanceTimersByTime(800);
    expect(el.classList.contains('is-scrolling')).toBe(false);
  });

  it('内容不足一屏时不移动指示条也不报错', () => {
    const el = setup();
    const thumb = document.querySelector<HTMLElement>('.overlay-thumb')!;
    el.dispatchEvent(new Event('scroll'));
    expect(el.classList.contains('is-scrolling')).toBe(true);
    expect(thumb.style.top).toBe('');
  });

  it('无溢出时置灰的内联透明度会在出现溢出后被清除（弹窗初始 display:none 场景）', () => {
    const el = setup();
    const thumb = document.querySelector<HTMLElement>('.overlay-thumb')!;
    // 挂载/初始布局时容器不可见（0 尺寸）→ 走隐藏分支，写入内联 opacity。
    el.dispatchEvent(new Event('scroll'));
    expect(thumb.style.opacity).toBe('0');
    // 之后弹窗打开、内容超出一屏：滚动时应清除内联值，交给 CSS 淡入规则。
    const host = el.parentElement!;
    const rect = (top: number, left: number, width: number, height: number) =>
      ({ top, left, width, height, right: left + width, bottom: top + height, x: left, y: top, toJSON: () => ({}) }) as DOMRect;
    vi.spyOn(host, 'getBoundingClientRect').mockReturnValue(rect(0, 0, 800, 600));
    vi.spyOn(el, 'getBoundingClientRect').mockReturnValue(rect(0, 0, 760, 600));
    Object.defineProperty(el, 'clientHeight', { value: 600, configurable: true });
    Object.defineProperty(el, 'scrollHeight', { value: 1800, configurable: true });
    Object.defineProperty(el, 'scrollTop', { value: 0, configurable: true });
    el.dispatchEvent(new Event('scroll'));
    expect(thumb.style.opacity).toBe('');
    expect(thumb.style.height).toBeTruthy();
  });

  it('按滚动进度定位指示条（rect 差值 + 进度映射）', () => {
    const el = setup();
    const host = el.parentElement!;
    const rect = (top: number, left: number, width: number, height: number) =>
      ({ top, left, width, height, right: left + width, bottom: top + height, x: left, y: top, toJSON: () => ({}) }) as DOMRect;
    vi.spyOn(host, 'getBoundingClientRect').mockReturnValue(rect(10, 5, 1000, 1000));
    vi.spyOn(el, 'getBoundingClientRect').mockReturnValue(rect(110, 5, 300, 500));
    Object.defineProperty(el, 'clientHeight', { value: 500, configurable: true });
    Object.defineProperty(el, 'scrollHeight', { value: 1000, configurable: true });
    Object.defineProperty(el, 'scrollTop', { value: 250, configurable: true });
    el.dispatchEvent(new Event('scroll'));
    const thumb = document.querySelector<HTMLElement>('.overlay-thumb')!;
    expect(thumb.style.height).toBe('250px');
    expect(thumb.style.top).toBe('225px');
    expect(thumb.style.left).toBe('291px');
  });

  it('按住滑块拖动可按比例滚动容器，拖动期间保持显示，释放后静止 800ms 淡出', () => {
    vi.useFakeTimers();
    const el = setup();
    const state = mockLayout(el, { elHeight: 600, clientHeight: 500, scrollHeight: 1500, scrollTop: 0 });
    const thumb = document.querySelector<HTMLElement>('.overlay-thumb')!;
    el.dispatchEvent(new Event('scroll'));
    expect(thumb.style.height).toBe('200px');

    thumb.dispatchEvent(pointer('pointerdown', { pointerId: 7, clientY: 100 }));
    expect(el.classList.contains('is-scrolling')).toBe(true);
    // 其他 pointerId 的移动事件被忽略。
    thumb.dispatchEvent(pointer('pointermove', { pointerId: 8, clientY: 300 }));
    expect(state.scrollTop).toBe(0);
    // 向下拖 100px：可滚动距离 1000，滑块可移动距离 400，对应滚动 250px。
    thumb.dispatchEvent(pointer('pointermove', { pointerId: 7, clientY: 200 }));
    expect(state.scrollTop).toBe(250);
    expect(thumb.style.top).toBe('100px');
    // 拖动期间即使超过静止时长也保持显示。
    vi.advanceTimersByTime(3000);
    expect(el.classList.contains('is-scrolling')).toBe(true);
    thumb.dispatchEvent(pointer('pointerup', { pointerId: 7, clientY: 200 }));
    vi.advanceTimersByTime(799);
    expect(el.classList.contains('is-scrolling')).toBe(true);
    vi.advanceTimersByTime(1);
    expect(el.classList.contains('is-scrolling')).toBe(false);
    expect(el.parentElement!.classList.contains('is-scrolling')).toBe(false);
    // 释放后再移动不再滚动。
    thumb.dispatchEvent(pointer('pointermove', { pointerId: 7, clientY: 400 }));
    expect(state.scrollTop).toBe(250);
  });

  it.each(['pointerup', 'pointercancel', 'lostpointercapture'])('%s 都会结束拖动并按时淡出', (type) => {
    vi.useFakeTimers();
    const el = setup();
    mockLayout(el, { elHeight: 600, clientHeight: 500, scrollHeight: 1500, scrollTop: 0 });
    const thumb = document.querySelector<HTMLElement>('.overlay-thumb')!;
    el.dispatchEvent(new Event('scroll'));
    thumb.dispatchEvent(pointer('pointerdown', { pointerId: 3, clientY: 100 }));
    thumb.dispatchEvent(pointer('pointermove', { pointerId: 3, clientY: 150 }));
    vi.advanceTimersByTime(3000);
    expect(el.classList.contains('is-scrolling')).toBe(true);
    thumb.dispatchEvent(pointer(type, { pointerId: 3, clientY: 150 }));
    vi.advanceTimersByTime(800);
    expect(el.classList.contains('is-scrolling')).toBe(false);
    document.body.innerHTML = '';
  });

  it('非主键按下不会开始拖动', () => {
    const el = setup();
    const state = mockLayout(el, { elHeight: 600, clientHeight: 500, scrollHeight: 1500, scrollTop: 0 });
    const thumb = document.querySelector<HTMLElement>('.overlay-thumb')!;
    el.dispatchEvent(new Event('scroll'));
    thumb.dispatchEvent(pointer('pointerdown', { pointerId: 1, clientY: 100, button: 2 }));
    thumb.dispatchEvent(pointer('pointermove', { pointerId: 1, clientY: 300 }));
    expect(state.scrollTop).toBe(0);
  });

  it('鼠标移入滑块时保持显示，移出后静止 800ms 淡出', () => {
    vi.useFakeTimers();
    const el = setup();
    mockLayout(el, { elHeight: 600, clientHeight: 500, scrollHeight: 1500, scrollTop: 0 });
    const thumb = document.querySelector<HTMLElement>('.overlay-thumb')!;
    el.dispatchEvent(new Event('scroll'));
    thumb.dispatchEvent(new Event('pointerenter'));
    vi.advanceTimersByTime(5000);
    expect(el.classList.contains('is-scrolling')).toBe(true);
    thumb.dispatchEvent(new Event('pointerleave'));
    vi.advanceTimersByTime(799);
    expect(el.classList.contains('is-scrolling')).toBe(true);
    vi.advanceTimersByTime(1);
    expect(el.classList.contains('is-scrolling')).toBe(false);
  });

  it('滑块高度不超过轨道可用高度，轨道高度为 0 时隐藏', () => {
    const el = setup();
    mockLayout(el, { elHeight: 20, clientHeight: 10, scrollHeight: 500, scrollTop: 0 });
    const thumb = document.querySelector<HTMLElement>('.overlay-thumb')!;
    el.dispatchEvent(new Event('scroll'));
    // 最小高度 40px 大于 20px 轨道时按轨道高度截断，不溢出。
    expect(thumb.style.height).toBe('20px');
    expect(thumb.style.opacity).toBe('');
    expect(thumb.style.top).toBe('0px');

    mockLayout(el, { elHeight: 0, clientHeight: 0, scrollHeight: 500, scrollTop: 0 });
    el.dispatchEvent(new Event('scroll'));
    expect(thumb.style.opacity).toBe('0');
  });

  it('ResizeObserver 同时监听容器与内容子元素，尺寸变化时及时更新滑块', () => {
    const observed: Element[] = [];
    let trigger: ResizeObserverCallback | null = null;
    class FakeResizeObserver {
      constructor(cb: ResizeObserverCallback) { trigger = cb; }
      observe(target: Element) { observed.push(target); }
      unobserve() {}
      disconnect() {}
    }
    vi.stubGlobal('ResizeObserver', FakeResizeObserver);
    const el = document.createElement('div');
    const content = document.createElement('div');
    el.append(content);
    document.body.append(el);
    attachOverlayScrollbar(el);
    expect(observed).toContain(el);
    expect(observed).toContain(content);
    expect(trigger).toBeTruthy();

    const thumb = document.querySelector<HTMLElement>('.overlay-thumb')!;
    mockLayout(el, { elHeight: 600, clientHeight: 500, scrollHeight: 1500, scrollTop: 0 });
    trigger!([], {} as ResizeObserver);
    expect(thumb.style.height).toBe('200px');
    // 内容变高（例如切换导出平台或字体后纸张变长）：滑块按新比例缩短。
    mockLayout(el, { elHeight: 600, clientHeight: 500, scrollHeight: 3000, scrollTop: 0 });
    trigger!([], {} as ResizeObserver);
    expect(thumb.style.height).toBe('100px');
  });

  it('隐藏分支关闭滑块指针命中，重新出现溢出后恢复', () => {
    const el = setup();
    const thumb = document.querySelector<HTMLElement>('.overlay-thumb')!;
    mockLayout(el, { elHeight: 600, clientHeight: 500, scrollHeight: 1500, scrollTop: 0 });
    el.dispatchEvent(new Event('scroll'));
    expect(thumb.style.pointerEvents).toBe('');
    // 内容不再溢出：进入隐藏分支时同时禁用指针事件，避免留下隐形可点热区。
    mockLayout(el, { elHeight: 600, clientHeight: 500, scrollHeight: 500, scrollTop: 0 });
    el.dispatchEvent(new Event('scroll'));
    expect(thumb.style.opacity).toBe('0');
    expect(thumb.style.pointerEvents).toBe('none');
    // 轨道高度 <= 0 同样禁用。
    mockLayout(el, { elHeight: 0, clientHeight: 0, scrollHeight: 500, scrollTop: 0 });
    el.dispatchEvent(new Event('scroll'));
    expect(thumb.style.pointerEvents).toBe('none');
    // 重新出现溢出后恢复可交互。
    mockLayout(el, { elHeight: 600, clientHeight: 500, scrollHeight: 1500, scrollTop: 0 });
    el.dispatchEvent(new Event('scroll'));
    expect(thumb.style.opacity).toBe('');
    expect(thumb.style.pointerEvents).toBe('');
  });

  it('拖动过程中忽略第二根手指/其他指针的 pointerdown，不抢走当前拖动', () => {
    vi.useFakeTimers();
    const el = setup();
    const state = mockLayout(el, { elHeight: 600, clientHeight: 500, scrollHeight: 1500, scrollTop: 0 });
    const thumb = document.querySelector<HTMLElement>('.overlay-thumb')!;
    el.dispatchEvent(new Event('scroll'));
    thumb.dispatchEvent(pointer('pointerdown', { pointerId: 7, clientY: 100 }));
    // 另一根手指在别的位置按下：忽略，不覆盖当前拖动的起点与 pointerId。
    thumb.dispatchEvent(pointer('pointerdown', { pointerId: 8, clientY: 400 }));
    thumb.dispatchEvent(pointer('pointermove', { pointerId: 7, clientY: 200 }));
    expect(state.scrollTop).toBe(250);
    // 第二根手指的移动仍被忽略，原 pointerId 继续有效。
    thumb.dispatchEvent(pointer('pointermove', { pointerId: 8, clientY: 500 }));
    expect(state.scrollTop).toBe(250);
    thumb.dispatchEvent(pointer('pointerup', { pointerId: 7, clientY: 200 }));
    vi.advanceTimersByTime(800);
    expect(el.classList.contains('is-scrolling')).toBe(false);
  });
});
