// 侧栏文件树：目录加载、原地新建/重命名/删除、右键菜单与全文件夹搜索

import { bridge, isTauri, type DirEntryItem, type ListDirResp } from '../services/bridge';
import { createReviewStore } from '../services/reviewStore';
import { iconSvg } from '../utils/icons';
import type { ConfirmDialogOptions } from './dialogs';
import { $ } from './dom';
import type { SidebarPane, SidebarOptions } from './sidebarState';
import { basename, dirname, isPathInside, isSamePath, normPath, normalizeLegacyDriveRoot, replacePathPrefix } from './paths';
import { readWithTimeout } from './session';
import type { DocTab } from './types';

/** 侧栏页签切换选项：byUser 标记用户亲手切页（即使不写入偏好），后台恢复收尾不得再改回旧页签 */
export type FileTreeSidebarOptions = SidebarOptions & { byUser?: boolean };

export interface FolderReviewMigration {
  migrated: boolean;
  skipped: Set<string>;
}

export interface FileTreeDeps {
  onSessionChange: () => void;
  onTabRemoved?: (tab: DocTab) => void;
  pauseFileChanges: (affected: DocTab[]) => Promise<((folder?: FolderReviewMigration) => void) | null>;
  clearTabDraft: (tab: DocTab) => void;
  getTabs: () => DocTab[];
  getActiveTab: () => DocTab | null;
  getActiveTabId: () => string;
  /** 清空当前激活 id 后按普通流程激活，用于删除后的兜底切换 */
  activateTabFresh: (id: string) => void;
  createTab: () => DocTab;
  renderTabBar: () => void;
  refreshExternalBanner: () => void;
  openFileByPath: (path: string) => Promise<unknown>;
  toggleSidebar: (force?: boolean, persist?: boolean) => void;
  switchSidebarPane: (pane: SidebarPane, opts?: FileTreeSidebarOptions) => void;
  showToast: (msg: string) => void;
  showConfirmDialog: (opts: ConfirmDialogOptions) => Promise<'primary' | 'secondary' | 'cancel'>;
  retainWatch: (path: string | null) => void;
  releaseWatch: (path: string | null) => Promise<void>;
  /** 文件或目录改名成功、标签路径已更新后立即调用：作废受影响标签的图片上传任务与记录并递增加载代数 */
  onTabsRenamed?: (affected: DocTab[]) => void;
  /** 未打开的文件改名时直接迁移审阅记录，失败时保留迁移提示。 */
  onUnopenedFileRenamed?: (from: string, to: string) => boolean;
  /** 搜索命中后交给页内查找定位 */
  revealSearchHit: (term: string, line: number) => void;
  /** 用户亲手打开/关闭工作区文件夹时通知主控，用于避免后台旧会话恢复覆盖用户选择 */
  onUserWorkspaceChange?: () => void;
  /** 主控提供的全局阻塞状态：保存途中、组字、弹窗、原生选择器、关闭中等，期间只记待办不改可见树 */
  isInteractionBlocked?: () => boolean;
  /** 树内交互或前台刷新结束时的统一唤醒入口，主控借此补跑挂起动作 */
  onInteractionEnd?: () => void;
}

let deps: FileTreeDeps | null = null;

function d(): FileTreeDeps {
  if (!deps) throw new Error('文件树尚未初始化');
  return deps;
}

export function initFileTree(next: FileTreeDeps): void {
  deps = next;
}

const WATCH_MAX_DIRS = 32;
const WATCH_MAX_DEPTH = 2;
const WATCH_SYNC_DELAY_MS = 120;
const SILENT_READ_CONCURRENCY = 4;

let workspaceDir: string | null = null;
let workspaceVersion = 0;
let treeRequest = 0;
let searchRequest = 0;
/** 新建输入框请求编号：同一工作区里重复点击新建时，旧请求自动作废，避免两个输入框互相打架 */
let inlineCreateRequest = 0;
const expandedDirs = new Set<string>();
const dirCache = new Map<string, ListDirResp>();
/** 最近一次真正展示给用户的目录清单：invalidateAssetParent 清缓存时保留，用来判断静默结果是否真的需要重画 */
const lastShown = new Map<string, ListDirResp>();
let workspaceFilesFlat: DirEntryItem[] = [];

let selectedTreePath: string | null = null;
let selectedTreeKind: 'file' | 'dir' | null = null;
let treeMenuTargetDir = '';
let treeMenuItemPath: string | null = null;
let treeMenuItemKind: 'file' | 'dir' | null = null;

/** 展开/折叠、重命名、删除、切换工作区等会改变可见结构的递增编号 */
let expandSeq = 0;
/** 交互代号：打开菜单、进入内联编辑、开始删除等操作时递增 */
let treeInteractionGen = 0;
/** 新建准备与提交中占用交互，按 inlineCreateRequest 归属释放，旧流程的收尾不会清掉新输入框的保护 */
let createBusyToken: number | null = null;
let renameTokenSeq = 0;
let renameCommitToken: number | null = null;
let fileOpSeq = 0;
let fileOpToken: number | null = null;

/** 前台整树刷新计数：静默任务等它结束后再提交，避免两边互相覆盖 */
let foregroundRefreshCount = 0;
const foregroundWaiters: (() => void)[] = [];

interface SilentJob {
  full: boolean;
  dirs: Set<string>;
  /** 子目录失败后的父级补查批次，不再触发下一轮补查 */
  followupDone?: boolean;
}
let silentRunning = false;
let silentNext: SilentJob | null = null;
let silentDeferred: SilentJob | null = null;
let recoveryCheckScheduled = false;

interface WatchTarget {
  root: string | null;
  dirs: string[];
  key: string;
  version: number;
  force: boolean;
}
let watchTimer = 0;
let watchDesired: WatchTarget | null = null;
let watchRunning = false;
let watchSyncedKey: string | null = null;
let watchSyncedVersion = -1;
let watchFailed = new Set<string>();
let watchDestroyed = false;

export function invalidateAssetParent(docPath: string): void {
  const parent = dirname(docPath);
  for (const path of dirCache.keys()) if (isSamePath(path, parent)) dirCache.delete(path);
}

export function getWorkspaceDir(): string | null {
  return workspaceDir;
}

export function hasWorkspaceDir(): boolean {
  return Boolean(workspaceDir);
}

export function getWorkspaceFilesFlat(): DirEntryItem[] {
  return workspaceFilesFlat;
}

export function getSelectedTree(): { path: string | null; kind: 'file' | 'dir' | null } {
  return { path: selectedTreePath, kind: selectedTreeKind };
}

