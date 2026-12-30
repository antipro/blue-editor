// 大纲跳转后的短暂高亮（路线图：停留约 800ms 后 400ms 淡出，不加设置开关）。
// 所见即所得的标题走编辑器的独立临时装饰（createEditor 的 jumpFlash 插件），这里只
// 管两类纯 DOM 目标：分屏预览标题元素，与源码模式按 sourceMirror 行位垫出的定位色带。
// 不产生文字选区，不进编辑器事务，天然不影响撤销与页内查找高亮。
import { sourceMirror } from './sourceMirror';

export const JUMP_FLASH_HOLD = 800;
export const JUMP_FLASH_FADE = 400;
// 跳转自身的滚动（scrollIntoView / scrollTop 校正）不应打断高亮
const SCROLL_GRACE = 150;
// 用户主动滚动页面的按键：与触发跳转本身的回车等按键区分开
const SCROLL_KEYS = new Set(['PageUp', 'PageDown', 'Home', 'End', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', ' ', 'Spacebar']);

type Stop = () => void;

/** 滚动（宽限期后）/主动滚动/编辑时的统一打断监听；每次高亮开始时调用 start 刷新宽限起点 */
export function createFlashInterruptions(stop: Stop): { start(): void; dispose(): void } {
  let startedAt = -Infinity;
  let disposed = false;
  const onScroll = () => {
    if (!disposed && performance.now() - startedAt >= SCROLL_GRACE) stop();
  };
  // 用户主动滚轮、触摸、点击或按滚动键不受宽限期限制，跳转后立刻操作也马上清除
  const onUserAction = () => {
    if (!disposed) stop();
  };
  const onKeyDown = (event: KeyboardEvent) => {
    if (!disposed && !event.isComposing && SCROLL_KEYS.has(event.key)) stop();
  };
  window.addEventListener('scroll', onScroll, { capture: true, passive: true });
  window.addEventListener('wheel', onUserAction, { capture: true, passive: true });
  window.addEventListener('touchmove', onUserAction, { capture: true, passive: true });
  window.addEventListener('pointerdown', onUserAction, { capture: true, passive: true });
  window.addEventListener('keydown', onKeyDown, { capture: true, passive: true });
  document.addEventListener('input', onUserAction, { capture: true });
  return {
    start() {
      if (!disposed) startedAt = performance.now();
    },
    dispose() {
      disposed = true;
      window.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('wheel', onUserAction, true);
      window.removeEventListener('touchmove', onUserAction, true);
      window.removeEventListener('pointerdown', onUserAction, true);
      window.removeEventListener('keydown', onKeyDown, true);
      document.removeEventListener('input', onUserAction, true);
    },
  };
}

let teardown: Stop | undefined;

/** 手动滚动、编辑或重新跳转时立即清除 DOM 目标上的高亮 */
export function clearJumpFlash(): void {
  teardown?.();
  teardown = undefined;
}

export interface FlashEntry {
  el: Element;
  /** 临时元素（如源码色带）：淡出或被打断时从 DOM 移除 */
  ephemeral?: boolean;
}

/** 在分屏预览标题等纯 DOM 元素上着色（编辑器标题走独立装饰，不经这里） */
export function flashJumpTargets(targets: (Element | null | undefined | FlashEntry)[]): void {
  clearJumpFlash();
  const entries: FlashEntry[] = [];
  for (const t of targets) {
    if (!t) continue;
    entries.push('el' in t ? t : { el: t });
  }
  if (!entries.length) return;
  let timer = 0;
  function stop(): void {
    if (teardown !== stop) return;
    teardown = undefined;
    interrupts.dispose();
    window.clearTimeout(timer);
    for (const { el, ephemeral } of entries) {
      el.classList.remove('jump-flash', 'jump-flash-out');
      if (ephemeral) el.remove();
    }
  }
  const interrupts = createFlashInterruptions(stop);
  for (const { el } of entries) {
    el.classList.remove('jump-flash-out');
    el.classList.add('jump-flash');
  }
  interrupts.start();
  timer = window.setTimeout(() => {
    for (const { el } of entries) el.classList.add('jump-flash-out');
    timer = window.setTimeout(stop, JUMP_FLASH_FADE);
  }, JUMP_FLASH_HOLD);
  teardown = stop;
}

/** 源码模式：按跳转位置所在行垫一条背景色带（不选中文字），行不在可视区就跳过 */
export function flashSourceLine(src: HTMLTextAreaElement, pos: number): HTMLElement | null {
  if (!src.clientHeight || src.hidden) return null;
  const rect = src.getBoundingClientRect();
  const css = getComputedStyle(src);
  const paddingLeft = parseFloat(css.paddingLeft) || 0;
  const paddingRight = parseFloat(css.paddingRight) || 0;
  const borderTop = parseFloat(css.borderTopWidth) || 0;
  const borderLeft = parseFloat(css.borderLeftWidth) || 0;
  const mirror = sourceMirror(src);
  const line = src.value.slice(0, pos).split('\n').length - 1;
  // 只高亮目标标题的首个视觉行：优先取计算后的 line-height（保留小数），
  // 取不到数值（如 line-height: normal）时用镜像里量出的单行高度兜底
  const declared = parseFloat(css.lineHeight);
  const rowHeight = Number.isFinite(declared) && declared > 0 ? declared : mirror.lineHeight;
  if (!(rowHeight > 0)) return null;
  // 色带挂在 body 上，必须裁切到 textarea 的内容可视区间，避免长文档底部部分可见时冲出文本框盖住底栏
  const viewTop = rect.top + borderTop;
  const viewBottom = viewTop + src.clientHeight;
  const bandTop = viewTop + mirror.line(line) - src.scrollTop;
  const top = Math.max(bandTop, viewTop);
  const bottom = Math.min(bandTop + rowHeight, viewBottom);
  if (bottom <= top) return null;
  const band = document.createElement('div');
  band.className = 'jump-flash jump-flash-band';
  band.style.top = `${top}px`;
  band.style.left = `${rect.left + borderLeft + paddingLeft}px`;
  band.style.width = `${Math.max(0, src.clientWidth - paddingLeft - paddingRight)}px`;
  band.style.height = `${bottom - top}px`;
  document.body.append(band);
  return band;
}
