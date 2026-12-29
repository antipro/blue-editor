// 页内查找替换条 + Ctrl+K 万能命令面板（含皮肤预览与取消恢复）

import MarkdownIt from 'markdown-it';
import type { Editor } from '@tiptap/core';
import { insertMermaid, MERMAID_EXAMPLE } from '../editor/mermaidInsert';
import { LARGE_FILE_BYTES, utf8Bytes } from './largeFile';
import { sourceMirror } from './sourceMirror';
import { bridge, isMac, wasSettingsLoadFailed, type AppSettings } from '../services/bridge';
import { SKINS, getSkinMeta } from '../styles/skins';
import { $ } from './dom';
import { hitIndexForLine } from './tabSafety';
import { normalizeOutlineDock, type OutlineDock, type SidebarPane, type SidebarOptions } from './sidebarState';
import { closeTreeContextMenu, closeWorkspaceDir, getWorkspaceFilesFlat, hasWorkspaceDir } from './fileTree';
import { openHelpDialog } from './helpDialog';
import { openHistoryDialog } from './historyDialog';
import { handleExportDocx, handleExportEpub, handleExportHtml, handleExportPdf, openPublishDialog } from './publishDialog';
import { openSettingsDialog, setAutoSave, setReadingTime, setSoftLineBreaks } from './settingsDialog';
import {
  activateCustomTheme,
  applyShowPublishButton,
  applySkin,
  captureAppearanceSnapshot,
  closeSkinPopover,
  getCustomThemes,
  getDarkSkin,
  getLightSkin,
  getThemeMode,
  previewBuiltInSkin,
  previewCustomTheme,
  resetCustomAppearance,
  restoreAppearanceSnapshot,
  setThemeMode,
  toggleLightDarkSkin,
  type AppearanceSnapshot,
} from './skinEngine';
import { openUpdateDialog } from './updateDialog';

export interface FindCmdDeps {
  blockReviewEdit?: () => boolean;
  toggleReview?: () => void;
  openReview?: () => void;
  copyReview?: () => void;
  isLargeFile?: () => boolean;
  prepare?: () => boolean;
  revision?: () => number | undefined;
  getActiveSourceInput?: () => HTMLTextAreaElement | null;
  getActiveTabId?: () => string;
  isSourceMode: () => boolean;
  getEditorHost: () => {
    editor: Editor;
    getHeadings: () => Array<{ level: number; text: string; pos: number }>;
    scrollToPos: (pos: number) => void;
    showFindMatch: (range: { from: number; to: number } | null) => void;
  };
  getSettings: () => AppSettings;
  showToast: (msg: string) => void;
  toggleSidebar: (force?: boolean, persist?: boolean) => void;
  /** 把大纲停靠到左侧或右侧；只在执行对应命令时读取，渲染命令列表时不调用 */
  setOutlineDock?: (target: OutlineDock) => void;
  /** byUser 标记用户主动切页（包括不写入偏好的入口），后台恢复收尾不得再改回旧页签 */
  switchSidebarPane: (pane: SidebarPane, opts?: SidebarOptions & { byUser?: boolean }) => void;
  toggleSplitPane: (force?: boolean) => void;
  toggleSourceMode: () => void;
  toggleImmersive: () => void;
  togglePeek: () => void;
  setImmersiveWing: (wing: 'mist' | 'desk') => void;
  resetSplitRatio: () => void;
  setFocusMode: (on: boolean) => void;
  isFocusMode: () => boolean;
  setTypewriterMode: (on: boolean) => void;
  isTypewriterMode: () => boolean;
  stepEditorFontSize: (delta: number) => void;
  resetEditorFontSize: () => void;
  toggleEditorFullWidth: () => void;
  resetSidebarAndEditorWidths: () => void;
  runCnTypography: () => void;
  copySelectionAsMarkdown: () => Promise<void>;
  openFileByPath: (path: string) => Promise<unknown>;
}

let deps: FindCmdDeps | null = null;

function d(): FindCmdDeps {
  if (!deps) throw new Error('查找与命令面板尚未初始化');
  return deps;
}

export function initFindAndCmd(next: FindCmdDeps): void {
  deps = next;
}