function validateFileName(raw: string): string | null {
  const name = raw.trim();
  if (!name) return '名称不能为空';
  if (name === '.' || name === '..') return '名称不合法';
  if (/[\/\\:*?"<>|\u0000-\u001f]/.test(name)) return '名称不能包含 / \\ : * ? " < > | 等字符';
  return null;
}

function getNewItemTargetDir(): string | null {
  if (!workspaceDir) return null;
  if (selectedTreePath && selectedTreeKind === 'dir') return selectedTreePath;
  if (selectedTreePath && selectedTreeKind === 'file') return dirname(selectedTreePath);
  return workspaceDir;
}

function setTreeSelection(path: string | null, kind: 'file' | 'dir' | null): void {
  selectedTreePath = path;
  selectedTreeKind = kind;
  $('file-tree').querySelectorAll<HTMLElement>('li[data-path]').forEach((li) => {
    li.setAttribute('aria-selected', String(Boolean(path && isSamePath(li.dataset.path, path))));
  });
}

function findTreeLiByPath(targetPath: string): HTMLElement | null {
  const items = $('file-tree').querySelectorAll<HTMLElement>('li[data-path]');
  for (const li of items) {
    if (isSamePath(li.dataset.path, targetPath)) return li;
  }
  return null;
}

function findTreeLi(targetPath: string, kind: 'file' | 'dir'): HTMLElement | null {
  const items = $('file-tree').querySelectorAll<HTMLElement>('li[data-path]');
  for (const li of items) {
    if (li.dataset.kind === kind && isSamePath(li.dataset.path, targetPath)) return li;
  }
  return null;
}

// ---------- 静默目录刷新与输入保护 ----------

/** 只看树自身的交互占用：新建准备/提交、内联输入框、右键菜单、重命名提交、删除操作中 */
export function isTreeLocalBusy(): boolean {
  if (createBusyToken !== null || renameCommitToken !== null || fileOpToken !== null) return true;
  const tree = document.getElementById('file-tree');
  if (tree && tree.querySelector('.tree-inline-row, .tree-inline-input')) return true;
  const menu = document.getElementById('tree-context-menu');
  return Boolean(menu && !menu.classList.contains('hidden'));
}

/**
 * 当前是否有树内交互或全局阻塞：树自身的交互占用，
 * 以及主控注入的保存途中、组字、弹窗、原生选择器、关闭中等状态。
 */
export function isTreeInteractionBusy(): boolean {
  if (isTreeLocalBusy()) return true;
  try {
    if (deps?.isInteractionBlocked?.()) return true;
  } catch {
    // 主控尚未初始化时按不阻塞处理
  }
  return false;
}

/**
 * 只消费被挡下的待办静默刷新，不反向回调 onInteractionEnd，避免主控恢复入口与树互相递归。
 * 供主控全局恢复入口（弹窗关闭、组字结束、菜单结束、保存结束等）统一调用。
 */
export function flushDeferredTreeRefresh(): void {
  if (!silentDeferred || recoveryCheckScheduled) return;
  if (!workspaceDir) {
    silentDeferred = null;
    return;
  }
  // 仍被挡：保留待办，等下一次明确的结束事件
  if (isTreeInteractionBusy()) return;
  recoveryCheckScheduled = true;
  queueMicrotask(() => {
    recoveryCheckScheduled = false;
    if (!silentDeferred) return;
    if (!workspaceDir) {
      silentDeferred = null;
      return;
    }
    if (isTreeInteractionBusy()) return;
    const job = silentDeferred;
    silentDeferred = null;
    enqueueSilent(job);
  });
}

/** 统一结束恢复函数：树内交互、前台刷新等结束时通知主控，并检查是否补跑被挡下的静默刷新 */
export function notifyTreeInteractionEnd(): void {
  try {
    deps?.onInteractionEnd?.();
  } catch {
    // 唤醒失败不影响当前操作
  }
  flushDeferredTreeRefresh();
}

function mergeSilentJob(target: SilentJob | null, full: boolean, dirs?: Iterable<string>, followupDone = false): SilentJob {
  if (!target) return { full, dirs: new Set(full ? [] : dirs ?? []), followupDone };
  if (full) {
    target.full = true;
    target.dirs.clear();
    target.followupDone = false;
  } else if (!target.full && dirs) {
    for (const dir of dirs) target.dirs.add(dir);
    // 并入普通任务后仍允许父级补查一次
    if (!followupDone) target.followupDone = false;
  }
  return target;
}

function enqueueSilent(job: SilentJob): void {
  silentNext = mergeSilentJob(silentNext, job.full, job.full ? undefined : job.dirs, job.followupDone === true);
  if (!silentRunning) void drainSilentQueue();
}

function dropSilentDirsIn(dir: string): void {
  const prune = (job: SilentJob | null): SilentJob | null => {
    if (!job || job.full) return job;
    for (const item of [...job.dirs]) if (isPathInside(item, dir)) job.dirs.delete(item);
    return job.dirs.size ? job : null;
  };
  silentNext = prune(silentNext);
  silentDeferred = prune(silentDeferred);
}

/**
 * 请求静默更新文件树。不传参数表示根和所有沿已展开分支可达的目录（不限深度与监听名额）；
 * 传入目录列表时只重读仍属于当前工作区且目前可达的目录。结果无差异时不动 DOM、不抢焦点。
 */
export function requestSilentTreeRefresh(dirs?: string[]): void {
  if (watchDestroyed || !workspaceDir) return;
  if (dirs && dirs.length === 0) return;
  const full = dirs === undefined;
  if (isTreeInteractionBusy()) {
    silentDeferred = mergeSilentJob(silentDeferred, full, dirs);
    return;
  }
  enqueueSilent(mergeSilentJob(null, full, dirs));
}

async function drainSilentQueue(): Promise<void> {
  if (silentRunning) return;
  silentRunning = true;
  try {
    while (silentNext) {
      const job = silentNext;
      silentNext = null;
      if (!workspaceDir) continue;
      if (isTreeInteractionBusy()) {
        silentDeferred = mergeSilentJob(silentDeferred, job.full, job.full ? undefined : job.dirs);
        continue;
      }
      const outcome = await runSilentBatch(job);
      if (outcome === 'deferred') {
        silentDeferred = mergeSilentJob(silentDeferred, job.full, job.full ? undefined : job.dirs);
      } else if (outcome === 'requeue') {
        if (!workspaceDir) continue;
        if (isTreeInteractionBusy()) {
          silentDeferred = mergeSilentJob(silentDeferred, job.full, job.full ? undefined : job.dirs);
        } else if (foregroundRefreshCount > 0) {
          await waitForegroundIdle();
          silentNext = mergeSilentJob(silentNext, job.full, job.full ? undefined : job.dirs);
        } else {
          silentNext = mergeSilentJob(silentNext, job.full, job.full ? undefined : job.dirs);
        }
      }
    }
  } finally {
    silentRunning = false;
    if (silentNext && !isTreeInteractionBusy()) void drainSilentQueue();
  }
}

function waitForegroundIdle(): Promise<void> {
  if (foregroundRefreshCount <= 0) return Promise.resolve();
  return new Promise<void>(resolve => foregroundWaiters.push(resolve));
}

interface ReachableDir {
  path: string;
  depth: number;
  parent: string | null;
}

function collectReachableDirs(root: string): ReachableDir[] {
  const out: ReachableDir[] = [];
  const seen = new Set<string>();
  const visit = (dir: string, depth: number, parent: string | null) => {
    const key = normPath(dir);
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ path: dir, depth, parent });
    const entries = lastShown.get(dir) ?? dirCache.get(dir);
    if (!entries) return;
    for (const item of entries.dirs) {
      if (expandedDirs.has(item.path)) visit(item.path, depth + 1, dir);
    }
  };
  visit(root, 0, null);
  return out;
}

const utf8Encoder = new TextEncoder();
function compareUtf8(a: string, b: string): number {
  const ab = utf8Encoder.encode(a);
  const bb = utf8Encoder.encode(b);
  const len = Math.min(ab.length, bb.length);
  for (let i = 0; i < len; i++) if (ab[i] !== bb[i]) return ab[i] - bb[i];
  return ab.length - bb.length;
}

async function mapLimit<T>(items: T[], limit: number, worker: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (;;) {
      const index = next++;
      if (index >= items.length) return;
      await worker(items[index]);
    }
  });
  await Promise.all(runners);
}

function sameEntryList(a: DirEntryItem[] | undefined, b: DirEntryItem[] | undefined): boolean {
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i].name !== b[i].name || a[i].path !== b[i].path) return false;
  }
  return true;
}

