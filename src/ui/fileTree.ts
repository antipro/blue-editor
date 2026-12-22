// 侧栏文件树：目录加载、原地新建/重命名/删除、右键菜单与全文件夹搜索

import { bridge, isTauri, type DirEntryItem } from '../services/bridge';
import { iconSvg } from '../utils/icons';
import type { ConfirmDialogOptions } from './dialogs';
import { $ } from './dom';
import type { SidebarPane, SidebarOptions } from './sidebarState';
import { basename, dirname, isPathInside, isSamePath, normalizeLegacyDriveRoot, replacePathPrefix } from './paths';
import { readWithTimeout } from './session';
import type { DocTab } from './types';

/** 侧栏页签切换选项：byUser 标记用户亲手切页（即使不写入偏好），后台恢复收尾不得再改回旧页签 */
export type FileTreeSidebarOptions = SidebarOptions & { byUser?: boolean };

export interface FileTreeDeps {
  onSessionChange: () => void;
  onTabRemoved?: (tab: DocTab) => void;
  pauseFileChanges: (affected: DocTab[]) => Promise<(() => void) | null>;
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
  /** 搜索命中后交给页内查找定位 */
  revealSearchHit: (term: string, line: number) => void;
  /** 用户亲手打开/关闭工作区文件夹时通知主控，用于避免后台旧会话恢复覆盖用户选择 */
  onUserWorkspaceChange?: () => void;
}

let deps: FileTreeDeps | null = null;

function d(): FileTreeDeps {
  if (!deps) throw new Error('文件树尚未初始化');
  return deps;
}

export function initFileTree(next: FileTreeDeps): void {
  deps = next;
}

let workspaceDir: string | null = null;
let workspaceVersion = 0;
let treeRequest = 0;
let searchRequest = 0;
/** 新建输入框请求编号：同一工作区里重复点击新建时，旧请求自动作废，避免两个输入框互相打架 */
let inlineCreateRequest = 0;
const expandedDirs = new Set<string>();
const dirCache = new Map<string, { dirs: DirEntryItem[]; files: DirEntryItem[] }>();
let workspaceFilesFlat: DirEntryItem[] = [];

let selectedTreePath: string | null = null;
let selectedTreeKind: 'file' | 'dir' | null = null;
let treeMenuTargetDir = '';
let treeMenuItemPath: string | null = null;
let treeMenuItemKind: 'file' | 'dir' | null = null;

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

export async function restoreWorkspaceDir(dir: string) {
  dir = normalizeLegacyDriveRoot(dir);
  // 只给读取操作计时，迟到的结果不能再改动界面。
  const request = workspaceDir ? null : ++treeRequest;
  const result = await readWithTimeout(() => bridge.listDir(dir));
  if (result.status === 'ok' && request === treeRequest && !workspaceDir) {
    selectWorkspace(dir);
    dirCache.set(dir, result.value);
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

function selectWorkspace(dir: string) {
  closeTreeContextMenu();
  workspaceVersion++;
  workspaceDir = dir;
  $<HTMLInputElement>('ws-search-input').value = '';
  resetWorkspaceSearch();
  $('file-tree').replaceChildren();
  workspaceFilesFlat = [];
  selectedTreePath = null;
  selectedTreeKind = null;
  dirCache.clear();
  syncWorkspaceHead();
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
  treeRequest++;
  searchRequest++;
  workspaceVersion++;
  closeTreeContextMenu();
  workspaceDir = null;
  dirCache.clear();
  workspaceFilesFlat = [];
  expandedDirs.clear();
  selectedTreePath = null;
  selectedTreeKind = null;
  $<HTMLInputElement>('ws-search-input').value = '';
  resetWorkspaceSearch();
  syncWorkspaceHead();
  syncWorkspaceEmptyState();
  d().onSessionChange();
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
}

async function appendTreeNodes(tree: TreeRefresh, dir: string, depth: number): Promise<void> {
  const ul = tree.fragment;
  let entries = dirCache.get(dir);
  if (!entries) {
    entries = await bridge.listDir(dir).catch(() => null);
    if (!tree.current()) return;
    if (entries) dirCache.set(dir, entries);
  }
  if (!entries) {
    const tip = emptyTip('暂时打不开这个文件夹', '请检查连接，或重新选择文件夹');
    tip.style.paddingLeft = `${6 + depth * 14}px`;
    ul.append(tip);
    return;
  }
  const { dirs, files } = entries;
  for (const item of dirs) {
    const expanded = expandedDirs.has(item.path);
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
      if (expandedDirs.has(item.path)) expandedDirs.delete(item.path);
      else expandedDirs.add(item.path);
      void refreshFileTree();
    });
    li.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      e.stopPropagation();
      setTreeSelection(item.path, 'dir');
      openTreeContextMenu(e.clientX, e.clientY, item.path, item.path, 'dir');
    });
    ul.appendChild(li);
    if (expanded) {
      await appendTreeNodes(tree, item.path, depth + 1);
      if (!tree.current()) return;
    }
  }
  for (const f of files) {
    tree.files.push(f);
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
    ul.appendChild(li);
  }
}

