// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as exportService from '../../services/diagramExport';
import type { DiagramFrame } from '../../services/mermaid';
import { closeDiagramViewerIfOwner, openDiagramViewer } from '../diagramViewer';

const NS = 'http://www.w3.org/2000/svg';
const markup = `
<dialog id="diagram-viewer-dialog" class="modal-box diagram-viewer-dialog" closedby="any" aria-label="图表预览">
  <div class="diagram-viewer-head">
    <h1 class="diagram-viewer-title">图表预览</h1>
    <div class="diagram-viewer-tools">
      <div class="diagram-viewer-zoom" role="group" aria-label="缩放图表">
        <button type="button" class="diagram-viewer-fit" data-viewer-zoom="fit" aria-label="按窗口适宽" title="按窗口适宽"></button>
        <button type="button" data-viewer-zoom="out" aria-label="缩小图表" title="缩小图表"></button>
        <span class="diagram-viewer-zoom-val" aria-live="polite">100%</span>
        <button type="button" data-viewer-zoom="in" aria-label="放大图表" title="放大图表"></button>
      </div>
      <div class="diagram-viewer-actions" role="group" aria-label="导出图表">
        <button type="button" class="diagram-viewer-export" data-viewer-export="svg" title="导出 SVG 矢量图">导出 SVG</button>
        <button type="button" class="diagram-viewer-export" data-viewer-export="png" title="导出 PNG 图片">导出 PNG</button>
      </div>
      <button type="button" class="diagram-viewer-close" data-close-dialog="diagram-viewer-dialog" aria-label="关闭" title="关闭"></button>
    </div>
  </div>
  <div class="diagram-viewer-status" role="status" aria-live="polite"></div>
  <div class="diagram-viewer-stage" tabindex="0" role="region" aria-label="图表画布，可缩放和拖动查看"></div>
</dialog>`;

function frame(width = 1200, height = 600, svg?: string): DiagramFrame {
  return {
    width, height, diagramType: 'flowchart',
    svg: svg ?? `<svg xmlns="${NS}" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}"><text>测试图表</text></svg>`,
  };
}

function setup(width = 600) {
  document.body.innerHTML = markup;
  const dialog = document.getElementById('diagram-viewer-dialog') as HTMLDialogElement;
  dialog.showModal = () => { dialog.open = true; };
  dialog.close = () => { dialog.open = false; dialog.dispatchEvent(new Event('close')); };
  const stage = dialog.querySelector<HTMLElement>('.diagram-viewer-stage')!;
  Object.defineProperties(stage, {
    clientWidth: { value: width, configurable: true },
    clientHeight: { value: 400, configurable: true },
  });
  stage.style.padding = '0px';
  const status = dialog.querySelector<HTMLElement>('.diagram-viewer-status')!;
  const zoomValue = dialog.querySelector<HTMLElement>('.diagram-viewer-zoom-val')!;
  const zoom = (act: 'fit' | 'in' | 'out') => dialog.querySelector<HTMLButtonElement>(`[data-viewer-zoom="${act}"]`)!.click();
  const exportBtn = (format: 'svg' | 'png') => dialog.querySelector<HTMLButtonElement>(`[data-viewer-export="${format}"]`)!;
  const pointer = (type: string, init: PointerEventInit = {}) => stage.dispatchEvent(
    new PointerEvent(type, { bubbles: true, pointerId: 1, button: 0, clientX: 100, clientY: 100, ...init }));
  return { dialog, stage, status, zoomValue, zoom, exportBtn, pointer };
}

function dragEnv(width = 600) {
  const env = setup(width);
  const captured = new Set<number>();
  const setPointerCapture = vi.fn((id: number) => { captured.add(id); });
  const releasePointerCapture = vi.fn((id: number) => { captured.delete(id); });
  const hasPointerCapture = vi.fn((id: number) => captured.has(id));
  Object.assign(env.stage, { setPointerCapture, releasePointerCapture, hasPointerCapture });
  return { ...env, captured, setPointerCapture, releasePointerCapture, hasPointerCapture };
}