function sameListing(a: ListDirResp, b: ListDirResp): boolean {
  return sameEntryList(a.dirs, b.dirs) && sameEntryList(a.files, b.files);
}

function listingHasDir(listing: ListDirResp, dirPath: string): boolean {
  return listing.dirs.some(item => isSamePath(item.path, dirPath));
}

function removeSubtree(dir: string): void {
  for (const path of [...dirCache.keys()]) if (isPathInside(path, dir)) dirCache.delete(path);
  for (const path of [...lastShown.keys()]) if (isPathInside(path, dir)) lastShown.delete(path);
  for (const path of [...expandedDirs]) if (isPathInside(path, dir)) expandedDirs.delete(path);
  dropSilentDirsIn(dir);
}

function invalidateBranch(dir: string): void {
  for (const path of [...dirCache.keys()]) if (isPathInside(path, dir)) dirCache.delete(path);
  for (const path of [...lastShown.keys()]) if (isPathInside(path, dir)) lastShown.delete(path);
  dropSilentDirsIn(dir);
}

type SilentOutcome = 'done' | 'deferred' | 'requeue';

async function runSilentBatch(job: SilentJob): Promise<SilentOutcome> {
  const root = workspaceDir;
  if (!root) return 'done';
  const version = workspaceVersion;
  const stale = () => version !== workspaceVersion || root !== workspaceDir;
  // 前台刷新已在运行就等它结束
  if (foregroundRefreshCount > 0) {
    await waitForegroundIdle();
    if (stale()) return 'done';
    if (isTreeInteractionBusy()) return 'deferred';
  }
  const req = treeRequest;
  const expand0 = expandSeq;
  const reachable = collectReachableDirs(root);
  let targets: ReachableDir[];
  if (job.full) {
    targets = reachable;
  } else {
    const byKey = new Map(reachable.map(node => [normPath(node.path), node]));
    const seen = new Set<string>();
    targets = [];
    for (const dir of job.dirs) {
      const key = normPath(dir);
      const hit = byKey.get(key);
      if (hit && !seen.has(key)) {
        seen.add(key);
        targets.push(hit);
      }
    }
  }
  if (!targets.length) return 'done';

  // 按深度分层、同层按原始路径 UTF-8 字节序，父先子后读取，每批最多同时 4 个 listDir
  const levels = new Map<number, ReachableDir[]>();
  for (const target of targets) {
    const list = levels.get(target.depth) ?? [];
    list.push(target);
    levels.set(target.depth, list);
  }
  const depths = [...levels.keys()].sort((a, b) => a - b);
  const results = new Map<string, ListDirResp>();
  const failed = new Set<string>();
  const provenDeleted = new Set<string>();
  for (const depth of depths) {
    const layer = levels.get(depth)!.slice().sort((a, b) => compareUtf8(a.path, b.path));
    await mapLimit(layer, SILENT_READ_CONCURRENCY, async (node) => {
      if (stale()) return;
      if (node.parent) {
        const parentRes = results.get(node.parent);
        if (parentRes && !failed.has(node.parent) && !listingHasDir(parentRes, node.path)) {
          provenDeleted.add(node.path);
          return;
        }
      }
      try {
        const res = await bridge.listDir(node.path);
        if (stale()) return;
        if (res && Array.isArray(res.dirs) && Array.isArray(res.files)) results.set(node.path, res);
        else failed.add(node.path);
      } catch {
        if (!stale()) failed.add(node.path);
      }
    });
    if (stale()) return 'done';
    if (isTreeInteractionBusy()) return 'deferred';
  }
  if (stale()) return 'done';

  // 成功父列表证明已不存在的子目录：连同后代一起清理，并丢弃同批落在其中的旧子结果
  const removedSubtrees = new Set<string>();
  for (const [dir, res] of results) {
    const prev = lastShown.get(dir) ?? dirCache.get(dir);
    if (!prev) continue;
    for (const oldChild of prev.dirs) {
      if (!listingHasDir(res, oldChild.path)) removedSubtrees.add(oldChild.path);
    }
  }
  for (const deleted of removedSubtrees) {
    for (const key of [...results.keys()]) if (isPathInside(key, deleted)) results.delete(key);
    for (const key of [...failed]) if (isPathInside(key, deleted)) failed.delete(key);
    for (const key of [...provenDeleted]) if (isPathInside(key, deleted)) provenDeleted.delete(key);
  }
  const allDeleted = new Set<string>([...removedSubtrees, ...provenDeleted]);

  let changed = false;
  for (const [dir, res] of results) {
    const prev = lastShown.get(dir);
    if (!prev || !sameListing(prev, res)) {
      changed = true;
      break;
    }
  }
  if (!changed) {
    for (const deleted of allDeleted) {
      if (lastShown.has(deleted) || dirCache.has(deleted)
        || [...expandedDirs].some(p => isPathInside(p, deleted))) {
        changed = true;
        break;
      }
    }
  }

  if (!changed) {
    // 结果无差异：只把读到的数据补回可能被失效的缓存，不调用任何 DOM 或焦点操作
    for (const [dir, res] of results) if (!dirCache.has(dir)) dirCache.set(dir, res);
    // 读失败的目录继续沿用上次成功展示的快照，保证缓存渲染和后续监听仍能看到有效目录
    for (const dir of failed) {
      if (dirCache.has(dir)) continue;
      const prev = lastShown.get(dir);
      if (prev) dirCache.set(dir, prev);
    }
    // 子目录读失败且父级本批未读成功：只补查父级一次（补查批次不再触发下一轮）
    if (!job.followupDone) {
      const retryParents = new Set<string>();
      for (const dir of failed) {
        const parent = dirname(dir);
        if (!parent || parent === dir || isSamePath(parent, dir) || !isPathInside(parent, root)) continue;
        if (results.has(parent) || failed.has(parent) || targets.some(t => isSamePath(t.path, parent))) continue;
        retryParents.add(parent);
      }
      if (retryParents.size) enqueueSilent({ full: false, dirs: retryParents, followupDone: true });
    }
    return 'done';
  }

  // 提交前最后检查交互和版本
  if (stale()) return 'done';
  if (isTreeInteractionBusy()) return 'deferred';
  if (expandSeq !== expand0 || treeRequest !== req) return 'requeue';

  // 在这一刻记录需要恢复的界面状态
  const fileTreeEl = $('file-tree');
  const pane = document.getElementById('pane-files') as HTMLElement | null;
  const prevScrollTop = pane ? pane.scrollTop : 0;
  const activeEl = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const focusedRow = activeEl && fileTreeEl.contains(activeEl) && activeEl.matches('li[data-path]')
    ? { path: activeEl.dataset.path || '', kind: activeEl.dataset.kind as 'file' | 'dir' }
    : null;
  const prevSelectedPath = selectedTreePath;
  const prevSelectedKind = selectedTreeKind;

  // 一次同步更新缓存、展开项、扁平文件列表和 DOM
  for (const deleted of allDeleted) removeSubtree(deleted);
  for (const [dir, res] of results) {
    const prev = lastShown.get(dir);
    if (!prev || !sameListing(prev, res) || !dirCache.has(dir)) {
      dirCache.set(dir, res);
      lastShown.set(dir, res);
    }
  }
  for (const dir of failed) {
    if (!dirCache.has(dir)) {
      const prev = lastShown.get(dir);
      if (prev) dirCache.set(dir, prev);
    }
  }
  const tree: TreeRefresh = { current: () => true, fragment: document.createDocumentFragment(), files: [] };
  buildCachedTree(tree, root, 0);
  if (!tree.fragment.children.length) {
    tree.fragment.append(emptyTip('这里还没有 Markdown 文件', '可以新建一篇笔记'));
  }
  workspaceFilesFlat = tree.files;
  fileTreeEl.replaceChildren(tree.fragment);

  // 选中态：同一路径换了类型不能继承原操作目标，目标消失则取消选择
  let keepPath = prevSelectedPath;
  let keepKind = prevSelectedKind;
  if (keepPath && (!keepKind || !findTreeLi(keepPath, keepKind))) {
    keepPath = null;
    keepKind = null;
  }
  selectedTreePath = keepPath;
  selectedTreeKind = keepKind;
  highlightCurrentInTree();
  setTreeSelection(selectedTreePath, selectedTreeKind);

  // 只有原焦点确在树行上才恢复焦点，编辑器、搜索框、大纲持有焦点时完全不调用 focus
  if (focusedRow) {
    let target = findTreeLi(focusedRow.path, focusedRow.kind);
    if (!target) {
      let cursor = dirname(focusedRow.path);
      while (cursor && isPathInside(cursor, root)) {
        target = findTreeLi(cursor, 'dir');
        if (target) break;
        if (isSamePath(cursor, root)) break;
        const up = dirname(cursor);
        if (up === cursor) break;
        cursor = up;
      }
    }
    if (target) {
      target.focus({ preventScroll: true });
    } else if (pane) {
      if (!pane.hasAttribute('tabindex')) pane.tabIndex = -1;
      pane.focus({ preventScroll: true });
    }
  }
  if (pane) pane.scrollTop = prevScrollTop;
  scheduleWatchedDirsSync();
  return 'done';
}

