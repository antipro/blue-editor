// 版本时光机：历史快照列表、红绿逐行对比与恢复

import { errorText, LARGE_FILE_BYTES, MAX_FILE_BYTES, utf8Bytes } from './largeFile';
import DiffMatchPatch from 'diff-match-patch';
import { bridge } from '../services/bridge';
import { $ } from './dom';

export interface HistoryConfirmOptions {
  title: string;
  message: string;
  primaryText: string;
  cancelText?: string;
  danger?: boolean;
}

export interface HistoryDialogDeps {
  isLargeFile?: () => boolean;
  isReadOnly?: () => boolean;
  prepare?: () => boolean;
  getActiveTab: () => { editRevision?: number; writing?: boolean; id: string; title: string; path: string | null } | null;
  getMarkdown: () => string;
  onRestored: (content: string, tabId: string, docPath: string) => void;
  showToast: (msg: string) => void;
  showConfirmDialog: (opts: HistoryConfirmOptions) => Promise<'primary' | 'secondary' | 'cancel'>;
}

interface Session {
  seq: number;
  tabId: string;
  docPath: string;
  previewSeq: number;
  selectedTs: number | null;
  identical: boolean;
  large?: boolean;
  busy: boolean;
}

let deps: HistoryDialogDeps;
let openSessionSeq = 0;
let session: Session | null = null;
const dialog = () => $<HTMLDialogElement>('history-dialog');

export function initHistoryDialog(next: HistoryDialogDeps): void {
  deps = next;
}

function current(s: Session): boolean {
  const tab = deps.getActiveTab();
  return s.seq === openSessionSeq && dialog().open && tab?.id === s.tabId && tab.path === s.docPath;
}

export function invalidateHistoryDialog(): void {
  ++openSessionSeq;
  session = null;
  if (dialog().open) dialog().close();
}

function updateControls(s: Session): void {
  const disabled = s.busy || s.selectedTs === null;
  const restore = $<HTMLButtonElement>('btn-hist-restore');
  const locked = !!deps.isReadOnly?.();
  restore.disabled = disabled || s.identical || locked;
  restore.textContent = locked ? '退出只读审阅后可恢复' : '恢复此版本（可 Ctrl+Z）';
  $<HTMLButtonElement>('btn-hist-clear').disabled = disabled;
  dialog().setAttribute('closedby', s.busy ? 'none' : 'any');
  dialog().querySelectorAll<HTMLButtonElement>('[data-close-dialog], .hist-item').forEach(btn => {
    btn.disabled = s.busy;
  });
}

function showTip(container: HTMLElement, message: string): void {
  const tip = document.createElement('div');
  tip.className = 'empty-tip';
  tip.setAttribute('role', 'status');
  tip.textContent = message;
  container.replaceChildren(tip);
}

/** 旧内容红色删除，新内容绿色新增；时光机与外部冲突共用。 */
export function renderDiffHtml(container: HTMLElement, oldText: string, newText: string): void {
  if (oldText === newText) {
    showTip(container, '与当前文档内容完全一致');
    return;
  }
  const dmp = new DiffMatchPatch();
  // 极端情况下改为整段对比，不让逐行匹配占满主线程。
  dmp.Diff_Timeout = 0.06;
  const { chars1, chars2, lineArray } = dmp.diff_linesToChars_(oldText, newText);
  const diffs = dmp.diff_main(chars1, chars2, false);
  dmp.diff_charsToLines_(diffs, lineArray);
  let remaining = 0;
  const chunks = diffs.map(([op, text]) => {
    const lines = text.split('\n');
    if (text.endsWith('\n')) lines.pop();
    remaining += lines.length;
    return { op, lines };
  });
  let chunk = 0, index = 0;
  const more = document.createElement('button');
  more.className = 'secondary-btn diff-more';
  more.type = 'button';
  const appendBatch = () => {
    const fragment = document.createDocumentFragment();
    for (let count = 0; count < 1200 && remaining; count++, remaining--) {
      const { op, lines } = chunks[chunk];
      const row = document.createElement('div');
      row.className = `dl ${op === 1 ? 'add' : op === -1 ? 'del' : 'same'}`;
      row.textContent = `${op === 1 ? '+ ' : op === -1 ? '- ' : '  '}${lines[index++] || '␣'}`;
      fragment.append(row);
      if (index === lines.length) { chunk++; index = 0; }
    }
    more.before(fragment);
    if (remaining) more.textContent = `展开剩余 ${remaining} 行`;
    else more.remove();
  };
  more.addEventListener('click', appendBatch);
  container.replaceChildren(more);
  appendBatch();
}

