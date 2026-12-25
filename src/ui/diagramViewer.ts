// Mermaid 独立大图预览弹窗：适宽/缩放、拖拽平移、双击切换与单张 SVG / PNG 导出。
import { saveDiagramFile } from '../services/diagramExport';
import type { DiagramFrame } from '../services/mermaid';
import { safeDiagramColor } from '../services/mermaidPng';
import { applyDiagramScale, diagramScale, MIN_SCALE, stepDiagramZoom, type DiagramZoom } from '../services/mermaidZoom';

export type DiagramViewerOwner = object | symbol;

export interface DiagramViewerOptions {
  frame: DiagramFrame;
  /** 图表主题底色，弹窗画布与导出图片共用 */
  bgColor?: string;
  /** 图表名称，用作导出文件的默认名 */
  title?: string;
  /** 归属标记：编辑器块或分屏预览暂停/销毁时按它关闭自己打开的弹窗 */
  owner?: DiagramViewerOwner;
}

const SVG_NS = 'http://www.w3.org/2000/svg';
const STATUS_MS = 3000;

interface ViewerSession {
  dialog: HTMLDialogElement;
  owner?: DiagramViewerOwner;
  dispose(): void;
}

let session: ViewerSession | undefined;
let bound: HTMLDialogElement | undefined;

function dialogParts(dialog: HTMLDialogElement) {
  return {
    stage: dialog.querySelector<HTMLElement>('.diagram-viewer-stage'),
    status: dialog.querySelector<HTMLElement>('.diagram-viewer-status'),
    zoomValue: dialog.querySelector<HTMLElement>('.diagram-viewer-zoom-val'),
    fitButton: dialog.querySelector<HTMLButtonElement>('[data-viewer-zoom="fit"]'),
    exportButtons: [...dialog.querySelectorAll<HTMLButtonElement>('[data-viewer-export]')],
  };
}

function cleanup(): void {
  const current = session;
  if (!current) return;
  session = undefined;
  current.dispose();
  const { stage, status, zoomValue, fitButton, exportButtons } = dialogParts(current.dialog);
  stage?.replaceChildren();
  if (stage) {
    stage.style.backgroundColor = '';
    stage.classList.remove('is-dragging');
    stage.scrollLeft = 0;
    stage.scrollTop = 0;
  }
  if (status) {
    status.textContent = '';
    status.classList.remove('is-error');
  }
  if (zoomValue) zoomValue.textContent = '100%';
  fitButton?.classList.remove('is-fit');
  exportButtons.forEach(button => { button.disabled = false; });
}