// ---------- 目录监听同步 ----------

function collectWatchDirs(root: string): string[] {
  const byDepth = new Map<number, Set<string>>();
  const seen = new Set<string>([normPath(root)]);
  const add = (path: string, depth: number) => {
    let set = byDepth.get(depth);
    if (!set) {
      set = new Set();
      byDepth.set(depth, set);
    }
    set.add(path);
  };
  add(root, 0);
  const visit = (dir: string, depth: number) => {
    if (depth >= WATCH_MAX_DEPTH) return;
    const entries = dirCache.get(dir) ?? lastShown.get(dir);
    if (!entries) return;
    for (const item of entries.dirs) {
      if (!expandedDirs.has(item.path)) continue;
      const key = normPath(item.path);
      if (seen.has(key)) continue;
      seen.add(key);
      add(item.path, depth + 1);
      visit(item.path, depth + 1);
    }
  };
  visit(root, 0);
  const out: string[] = [];
  for (let depth = 0; depth <= WATCH_MAX_DEPTH; depth++) {
    const set = byDepth.get(depth);
    if (!set) continue;
    for (const path of [...set].sort(compareUtf8)) {
      if (out.length >= WATCH_MAX_DIRS) return out;
      out.push(path);
    }
  }
  return out;
}

function computeWatchTarget(force: boolean): WatchTarget {
  const root = workspaceDir;
  const dirs = root ? collectWatchDirs(root) : [];
  return {
    root,
    dirs,
    key: `${root === null ? '\u0000' : normPath(root)}\u0001${dirs.join('\u0002')}`,
    version: workspaceVersion,
    force,
  };
}

function scheduleWatchedDirsSync(opts: { immediate?: boolean; force?: boolean } = {}): void {
  if (watchDestroyed) return;
  window.clearTimeout(watchTimer);
  watchTimer = 0;
  const flush = () => {
    watchTimer = 0;
    if (watchDestroyed) return;
    watchDesired = computeWatchTarget(opts.force === true);
    void pumpWatchSync();
  };
  if (opts.immediate) flush();
  else watchTimer = window.setTimeout(flush, WATCH_SYNC_DELAY_MS);
}

async function pumpWatchSync(): Promise<void> {
  if (watchRunning) return;
  watchRunning = true;
  try {
    while (watchDesired) {
      const target = watchDesired;
      watchDesired = null;
      if (watchDestroyed) break;
      // 同目标已成功且没有失败项时不重发
      if (!target.force && target.version === watchSyncedVersion && watchSyncedKey === target.key && watchFailed.size === 0) continue;
      let resp: { watched: string[]; failed: string[] };
      try {
        resp = await bridge.syncWatchedDirs(target.root, target.dirs);
      } catch {
        // 整次同步失败：旧响应不能更新新工作区状态，失败项等下次聚焦重试
        if (target.version === workspaceVersion && target.root === workspaceDir) {
          watchSyncedKey = null;
          watchFailed = new Set(target.dirs.length ? target.dirs : ['']);
        }
        continue;
      }
      if (target.version === workspaceVersion && target.root === workspaceDir) {
        watchSyncedKey = target.key;
        watchSyncedVersion = target.version;
        watchFailed = new Set(Array.isArray(resp?.failed) ? resp.failed : []);
      }
    }
  } finally {
    watchRunning = false;
    if (watchDesired && !watchDestroyed) void pumpWatchSync();
  }
}

/** 窗口回到前台时调用：只重试上次失败的目录监听，同目标成功不重发 */
export function retryWatchedDirsSync(): void {
  if (watchDestroyed) return;
  if (watchFailed.size > 0 || watchSyncedKey === null) scheduleWatchedDirsSync({ immediate: true, force: true });
}

/** 页面销毁时清理一次性定时器并停止后续同步 */
export function disposeFileTree(): void {
  watchDestroyed = true;
  window.clearTimeout(watchTimer);
  watchTimer = 0;
  watchDesired = null;
  silentNext = null;
  silentDeferred = null;
}

// ---------- 工作区切换与整树刷新 ----------

export async function restoreWorkspaceDir(dir: string) {
  dir = normalizeLegacyDriveRoot(dir);
  // 只给读取操作计时，迟到的结果不能再改动界面。
  const request = workspaceDir ? null : ++treeRequest;
  const result = await readWithTimeout(() => bridge.listDir(dir));
  if (result.status === 'ok' && request === treeRequest && !workspaceDir) {
    selectWorkspace(dir);
    dirCache.set(dir, result.value);
    lastShown.set(dir, result.value);
    await refreshFileTree();
  }
  return result;
}

function syncWorkspaceHead(): void {
  const dir = workspaceDir;
  $('workspace-dir').textContent = dir ? basename(dir) || dir : '未打开文件夹';
  $('workspace-dir').title = dir || '';
  $('btn-close-folder').classList.toggle('hidden', !dir);
}

function resetWorkspaceRuntime(): void {
  expandSeq++;
  treeInteractionGen++;
  silentNext = null;
  silentDeferred = null;
  createBusyToken = null;
  renameCommitToken = null;
  fileOpToken = null;
}

function selectWorkspace(dir: string) {
  // 先递增版本并清掉旧工作区的挂起任务，再关菜单，避免关菜单顺手补刷旧树
  workspaceVersion++;
  treeRequest++;
  resetWorkspaceRuntime();
  closeTreeContextMenu();
  workspaceDir = dir;
  $<HTMLInputElement>('ws-search-input').value = '';
  resetWorkspaceSearch();
  $('file-tree').replaceChildren();
  workspaceFilesFlat = [];
  selectedTreePath = null;
  selectedTreeKind = null;
  expandedDirs.clear();
  dirCache.clear();
  lastShown.clear();
  syncWorkspaceHead();
  scheduleWatchedDirsSync();
}

export async function setWorkspaceDir(dir: string): Promise<void> {
  selectWorkspace(normalizeLegacyDriveRoot(dir));
  d().onSessionChange();
  await refreshFileTree();
}

