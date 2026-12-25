// Mermaid 图表缩放的共享计算：编辑器节点视图与分屏预览都按容器宽度做适宽缩放。

export type DiagramZoom = number | 'fit';

export const MIN_SCALE = 0.2;
const MAX_SCALE = 4;
const STEP = 1.2;

/** 按容器可用宽度算比例：fit 只缩小不放大，手动档位直接返回给定值并夹在上下限内。 */
export function diagramScale(box: HTMLElement, width: number, zoom: DiagramZoom, minScale = MIN_SCALE): number {
  if (zoom !== 'fit') return Math.min(MAX_SCALE, Math.max(minScale, zoom));
  const style = getComputedStyle(box);
  const avail = box.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
  return avail > 0 ? Math.min(1, avail / width) : 1;
}

/** 把缩放比例写到 SVG 的显示尺寸上（viewBox 不变，矢量渲染保持清晰）。 */
export function applyDiagramScale(svg: Element, width: number, height: number, scale: number): void {
  const w = Math.max(1, Math.round(width * scale));
  const h = Math.max(1, Math.round(height * scale));
  if (svg instanceof SVGElement || svg instanceof HTMLElement) {
    svg.style.width = `${w}px`;
    svg.style.height = `${h}px`;
  }
}

/** 以当前生效比例（fit 或手动档）为基准缩放一步。 */
export function stepDiagramZoom(current: number, dir: number, minScale = MIN_SCALE): number {
  return clampDiagramZoom(current * (dir > 0 ? STEP : 1 / STEP), minScale);
}

export function clampDiagramZoom(value: number, minScale = MIN_SCALE): number {
  return Math.min(MAX_SCALE, Math.max(minScale, value));
}
