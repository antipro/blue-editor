import { afterEach, describe, expect, it, vi } from 'vitest';
import { undoDepth } from '@tiptap/pm/history';
import { createBlueEditor, type EditorHostOptions } from '../createEditor';
import { JUMP_FLASH_FADE, JUMP_FLASH_HOLD } from '../../ui/jumpFlash';

const hosts: ReturnType<typeof createBlueEditor>[] = [];
afterEach(() => {
  hosts.splice(0).forEach(host => host.destroy());
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.innerHTML = '';
});

function setup(options: Partial<EditorHostOptions> = {}) {
  const div = () => document.createElement('div');
  const scrollContainer = div(), onChange = vi.fn();
  const host = createBlueEditor({
    element: div(), scrollContainer, slashMenuEl: div(), tableBarEl: div(), bubbleBarEl: div(),
    getDocPath: () => '/docs/a.md', isTypewriter: () => false, isFocusMode: () => false,
    onChange, onSelectionChange: vi.fn(), onOpenCard: vi.fn(), onOpenLink: vi.fn(), onToast: vi.fn(), ...options,
  });
  hosts.push(host);
  const { editor } = host;
  vi.spyOn(editor.view, 'coordsAtPos').mockReturnValue({ left: 0, right: 1, top: 0, bottom: 20 });
  return { host, editor, view: editor.view, onChange };
}

const flashNode = (editor: ReturnType<typeof setup>['editor']) => editor.view.dom.querySelector('.jump-flash');
// 只统计带 jumpFlash 标记的事务，忽略编辑器内部其它无步骤的同步事务
const isJumpFlashTx = (tr: { getMeta(key: string): unknown }) => tr.getMeta('jumpFlash$') !== undefined;