/** 无工作区时生成清爽空态；激活中的文档有真实本地路径且处于桌面端时，附带一键打开所在文件夹入口 */
function buildNoWorkspaceItem(): HTMLLIElement {
  const item = emptyTip('当前未打开文件夹', '打开笔记目录后可浏览文件树与全文搜索');
  const tab = d().getActiveTab();
  if (tab?.path && (bridge.isTauri() || bridge.isDesktop())) {
    const action = document.createElement('button');
    action.type = 'button';
    action.id = 'btn-open-current-folder';
    action.className = 'tree-empty-action';
    action.textContent = '打开当前文件所在文件夹';
    action.addEventListener('click', () => { void openCurrentFileFolder(); });
    item.append(action);
  }
  return item;
}

/** 只刷新无目录空态，不递增目录请求序号，避免误伤正在进行的后台旧工作区恢复 */
export function syncWorkspaceEmptyState(): void {
  if (workspaceDir) return;
  workspaceFilesFlat = [];
  const fragment = document.createDocumentFragment();
  fragment.append(buildNoWorkspaceItem());
  $('file-tree').replaceChildren(fragment);
}

async function openCurrentFileFolder(): Promise<void> {
  if (workspaceDir) return;
  const dir = d().getActiveTab()?.path;
  if (!dir) return;
  const target = dirname(dir);
  d().onUserWorkspaceChange?.();
  d().switchSidebarPane('files', { persist: false, autoFocus: false, byUser: true });
  await setWorkspaceDir(target);
}

/** 用户主动关闭当前文件夹：清空目录状态与搜索结果，保留所有已打开文档和未保存修改 */
export function closeWorkspaceDir(): void {
  d().onUserWorkspaceChange?.();
  // 让尚未返回的 listDir / 搜索 / 删除确认自动作废，防止迟到结果把旧目录写回来
  workspaceVersion++;
  treeRequest++;
  searchRequest++;
  resetWorkspaceRuntime();
  closeTreeContextMenu();
  workspaceDir = null;
  dirCache.clear();
  lastShown.clear();
  workspaceFilesFlat = [];
  expandedDirs.clear();
  selectedTreePath = null;
  selectedTreeKind = null;
  $<HTMLInputElement>('ws-search-input').value = '';
  resetWorkspaceSearch();
  syncWorkspaceHead();
  syncWorkspaceEmptyState();
  d().onSessionChange();
  // 关闭立即排入空集合，即使上一次注册仍在等待也最终会发送
  scheduleWatchedDirsSync({ immediate: true });
}

interface TreeRefresh {
  current: () => boolean;
  fragment: DocumentFragment;
  files: DirEntryItem[];
}

function emptyTip(title: string, hint: string): HTMLLIElement {
  const item = document.createElement('li');
  item.className = 'empty-tip';
  const detail = document.createElement('small');
  detail.textContent = hint;
  item.append(title, detail);
  return item;
}

export async function refreshFileTree(targetPath?: string): Promise<void> {
  if (targetPath) invalidateAssetParent(targetPath);
  const request = ++treeRequest;
  const root = workspaceDir;
  const version = workspaceVersion;
  foregroundRefreshCount++;
  try {
    const tree: TreeRefresh = {
      current: () => request === treeRequest && root === workspaceDir && version === workspaceVersion,
      fragment: document.createDocumentFragment(),
      files: [],
    };
    if (!root) {
      tree.fragment.append(buildNoWorkspaceItem());
    } else {
      await appendTreeNodes(tree, root, 0);
      if (!tree.current()) return;
      if (!tree.fragment.children.length) {
        tree.fragment.append(emptyTip('这里还没有 Markdown 文件', '可以新建一篇笔记'));
      }
    }
    workspaceFilesFlat = tree.files;
    $('file-tree').replaceChildren(tree.fragment);
    if (!root) return;
    highlightCurrentInTree();
    if (selectedTreePath) setTreeSelection(selectedTreePath, selectedTreeKind);
  } finally {
    foregroundRefreshCount--;
    if (foregroundRefreshCount === 0) foregroundWaiters.splice(0).forEach(resolve => resolve());
    notifyTreeInteractionEnd();
  }
}

async function appendTreeNodes(tree: TreeRefresh, dir: string, depth: number): Promise<void> {
  let entries = dirCache.get(dir);
  if (!entries) {
    entries = await bridge.listDir(dir).catch(() => null);
    if (!tree.current()) return;
    if (entries) {
      dirCache.set(dir, entries);
      lastShown.set(dir, entries);
    }
  } else {
    lastShown.set(dir, entries);
  }
  if (!entries) {
    const tip = emptyTip('暂时打不开这个文件夹', '请检查连接，或重新选择文件夹');
    tip.style.paddingLeft = `${6 + depth * 14}px`;
    tree.fragment.append(tip);
    return;
  }
  for (const item of entries.dirs) {
    const expanded = expandedDirs.has(item.path);
    tree.fragment.appendChild(createDirRow(item, dir, depth, expanded));
    if (expanded) {
      await appendTreeNodes(tree, item.path, depth + 1);
      if (!tree.current()) return;
    }
  }
  for (const f of entries.files) {
    tree.files.push(f);
    tree.fragment.appendChild(createFileRow(f, dir, depth));
  }
}

/** 用当前缓存同步渲染整棵树（静默提交专用，不再等待任何新的 I/O） */
function buildCachedTree(tree: TreeRefresh, dir: string, depth: number): void {
  // 某目录本轮暂未命中新缓存时，回退到它上次成功展示的快照，绝不把仍有效的目录树清成「打不开」
  const entries = dirCache.get(dir) ?? lastShown.get(dir);
  if (!entries) {
    const tip = emptyTip('暂时打不开这个文件夹', '请检查连接，或重新选择文件夹');
    tip.style.paddingLeft = `${6 + depth * 14}px`;
    tree.fragment.append(tip);
    return;
  }
  for (const item of entries.dirs) {
    const expanded = expandedDirs.has(item.path);
    tree.fragment.appendChild(createDirRow(item, dir, depth, expanded));
    if (expanded) buildCachedTree(tree, item.path, depth + 1);
  }
  for (const f of entries.files) {
    tree.files.push(f);
    tree.fragment.appendChild(createFileRow(f, dir, depth));
  }
}

function createDirRow(item: DirEntryItem, dir: string, depth: number, expanded: boolean): HTMLLIElement {
  const li = document.createElement('li');
  li.tabIndex = -1;
  li.dataset.path = item.path;
  li.dataset.kind = 'dir';
  li.dataset.dir = dir;
  li.dataset.depth = String(depth);
  li.style.paddingLeft = `${6 + depth * 14}px`;
  li.title = item.path;
  const tw = document.createElement('span');
  tw.className = 'tw';
  tw.innerHTML = iconSvg(expanded ? 'chevronDown' : 'chevronRight', 13);
  const ico = document.createElement('span');
  ico.className = 'tree-ico';
  ico.innerHTML = iconSvg(expanded ? 'folderOpen' : 'folder', 14);
  const name = document.createElement('span');
  name.className = 'tree-name';
  name.textContent = item.name;
  li.append(tw, ico, name);

  li.addEventListener('click', (e) => {
    if ((e.target as HTMLElement | null)?.closest('.tree-inline-input')) return;
    setTreeSelection(item.path, 'dir');
    if (expandedDirs.has(item.path)) {
      expandedDirs.delete(item.path);
    } else {
      expandedDirs.add(item.path);
    }
    // 折叠或重新展开都让该分支缓存过期，重新展开时重读新出现的可见分支
    invalidateBranch(item.path);
    expandSeq++;
    scheduleWatchedDirsSync();
    void refreshFileTree();
  });
  li.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    e.stopPropagation();
    setTreeSelection(item.path, 'dir');
    openTreeContextMenu(e.clientX, e.clientY, item.path, item.path, 'dir');
  });
  return li;
}