// ---------- 页内查找替换 ----------
let findHits: Array<{ from: number; to: number; text: string }> = [];
let findTerm = '';
let findIdx = -1;
let foundAt = '';
const large = () => !!d().isLargeFile?.();
const version = () => `${d().getActiveTabId?.()}/${d().revision?.()}/${d().isSourceMode()}`;
const patternFor = (term: string) => new RegExp(term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi');
function findLarge(term: string, step: number, start?: number) {
  const text = $<HTMLTextAreaElement>('source-editor').value;
  const re = patternFor(term);
  const prior = findTerm === term && foundAt === version() ? findHits[0] : undefined;
  let match: RegExpExecArray | null = null;
  if (step > 0) {
    re.lastIndex = start ?? prior?.to ?? 0;
    match = re.exec(text) ?? re.exec(text);
  } else {
    const before = prior?.from ?? text.length;
    for (let m = re.exec(text); m; m = re.exec(text)) {
      if (m.index >= before && match && match.index < before) break;
      match = m;
    }
  }
  foundAt = version();
  findTerm = term;
  findHits = match ? [{ from: match.index, to: match.index + match[0].length, text: match[0] }] : [];
  findIdx = match ? 0 : -1;
  $('find-count').textContent = match ? '已找到' : '未找到';
  if (match) selectSourceRange(match.index, match.index + match[0].length);
}

export function openFindBar(): void {
  $('findbar').classList.remove('hidden');
  const inp = $<HTMLInputElement>('find-input');
  inp.focus();
  inp.select();
  if (inp.value && !large()) {
    rebuildFindHits(inp.value);
    jumpFind(1);
  }
}

export function isFindBarFocused(): boolean {
  const bar = $('findbar');
  return !bar.classList.contains('hidden') && bar.contains(document.activeElement);
}

export function closeFindBar(): void {
  const bar = $('findbar');
  bar.classList.add('hidden');
  // 焦点可能在查找、替换输入框或条内按钮上，统一在这里收起再交还正文。
  const active = document.activeElement;
  if (active instanceof HTMLElement && bar.contains(active)) active.blur();
  $('find-input').blur();
  findHits = [];
  findIdx = -1;
  showFindMatch(null);
  // 同步交还焦点，避免下一帧才执行的聚焦打断刚打开的大纲目录。
  if (d().isSourceMode()) $('source-editor').focus({ preventScroll: true });
  else d().getEditorHost().editor.view.focus();
}

export function resetFindHits(): void {
  const visible = !$('findbar').classList.contains('hidden');
  const term = visible ? $<HTMLInputElement>('find-input').value : '';
  rebuildFindHits(term);
  if (term && !large()) jumpFind(1);
}

export function revealSearchHit(term: string, line: number, markdown: string): void {
  $<HTMLInputElement>('find-input').value = term;
  if (large() && term) {
    let start = 0;
    for (let i = 1; i < line; i++) {
      const end = markdown.indexOf('\n', start);
      if (end < 0) break;
      start = end + 1;
    }
    return findLarge(term, 1, start);
  }
  rebuildFindHits(term);
  if (!findHits.length) return;
  jumpFind(1 + Math.min(findHits.length - 1, hitIndexForLine(markdown, term, line)));
}

export function selectSourceRange(from: number, to: number, src = $<HTMLTextAreaElement>('source-editor')): void {
  if (large()) {
    src.focus();
    src.setSelectionRange(from, to);
    return;
  }
  const input = $('find-input');
  if (document.activeElement !== input) src.focus({ preventScroll: true });
  src.setSelectionRange(from, to);
  const y = sourceMirror(src).offset(from);
  const line = src.value.slice(0, from).split('\n').length - 1;
  src.scrollTop = Math.max(0, y - src.clientHeight / 2);
  src.dispatchEvent(new CustomEvent('split-locate', { detail: { line, y } }));
}

function showFindMatch(range: { from: number; to: number } | null): void {
  if (range && d().isSourceMode()) selectSourceRange(range.from, range.to);
  else d().getEditorHost().showFindMatch(range);
}

export function rebuildFindHits(term: string, anchorPos?: number): void {
  findHits = [];
  findIdx = -1;
  findTerm = term;
  foundAt = version();
  if (large()) { $('find-count').textContent = ''; return; }
  if (!term) {
    $('find-count').textContent = '0/0';
    showFindMatch(null);
    return;
  }
  // 直接在原文上匹配，避免 İ 等字符转小写后改变后续位置。
  const pattern = patternFor(term);
  const scan = (text: string, pos: number) => {
    for (const match of text.matchAll(pattern)) {
      const from = pos + match.index;
      findHits.push({ from, to: from + match[0].length, text: match[0] });
    }
  };
  const collect = (text: string, pos: number) => {
    // 替换后的锚点落在某个文本片段内部时，在锚点处拆成前后两段分别扫描，
    // 避免锚点前的旧匹配抢先占位，把紧邻锚点的重叠匹配漏掉。
    if (anchorPos !== undefined && pos < anchorPos && anchorPos < pos + text.length) {
      const localAnchor = anchorPos - pos;
      scan(text.slice(0, localAnchor), pos);
      scan(text.slice(localAnchor), pos + localAnchor);
      return;
    }
    scan(text, pos);
  };
  if (d().isSourceMode()) collect($<HTMLTextAreaElement>('source-editor').value, 0);
  else d().getEditorHost().editor.state.doc.descendants((node, pos) => {
    if (node.isText && node.text) collect(node.text, pos);
  });
  $('find-count').textContent = findHits.length ? `0/${findHits.length}` : '0/0';
  if (!findHits.length) showFindMatch(null);
}

// 从 afterPos 起往后找第一个起点不小于 afterPos 的真实匹配，找不到返回 null。
function findNextHitFrom(term: string, afterPos: number): number | null {
  const pattern = patternFor(term);
  if (d().isSourceMode()) {
    const text = $<HTMLTextAreaElement>('source-editor').value;
    if (afterPos >= text.length) return null;
    const match = pattern.exec(text.slice(afterPos));
    return match ? afterPos + match.index : null;
  }
  let found = -1;
  d().getEditorHost().editor.state.doc.descendants((node, pos) => {
    if (found >= 0 || !node.isText || !node.text) return;
    if (pos + node.text.length <= afterPos) return;
    const localStart = Math.max(0, afterPos - pos);
    const match = pattern.exec(node.text.slice(localStart));
    if (match) found = pos + localStart + match.index;
  });
  return found >= 0 ? found : null;
}

export function jumpFind(step: number): void {
  const term = $<HTMLInputElement>('find-input').value;
  if (!term) return;
  if (large()) return findLarge(term, step);
  // 两种编辑视图都在输入时递增版本号，只在用户继续查找时重算位置。
  const stale = findTerm === term && foundAt !== version();
  if (stale || findTerm !== term || !findHits.length) rebuildFindHits(term);
  if (!findHits.length) return;
  if (stale) {
    const src = d().isSourceMode() ? $<HTMLTextAreaElement>('source-editor') : null;
    const selection = src ? null : d().getEditorHost().editor.state.selection;
    if (step > 0) {
      const cursor = src ? src.selectionEnd : selection.to;
      const next = findHits.findIndex(hit => hit.from >= cursor);
      findIdx = next < 0 ? 0 : next;
    } else {
      const cursor = src ? src.selectionStart : selection.from;
      findIdx = findHits.length - 1;
      while (findIdx >= 0 && findHits[findIdx].to > cursor) findIdx--;
      if (findIdx < 0) findIdx = findHits.length - 1;
    }
  } else {
    if (findIdx < 0 && step < 0) findIdx = 0;
    findIdx = ((findIdx + step) % findHits.length + findHits.length) % findHits.length;
  }
  const { from, to } = findHits[findIdx];
  showFindMatch({ from, to });
  $('find-count').textContent = `${findIdx + 1}/${findHits.length}`;
}

function replaceCurrentHit(): void {
  if (d().blockReviewEdit?.()) return;
  if (d().prepare?.() === false) return;
  if (foundAt !== version()) {
    if (!large()) jumpFind(1);
    return;
  }
  if (findIdx < 0 || findIdx >= findHits.length) return;
  const rep = $<HTMLInputElement>('replace-input').value;
  const hit = findHits[findIdx];
  const term = $<HTMLInputElement>('find-input').value;
  const src = d().isSourceMode() ? $<HTMLTextAreaElement>('source-editor') : null;
  const { state, view } = d().getEditorHost().editor;
  const text = src ? src.value.slice(hit.from, hit.to)
    : hit.to <= state.doc.content.size ? state.doc.textBetween(hit.from, hit.to, '\n') : '';
  if (findTerm !== term || text !== hit.text) {
    resetFindHits();
    return;
  }
  let afterPos: number;
  if (src) {
    src.setRangeText(rep, hit.from, hit.to);
    src.dispatchEvent(new Event('input', { bubbles: true }));
    afterPos = hit.from + rep.length;
  } else {
    const tr = state.tr.insertText(rep, hit.from, hit.to).setMeta('blueBulkEdit', true);
    // 替换后的结束位置：新词包含旧词时从新词之后继续找，避免卡在刚改过的位置。
    afterPos = tr.mapping.map(hit.to, 1);
    view.dispatch(tr);
  }
  if (large()) return findLarge(term, 1, hit.from + rep.length);
  const nextFrom = findNextHitFrom(term, afterPos);
  if (nextFrom !== null) {
    // 在下一个真实匹配处切分：既选中它继续往后替换，也保留它前面由替换合并产生的新匹配。
    rebuildFindHits(term, nextFrom);
    const next = findHits.findIndex(item => item.from === nextFrom);
    findIdx = next < 0 ? 0 : next;
  } else {
    // 后方没有匹配时折回文首，全文完整扫描，不在锚点处切分。
    rebuildFindHits(term);
    findIdx = findHits.length ? 0 : -1;
  }
  if (!findHits.length) return;
  const { from, to } = findHits[findIdx];
  showFindMatch({ from, to });
  $('find-count').textContent = `${findIdx + 1}/${findHits.length}`;
}

function replaceAllHits(): void {
  if (d().blockReviewEdit?.()) return;
  if (large()) return d().showToast('大文件暂不支持全部替换，请逐处替换');
  if (d().prepare?.() === false || large()) return;
  const term = $<HTMLInputElement>('find-input').value;
  const rep = $<HTMLInputElement>('replace-input').value;
  if (!term) return;
  rebuildFindHits(term);
  if (!findHits.length) {
    d().showToast('未找到匹配项');
    return;
  }
  const src = d().isSourceMode() ? $<HTMLTextAreaElement>('source-editor') : null;
  const editor = src ? null : d().getEditorHost().editor;
  const state = editor?.state;
  const doc = state?.doc;
  const count = findHits.length;
  const inserted = count * utf8Bytes(rep);
  const tooLarge = () => d().showToast('替换后的正文较大，请分次替换');
  if (inserted >= LARGE_FILE_BYTES) return tooLarge();
  const value = src?.value;
  let removed = 0;
  const termBytes = utf8Bytes(term);
  // 源码框逐处写入，先核对整批，避免只改了一半才发现位置失效。
  for (const { from, to, text } of findHits) {
    const current = src ? value.slice(from, to)
      : to <= doc.content.size ? doc.textBetween(from, to, '\n') : '';
    removed += text === term ? termBytes : utf8Bytes(text);
    if (current !== text) {
      d().showToast('正文已变化，请重新查找后再替换');
      resetFindHits();
      return;
    }
  }
  // 富文本只计可确定保留的普通段落文字，其他结构交给最终 Markdown 检查。
  let bytes = 0;
  if (src) bytes = utf8Bytes(value);
  else doc.forEach(node => {
    if (node.type.name === 'paragraph') bytes += utf8Bytes(node.textContent.trim());
  });
  if (bytes - removed + inserted >= LARGE_FILE_BYTES) return tooLarge();
  const tr = state?.tr.setMeta('blueBulkEdit', true);
  for (let i = findHits.length - 1; i >= 0; i--) {
    const { from, to } = findHits[i];
    if (src) src.setRangeText(rep, from, to);
    else tr.insertText(rep, from, to);
  }
  if (src) src.dispatchEvent(new Event('input', { bubbles: true }));
  else editor.view.dispatch(tr);
  d().showToast(`已替换 ${count} 处${src ? '' : `（可按 ${isMac() ? '⌘+Z' : 'Ctrl+Z'} 撤销）`}`);
  rebuildFindHits(term);
  if (findHits.length) showFindMatch(null);
}

// ---------- Ctrl+K 万能命令面板 ----------
interface CmdEntry {
  title: string;
  sub: string;
  kbd?: string;
  swatch?: string;
  preview?: () => void;
  run: () => void;
}

let cmdFiltered: CmdEntry[] = [];
let cmdSel = 0;
let cmdOriginSnap: AppearanceSnapshot | null = null;
let cmdPreviewActive = false;
let cmdExecuted = false;

function syncCmdPreviewAtSelection(): void {
  const entry = cmdFiltered[cmdSel];
  if (entry?.preview) {
    cmdPreviewActive = true;
    entry.preview();
  } else if (cmdPreviewActive && cmdOriginSnap) {
    cmdPreviewActive = false;
    void restoreAppearanceSnapshot(cmdOriginSnap);
  }
}

function updateCmdSelection(nextIdx: number): void {
  if (!cmdFiltered.length) return;
  cmdSel = ((nextIdx % cmdFiltered.length) + cmdFiltered.length) % cmdFiltered.length;
  const items = $('cmd-list').querySelectorAll<HTMLElement>('.cmd-item');
  items.forEach((el, idx) => {
    const active = idx === cmdSel;
    el.classList.toggle('sel', active);
    if (active) el.scrollIntoView({ block: 'nearest' });
  });
  syncCmdPreviewAtSelection();
}

const sourceParser = new MarkdownIt({ html: true });
function insertSourceDiagram(src: HTMLTextAreaElement, at: number) {
  if (large()) return d().showToast('大文件已暂停插入图表');
  const value = src.value;
  const line = value.slice(0, at).split('\n').length - 1;
  // 解析副本多加一个换行，末尾空行也要计入未闭合围栏。插入位置仍按原文计算。
  const tokens = sourceParser.parse(value + '\n', {});
  const fence = tokens.find(t => t.type === 'fence' && t.map && t.map[0] <= line && line < t.map[1]);
  if (fence?.map) {
    const [start, end] = fence.map;
    const lines = value.split('\n');
    const close = /^[\t >]*(`{3,}|~{3,})[\t ]*$/.exec(lines[end - 1]);
    if (!close?.[1].startsWith(fence.markup) || fence.content.split('\n').length !== end - start - 1) {
      return d().showToast('请先补上代码块结尾');
    }
    at = lines.slice(0, end).join('\n').length;
  }
  const before = value.slice(0, at), after = value.slice(at);
  const prefix = !before || before.endsWith('\n\n') ? '' : before.endsWith('\n') ? '\n' : '\n\n';
  const suffix = !after || after.startsWith('\n\n') ? '' : after.startsWith('\n') ? '\n' : '\n\n';
  const text = prefix + '```mermaid\n' + MERMAID_EXAMPLE + '```' + suffix;
  src.focus({ preventScroll: true });
  src.setSelectionRange(at, at);
  let notified = false;
  const received = () => { notified = true; };
  src.addEventListener('input', received);
  try {
    document.execCommand?.('insertText', false, text);
  } catch { /* 部分 WebView 不支持原生插入，下面按实际内容补写。 */ }
  finally { src.removeEventListener('input', received); }
  if (src.value === value) src.setRangeText(text, at, at, 'end');
  if (!notified) src.dispatchEvent(new Event('input', { bubbles: true }));
}

function activeSource() {
  return d().getActiveSourceInput?.() ?? (d().isSourceMode() ? $<HTMLTextAreaElement>('source-editor') : null);
}

// 对话框拿走焦点之前记住编辑位置，筛选时始终沿用同一份快照。
function captureInsertion() {
  const tab = d().getActiveTabId?.();
  const src = activeSource();
  const value = src?.value, end = src?.selectionEnd;
  const { editor } = d().getEditorHost();
  const { doc, selection } = editor.state;
  return () => {
    if (d().blockReviewEdit?.()) return;
    if (tab !== d().getActiveTabId?.() || src !== activeSource()
      || (src ? value !== src.value : editor !== d().getEditorHost().editor || doc !== editor.state.doc
        || !selection.eq(editor.state.selection))) {
      return d().showToast('正文已变化，请重新选择插入位置');
    }
    if (src) {
      if (!src.disabled && !src.readOnly) insertSourceDiagram(src, end!);
    } else insertMermaid(editor);
  };
}
let insertAtOpening: () => void;

/** 命令面板改标题级别：只在所见即所得视图生效，源码或分屏右栏源码中提示切回左侧正文 */
function changeHeading(level: 0 | 1 | 2 | 3 | 4 | 5 | 6): void {
  if (d().blockReviewEdit?.()) return;
  if (d().isSourceMode() || activeSource()) {
    d().showToast('请切回左侧正文后再修改标题级别');
    return;
  }
  const { editor } = d().getEditorHost();
  if (!editor || editor.isDestroyed || !editor.isEditable) return;
  // 重复选择同一级标题保持该级别，不切换为取消标题；取消标题由单独的「转为正文段落」负责。
  if (level === 0) editor.chain().focus().setParagraph().run();
  else editor.chain().focus().setHeading({ level }).run();
}

/** 命令面板切换引用块：保护规则与标题命令一致，源码或分屏右栏源码中不误改左侧富文本正文 */
function toggleBlockquoteFromPalette(): void {
  if (d().blockReviewEdit?.()) return;
  if (d().isSourceMode() || activeSource()) {
    d().showToast('请切回左侧正文后再切换引用块');
    return;
  }
  const { editor } = d().getEditorHost();
  if (!editor || editor.isDestroyed || !editor.isEditable) return;
  // 与浮条一致：表格单元格内不允许切换引用块，避免保存重开后格式丢失。
  if (editor.isActive('table')) {
    d().showToast('表格内暂不支持切换引用块');
    return;
  }
  editor.chain().focus().toggleBlockquote().run();
}

function collectCommands(): CmdEntry[] {
  const settings = d().getSettings();
  const host = d().getEditorHost();
  const editor = host.editor;
  const themeMode = getThemeMode();
  const modKey = isMac() ? '⌘' : 'Ctrl';
  const base: CmdEntry[] = [
    { title: '一稿多发：公众号 / 知乎 / 掘金', sub: '全内联样式一键复制', kbd: 'Ctrl+Shift+C', run: () => openPublishDialog('wechat') },
    { title: '小红书 / 朋友圈金句卡片', sub: '2x 高清分享图生成器', run: () => openPublishDialog('card') },
    { title: '多页图文卡片', sub: '将整篇文章分成多张 3:4 图片，逐页预览或保存', run: () => openPublishDialog('card', undefined, 'multi') },
    { title: '切换只读审阅模式', sub: '锁定原稿，或恢复编辑', run: () => d().toggleReview?.() },
    { title: '打开批注栏', sub: '查看摘录和修改意见', run: () => d().openReview?.() },
    { title: '复制修改意见给 AI', sub: '整理本篇批注，记下本轮原稿', run: () => d().copyReview?.() },
    { title: '导出 Word 文档 (.docx)', sub: '内置生成，无需安装 Pandoc', run: () => void handleExportDocx() },
    { title: '导出 EPUB 电子书 (.epub)', sub: '内置生成，无需安装 Pandoc', run: () => void handleExportEpub() },
    { title: '导出单文件 HTML', sub: '本地图片内嵌为单文件', run: () => void handleExportHtml() },
    { title: '导出无页眉页脚 PDF (.pdf)', sub: '离屏静默直出，无需 WPS / Word / Pandoc', run: () => void handleExportPdf() },
    { title: '打开设置中心', sub: '皮肤、字号、自定义 CSS 与界面偏好', kbd: 'Ctrl+,', run: () => void openSettingsDialog() },
    {
      title: '隐藏 / 显示顶部「发布 / 导出」按钮',
      sub: '隐藏后仍可用 Ctrl+Shift+C 或本面板打开发布台',
      run: () => {
        const show = settings.showPublishButton === false;
        applyShowPublishButton(show);
        d().showToast(show ? '已显示顶栏「发布 / 导出」按钮' : '已隐藏顶栏「发布 / 导出」按钮');
      },
    },
    { title: '在底栏显示预计阅读时间', sub: settings.showReadingTime === false ? '点击显示' : '点击隐藏', run: () => setReadingTime(settings.showReadingTime === false) },
    { title: '单回车直接换行', sub: settings.softLineBreaks === false ? '标准 Markdown · 软换行 · 点击开启' : 'Typora · 软换行 · 点击关闭', run: () => setSoftLineBreaks(d().getSettings().softLineBreaks === false) },
    ...(typeof bridge.supportsArticleImage === 'function' && bridge.supportsArticleImage() === true
      ? [{ title: '导出为图片（PNG）', sub: '整篇长图，桌面版或手机版，可复制图片', run: () => openPublishDialog('image') }]
      : []),
    { title: '自动保存', sub: wasSettingsLoadFailed() ? '设置读取失败，本次暂停' : settings.autoSave === false ? '点击开启' : '点击关闭', run: () => setAutoSave(settings.autoSave === false) },
    { title: '重置自定义 CSS（恢复默认外观）', sub: '清除外部主题与内联 CSS，防止写坏无法恢复', run: () => resetCustomAppearance() },
    { title: '插入 Mermaid 流程图', sub: '图表 · flowchart', run: insertAtOpening },
    { title: '中文排版一键修正', sub: '自动加空格/全角标点，支持 Ctrl+Z 撤回', kbd: 'Ctrl+Shift+T', run: () => d().runCnTypography() },
    { title: '设为一级标题', sub: 'H1 · 标题开头按 Backspace 可逐级退回', kbd: `${modKey}+Alt+1`, run: () => changeHeading(1) },
    { title: '设为二级标题', sub: 'H2 · 标题开头按 Backspace 可逐级退回', kbd: `${modKey}+Alt+2`, run: () => changeHeading(2) },
    { title: '设为三级标题', sub: 'H3 · 标题开头按 Backspace 可逐级退回', kbd: `${modKey}+Alt+3`, run: () => changeHeading(3) },
    { title: '设为四级标题', sub: 'H4 · 标题开头按 Backspace 可逐级退回', kbd: `${modKey}+Alt+4`, run: () => changeHeading(4) },
    { title: '设为五级标题', sub: 'H5 · 标题开头按 Backspace 可逐级退回', kbd: `${modKey}+Alt+5`, run: () => changeHeading(5) },
    { title: '设为六级标题', sub: 'H6 · 标题开头按 Backspace 可逐级退回', kbd: `${modKey}+Alt+6`, run: () => changeHeading(6) },
    { title: '转为正文段落', sub: '取消标题级别，恢复普通正文样式', kbd: `${modKey}+Alt+0`, run: () => changeHeading(0) },
    { title: '引用块', sub: '把当前段落或选中的几段话变成引用，再执行一次取消', kbd: `${modKey}+Shift+B`, run: () => toggleBlockquoteFromPalette() },
    { title: '搜索整个文件夹', sub: '在当前文件夹中查找文字', kbd: 'Ctrl+Shift+F', run: () => { d().toggleSidebar(true, false); d().switchSidebarPane('search', { persist: false, autoFocus: true, byUser: true }); } },
    {
      title: '关闭当前文件夹',
      sub: '收起文件树与文件夹搜索，不影响已打开的文档',
      run: () => {
        const hadWorkspace = hasWorkspaceDir();
        closeWorkspaceDir();
        d().showToast(hadWorkspace ? '已关闭当前文件夹' : '当前未打开文件夹');
      },
    },
    { title: '版本时光机', sub: '查看历史快照与红绿对比', run: () => void openHistoryDialog() },
    { title: '切换左右分屏对照', sub: '实时 Markdown 源码或阅读预览', kbd: 'Ctrl+\\', run: () => d().toggleSplitPane() },
    { title: '切换源码视图', sub: '所见即所得 ↔ 纯净源码', kbd: 'Ctrl+/', run: () => d().toggleSourceMode() },
    { title: '切换沉浸模式', sub: '收起侧栏，居中写作', kbd: 'F11', run: d().toggleImmersive },
    { title: '大纲目录', sub: '按章节或段落跳转', kbd: 'Ctrl+J', run: d().togglePeek },
    {
      title: normalizeOutlineDock(settings.outlineDock) === 'right' ? '大纲收回左侧' : '大纲停靠到右侧',
      sub: normalizeOutlineDock(settings.outlineDock) === 'right'
        ? '移回左侧栏并显示大纲，空间不够时也会取消自动停靠'
        : '把大纲移到正文右边，一边看文件或搜索一边看章节',
      run: () => d().setOutlineDock?.(normalizeOutlineDock(settings.outlineDock) === 'right' ? 'left' : 'right'),
    },
    { title: '沉浸背景：晨雾', sub: '让两侧的柔光融入纸面', run: () => d().setImmersiveWing('mist') },
    { title: '沉浸背景：书案', sub: '让纸张边缘落下一层浅影', run: () => d().setImmersiveWing('desk') },
    { title: '重置分屏为左右等宽', sub: '也可以双击分屏中线', run: d().resetSplitRatio },
    { title: '切换专注模式', sub: '高亮当前段落，其余柔化淡出', run: () => d().setFocusMode(!d().isFocusMode()) },
    { title: '切换打字机模式', sub: '当前输入行保持屏幕居中', run: () => d().setTypewriterMode(!d().isTypewriterMode()) },
    { title: '放大正文字号', sub: '也可按住 Ctrl 向上滚动鼠标滚轮', kbd: 'Ctrl++', run: () => d().stepEditorFontSize(1) },
    { title: '缩小正文字号', sub: '也可按住 Ctrl 向下滚动鼠标滚轮', kbd: 'Ctrl+-', run: () => d().stepEditorFontSize(-1) },
    { title: '重置正文字号为默认', sub: '将正文字号恢复为 15.5', kbd: 'Ctrl+0', run: () => d().resetEditorFontSize() },
    { title: '切换正文全宽 / 标准版心', sub: '看宽表格或大屏阅读时铺满可用宽度', run: () => d().toggleEditorFullWidth() },
    { title: '重置侧栏与正文宽度', sub: '恢复默认侧栏和适中版心，退出全宽', run: () => d().resetSidebarAndEditorWidths() },
    { title: '检查在线更新', sub: '点击底部版本号也可随时检查', run: () => void openUpdateDialog(true) },
    { title: '使用说明与快捷键速查 (F1)', sub: '4 类核心功能大白话说明，关键词秒查', kbd: 'F1', run: () => openHelpDialog() },
    { title: '复制选区为 Markdown', sub: `输出选区的精确 Markdown 源码；仅源码模式下响应 ${modKey}+Alt+C，富文本正文里该键被代码块快捷键占用`, kbd: `源码 · ${modKey}+Alt+C`, run: () => void d().copySelectionAsMarkdown() },
    {
      title: '一键切换浅色 / 深色',
      sub: `当前偏好：${getSkinMeta(getLightSkin()).name} ↔ ${getSkinMeta(getDarkSkin()).name}`,
      kbd: 'Ctrl+Shift+D',
      run: () => toggleLightDarkSkin(),
    },
    {
      title: '切换跟随系统明暗',
      sub: themeMode === 'system' ? '当前已开启跟随系统，点击切为固定模式' : '开启后随系统深浅外观自动切换皮肤',
      run: () => {
        if (getThemeMode() === 'system') {
          const tone = getSkinMeta(document.documentElement.dataset.skin || settings.skin).tone;
          setThemeMode(tone);
          d().showToast('已取消跟随系统，保持当前皮肤');
        } else {
          setThemeMode('system');
          d().showToast('已开启跟随系统深浅色自动切换');
        }
      },
    },
  ];

  // 追加 6 套新版内置皮肤（支持悬停 / 键盘实时预览）
  for (const s of SKINS) {
    base.push({
      title: `皮肤：${s.name}（${s.enName}）`,
      sub: `${s.tone === 'dark' ? '深色' : '浅色'} · ${s.desc}`,
      swatch: `linear-gradient(135deg, ${s.preview.bg} 50%, ${s.preview.accent} 50%)`,
      preview: () => previewBuiltInSkin(s.id),
      run: () => applySkin(s.id),
    });
  }

  // 追加已加载的外部自定义主题
  for (const theme of getCustomThemes()) {
    base.push({
      title: `自定义主题：${theme.name}`,
      sub: `外部 CSS 主题 (${theme.id}.css)`,
      swatch: 'var(--ui-accent)',
      preview: () => void previewCustomTheme(theme.id),
      run: () => void activateCustomTheme(theme.id),
    });
  }

  // 追加当前文档标题快速跳转
  for (const h of host.getHeadings()) {
    base.push({
      title: `跳转到：${h.text}`,
      sub: `大纲 H${h.level}`,
      run: () => host.scrollToPos(h.pos),
    });
  }

  // 追加当前工作区文件快速打开
  for (const f of getWorkspaceFilesFlat()) {
    base.push({
      title: `打开文件：${f.name}`,
      sub: f.path,
      run: () => void d().openFileByPath(f.path),
    });
  }

  return base;
}

export function openCmdPalette(initialQuery = ''): void {
  insertAtOpening = large() ? () => d().showToast('大文件已暂停插入图表') : captureInsertion();
  closeSkinPopover();
  closeTreeContextMenu();
  const dlg = $<HTMLDialogElement>('cmd-dialog');
  const inp = $<HTMLInputElement>('cmd-input');
  cmdOriginSnap = captureAppearanceSnapshot();
  cmdPreviewActive = false;
  cmdExecuted = false;
  inp.value = initialQuery;
  cmdSel = 0;
  renderCmdList(initialQuery);
  dlg.showModal();
  inp.focus();
}

function renderCmdList(query: string): void {
  const all = collectCommands();
  const q = query.trim().toLowerCase();
  cmdFiltered = q
    ? all.filter((c) => c.title.toLowerCase().includes(q) || c.sub.toLowerCase().includes(q))
    : all.slice(0, 37);
  cmdSel = Math.min(cmdSel, Math.max(0, cmdFiltered.length - 1));

  const ul = $('cmd-list');
  ul.innerHTML = '';
  if (!cmdFiltered.length) {
    ul.innerHTML = '<li class="empty-tip">无匹配命令或文件</li>';
    if (cmdPreviewActive && cmdOriginSnap) {
      cmdPreviewActive = false;
      void restoreAppearanceSnapshot(cmdOriginSnap);
    }
    return;
  }
  cmdFiltered.forEach((c, idx) => {
    const li = document.createElement('li');
    li.className = `cmd-item${idx === cmdSel ? ' sel' : ''}`;
    const main = document.createElement('span');
    main.className = 'cmd-item-main';
    main.style.flex = '1';

    const titleRow = document.createElement('span');
    titleRow.className = 'cmd-item-title';
    titleRow.style.display = 'inline-flex';
    titleRow.style.alignItems = 'center';
    titleRow.style.gap = '7px';
    if (c.swatch) {
      const dot = document.createElement('span');
      dot.style.cssText = `display:inline-block;width:11px;height:11px;border-radius:50%;border:1px solid var(--ui-border2);flex-shrink:0;background:${c.swatch}`;
      titleRow.appendChild(dot);
    }
    const titleTxt = document.createElement('span');
    titleTxt.textContent = c.title;
    titleRow.appendChild(titleTxt);

    const sub = document.createElement('span');
    sub.className = 'cmd-item-sub';
    sub.textContent = c.sub;
    main.append(titleRow, sub);
    li.appendChild(main);

    if (c.kbd) {
      const kbd = document.createElement('span');
      kbd.className = 'cmd-item-kbd';
      kbd.textContent = c.kbd;
      li.appendChild(kbd);
    }

    li.addEventListener('mouseenter', () => {
      if (cmdSel !== idx) updateCmdSelection(idx);
    });
    li.addEventListener('click', () => {
      cmdExecuted = true;
      $<HTMLDialogElement>('cmd-dialog').close();
      c.run();
    });
    ul.appendChild(li);
  });

  syncCmdPreviewAtSelection();
}

/** 查找条与命令面板专属事件绑定 */
export function bindFindAndCmdEvents(): void {
  $<HTMLInputElement>('find-input').addEventListener('input', (e) => {
    rebuildFindHits((e.target as HTMLInputElement).value);
    if (!large()) jumpFind(1);
  });
  $<HTMLInputElement>('find-input').addEventListener('keydown', (e) => {
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === 'Enter') {
      e.preventDefault();
      jumpFind(e.shiftKey ? -1 : 1);
    }
  });
  // Esc 挂在查找条容器上：焦点在查找、替换输入框或条内按钮时都能关闭并交还正文焦点。
  $('findbar').addEventListener('keydown', (e) => {
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      closeFindBar();
    }
  });
  $('find-prev').addEventListener('click', () => jumpFind(-1));
  $('find-next').addEventListener('click', () => jumpFind(1));
  $('replace-one').addEventListener('click', replaceCurrentHit);
  $('replace-all').addEventListener('click', replaceAllHits);
  $('find-close').addEventListener('click', closeFindBar);

  const cmdDlg = $<HTMLDialogElement>('cmd-dialog');
  const cmdInput = $<HTMLInputElement>('cmd-input');
  cmdDlg.addEventListener('close', () => {
    if (!cmdExecuted && cmdPreviewActive && cmdOriginSnap) {
      void restoreAppearanceSnapshot(cmdOriginSnap);
    }
    cmdPreviewActive = false;
    cmdExecuted = false;
    if (!cmdDlg.open) {
      cmdFiltered = [];
      insertAtOpening = () => {};
      $('cmd-list').replaceChildren();
    }
    cmdOriginSnap = null;
  });
  cmdInput.addEventListener('input', () => {
    cmdSel = 0;
    renderCmdList(cmdInput.value);
  });
  cmdInput.addEventListener('keydown', (e) => {
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      updateCmdSelection(cmdSel + 1);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      updateCmdSelection(cmdSel - 1);
    } else if (e.key === 'Enter' && !e.isComposing) {
      e.preventDefault();
      const target = cmdFiltered[cmdSel];
      if (target) {
        cmdExecuted = true;
        cmdDlg.close();
        target.run();
      }
    } else if (e.key === 'Escape' && !e.isComposing) {
      e.preventDefault();
      cmdDlg.close();
    }
  });
}