const flush = () => new Promise(resolve => setTimeout(resolve, 0));

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  document.body.replaceChildren();
});

describe('打开与克隆', () => {
  it('克隆 SVG 放进画布，不改动原节点并铺设主题底色', () => {
    const { dialog, stage } = setup();
    const original = document.createElement('div');
    document.body.append(original);
    const f = frame();
    original.innerHTML = f.svg;
    const originalSvg = original.querySelector('svg')!;
    const before = originalSvg.outerHTML;
    expect(openDiagramViewer({ frame: f, bgColor: '#1e2228', title: '架构图' })).toBe(true);
    expect(dialog.open).toBe(true);
    expect(dialog.querySelector('.diagram-viewer-title')!.textContent).toBe('图表预览');
    const shown = stage.querySelector('svg')!;
    expect(shown).toBeTruthy();
    expect(shown).not.toBe(originalSvg);
    expect(shown.namespaceURI).toBe(NS);
    expect(shown.querySelector('text')!.textContent).toBe('测试图表');
    expect(originalSvg.isConnected).toBe(true);
    expect(originalSvg.outerHTML).toBe(before);
    expect(original.querySelectorAll('svg')).toHaveLength(1);
    expect(stage.style.backgroundColor.toLowerCase().replace(/\s/g, '')).toMatch(/^(#1e2228|rgb\(30,34,40\))$/);
  });

  it('不合法内容或缺少弹窗骨架时返回 false 且不打开', () => {
    const { dialog } = setup();
    expect(openDiagramViewer({ frame: frame(100, 50, '<svg><g></svg>') })).toBe(false);
    expect(openDiagramViewer({ frame: frame(100, 50, '<div/>') })).toBe(false);
    expect(openDiagramViewer({ frame: { ...frame(), width: 0 } })).toBe(false);
    expect(openDiagramViewer({ frame: { ...frame(), height: Number.NaN } })).toBe(false);
    expect(dialog.open).toBe(false);
    document.body.innerHTML = '';
    expect(openDiagramViewer({ frame: frame() })).toBe(false);
  });

  it('已有大图打开时再打开另一张会替换画布与归属', () => {
    const { dialog, stage } = setup();
    const a = Symbol('a'), b = Symbol('b');
    openDiagramViewer({ frame: frame(1000, 500, `<svg xmlns="${NS}" viewBox="0 0 1000 500"><text>甲</text></svg>`), owner: a });
    openDiagramViewer({ frame: frame(1000, 500, `<svg xmlns="${NS}" viewBox="0 0 1000 500"><text>乙</text></svg>`), owner: b });
    expect(stage.querySelectorAll('svg')).toHaveLength(1);
    expect(stage.textContent).toBe('乙');
    closeDiagramViewerIfOwner(a);
    expect(dialog.open).toBe(true);
    closeDiagramViewerIfOwner(b);
    expect(dialog.open).toBe(false);
  });
});

describe('缩放与拖拽', () => {
  it('缩放按钮按适宽起步，超宽图缩放下限跟随适宽，可一键复位', () => {
    const { dialog, stage, zoomValue, zoom } = setup(600);
    openDiagramViewer({ frame: frame(12000, 1000) });
    const svg = stage.querySelector('svg') as SVGElement;
    expect(zoomValue.textContent).toBe('5%');
    expect(svg.style.width).toBe('600px');
    zoom('out');
    expect(zoomValue.textContent).toBe('5%');
    zoom('in');
    expect(zoomValue.textContent).toBe('6%');
    zoom('in');
    expect(zoomValue.textContent).toBe('7%');
    zoom('out');
    expect(zoomValue.textContent).toBe('6%');
    zoom('fit');
    expect(zoomValue.textContent).toBe('5%');
    expect(svg.style.width).toBe('600px');
    expect(dialog.querySelector('[data-viewer-zoom="fit"]')!.classList.contains('is-fit')).toBe(true);
  });

  it('普通图保持 20% 最小缩放', () => {
    const { zoomValue, zoom } = setup(600);
    openDiagramViewer({ frame: frame(1000, 500) });
    expect(zoomValue.textContent).toBe('60%');
    for (let i = 0; i < 12; i++) zoom('out');
    expect(zoomValue.textContent).toBe('20%');
    zoom('in');
    expect(zoomValue.textContent).toBe('24%');
  });

  it.each(['ctrlKey', 'metaKey'] as const)('%s + 滚轮只缩放弹窗图表，阻止默认与冒泡', modifier => {
    const { dialog, stage, zoomValue } = setup(600);
    openDiagramViewer({ frame: frame(1000, 500) });
    const bubbled = vi.fn();
    dialog.addEventListener('wheel', bubbled);
    const send = (init: WheelEventInit) => {
      const event = new WheelEvent('wheel', { bubbles: true, cancelable: true, ...init });
      const notCanceled = stage.dispatchEvent(event);
      return { event, notCanceled };
    };
    const modify = modifier === 'ctrlKey' ? { ctrlKey: true } : { metaKey: true };
    const zoomIn = send({ deltaY: -100, ...modify });
    expect(zoomIn.notCanceled).toBe(false);
    expect(zoomIn.event.defaultPrevented).toBe(true);
    expect(bubbled).not.toHaveBeenCalled();
    expect(zoomValue.textContent).toBe('72%');
    // deltaY 为 0 时仍拦住默认行为与冒泡，但不改比例。
    const zero = send({ deltaY: 0, ...modify });
    expect(zero.event.defaultPrevented).toBe(true);
    expect(bubbled).not.toHaveBeenCalled();
    expect(zoomValue.textContent).toBe('72%');
    // 普通滚轮继续冒泡交给画布滚动。
    const normal = send({ deltaY: 100 });
    expect(normal.event.defaultPrevented).toBe(false);
    expect(bubbled).toHaveBeenCalledTimes(1);
    expect(zoomValue.textContent).toBe('72%');
  });

  it('指针拖拽按 pointerId 平移并忽略多指抢拖', () => {
    const { stage, pointer, setPointerCapture, releasePointerCapture } = dragEnv();
    openDiagramViewer({ frame: frame(2000, 1200) });
    stage.scrollLeft = 100;
    stage.scrollTop = 80;
    pointer('pointerdown', { pointerId: 1, clientX: 100, clientY: 100 });
    expect(setPointerCapture).toHaveBeenCalledWith(1);
    // 第二根手指按下与移动都被忽略，不覆盖当前拖拽。
    pointer('pointerdown', { pointerId: 2, clientX: 300, clientY: 300 });
    expect(setPointerCapture).toHaveBeenCalledTimes(1);
    pointer('pointermove', { pointerId: 2, clientX: 400, clientY: 400 });
    expect(stage.scrollLeft).toBe(100);
    pointer('pointermove', { pointerId: 1, clientX: 140, clientY: 130 });
    expect(stage.scrollLeft).toBe(60);
    expect(stage.scrollTop).toBe(50);
    expect(stage.classList.contains('is-dragging')).toBe(true);
    // 其它指针抬起不影响当前拖拽。
    pointer('pointerup', { pointerId: 2 });
    pointer('pointermove', { pointerId: 1, clientX: 150, clientY: 130 });
    expect(stage.scrollLeft).toBe(50);
    pointer('pointerup', { pointerId: 1 });
    expect(releasePointerCapture).toHaveBeenCalledWith(1);
    expect(stage.classList.contains('is-dragging')).toBe(false);
    pointer('pointermove', { pointerId: 1, clientX: 200, clientY: 200 });
    expect(stage.scrollLeft).toBe(50);
  });

  it.each(['pointercancel', 'lostpointercapture'] as const)('拖拽中触发 %s 会收尾并释放捕获', cancel => {
    const { stage, pointer, releasePointerCapture } = dragEnv();
    openDiagramViewer({ frame: frame(2000, 1200) });
    stage.scrollLeft = 100;
    pointer('pointerdown', { pointerId: 1 });
    pointer('pointermove', { pointerId: 1, clientX: 130, clientY: 100 });
    expect(stage.scrollLeft).toBe(70);
    pointer(cancel, { pointerId: 1 });
    expect(releasePointerCapture).toHaveBeenCalledWith(1);
    expect(stage.classList.contains('is-dragging')).toBe(false);
    pointer('pointermove', { pointerId: 1, clientX: 200, clientY: 100 });
    expect(stage.scrollLeft).toBe(70);
  });

  it('拖拽中窗口失焦会结束拖拽并释放捕获，不残留按下状态', () => {
    const { stage, pointer, releasePointerCapture } = dragEnv();
    openDiagramViewer({ frame: frame(2000, 1200) });
    stage.scrollLeft = 100;
    pointer('pointerdown', { pointerId: 1 });
    pointer('pointermove', { pointerId: 1, clientX: 120, clientY: 100 });
    expect(stage.scrollLeft).toBe(80);
    window.dispatchEvent(new Event('blur'));
    expect(releasePointerCapture).toHaveBeenCalledWith(1);
    expect(stage.classList.contains('is-dragging')).toBe(false);
    pointer('pointermove', { pointerId: 1, clientX: 200, clientY: 100 });
    expect(stage.scrollLeft).toBe(80);
    // 再次拖拽仍能正常工作。
    pointer('pointerdown', { pointerId: 1 });
    pointer('pointermove', { pointerId: 1, clientX: 90, clientY: 100 });
    expect(stage.scrollLeft).toBe(90);
    pointer('pointerup', { pointerId: 1 });
  });

  it('双击画布在适宽与 100% 之间切换', () => {
    const { stage, zoomValue } = setup(600);
    openDiagramViewer({ frame: frame(1200, 600) });
    expect(zoomValue.textContent).toBe('50%');
    const dblclick = () => stage.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true }));
    dblclick();
    expect(zoomValue.textContent).toBe('100%');
    expect((stage.querySelector('svg') as SVGElement).style.width).toBe('1200px');
    dblclick();
    expect(zoomValue.textContent).toBe('50%');
    expect((stage.querySelector('svg') as SVGElement).style.width).toBe('600px');
  });
});