async function selectHistorySnap(s: Session, ts: number, item: HTMLButtonElement): Promise<void> {
  if (!current(s) || s.busy) return;
  const preview = ++s.previewSeq;
  s.selectedTs = null;
  updateControls(s);
  $('hist-list').querySelectorAll<HTMLButtonElement>('.hist-item').forEach(btn => {
    btn.classList.toggle('sel', btn === item);
    btn.setAttribute('aria-pressed', String(btn === item));
    btn.tabIndex = btn === item ? 0 : -1;
  });
  const diff = $('hist-diff');
  const explain = (size: number) => {
    s.large = true;
    s.selectedTs = ts;
    s.identical = size > MAX_FILE_BYTES;
    showTip(diff, s.identical ? '这份快照超过 10 MB，无法直接恢复，原件已保留' : `这份快照较大（${(size / 1e6).toFixed(1)} MB），不显示对比，恢复后将用源码打开`);
    updateControls(s);
  };
  s.large = false;
  if (Number(item.dataset.size) >= LARGE_FILE_BYTES) return explain(Number(item.dataset.size));
  showTip(diff, '正在读取快照…');
  try {
    const snapText = await bridge.historyRead(s.docPath, ts);
    if (!current(s) || preview !== s.previewSeq) return;
    const size = utf8Bytes(snapText);
    if (size >= LARGE_FILE_BYTES) return explain(size);
    const markdown = deps.getMarkdown();
    if (!current(s) || deps.isLargeFile?.()) return;
    renderDiffHtml(diff, snapText, markdown);
    s.identical = snapText === markdown;
    s.selectedTs = ts;
    updateControls(s);
  } catch (err) {
    if (current(s) && preview === s.previewSeq) showTip(diff, `读取快照失败：${errorText(err)}`);
  }
}

export async function openHistoryDialog(): Promise<void> {
  if (!deps.isLargeFile?.() && deps.prepare?.() === false) return;
  if (deps.isLargeFile?.()) return deps.showToast('大文件已暂停版本时光机');
  const tab = deps.getActiveTab();
  invalidateHistoryDialog();
  if (!tab?.path) {
    deps.showToast('未命名文档暂无版本时光机（保存后自动开始记录）');
    return;
  }
  const s: Session = {
    seq: openSessionSeq, tabId: tab.id, docPath: tab.path, previewSeq: 0,
    selectedTs: null, identical: false, busy: false,
  };
  session = s;
  const list = $('hist-list');
  const diff = $('hist-diff');
  list.replaceChildren();
  showTip(diff, '正在读取历史记录…');
  updateControls(s);
  dialog().showModal();
  try {
    const snaps = await bridge.historyList(s.docPath);
    if (!current(s)) return;
    if (!snaps.length) {
      showTip(diff, '还没有历史快照，保存后这里会留下记录');
      return;
    }
    snaps.forEach(({ ts, size }, idx) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.dataset.size = String(size);
      btn.className = 'hist-item';
      const date = document.createElement('span');
      date.textContent = new Date(ts).toLocaleString();
      const detail = document.createElement('span');
      detail.className = 'muted-tip';
      detail.textContent = `${(size / 1024).toFixed(1)} KB${idx === 0 ? ' · 最新' : ''}`;
      btn.append(date, detail);
      btn.addEventListener('click', () => void selectHistorySnap(s, ts, btn));
      btn.addEventListener('keydown', e => {
        if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;
        e.preventDefault();
        const next = (e.key === 'ArrowUp' ? btn.previousElementSibling : btn.nextElementSibling) as HTMLButtonElement | null;
        next?.focus();
        next?.click();
      });
      list.append(btn);
    });
    await selectHistorySnap(s, snaps[0].ts, list.firstElementChild as HTMLButtonElement);
  } catch (err) {
    if (current(s)) showTip(diff, `读取历史记录失败：${errorText(err)}`);
  }
}