/** 打开独立大图预览；弹窗骨架缺失或图表内容不合法时返回 false。 */
export function openDiagramViewer(options: DiagramViewerOptions): boolean {
  if (typeof document === 'undefined') return false;
  const dialog = document.getElementById('diagram-viewer-dialog') as HTMLDialogElement | null;
  if (!dialog) return false;
  const { frame } = options;
  const natW = frame.width, natH = frame.height;
  if (!Number.isFinite(natW) || !Number.isFinite(natH) || natW <= 0 || natH <= 0) return false;
  const parsed = new DOMParser().parseFromString(frame.svg, 'image/svg+xml');
  const root = parsed.documentElement;
  if (!root || parsed.querySelector('parsererror') || root.localName !== 'svg' || root.namespaceURI !== SVG_NS) return false;
  const { stage, status, zoomValue, fitButton, exportButtons } = dialogParts(dialog);
  const zoomButtons = [...dialog.querySelectorAll<HTMLButtonElement>('[data-viewer-zoom]')];
  if (!stage || !status || !zoomValue || !fitButton) return false;

  if (session) cleanup();
  if (bound !== dialog) {
    bound = dialog;
    dialog.addEventListener('close', () => { if (!dialog.open) cleanup(); });
  }

  const controller = new AbortController();
  const { signal } = controller;
  const bgColor = safeDiagramColor(options.bgColor);
  // 克隆解析后的节点，绝不挪动编辑器或分屏里正在显示的 SVG。
  const svg = document.importNode(root, true);
  stage.replaceChildren(svg);
  stage.style.backgroundColor = bgColor ?? '';
  stage.classList.remove('is-dragging');
  stage.scrollLeft = 0;
  stage.scrollTop = 0;

  let zoom: DiagramZoom = 'fit';
  let statusTimer: number | undefined;
  let exporting = false;

  // 超宽图适宽后可能小于常规最小比例，缩放下限跟随适宽比例，避免点“缩小”反而跳大。
  const minZoom = () => Math.min(MIN_SCALE, diagramScale(stage, natW, 'fit'));

  function applyZoom() {
    const scale = diagramScale(stage, natW, zoom, minZoom());
    applyDiagramScale(svg, natW, natH, scale);
    zoomValue.textContent = `${Math.round(scale * 100)}%`;
    fitButton.classList.toggle('is-fit', zoom === 'fit');
  }

  function clearStatus() {
    window.clearTimeout(statusTimer);
    statusTimer = undefined;
    if (status.textContent) status.textContent = '';
    status.classList.remove('is-error');
  }

  function showStatus(message: string, error = false) {
    window.clearTimeout(statusTimer);
    status.textContent = message;
    status.classList.toggle('is-error', error);
    statusTimer = window.setTimeout(() => {
      statusTimer = undefined;
      status.textContent = '';
      status.classList.remove('is-error');
    }, STATUS_MS);
  }

  for (const button of zoomButtons) {
    button.addEventListener('click', () => {
      const act = button.dataset.viewerZoom;
      if (act !== 'fit' && act !== 'in' && act !== 'out') return;
      clearStatus();
      if (act === 'fit') zoom = 'fit';
      else zoom = stepDiagramZoom(diagramScale(stage, natW, zoom, minZoom()), act === 'in' ? 1 : -1, minZoom());
      applyZoom();
    }, { signal });
  }

  stage.addEventListener('wheel', e => {
    if (!e.ctrlKey && !e.metaKey) return;
    // 按住 Ctrl/⌘ 滚轮只缩放弹窗里的图，拦住页面缩放并阻止冒泡去改正文字号。
    e.preventDefault();
    e.stopPropagation();
    if (e.deltaY === 0) return;
    clearStatus();
    zoom = stepDiagramZoom(diagramScale(stage, natW, zoom, minZoom()), e.deltaY < 0 ? 1 : -1, minZoom());
    applyZoom();
  }, { passive: false, signal });

  let drag: { pointerId: number; x: number; y: number } | undefined;
  const capturePointer = (pointerId: number) => {
    try { stage.setPointerCapture?.(pointerId); } catch { /* 指针捕获不可用时照常拖拽 */ }
  };
  const releasePointer = (pointerId: number) => {
    try { if (stage.hasPointerCapture?.(pointerId)) stage.releasePointerCapture?.(pointerId); } catch { /* 已释放时忽略 */ }
  };
  function endDrag(pointerId?: number) {
    if (!drag || (pointerId !== undefined && pointerId !== drag.pointerId)) return;
    const id = drag.pointerId;
    drag = undefined;
    stage.classList.remove('is-dragging');
    releasePointer(id);
  }
  stage.addEventListener('pointerdown', e => {
    // 已有指针在拖拽时忽略多指抢拖，避免两个手指互相拉扯。
    if (drag) return;
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    clearStatus();
    drag = { pointerId: e.pointerId, x: e.clientX, y: e.clientY };
    stage.classList.add('is-dragging');
    capturePointer(e.pointerId);
  }, { signal });
  stage.addEventListener('pointermove', e => {
    if (!drag || e.pointerId !== drag.pointerId) return;
    const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
    drag.x = e.clientX;
    drag.y = e.clientY;
    if (!dx && !dy) return;
    stage.scrollLeft -= dx;
    stage.scrollTop -= dy;
  }, { signal });
  stage.addEventListener('pointerup', e => endDrag(e.pointerId), { signal });
  stage.addEventListener('pointercancel', e => endDrag(e.pointerId), { signal });
  stage.addEventListener('lostpointercapture', e => endDrag(e.pointerId), { signal });
  // 窗口失焦时浏览器不一定补发 pointercancel，主动收尾避免拖拽状态残留。
  window.addEventListener('blur', () => endDrag(), { signal });

  stage.addEventListener('dblclick', () => {
    clearStatus();
    const current = diagramScale(stage, natW, zoom, minZoom());
    zoom = Math.abs(current - 1) < 0.01 ? 'fit' : 1;
    applyZoom();
  }, { signal });

  // 窗口尺寸变化时适宽档自动跟随，手动档保持用户调好的比例。
  window.addEventListener('resize', () => {
    if (zoom === 'fit') applyZoom();
  }, { signal });

  for (const button of exportButtons) {
    button.addEventListener('click', () => {
      const format = button.dataset.viewerExport;
      if (format !== 'svg' && format !== 'png') return;
      if (exporting) return;
      exporting = true;
      clearStatus();
      showStatus(`正在导出 ${format.toUpperCase()}…`);
      for (const item of exportButtons) item.disabled = true;
      saveDiagramFile(format, frame, bgColor, options.title).then(result => {
        if (session !== current) return;
        showStatus(result === 'saved' ? `已导出 ${format === 'svg' ? 'SVG 矢量图' : 'PNG 图片'}` : '已取消导出');
      }, error => {
        if (session !== current) return;
        showStatus(error instanceof Error && error.message ? error.message : '导出失败，请重试', true);
      }).finally(() => {
        exporting = false;
        if (session === current) for (const item of exportButtons) item.disabled = false;
      });
    }, { signal });
  }

  const current: ViewerSession = {
    dialog,
    owner: options.owner,
    dispose() {
      controller.abort();
      window.clearTimeout(statusTimer);
      statusTimer = undefined;
      exporting = false;
      endDrag();
      for (const button of exportButtons) button.disabled = false;
    },
  };

  if (!dialog.open) {
    if (typeof dialog.showModal !== 'function') {
      controller.abort();
      stage.replaceChildren();
      stage.style.backgroundColor = '';
      return false;
    }
    try {
      dialog.showModal();
    } catch {
      controller.abort();
      stage.replaceChildren();
      stage.style.backgroundColor = '';
      return false;
    }
  }
  session = current;
  applyZoom();
  return true;
}

/** 仅当弹窗正属于该图表块/分屏预览时关闭，避免误关别的来源打开的大图。 */
export function closeDiagramViewerIfOwner(owner: DiagramViewerOwner): void {
  if (!session || session.owner !== owner) return;
  const dialog = session.dialog;
  if (dialog.open && typeof dialog.close === 'function') dialog.close();
  cleanup();
}
