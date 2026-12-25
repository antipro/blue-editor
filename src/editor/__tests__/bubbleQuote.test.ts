import { afterEach, describe, expect, it, vi } from 'vitest';
import { createBlueEditor } from '../createEditor';

let host: ReturnType<typeof createBlueEditor> | undefined;

afterEach(() => {
  host?.destroy();
  host = undefined;
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

function setup(markdown: string) {
  const div = () => document.createElement('div');
  const bubbleBarEl = div();
  host = createBlueEditor({
    element: div(),
    scrollContainer: div(),
    slashMenuEl: div(),
    tableBarEl: div(),
    bubbleBarEl,
    getDocPath: () => null,
    isTypewriter: () => false,
    isFocusMode: () => false,
    onChange: vi.fn(),
    onSelectionChange: vi.fn(),
    onOpenCard: vi.fn(),
    onOpenLink: vi.fn(),
    onToast: vi.fn(),
  });
  host.setMarkdown(markdown);
  const { editor } = host;
  editor.view.setProps({ handleScrollToSelection: () => true });
  vi.spyOn(editor.view, 'coordsAtPos').mockReturnValue(new DOMRect(50, 60, 5, 15));
  return { editor, view: editor.view, bubbleBarEl };
}

function quoteButton(bubbleBarEl: HTMLElement): HTMLButtonElement {
  const btn = bubbleBarEl.querySelector<HTMLButtonElement>('button[title="引用块 (Ctrl+Shift+B)"]');
  expect(btn).not.toBeNull();
  return btn!;
}

function mouse(el: Element, type: string, init: MouseEventInit = {}): MouseEvent {
  const event = new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, ...init });
  el.dispatchEvent(event);
  return event;
}

function press(view: ReturnType<typeof createBlueEditor>['editor']['view'], key: string, init: KeyboardEventInit = {}) {
  const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init });
  view.dom.dispatchEvent(event);
  return event;
}