describe('编辑器标题跳转高亮', () => {
  it('标题高亮依次 on / out / clear，三类事务都显式不进撤销历史', () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const { host, editor } = setup();
    host.setMarkdown('# First\n\n## Second\n\n## Third');
    const second = host.getHeadings().find(h => h.text === 'Second')!;
    const records: { history: unknown; steps: number }[] = [];
    editor.on('transaction', ({ transaction }) => {
      if (isJumpFlashTx(transaction)) records.push({ history: transaction.getMeta('addToHistory'), steps: transaction.steps.length });
    });
    host.flashHeading(second.pos);
    expect(flashNode(editor)?.textContent).toBe('Second');
    expect(flashNode(editor)?.classList.contains('jump-flash')).toBe(true);
    expect(flashNode(editor)?.classList.contains('jump-flash-out')).toBe(false);
    vi.advanceTimersByTime(JUMP_FLASH_HOLD);
    expect(flashNode(editor)?.classList.contains('jump-flash-out')).toBe(true);
    vi.advanceTimersByTime(JUMP_FLASH_FADE);
    expect(flashNode(editor)).toBeNull();
    expect(records).toHaveLength(3);
    for (const record of records) {
      expect(record.steps).toBe(0);
      expect(record.history).toBe(false);
    }
    expect(undoDepth(editor.state)).toBe(0);
  });

  it('非法位置、非整数与普通段落都安全返回，不抛 RangeError 也不点亮', () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const { host, editor } = setup();
    host.setMarkdown('# First\n\n## Second\n\n普通段落');
    const headings = host.getHeadings();
    const size = editor.state.doc.content.size;
    let paragraphPos = -1;
    editor.state.doc.descendants((node, pos) => {
      if (node.type.name === 'paragraph') paragraphPos = pos;
    });
    const bad: unknown[] = [-2, -1, NaN, Infinity, -Infinity, 1.5, 1e9, size, size + 5, null, undefined, '3'];
    for (const pos of bad) {
      expect(() => host.flashHeading(pos as number)).not.toThrow();
      expect(editor.view.dom.querySelectorAll('.jump-flash')).toHaveLength(0);
    }
    expect(() => host.flashHeading(paragraphPos)).not.toThrow();
    expect(editor.view.dom.querySelectorAll('.jump-flash')).toHaveLength(0);
    expect(() => host.flashHeading(headings[1].pos + 1)).not.toThrow();
    expect(editor.view.dom.querySelectorAll('.jump-flash')).toHaveLength(0);
    host.flashHeading(headings[1].pos);
    expect(flashNode(editor)?.textContent).toBe('Second');
  });

  it('切稿重建 EditorState 会取消旧定时器，不会在 800ms 后向新文档派发 out 事务', () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const { host, editor } = setup();
    host.setMarkdown('# First\n\n## Second\n\n## End');
    const second = host.getHeadings().find(h => h.text === 'Second')!;
    host.flashHeading(second.pos);
    expect(flashNode(editor)?.textContent).toBe('Second');
    // 两篇稿子的同名等长标题在编辑器里的位置相同
    host.setMarkdown('# First\n\n## Target\n\n## End');
    expect(flashNode(editor)).toBeNull();
    const records: unknown[] = [];
    editor.on('transaction', ({ transaction }) => { if (isJumpFlashTx(transaction)) records.push(transaction); });
    vi.advanceTimersByTime(JUMP_FLASH_HOLD + JUMP_FLASH_FADE + 100);
    expect(records).toHaveLength(0);
    expect(flashNode(editor)).toBeNull();
    // suspendDocument 同样清理
    host.flashHeading(host.getHeadings().find(h => h.text === 'Target')!.pos);
    expect(flashNode(editor)?.textContent).toBe('Target');
    host.suspendDocument();
    expect(flashNode(editor)).toBeNull();
    const afterSuspend: unknown[] = [];
    editor.on('transaction', ({ transaction }) => { if (isJumpFlashTx(transaction)) afterSuspend.push(transaction); });
    vi.advanceTimersByTime(JUMP_FLASH_HOLD + JUMP_FLASH_FADE + 100);
    expect(afterSuspend).toHaveLength(0);
  });

  it('clearJumpFlash 立即清除装饰并取消未触发的相位', () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const { host, editor } = setup();
    host.setMarkdown('# First\n\n## Second');
    const second = host.getHeadings().find(h => h.text === 'Second')!;
    host.flashHeading(second.pos);
    expect(flashNode(editor)).not.toBeNull();
    host.clearJumpFlash();
    expect(flashNode(editor)).toBeNull();
    const records: unknown[] = [];
    editor.on('transaction', ({ transaction }) => { if (isJumpFlashTx(transaction)) records.push(transaction); });
    vi.advanceTimersByTime(JUMP_FLASH_HOLD + JUMP_FLASH_FADE + 100);
    expect(records).toHaveLength(0);
  });

  it('宽限期内滚轮/指针/滚动键立刻打断，回车与宽限期内的滚动不误伤', () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const { host, editor } = setup();
    host.setMarkdown('# First\n\n## Second');
    const second = host.getHeadings().find(h => h.text === 'Second')!;
    const actions = [
      () => window.dispatchEvent(new Event('wheel')),
      () => window.dispatchEvent(new Event('touchmove')),
      () => window.dispatchEvent(new Event('pointerdown')),
      () => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'PageDown' })),
      () => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown' })),
      () => document.dispatchEvent(new Event('input', { bubbles: true })),
    ];
    for (const fire of actions) {
      host.flashHeading(second.pos);
      expect(flashNode(editor)).not.toBeNull();
      vi.advanceTimersByTime(40);
      fire();
      expect(flashNode(editor)).toBeNull();
      const records: unknown[] = [];
      editor.on('transaction', ({ transaction }) => { if (isJumpFlashTx(transaction)) records.push(transaction); });
      vi.advanceTimersByTime(JUMP_FLASH_HOLD + JUMP_FLASH_FADE + 100);
      expect(records).toHaveLength(0);
    }
    host.flashHeading(second.pos);
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
    window.dispatchEvent(new Event('scroll'));
    expect(flashNode(editor)).not.toBeNull();
    vi.advanceTimersByTime(150);
    window.dispatchEvent(new Event('scroll'));
    expect(flashNode(editor)).toBeNull();
  });

  it('destroy 后标题高亮打断监听全部移除，不再响应事件', () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const live = new Map<object, Set<string>>();
    const ids = new WeakMap<object, number>();
    let seq = 0;
    const lid = (listener: object) => {
      let id = ids.get(listener);
      if (!id) ids.set(listener, id = ++seq);
      return id;
    };
    const captureOf = (options?: boolean | AddEventListenerOptions) =>
      typeof options === 'boolean' ? options : !!options?.capture;
    const watched = new Set(['wheel', 'touchmove', 'pointerdown', 'keydown']);
    const track = (target: Window | Document, name: string, types: Set<string>) => {
      const add = target.addEventListener.bind(target);
      const remove = target.removeEventListener.bind(target);
      const liveSet = new Set<string>();
      live.set(target, liveSet);
      vi.spyOn(target, 'addEventListener').mockImplementation((type, listener, options) => {
        if (types.has(type)) liveSet.add(`${name}:${type}:${captureOf(options)}:${lid(listener as object)}`);
        add(type, listener, options);
      });
      vi.spyOn(target, 'removeEventListener').mockImplementation((type, listener, options) => {
        if (types.has(type)) liveSet.delete(`${name}:${type}:${captureOf(options)}:${lid(listener as object)}`);
        remove(type, listener, options);
      });
    };
    track(window, 'window', watched);
    track(document, 'document', new Set(['input']));
    const { host, editor } = setup();
    const before = new Set(live.get(window));
    expect(before.size).toBeGreaterThanOrEqual(4);
    host.setMarkdown('# First\n\n## Second');
    const second = host.getHeadings().find(h => h.text === 'Second')!;
    host.flashHeading(second.pos);
    expect(flashNode(editor)).not.toBeNull();
    host.destroy();
    expect(flashNode(editor)).toBeNull();
    expect(live.get(window)).toEqual(new Set());
    expect(live.get(document)).toEqual(new Set());
    expect(() => window.dispatchEvent(new Event('wheel'))).not.toThrow();
    expect(() => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'PageDown' }))).not.toThrow();
  });
});