export function highlightCurrentInTree(): void {
  const curPath = d().getActiveTab()?.path;
  $('file-tree').querySelectorAll('li[data-path]').forEach((li) => {
    const el = li as HTMLElement;
    el.classList.toggle('current', Boolean(el.dataset.kind === 'file' && isSamePath(el.dataset.path, curPath)));
  });
}

export function closeTreeContextMenu(): void {
  treeMenuTargetDir = '';
  treeMenuItemPath = null;
  treeMenuItemKind = null;
  $('tree-context-menu').classList.add('hidden');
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
  // 目录切换/关闭或又发起了一次新建：等待前的上下文已失效，迟到的界面更新与创建一律作废
  const stillCurrent = () => version === workspaceVersion && workspaceDir === root && request === inlineCreateRequest;
  if ($('sidebar').classList.contains('hidden')) d().toggleSidebar(true, false);
  d().switchSidebarPane('files', { persist: false, autoFocus: false, byUser: true });

  if (!isSamePath(targetDir, root)) {
    expandedDirs.add(targetDir);
  }
  dirCache.delete(targetDir);
  await refreshFileTree();
  if (!stillCurrent()) return;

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
    if (!ul.children.length) void refreshFileTree();
  };
  const commit = async () => {
    if (settled) return;
    // 回车提交前再核对一次上下文：目录已切换/关闭或本次新建已作废时，绝不向旧目录创建
    if (!stillCurrent()) {
      settled = true;
      row.remove();
      return;
    }
    const raw = input.value.trim();
    const err = validateFileName(raw);
    if (err) {
      settled = true;
      row.remove();
      d().showToast(err);
      if (!ul.children.length) void refreshFileTree();
      return;
    }
    settled = true;
    try {
      if (kind === 'file') {
        const created = await bridge.createFile(targetDir, raw);
        if (!stillCurrent()) { row.remove(); return; }
        dirCache.delete(targetDir);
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
        expandedDirs.add(created);
        setTreeSelection(created, 'dir');
        await refreshFileTree();
      }
    } catch (createErr) {
      row.remove();
      if (!stillCurrent()) return;
      d().showToast(`新建失败: ${createErr}`);
      await refreshFileTree();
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
  };
  const commit = async () => {
    if (settled) return;
    if (!stillCurrent()) {
      settled = true;
      if (input.isConnected) input.replaceWith(nameSpan);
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
    const tabs = d().getTabs();
    const affected = tabs.filter((tab) =>
      tab.path ? (kind === 'file' ? isSamePath(tab.path, itemPath) : isPathInside(tab.path, itemPath)) : false
    );
    const resume = await d().pauseFileChanges(affected);
    if (!resume) {
      if (input.isConnected) input.replaceWith(nameSpan);
      return;
    }
    if (!stillCurrent()) {
      resume();
      if (input.isConnected) input.replaceWith(nameSpan);
      return;
    }
    // 重命名前先撤销监听，避免系统把旧路径的删除事件误报成外部改动
    await Promise.all(affected.map((tab) => d().releaseWatch(tab.path)));
    if (!stillCurrent()) {
      for (const tab of affected) d().retainWatch(tab.path);
      resume();
      return;
    }
    let watchesRestored = false;
    try {
      const newPath = await bridge.renameItem(itemPath, nextName);
      if (kind === 'file') {
        for (const tab of tabs) {
          if (isSamePath(tab.path, itemPath)) {
            tab.path = newPath;
            tab.title = basename(newPath);
          }
        }
      } else {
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
      d().onSessionChange();
      d().renderTabBar();
      if (!stillCurrent()) return;
      dirCache.clear();
      setTreeSelection(newPath, kind);
      await refreshFileTree();
      d().showToast(`已重命名为 ${basename(newPath)}`);
    } catch (renameErr) {
      if (!watchesRestored) for (const tab of affected) d().retainWatch(tab.path);
      input.replaceWith(nameSpan);
      if (stillCurrent()) d().showToast(`重命名失败: ${renameErr}`);
    } finally { resume(); }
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

  const tabs = d().getTabs();
  const affected = tabs.filter((tab) =>
    tab.path ? (kind === 'dir' ? isPathInside(tab.path, itemPath) : isSamePath(tab.path, itemPath)) : false
  );
  const resume = await d().pauseFileChanges(affected);
  if (!resume) return;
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
    } else {
      dirCache.delete(dirname(itemPath));
    }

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
  } finally { resume(); }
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
