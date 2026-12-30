import type { AppSettings } from '../services/bridge';

export type SidebarPane = NonNullable<AppSettings['sidebarPane']>;
export type SidebarOptions = { persist?: boolean; autoFocus?: boolean };
export type OutlineDock = 'left' | 'right';
export const DEFAULT_SIDEBAR_WIDTH = 248;

/** 右侧大纲栏固定宽度（CSS px），与 app.css 里的 --outline-dock-width 保持一致 */
export const OUTLINE_DOCK_WIDTH = 208;
/** 右侧大纲出现时，正文舞台至少保留的宽度（CSS px） */
export const OUTLINE_MIN_STAGE_WIDTH = 760;
/** 右侧大纲出现所需的最小「工作区宽度 − 左栏宽度」 */
export const OUTLINE_DOCK_MIN_WORKSPACE = OUTLINE_DOCK_WIDTH + OUTLINE_MIN_STAGE_WIDTH;

export function normalizeSidebarPane(raw: unknown): SidebarPane {
  return raw === 'outline' || raw === 'search' ? raw : 'files';
}

/** 只有字符串 'right' 表示右侧，其他值（缺失、大小写不对、对象等）都按左侧 */
export function normalizeOutlineDock(raw: unknown): OutlineDock {
  return raw === 'right' ? 'right' : 'left';
}

export function clampSidebarPreference(px: number): number {
  return Number.isFinite(px) ? Math.round(Math.max(180, Math.min(520, px))) : DEFAULT_SIDEBAR_WIDTH;
}

export function clampSidebarDragWidth(px: number, viewportWidth: number): number {
  const limit = Math.max(180, Math.floor(viewportWidth * 0.45));
  return Math.min(clampSidebarPreference(px), limit);
}

export function sidebarDragPreference(saved: number, start: number, delta: number, viewport: number): number {
  const next = clampSidebarDragWidth(start + delta, viewport);
  // 显示宽度可能含小数，起点和终点按同一上限比较。
  return next === clampSidebarDragWidth(start, viewport) ? saved : next;
}

export interface OutlineDockInput {
  /** #workspace 实测宽度（CSS px）；尚未量到时为 0 */
  workspaceWidth: number;
  /** 左栏在正常布局中占用的宽度：隐藏或抽屉时为 0，保留小数 */
  leftWidth: number;
  /** 是否处于 610px 及以下的抽屉布局 */
  drawer?: boolean;
  /** 当前文档是否实际分屏（含延迟预览、大文件等判断后的结果） */
  split?: boolean;
  /** 是否处于沉浸模式：只影响 rightVisible，不影响 fitsRight */
  immersive?: boolean;
}

export interface OutlineDockResult {
  dock: OutlineDock;
  /** 如果现在退出沉浸，右栏能否摆下（已包含偏好、分屏、抽屉与宽度判断） */
  fitsRight: boolean;
  /** 当前是否真的显示右栏 */
  rightVisible: boolean;
  /** 右侧预留宽度：fitsRight ? 208 : 0，沉浸中也按退出后是否占右栏计算 */
  reserveWidth: number;
  /** 普通模式舞台实宽 = W − L − (rightVisible ? 208 : 0) */
  stageWidth: number;
  /** 沉浸模式正文可用宽度 = W − L − reserveWidth，与普通模式 stageWidth 相等 */
  immersiveWidth: number;
}

export function resolveOutlineDock(dock: unknown, input: OutlineDockInput): OutlineDockResult {
  const normalized = normalizeOutlineDock(dock);
  const workspaceWidth = Number.isFinite(input.workspaceWidth) ? Math.max(0, input.workspaceWidth) : 0;
  const leftWidth = Number.isFinite(input.leftWidth) ? Math.max(0, input.leftWidth) : 0;
  const drawer = input.drawer === true;
  const split = input.split === true;
  const immersive = input.immersive === true;
  // 工作区尚未量到宽度时不推断可停靠；候选舞台 S = W − L − 208，至少留 760
  const fitsRight = normalized === 'right' && !drawer && !split && workspaceWidth > 0
    && workspaceWidth - leftWidth - OUTLINE_DOCK_WIDTH >= OUTLINE_MIN_STAGE_WIDTH;
  const rightVisible = fitsRight && !immersive;
  const reserveWidth = fitsRight ? OUTLINE_DOCK_WIDTH : 0;
  const stageWidth = Math.max(0, workspaceWidth - leftWidth - (rightVisible ? OUTLINE_DOCK_WIDTH : 0));
  const immersiveWidth = Math.max(0, workspaceWidth - leftWidth - reserveWidth);
  return { dock: normalized, fitsRight, rightVisible, reserveWidth, stageWidth, immersiveWidth };
}