function createFileRow(f: DirEntryItem, dir: string, depth: number): HTMLLIElement {
  const li = document.createElement('li');
  li.tabIndex = -1;
  li.dataset.path = f.path;
  li.dataset.kind = 'file';
  li.dataset.dir = dir;
  li.dataset.depth = String(depth);
  li.style.paddingLeft = `${26 + depth * 14}px`;
  li.title = f.path;
  const ico = document.createElement('span');
  ico.className = 'tree-ico';
  ico.innerHTML = iconSvg('file', 14);
  const name = document.createElement('span');
  name.className = 'tree-name';
  name.textContent = f.name;
  li.append(ico, name);

  li.addEventListener('click', (e) => {
    if ((e.target as HTMLElement | null)?.closest('.tree-inline-input')) return;
    setTreeSelection(f.path, 'file');
    li.focus({ preventScroll: true });
    void d().openFileByPath(f.path);
  });
  li.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    e.stopPropagation();
    setTreeSelection(f.path, 'file');
    openTreeContextMenu(e.clientX, e.clientY, dirname(f.path), f.path, 'file');
  });
  return li;
}

export function highlightCurrentInTree(): void {
  const curPath = d().getActiveTab()?.path;
  $('file-tree').querySelectorAll('li[data-path]').forEach((li) => {
    const el = li as HTMLElement;
    el.classList.toggle('current', Boolean(el.dataset.kind === 'file' && isSamePath(el.dataset.path, curPath)));
  });
}

export function closeTreeContextMenu(): void {
  const menu = document.getElementById('tree-context-menu');
  const wasOpen = Boolean(menu && !menu.classList.contains('hidden'));
  treeMenuTargetDir = '';
  treeMenuItemPath = null;
  treeMenuItemKind = null;
  menu?.classList.add('hidden');
  if (wasOpen) {
    treeInteractionGen++;
    notifyTreeInteractionEnd();
  }
}

export function openTreeContextMenu(
  x: number,
  y: number,
  targetDir: string,
  itemPath: string | null,
  itemKind: 'file' | 'dir' | null
): void {
  treeMenuTargetDir = targetDir;
  treeMenuItemPath = itemPath;
  treeMenuItemKind = itemKind;
  treeInteractionGen++;

  const menu = $('tree-context-menu');
  const hasItem = Boolean(itemPath && itemKind);
  menu.querySelectorAll<HTMLElement>('[data-tree-act="rename"], [data-tree-act="delete"]').forEach((btn) => {
    btn.classList.toggle('hidden', !hasItem);
  });
  const seps = menu.querySelectorAll<HTMLElement>('.ctx-sep');
  if (seps[1]) seps[1].classList.toggle('hidden', !hasItem);

  menu.style.visibility = 'hidden';
  menu.classList.remove('hidden');
  const rect = menu.getBoundingClientRect();
  const left = Math.max(8, Math.min(x, window.innerWidth - rect.width - 8));
  const top = Math.max(8, Math.min(y, window.innerHeight - rect.height - 8));
  menu.style.left = `${left}px`;
  menu.style.top = `${top}px`;
  menu.style.visibility = '';
}

export async function startInlineTreeCreate(kind: 'file' | 'dir', targetDir: string): Promise<void> {
  const root = workspaceDir;
  if (!root) return;
  const version = workspaceVersion;
  const request = ++inlineCreateRequest;
  // 第一次 await 之前就占用交互，防止迟到的静默刷新冲掉正在准备或提交的输入框
  createBusyToken = request;
  treeInteractionGen++;
  // 目录切换/关闭或又发起了一次新建：等待前的上下文已失效，迟到的界面更新与创建一律作废
  const stillCurrent = () => version === workspaceVersion && workspaceDir === root && request === inlineCreateRequest;
  const release = () => {
    if (createBusyToken === request) {
      createBusyToken = null;
      treeInteractionGen++;
    }
    notifyTreeInteractionEnd();
  };
  if ($('sidebar').classList.contains('hidden')) d().toggleSidebar(true, false);
  d().switchSidebarPane('files', { persist: false, autoFocus: false, byUser: true });

  if (!isSamePath(targetDir, root)) {
    expandedDirs.add(targetDir);
    expandSeq++;
    scheduleWatchedDirsSync();
  }
  dirCache.delete(targetDir);
  lastShown.delete(targetDir);
  await refreshFileTree();
  if (!stillCurrent()) {
    release();
    return;
  }

  const ul = $('file-tree');
  ul.querySelector('.empty-tip')?.remove();
  ul.querySelector('.tree-inline-row')?.remove();

  let depth = 0;
  let anchor: HTMLElement | null = null;
  if (!isSamePath(targetDir, root)) {
    anchor = findTreeLiByPath(targetDir);
    if (anchor) depth = Number(anchor.dataset.depth || 0) + 1;
  }

  const row = document.createElement('li');
  row.className = 'tree-inline-row';
  row.dataset.depth = String(depth);
  row.style.paddingLeft = `${(kind === 'dir' ? 6 : 26) + depth * 14}px`;

  if (kind === 'dir') {
    const tw = document.createElement('span');
    tw.className = 'tw';
    tw.innerHTML = iconSvg('chevronRight', 13);
    row.appendChild(tw);
  }
  const ico = document.createElement('span');
  ico.className = 'tree-ico';
  ico.innerHTML = iconSvg(kind === 'dir' ? 'folder' : 'file', 14);
  const input = document.createElement('input');
  input.type = 'text';
  input.className = 'tree-inline-input';
  input.value = kind === 'file' ? '新笔记.md' : '新建文件夹';
  input.placeholder = kind === 'file' ? '输入文件名，回车创建…' : '输入文件夹名，回车创建…';
  row.append(ico, input);

  if (anchor && anchor.parentElement === ul) {
    anchor.insertAdjacentElement('afterend', row);
  } else {
    ul.prepend(row);
  }

  let settled = false;
  const cancel = () => {
    if (settled) return;
    settled = true;
    row.remove();
    release();
    if (!ul.children.length) void refreshFileTree();
  };
  const commit = async () => {
    if (settled) return;
    // 回车提交前再核对一次上下文：目录已切换/关闭或本次新建已作废时，绝不向旧目录创建
    if (!stillCurrent()) {
      settled = true;
      row.remove();
      release();
      return;
    }
    const raw = input.value.trim();
    const err = validateFileName(raw);
    if (err) {
      settled = true;
      row.remove();
      d().showToast(err);
      release();
      if (!ul.children.length) void refreshFileTree();
      return;
    }
    settled = true;
    try {
      if (kind === 'file') {
        const created = await bridge.createFile(targetDir, raw);
        if (!stillCurrent()) { row.remove(); return; }
        dirCache.delete(targetDir);
        lastShown.delete(targetDir);
        setTreeSelection(created, 'file');
        await refreshFileTree();
        if (!stillCurrent()) return;
        if (/\.(md|markdown|mdown|txt)$/i.test(created)) {
          await d().openFileByPath(created);
        }
      } else {
        const created = await bridge.createDir(targetDir, raw);
        if (!stillCurrent()) { row.remove(); return; }
        dirCache.delete(targetDir);
        lastShown.delete(targetDir);
        expandedDirs.add(created);
        expandSeq++;
        scheduleWatchedDirsSync();
        setTreeSelection(created, 'dir');
        await refreshFileTree();
      }
    } catch (createErr) {
      row.remove();
      if (!stillCurrent()) return;
      d().showToast(`新建失败: ${createErr}`);
      await refreshFileTree();
    } finally {
      release();
    }
  };

  input.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.isComposing) return;
    if (e.key === 'Enter') {
      e.preventDefault();
      void commit();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      cancel();
    }
  });
  input.addEventListener('blur', () => {
    if (!settled) cancel();
  });

  input.focus();
  if (kind === 'file') {
    const dot = input.value.lastIndexOf('.');
    if (dot > 0) input.setSelectionRange(0, dot);
    else input.select();
  } else {
    input.select();
  }
}