describe('正文选区浮动栏「引用块」按钮', () => {
  it('左键按下切换引用块，保留选区且不收起浮条，可 Ctrl+Z 撤回', () => {
    const { editor, bubbleBarEl } = setup('第一段文字\n\n第二段文字');
    editor.commands.setTextSelection({ from: 1, to: 4 });
    const btn = quoteButton(bubbleBarEl);
    expect(btn.type).toBe('button');
    expect(btn.getAttribute('aria-label')).toBe('引用块 (Ctrl+Shift+B)');
    expect(bubbleBarEl.classList.contains('hidden')).toBe(false);
    const before = { from: editor.state.selection.from, to: editor.state.selection.to };
    const beforeText = editor.state.doc.textBetween(before.from, before.to, '\n');

    const down = mouse(btn, 'mousedown', { button: 0, detail: 1 });
    expect(down.defaultPrevented).toBe(true);
    expect(editor.state.doc.child(0).type.name).toBe('blockquote');
    expect(editor.state.doc.child(0).textContent).toBe('第一段文字');
    expect(editor.state.doc.child(1).type.name).toBe('paragraph');
    // 外层多了一层引用块节点，位置整体 +1，但选中的文字内容保持不变。
    expect(editor.state.selection.empty).toBe(false);
    expect(editor.state.doc.textBetween(editor.state.selection.from, editor.state.selection.to, '\n')).toBe(beforeText);
    expect(editor.state.selection.from).toBe(before.from + 1);
    expect(editor.state.selection.to).toBe(before.to + 1);
    expect(bubbleBarEl.classList.contains('hidden')).toBe(false);
    expect(btn.classList.contains('active')).toBe(true);
    expect(btn.getAttribute('aria-pressed')).toBe('true');

    editor.commands.undo();
    expect(editor.state.doc.child(0).type.name).toBe('paragraph');
    expect(editor.state.doc.child(0).textContent).toBe('第一段文字');
  });

  it('选区在引用块内时按钮高亮，再按一次取消引用块', () => {
    const { editor, bubbleBarEl } = setup('> 引用文字\n\n正文');
    editor.commands.setTextSelection({ from: 3, to: 5 });
    expect(editor.state.doc.child(0).type.name).toBe('blockquote');
    const btn = quoteButton(bubbleBarEl);
    expect(btn.classList.contains('active')).toBe(true);
    expect(btn.getAttribute('aria-pressed')).toBe('true');

    mouse(btn, 'mousedown', { button: 0, detail: 1 });
    expect(editor.state.doc.child(0).type.name).toBe('paragraph');
    expect(editor.state.doc.child(0).textContent).toBe('引用文字');
    expect(btn.classList.contains('active')).toBe(false);
    expect(btn.getAttribute('aria-pressed')).toBe('false');
  });

  it('不可编辑状态下点击按钮不改动文档', () => {
    const { editor, bubbleBarEl } = setup('一段文字');
    editor.commands.setTextSelection({ from: 1, to: 3 });
    const btn = quoteButton(bubbleBarEl);
    editor.setEditable(false);
    mouse(btn, 'mousedown', { button: 0, detail: 1 });
    expect(editor.state.doc.child(0).type.name).toBe('paragraph');
    expect(editor.state.doc.child(0).textContent).toBe('一段文字');
  });

  it('鼠标右键按下格式按钮不修改正文，也不拦截默认菜单', () => {
    const { editor, bubbleBarEl } = setup('一段文字');
    editor.commands.setTextSelection({ from: 1, to: 3 });
    const buttons = [
      bubbleBarEl.querySelector<HTMLButtonElement>('button[title="加粗 (Ctrl+B)"]')!,
      bubbleBarEl.querySelector<HTMLButtonElement>('button[title="斜体 (Ctrl+I)"]')!,
      bubbleBarEl.querySelector<HTMLButtonElement>('button[title="引用块 (Ctrl+Shift+B)"]')!,
    ];
    expect(buttons.every(Boolean)).toBe(true);
    const before = editor.state.doc.toJSON();
    for (const btn of buttons) {
      const down = mouse(btn, 'mousedown', { button: 2, detail: 1 });
      expect(down.defaultPrevented).toBe(false);
    }
    expect(editor.state.doc.toJSON()).toEqual(before);
    expect(editor.isActive('bold')).toBe(false);
    expect(editor.isActive('italic')).toBe(false);
    expect(editor.isActive('blockquote')).toBe(false);
    expect(editor.state.selection.from).toBe(1);
    expect(editor.state.selection.to).toBe(3);
  });

  it('macOS 下格式按钮的 title 与 aria-label 使用 ⌘ 修饰键', () => {
    Object.defineProperty(navigator, 'platform', { value: 'MacIntel', configurable: true });
    try {
      const { bubbleBarEl } = setup('一段文字');
      const quote = bubbleBarEl.querySelector<HTMLButtonElement>('button[aria-label="引用块 (⌘+Shift+B)"]');
      expect(quote).not.toBeNull();
      expect(quote!.title).toBe('引用块 (⌘+Shift+B)');
      expect(bubbleBarEl.querySelector<HTMLButtonElement>('button[title="加粗 (⌘+B)"]')).not.toBeNull();
      expect(bubbleBarEl.querySelector<HTMLButtonElement>('button[title="斜体 (⌘+I)"]')).not.toBeNull();
      expect(bubbleBarEl.textContent).not.toContain('Ctrl');
    } finally {
      Reflect.deleteProperty(navigator, 'platform');
    }
  });
});

describe('正文格式快捷键与帮助文档口径一致', () => {
  it('Mod-Shift-B 切换引用块', () => {
    const { editor, view } = setup('一段文字');
    editor.commands.setTextSelection({ from: 1, to: 3 });
    press(view, 'b', { ctrlKey: true, shiftKey: true });
    expect(editor.state.doc.child(0).type.name).toBe('blockquote');
  });

  it.each([
    ['7', 'orderedList'],
    ['8', 'bulletList'],
    ['9', 'taskList'],
  ])('Mod-Shift-%s 切换为 %s', (key, expected) => {
    const { editor, view } = setup('一项内容');
    editor.commands.setTextSelection(2);
    press(view, key, { ctrlKey: true, shiftKey: true });
    expect(editor.state.doc.child(0).type.name).toBe(expected);
  });

  it('Mod-Alt-0 把标题转为正文段落', () => {
    const { editor, view } = setup('## 标题文字');
    editor.commands.setTextSelection(2);
    press(view, '0', { ctrlKey: true, altKey: true });
    expect(editor.state.doc.child(0).type.name).toBe('paragraph');
    expect(editor.state.doc.child(0).textContent).toBe('标题文字');
  });

  it('Mod-Shift-S 在富文本正文里是删除线', () => {
    const { editor, view } = setup('一段文字');
    editor.commands.setTextSelection({ from: 1, to: 4 });
    press(view, 's', { ctrlKey: true, shiftKey: true });
    expect(editor.isActive('strike')).toBe(true);
  });

  it('Mod-Alt-C 在富文本正文里是代码块快捷键', () => {
    const { editor, view } = setup('一段文字');
    editor.commands.setTextSelection(2);
    press(view, 'c', { ctrlKey: true, altKey: true });
    expect(editor.state.doc.child(0).type.name).toBe('codeBlock');
  });
});