async function runAction(action: 'restore' | 'clear'): Promise<void> {
  const s = session;
  if (!s || !current(s) || s.busy || s.selectedTs === null || (action === 'restore' && s.identical)) return;
  s.busy = true;
  updateControls(s);
  let failure = action === 'clear' ? '清空历史失败' : '读取快照失败';
  try {
    if (action === 'clear') {
      const choice = await deps.showConfirmDialog({
        title: '清空版本历史',
        message: `确定清空「${deps.getActiveTab()!.title}」的全部历史快照吗？清空后无法恢复。`,
        primaryText: '确认清空', cancelText: '取消', danger: true,
      });
      if (choice !== 'primary' || !current(s)) return;
      await bridge.historyClear(s.docPath);
      if (!current(s)) return;
      invalidateHistoryDialog();
      deps.showToast('已清空版本历史');
      return;
    }
    // 新备份可能挤掉最老的一份，必须先读出所选版本。
    const revision = deps.getActiveTab()?.editRevision;
    const fresh = () => current(s) && !deps.isReadOnly?.() && !deps.isLargeFile?.()
      && !deps.getActiveTab()?.writing && deps.getActiveTab()?.editRevision === revision;
    const confirmLarge = async () => await deps.showConfirmDialog({ title: '恢复这份大文件？', message: '会先备份当前稿，恢复后请在源码中手动保存。', primaryText: '恢复到源码', cancelText: '取消' }) === 'primary';
    if (!fresh() || (s.large && !await confirmLarge()) || !fresh()) return;
    const content = await bridge.historyRead(s.docPath, s.selectedTs);
    if (!fresh()) return;
    const size = utf8Bytes(content);
    if (size > MAX_FILE_BYTES) throw new Error('快照超过 10 MB，原件已保留');
    if (!s.large && size >= LARGE_FILE_BYTES && (!await confirmLarge() || !fresh())) return;
    const markdown = deps.getMarkdown();
    if (!fresh()) return;
    if (content === markdown) {
      s.identical = true;
      renderDiffHtml($('hist-diff'), content, markdown);
      return;
    }
    failure = '备份当前稿失败，已停止恢复，正文未改动';
    await bridge.historySnap(s.docPath, markdown, 'backup');
    if (!current(s)) return;
    if (!fresh() || deps.getMarkdown() !== markdown || !fresh()) {
      showTip($('hist-diff'), '正文已变化，请重新选择快照再恢复');
      s.selectedTs = null;
      return;
    }
    // 先解除模态限制，源码框才能获得焦点并保留原生撤销记录。
    invalidateHistoryDialog();
    failure = '恢复失败';
    try {
      deps.onRestored(content, s.tabId, s.docPath);
      deps.showToast('已恢复到所选历史版本');
    } catch (err) {
      deps.showToast(`${failure}：${errorText(err)}`);
    }
  } catch (err) {
    if (!current(s)) return;
    const message = `${failure}：${errorText(err)}`;
    showTip($('hist-diff'), message);
    deps.showToast(message);
  } finally {
    if (current(s)) {
      s.busy = false;
      updateControls(s);
    }
  }
}

export function bindHistoryDialogEvents(): void {
  const dlg = dialog();
  dlg.addEventListener('cancel', e => { if (session?.busy) e.preventDefault(); });
  dlg.addEventListener('close', () => {
    // 旧弹窗的关闭事件可能晚于下一次打开。
    if (!dlg.open && session) invalidateHistoryDialog();
  });
  $('btn-hist-restore').addEventListener('click', () => void runAction('restore'));
  $('btn-hist-clear').addEventListener('click', () => void runAction('clear'));
}