export function startInlineTreeRename(itemPath: string, kind: 'file' | 'dir'): void {
  const root = workspaceDir;
  const version = workspaceVersion;
  const stillCurrent = () => Boolean(root) && version === workspaceVersion && workspaceDir === root;
  const li = findTreeLiByPath(itemPath);
  if (!li) return;
  const nameSpan = li.querySelector<HTMLElement>('.tree-name');
  if (!nameSpan) return;

  const renameToken = ++renameTokenSeq;
  treeInteractionGen++;
  const releaseRename = () => {
    if (renameCommitToken === renameToken) renameCommitToken = null;
    treeInteractionGen++;
    notifyTreeInteractionEnd();
  };

  const oldName = nameSpan.textContent || basename(itemPath);
  const input = document.createElement('input');
  input.type = 'text';
  input.className = 'tree-inline-input';
  input.value = oldName;
  nameSpan.replaceWith(input);

  let settled = false;
  const restore = () => {
    if (settled) return;
    settled = true;
    input.replaceWith(nameSpan);
    releaseRename();
  };
  const commit = async () => {
    if (settled) return;
    if (!stillCurrent()) {
      settled = true;
      if (input.isConnected) input.replaceWith(nameSpan);
      releaseRename();
      return;
    }
    const nextName = input.value.trim();
    if (!nextName || nextName === oldName) {
      restore();
      return;
    }
    const err = validateFileName(nextName);
    if (err) {
      d().showToast(err);
      restore();
      return;
    }
    settled = true;
    renameCommitToken = renameToken;
    const tabs = d().getTabs();
    const affected = tabs.filter((tab) =>
      tab.path ? (kind === 'file' ? isSamePath(tab.path, itemPath) : isPathInside(tab.path, itemPath)) : false
    );
    const resume = await d().pauseFileChanges(affected);
    if (!resume) {
      if (input.isConnected) input.replaceWith(nameSpan);
      releaseRename();
      return;
    }
    if (!stillCurrent()) {
      resume();
      if (input.isConnected) input.replaceWith(nameSpan);
      releaseRename();
      return;
    }
    // 重命名前先撤销监听，避免系统把旧路径的删除事件误报成外部改动
    await Promise.all(affected.map((tab) => d().releaseWatch(tab.path)));
    if (!stillCurrent()) {
      for (const tab of affected) d().retainWatch(tab.path);
      resume();
      releaseRename();
      return;
    }
    let watchesRestored = false, folder: FolderReviewMigration | undefined;
    try {
      const newPath = await bridge.renameItem(itemPath, nextName);
      let migrated = true;
      if (kind === 'file') {
        for (const tab of tabs) {
          if (isSamePath(tab.path, itemPath)) {
            tab.path = newPath;
            tab.title = basename(newPath);
          }
        }
      } else {
        folder = { migrated: false, skipped: new Set() };
        folder.migrated = createReviewStore().migrateFolder(itemPath, newPath, folder.skipped);
        migrated = folder.migrated && !folder.skipped.size;
        if (!folder.migrated) d().showToast('文件夹已改名，批注未能迁移，原记录仍保留在本机');
        else if (folder.skipped.size) d().showToast(`文件夹已改名，${folder.skipped.size} 份批注记录损坏或过大，已保留在原路径`);
        const nextExpanded = new Set<string>();
        for (const p of expandedDirs) {
          nextExpanded.add(isPathInside(p, itemPath) ? replacePathPrefix(p, itemPath, newPath) : p);
        }
        expandedDirs.clear();
        nextExpanded.forEach((p) => expandedDirs.add(p));
        for (const tab of tabs) {
          if (tab.path && isPathInside(tab.path, itemPath)) {
            tab.path = replacePathPrefix(tab.path, itemPath, newPath);
          }
        }
      }
      for (const tab of affected) d().retainWatch(tab.path);
      watchesRestored = true;
      // 改名成功：立即作废受影响标签的图片上传任务、凭据与会话记录，并递增加载代数（改回原名也不能复活）
      d().onTabsRenamed?.(affected);
      if (kind === 'file' && !affected.length) migrated = d().onUnopenedFileRenamed?.(itemPath, newPath) !== false;
      d().onSessionChange();
      d().renderTabBar();
      if (!stillCurrent()) return;
      dirCache.clear();
      lastShown.clear();
      expandSeq++;
      scheduleWatchedDirsSync();
      setTreeSelection(newPath, kind);
      await refreshFileTree();
      if (migrated !== false) d().showToast(`已重命名为 ${basename(newPath)}`);
    } catch (renameErr) {
      if (!watchesRestored) for (const tab of affected) d().retainWatch(tab.path);
      input.replaceWith(nameSpan);
      if (stillCurrent()) d().showToast(`重命名失败: ${renameErr}`);
    } finally {
      resume(folder);
      releaseRename();
    }
  };

  input.addEventListener('click', (e) => e.stopPropagation());
  input.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.isComposing) return;
    if (e.key === 'Enter') {
      e.preventDefault();
      void commit();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      restore();
    }
  });
  input.addEventListener('blur', () => {
    if (!settled) void commit();
  });

  input.focus();
  if (kind === 'file') {
    const dot = oldName.lastIndexOf('.');
    if (dot > 0) input.setSelectionRange(0, dot);
    else input.select();
  } else {
    input.select();
  }
}

