import { afterEach, describe, expect, it, vi } from 'vitest';
import { undoDepth } from '@tiptap/pm/history';
import { createBlueEditor } from '../../editor/createEditor';
import { bridge } from '../../services/bridge';
import { bindHistoryDialogEvents, initHistoryDialog, invalidateHistoryDialog, openHistoryDialog, renderDiffHtml } from '../historyDialog';

afterEach(() => {
  vi.restoreAllMocks();
  document.body.replaceChildren();
});

function setup() {
  document.body.innerHTML = `<dialog id="history-dialog"><button data-close-dialog="history-dialog"></button>
    <div id="hist-list"></div><div id="hist-diff"></div>
    <button id="btn-hist-restore"></button><button id="btn-hist-clear"></button></dialog>`;
  const dlg = document.querySelector('dialog')!;
  dlg.showModal = () => { dlg.open = true; };
  dlg.close = () => { dlg.open = false; dlg.dispatchEvent(new Event('close')); };
  const tab = { id: 'a', path: '/a.md', title: 'a.md', locked: false };
  const onRestored = vi.fn();
  const showToast = vi.fn();
  const getMarkdown = vi.fn(() => '当前稿');
  initHistoryDialog({ isReadOnly: () => tab.locked, getActiveTab: () => tab, getMarkdown, onRestored, showToast, showConfirmDialog: async () => 'primary' });
  bindHistoryDialogEvents();
  const list = vi.spyOn(bridge, 'historyList').mockResolvedValue([{ ts: 20, size: 3 }, { ts: 10, size: 3 }]);
  const read = vi.spyOn(bridge, 'historyRead').mockImplementation(async (_, ts) => `旧稿${ts}`);
  const snap = vi.spyOn(bridge, 'historySnap').mockResolvedValue('saved');
  const clear = vi.spyOn(bridge, 'historyClear').mockResolvedValue(undefined);
  return { dlg, tab, onRestored, showToast, getMarkdown, list, read, snap, clear,
    restore: dlg.querySelector<HTMLButtonElement>('#btn-hist-restore')!,
    clearBtn: dlg.querySelector<HTMLButtonElement>('#btn-hist-clear')!,
    close: dlg.querySelector('button')!, diff: dlg.querySelector<HTMLElement>('#hist-diff')! };
}

describe('时光机', () => {
  it('先读出目标，再备份当前稿；备份期间不能连点或关闭', async () => {
    const { read, snap, restore, clearBtn, close, onRestored } = setup();
    await openHistoryDialog();
    read.mockClear();
    restore.click();
    expect([restore.disabled, clearBtn.disabled, close.disabled]).toEqual([true, true, true]);
    restore.click();
    await vi.waitFor(() => expect(onRestored).toHaveBeenCalledWith('旧稿20', 'a', '/a.md'));
    expect(read).toHaveBeenCalledTimes(1);
    expect(read.mock.invocationCallOrder[0]).toBeLessThan(snap.mock.invocationCallOrder[0]);
    expect(snap).toHaveBeenCalledWith('/a.md', '当前稿', 'backup');
    expect(onRestored).toHaveBeenCalledTimes(1);
  });

  it('M4 只读时允许查看历史，无法恢复，读取快照期间变只读也不备份', async () => {
    const { tab, restore, read, snap, onRestored, diff } = setup();
    tab.locked = true;
    await openHistoryDialog();
    expect(diff.textContent).toContain('旧稿20');
    expect(restore.disabled).toBe(true);
    expect(restore.textContent).toContain('退出只读审阅');
    restore.dispatchEvent(new MouseEvent('click'));
    expect(snap).not.toHaveBeenCalled();
    tab.locked = false;
    await openHistoryDialog();
    expect(restore.disabled).toBe(false);
    read.mockImplementationOnce(async () => { tab.locked = true; return '旧稿20'; });
    restore.click();
    await vi.waitFor(() => expect(restore.textContent).toContain('退出只读审阅'));
    expect(snap).not.toHaveBeenCalled();
    expect(onRestored).not.toHaveBeenCalled();
  });

  it('备份失败后正文不变，错误在弹窗内可见', async () => {
    const { snap, restore, onRestored, diff, dlg } = setup();
    snap.mockRejectedValue(new Error('空间不足'));
    await openHistoryDialog();
    restore.click();
    await vi.waitFor(() => expect(diff.textContent).toContain('备份当前稿失败'));
    expect(dlg.open).toBe(true);
    expect(restore.disabled).toBe(false);
    expect(onRestored).not.toHaveBeenCalled();
  });

  it('方向键切换到第二份，第一份预览迟到也不影响结果', async () => {
    const { read, diff, dlg } = setup();
    let finish!: (text: string) => void;
    read.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const opening = openHistoryDialog();
    await vi.waitFor(() => expect(read).toHaveBeenCalled());
    const items = dlg.querySelectorAll<HTMLButtonElement>('button.hist-item');
    expect(items[0].type).toBe('button');
    items[0].dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown' }));
    await vi.waitFor(() => expect(diff.textContent).toContain('旧稿10'));
    finish('迟到的第一份');
    await opening;
    expect(diff.textContent).not.toContain('迟到');
    expect(items[1].getAttribute('aria-pressed')).toBe('true');
    expect(document.activeElement).toBe(items[1]);
  });

  it.each(['关窗', '切走再切回', '切换标签', '路径改变', '重新打开'])('%s后旧恢复不生效', async kind => {
    const { restore, tab, snap, dlg, onRestored } = setup();
    let finish!: () => void;
    snap.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve('saved'); }));
    await openHistoryDialog();
    restore.click();
    await vi.waitFor(() => expect(snap).toHaveBeenCalled());
    if (kind === '关窗') dlg.close();
    if (kind === '切走再切回') invalidateHistoryDialog();
    if (kind === '切换标签') tab.id = 'b';
    if (kind === '路径改变') tab.path = '/b.md';
    if (kind === '重新打开') await openHistoryDialog();
    finish();
    await Promise.resolve();
    expect(onRestored).not.toHaveBeenCalled();
  });

  it('相同内容只显示提示，禁止恢复', async () => {
    const { read, diff, restore, clearBtn } = setup();
    read.mockResolvedValue('当前稿');
    await openHistoryDialog();
    expect(diff.textContent).toBe('与当前文档内容完全一致');
    expect(restore.disabled).toBe(true);
    expect(clearBtn.disabled).toBe(false);
  });

  it('空列表、列表读取失败、预览失败均禁用两个操作', async () => {
    const { read, list, diff, restore, clearBtn } = setup();
    list.mockResolvedValueOnce([]).mockRejectedValueOnce('无法读取');
    read.mockRejectedValueOnce('快照损坏');
    for (const text of ['还没有历史快照', '读取历史记录失败', '读取快照失败']) {
      await openHistoryDialog();
      expect(diff.textContent).toContain(text);
      expect(restore.disabled && clearBtn.disabled).toBe(true);
    }
  });

  it('清空中防连点，失败后可重试', async () => {
    const { clear, clearBtn, close, diff } = setup();
    clear.mockRejectedValue('无权限');
    await openHistoryDialog();
    clearBtn.click();
    clearBtn.click();
    expect(close.disabled).toBe(true);
    await vi.waitFor(() => expect(diff.textContent).toContain('清空历史失败'));
    expect(clear).toHaveBeenCalledTimes(1);
    expect(clearBtn.disabled).toBe(false);
  });
});