describe('弹窗内导出', () => {
  it('点击导出 SVG / PNG 调用保存并展示弹窗内状态，3 秒后自动清空', async () => {
    vi.useFakeTimers();
    const { status, exportBtn } = setup();
    const save = vi.spyOn(exportService, 'saveDiagramFile').mockResolvedValue('saved');
    const f = frame();
    openDiagramViewer({ frame: f, bgColor: '#1e2228', title: '架构图' });
    exportBtn('svg').click();
    expect(status.textContent).toBe('正在导出 SVG…');
    expect(exportBtn('svg').disabled).toBe(true);
    expect(exportBtn('png').disabled).toBe(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(save).toHaveBeenCalledExactlyOnceWith('svg', f, '#1e2228', '架构图');
    expect(status.textContent).toBe('已导出 SVG 矢量图');
    expect(exportBtn('svg').disabled).toBe(false);
    expect(exportBtn('png').disabled).toBe(false);
    await vi.advanceTimersByTimeAsync(2999);
    expect(status.textContent).toBe('已导出 SVG 矢量图');
    await vi.advanceTimersByTimeAsync(1);
    expect(status.textContent).toBe('');

    exportBtn('png').click();
    await vi.advanceTimersByTimeAsync(0);
    expect(save).toHaveBeenLastCalledWith('png', f, '#1e2228', '架构图');
    expect(status.textContent).toBe('已导出 PNG 图片');
  });

  it('导出取消显示已取消，失败显示错误原因，连点只触发一次', async () => {
    const { status, exportBtn } = setup();
    let resolve!: (value: 'saved' | 'cancelled') => void;
    const save = vi.spyOn(exportService, 'saveDiagramFile').mockImplementation(
      () => new Promise<'saved' | 'cancelled'>(done => { resolve = done; }));
    openDiagramViewer({ frame: frame(), bgColor: '#1e2228' });
    exportBtn('png').click();
    exportBtn('png').click();
    expect(save).toHaveBeenCalledTimes(1);
    resolve('cancelled');
    await flush();
    expect(status.textContent).toBe('已取消导出');
    expect(status.classList.contains('is-error')).toBe(false);
    save.mockRejectedValueOnce(new Error('文件名需要以 .png 结尾，请加上扩展名后重试'));
    exportBtn('png').click();
    await flush();
    expect(status.textContent).toBe('文件名需要以 .png 结尾，请加上扩展名后重试');
    expect(status.classList.contains('is-error')).toBe(true);
    expect(exportBtn('png').disabled).toBe(false);
  });

  it('缩放或拖拽等下次操作会清空上一条导出提示', async () => {
    const { status, exportBtn, zoom, pointer, stage } = setup();
    vi.spyOn(exportService, 'saveDiagramFile').mockResolvedValue('saved');
    openDiagramViewer({ frame: frame(1000, 500), bgColor: '#ffffff' });
    exportBtn('svg').click();
    await flush();
    expect(status.textContent).toBe('已导出 SVG 矢量图');
    zoom('in');
    expect(status.textContent).toBe('');
    exportBtn('png').click();
    await flush();
    expect(status.textContent).toBe('已导出 PNG 图片');
    pointer('pointerdown', { pointerId: 1 });
    expect(status.textContent).toBe('');
    pointer('pointerup', { pointerId: 1 });
    expect(stage.querySelector('svg')).toBeTruthy();
  });
});

describe('归属与清理', () => {
  it('按 owner 安全关闭：别的来源不会误关，归属方关闭后清空画布', () => {
    const { dialog, stage, status } = setup();
    const ownerA = Symbol('block-a'), ownerB = Symbol('block-b');
    openDiagramViewer({ frame: frame(), bgColor: '#1e2228', owner: ownerA });
    expect(dialog.open).toBe(true);
    closeDiagramViewerIfOwner(ownerB);
    expect(dialog.open).toBe(true);
    expect(stage.querySelector('svg')).toBeTruthy();
    closeDiagramViewerIfOwner(ownerA);
    expect(dialog.open).toBe(false);
    expect(stage.querySelector('svg')).toBeNull();
    expect(stage.style.backgroundColor).toBe('');
    expect(status.textContent).toBe('');
    expect(() => closeDiagramViewerIfOwner(ownerA)).not.toThrow();
  });

  it('用户自行关闭弹窗后清理状态，可再次打开另一张图', () => {
    const { dialog, stage, zoomValue } = setup();
    openDiagramViewer({ frame: frame(12000, 1000) });
    expect(zoomValue.textContent).toBe('5%');
    dialog.close();
    expect(stage.querySelector('svg')).toBeNull();
    expect(zoomValue.textContent).toBe('100%');
    expect(openDiagramViewer({ frame: frame(1000, 500) })).toBe(true);
    expect(dialog.open).toBe(true);
    expect(zoomValue.textContent).toBe('60%');
    expect(stage.querySelectorAll('svg')).toHaveLength(1);
  });

  it('关闭后旧导出结果不会写到新打开的弹窗状态栏', async () => {
    const { status, exportBtn } = setup();
    let resolve!: (value: 'saved' | 'cancelled') => void;
    vi.spyOn(exportService, 'saveDiagramFile').mockImplementation(
      () => new Promise<'saved' | 'cancelled'>(done => { resolve = done; }));
    const owner = Symbol('block');
    openDiagramViewer({ frame: frame(), bgColor: '#1e2228', owner });
    exportBtn('png').click();
    closeDiagramViewerIfOwner(owner);
    openDiagramViewer({ frame: frame(), bgColor: '#1e2228', owner: Symbol('other') });
    resolve('saved');
    await flush();
    expect(status.textContent).toBe('');
  });
});