export async function deleteTreeItem(itemPath: string, kind: 'file' | 'dir'): Promise<void> {
  const root = workspaceDir;
  const version = workspaceVersion;
  if (!root || isSamePath(itemPath, root) || !isPathInside(itemPath, root)
      || /(?:^|[\\/])\.{1,2}(?:[\\/]|$)/.test(itemPath)) {
    d().showToast('只能删除当前工作区内的文件或子文件夹');
    return;
  }
  const choice = await d().showConfirmDialog({
    title: kind === 'dir' ? '删除文件夹' : '删除文档',
    message:
      kind === 'dir'
        ? `确定永久删除文件夹「${itemPath}」及其中的全部内容吗？此操作无法撤销。若里面有共用图片，其他文档也会看不到这些图片。`
        : `确定永久删除文档「${itemPath}」吗？此操作无法撤销。`,
    primaryText: '确认删除',
    cancelText: '取消',
    danger: true,
  });
  if (choice !== 'primary' || version !== workspaceVersion) return;

  const opToken = ++fileOpSeq;
  fileOpToken = opToken;
  treeInteractionGen++;
  const tabs = d().getTabs();
  const affected = tabs.filter((tab) =>
    tab.path ? (kind === 'dir' ? isPathInside(tab.path, itemPath) : isSamePath(tab.path, itemPath)) : false
  );
  const resume = await d().pauseFileChanges(affected);
  if (!resume) {
    if (fileOpToken === opToken) fileOpToken = null;
    notifyTreeInteractionEnd();
    return;
  }
  let deleted = false;
  try {
    if (version !== workspaceVersion) return;
    // 等待撤销监听时也可能切换工作区，此时恢复监听并中止删除。
    await Promise.all(affected.map((tab) => d().releaseWatch(tab.path)));
    if (version !== workspaceVersion) {
      for (const tab of affected) d().retainWatch(tab.path);
      return;
    }
    await bridge.deleteItem(itemPath);
    deleted = true;
    if (kind === 'dir') {
      for (const p of [...expandedDirs]) {
        if (isPathInside(p, itemPath)) expandedDirs.delete(p);
      }
      dirCache.clear();
      lastShown.clear();
    } else {
      dirCache.delete(dirname(itemPath));
      lastShown.delete(dirname(itemPath));
    }
    expandSeq++;
    scheduleWatchedDirsSync();

    const toCloseIds: string[] = [];
    for (const tab of tabs) {
      if (!tab.path) continue;
      const hit = kind === 'dir' ? isPathInside(tab.path, itemPath) : isSamePath(tab.path, itemPath);
      if (!hit) continue;
      if (!tab.dirty) {
        toCloseIds.push(tab.id);
      } else {
        tab.path = null;
        tab.externalChange = null;
      }
    }
    for (const id of toCloseIds) {
      const idx = tabs.findIndex((t) => t.id === id);
      if (idx !== -1) {
        const [removed] = tabs.splice(idx, 1);
        d().onTabRemoved?.(removed);
        d().clearTabDraft(removed);
      }
    }
    if (!tabs.length) {
      d().createTab();
    } else if (!tabs.some((t) => t.id === d().getActiveTabId())) {
      d().activateTabFresh(tabs[0].id);
    } else {
      d().renderTabBar();
      d().refreshExternalBanner();
    }

    d().onSessionChange();
    if (selectedTreePath && isPathInside(selectedTreePath, itemPath)) {
      selectedTreePath = null;
      selectedTreeKind = null;
    }
    await refreshFileTree();
    d().showToast(`已删除 ${basename(itemPath)}`);
  } catch (err) {
    if (!deleted) for (const tab of affected) d().retainWatch(tab.path);
    d().showToast(`删除失败: ${err}`);
  } finally {
    if (fileOpToken === opToken) {
      fileOpToken = null;
      treeInteractionGen++;
    }
    resume();
    notifyTreeInteractionEnd();
  }
}

function resetWorkspaceSearch(): void {
  searchRequest++;
  $('ws-search-results').replaceChildren();
  $('ws-search-meta').textContent = '输入关键词检索整个目录';
}

export async function runWorkspaceSearch(): Promise<void> {
  const request = ++searchRequest;
  const root = workspaceDir;
  const input = $<HTMLInputElement>('ws-search-input');
  const q = input.value.trim();
  const current = () => request === searchRequest && root === workspaceDir && q === input.value.trim();
  const list = $('ws-search-results');
  const meta = $('ws-search-meta');
  list.replaceChildren();
  if (!root) {
    meta.textContent = '请先在「文件」页打开一个文件夹';
    return;
  }
  if (!q) {
    meta.textContent = '输入关键词检索整个目录';
    return;
  }
  meta.textContent = '正在搜索…';
  const t0 = performance.now();
  try {
    const hits = await bridge.searchWorkspace(root, q, 150);
    if (!current()) return;
    const cost = Math.round((performance.now() - t0) * 10) / 10;
    meta.textContent = `命中 ${hits.length} 处 · ${cost} ms`;
    if (!hits.length) {
      list.append(emptyTip('没有找到匹配的内容', '试试更短的关键词'));
      return;
    }
    for (const hit of hits) {
      const li = document.createElement('li');
      li.className = 'search-hit';
      const fileRow = document.createElement('div');
      fileRow.className = 'search-hit-file';
      const relPath = document.createElement('span');
      relPath.textContent = hit.relPath;
      const lineNo = document.createElement('span');
      lineNo.textContent = `:${hit.line}`;
      fileRow.append(relPath, lineNo);
      const lineText = document.createElement('div');
      lineText.className = 'search-hit-line';
      lineText.textContent = hit.snippet;
      li.append(fileRow, lineText);
      li.addEventListener('click', async () => {
        if (await d().openFileByPath(hit.path) && current()) d().revealSearchHit(q, hit.line);
      });
      list.appendChild(li);
    }
  } catch (err) {
    if (!current()) return;
    meta.textContent = `搜索出错: ${err}`;
  }
}

/** 侧栏文件树专属事件：新建按钮、空白右键、右键菜单动作与键盘删除/重命名 */
export function bindFileTreeEvents(): void {
  $('btn-new-file').addEventListener('click', async () => {
    if (!workspaceDir) {
      d().createTab();
      return;
    }
    const targetDir = getNewItemTargetDir() || workspaceDir;
    await startInlineTreeCreate('file', targetDir);
  });
  $('btn-new-folder').addEventListener('click', async () => {
    if (!workspaceDir) {
      d().showToast('请先打开一个本地文件夹，再新建子文件夹');
      return;
    }
    const targetDir = getNewItemTargetDir() || workspaceDir;
    await startInlineTreeCreate('dir', targetDir);
  });

  const fileTreeEl = $('file-tree');
  const paneFilesEl = $('pane-files');
  paneFilesEl.addEventListener('contextmenu', (e) => {
    if ((e.target as HTMLElement | null)?.closest('#file-tree li[data-path], .pane-head')) return;
    if (!workspaceDir) return;
    e.preventDefault();
    openTreeContextMenu(e.clientX, e.clientY, workspaceDir, null, null);
  });
  paneFilesEl.addEventListener('scroll', closeTreeContextMenu);

  const treeCtxMenu = $('tree-context-menu');
  treeCtxMenu.querySelectorAll<HTMLElement>('[data-tree-act]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const act = btn.dataset.treeAct;
      const targetDir = treeMenuTargetDir || workspaceDir || '';
      const itemPath = treeMenuItemPath;
      const itemKind = treeMenuItemKind;
      closeTreeContextMenu();
      if (act === 'new-file') {
        if (targetDir) await startInlineTreeCreate('file', targetDir);
      } else if (act === 'new-dir') {
        if (targetDir) await startInlineTreeCreate('dir', targetDir);
      } else if (act === 'rename') {
        if (itemPath && itemKind) startInlineTreeRename(itemPath, itemKind);
      } else if (act === 'reveal') {
        const revealTarget = itemPath || targetDir;
        if (!revealTarget) return;
        if (!isTauri()) {
          d().showToast('浏览器预览模式不支持打开系统文件夹');
          return;
        }
        try {
          await bridge.revealItemInDir(revealTarget);
        } catch (err) {
          d().showToast(`打开系统文件夹失败: ${err}`);
        }
      } else if (act === 'delete') {
        if (itemPath && itemKind) await deleteTreeItem(itemPath, itemKind);
      }
    });
  });

  document.addEventListener('click', (e) => {
    if (treeCtxMenu.classList.contains('hidden')) return;
    if (!treeCtxMenu.contains(e.target as Node)) closeTreeContextMenu();
  });
  window.addEventListener('blur', closeTreeContextMenu);
  fileTreeEl.addEventListener('keydown', (e) => {
    if ((e.target as HTMLElement | null)?.closest('.tree-inline-input')) return;
    if (!selectedTreePath || !selectedTreeKind) return;
    if (e.key === 'F2') {
      e.preventDefault();
      e.stopPropagation();
      startInlineTreeRename(selectedTreePath, selectedTreeKind);
    } else if (e.key === 'Delete') {
      e.preventDefault();
      e.stopPropagation();
      void deleteTreeItem(selectedTreePath, selectedTreeKind);
    }
  });

  const search = $<HTMLInputElement>('ws-search-input');
  search.addEventListener('input', resetWorkspaceSearch);
  search.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.isComposing && e.keyCode !== 229) void runWorkspaceSearch();
  });
}