it('保留新增和删除的空行，只去掉末尾分片', () => {
  const view = document.createElement('div');
  renderDiffHtml(view, '甲\n乙\n', '甲\n\n乙\n');
  expect(view.querySelector('.add')?.textContent).toBe('+ ␣');
  expect(view.childElementCount).toBe(3);
  renderDiffHtml(view, '\n\n', '\n');
  expect(view.querySelector('.del')?.textContent).toBe('- ␣');
  expect(view.childElementCount).toBe(2);
});

it('大篇幅修改分批显示，展开后没有重复或遗漏', () => {
  const view = document.createElement('div');
  renderDiffHtml(view, '旧稿\n'.repeat(1500), '新稿\n'.repeat(1500));
  expect(view.querySelectorAll('.dl')).toHaveLength(1200);
  const more = view.querySelector('button')!;
  expect(more.textContent).toBe('展开剩余 1800 行');
  more.click();
  expect(more.textContent).toBe('展开剩余 600 行');
  more.click();
  expect(view.querySelectorAll('.del')).toHaveLength(1500);
  expect(view.querySelectorAll('.add')).toHaveLength(1500);
  expect(view.querySelector('button')).toBeNull();
});

it('整篇恢复独占一个撤销步骤，不吞掉紧邻的输入', () => {
  const div = () => document.createElement('div');
  const host = createBlueEditor({
    element: div(), scrollContainer: div(), slashMenuEl: div(), tableBarEl: div(), bubbleBarEl: div(),
    getDocPath: () => null, isTypewriter: () => false, isFocusMode: () => false,
    onChange: vi.fn(), onSelectionChange: vi.fn(), onOpenCard: vi.fn(), onOpenLink: vi.fn(), onToast: vi.fn(),
  });
  try {
    host.setMarkdown('# 原文\n\n_正文_');
    host.editor.commands.insertContent('刚刚输入');
    const before = host.editor.getJSON();
    const depth = undoDepth(host.editor.state);
    host.replaceMarkdownUndoable('## 历史稿\n\n- 列表');
    expect(host.editor.getText()).toContain('历史稿');
    expect(undoDepth(host.editor.state)).toBe(depth + 1);
    expect(host.editor.commands.undo()).toBe(true);
    expect(host.editor.getJSON()).toEqual(before);
    expect(host.editor.commands.undo()).toBe(true);
    expect(host.editor.getText()).not.toContain('刚刚输入');
  } finally {
    host.destroy();
  }
});
