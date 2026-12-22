import { readFileSync } from 'node:fs';
import { NodeSelection } from '@tiptap/pm/state';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { $ } from '../../ui/dom';
import { createBlueEditor } from '../createEditor';

let host: ReturnType<typeof createBlueEditor> | undefined;
const cleanup: (() => void)[] = [];

afterEach(() => {
  host?.destroy();
  host = undefined;
  cleanup.splice(0).reverse().forEach((fn) => fn());
  document.body.replaceChildren();
  document.body.className = '';
  delete document.documentElement.dataset.skin;
  document.querySelectorAll('#blue-custom-theme-style, #blue-custom-css-style').forEach((el) => el.remove());
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.resetModules();
});

function setup(markdown: string) {
  const div = () => document.createElement('div');
  const tableBarEl = div();
  const bubbleBarEl = div();
  const onCard = vi.fn();
  host = createBlueEditor({
    element: div(),
    scrollContainer: div(),
    slashMenuEl: div(),
    tableBarEl,
    bubbleBarEl,
    getDocPath: () => null,
    isTypewriter: () => false,
    isFocusMode: () => false,
    onChange: vi.fn(),
    onSelectionChange: vi.fn(),
    onOpenCard: onCard,
    onOpenLink: vi.fn(),
    onToast: vi.fn(),
  });
  host.setMarkdown(markdown);
  const { editor } = host;
  editor.view.setProps({ handleScrollToSelection: () => true });
  vi.spyOn(editor.view, 'coordsAtPos').mockReturnValue(new DOMRect(50, 60, 5, 15));
  return { editor, bubbleBarEl, onCard };
}

function cardButton(bubbleBarEl: HTMLElement): HTMLButtonElement {
  const btn = bubbleBarEl.querySelector<HTMLButtonElement>('button[title="用选中文字生成分享卡片"]');
  expect(btn).not.toBeNull();
  return btn!;
}

function mouse(el: Element, type: string, init: MouseEventInit = {}): MouseEvent {
  const event = new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, ...init });
  el.dispatchEvent(event);
  return event;
}

function selectAcrossParagraphs(editor: ReturnType<typeof createBlueEditor>['editor']): void {
  const from = 1;
  const to = editor.state.doc.content.size - 1;
  editor.commands.setTextSelection({ from, to });
}

describe('正文选区浮动栏金句卡按钮', () => {
  it('左键按下只保留选区，松手后的 click 才取文并打开金句卡', () => {
    const { editor, bubbleBarEl, onCard } = setup('第一段金句文字\n\n第二段金句文字');
    selectAcrossParagraphs(editor);
    const btn = cardButton(bubbleBarEl);
    expect(btn.type).toBe('button');
    expect(bubbleBarEl.classList.contains('hidden')).toBe(false);
    const before = { from: editor.state.selection.from, to: editor.state.selection.to };

    const down = mouse(btn, 'mousedown', { button: 0, detail: 1 });
    expect(down.defaultPrevented).toBe(true);
    expect(onCard).not.toHaveBeenCalled();
    expect(bubbleBarEl.classList.contains('hidden')).toBe(false);
    expect(editor.state.selection.from).toBe(before.from);
    expect(editor.state.selection.to).toBe(before.to);

    mouse(btn, 'click', { button: 0, detail: 1 });
    expect(onCard).toHaveBeenCalledTimes(1);
    expect(onCard).toHaveBeenCalledWith('第一段金句文字\n第二段金句文字');
    expect(bubbleBarEl.classList.contains('hidden')).toBe(true);
  });

  it('点在按钮内部的文字 span 上冒泡到按钮也能触发', () => {
    const { editor, bubbleBarEl, onCard } = setup('第一段金句文字\n\n第二段金句文字');
    selectAcrossParagraphs(editor);
    const span = cardButton(bubbleBarEl).querySelector('span');
    expect(span).not.toBeNull();

    const down = mouse(span!, 'mousedown', { button: 0, detail: 1 });
    expect(down.defaultPrevented).toBe(true);
    expect(onCard).not.toHaveBeenCalled();
    expect(bubbleBarEl.classList.contains('hidden')).toBe(false);

    mouse(span!, 'click', { button: 0, detail: 1 });
    expect(onCard).toHaveBeenCalledTimes(1);
    expect(onCard).toHaveBeenCalledWith('第一段金句文字\n第二段金句文字');
    expect(bubbleBarEl.classList.contains('hidden')).toBe(true);
  });

  it('右键按下与拖出按钮不触发 click 都不会误开金句卡', () => {
    const { editor, bubbleBarEl, onCard } = setup('第一段金句文字\n\n第二段金句文字');
    selectAcrossParagraphs(editor);
    const btn = cardButton(bubbleBarEl);

    const rightDown = mouse(btn, 'mousedown', { button: 2, detail: 1 });
    expect(rightDown.defaultPrevented).toBe(false);
    expect(onCard).not.toHaveBeenCalled();
    expect(bubbleBarEl.classList.contains('hidden')).toBe(false);

    const leftDown = mouse(btn, 'mousedown', { button: 0, detail: 1 });
    expect(leftDown.defaultPrevented).toBe(true);
    document.body.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, button: 0, detail: 1 }));
    expect(onCard).not.toHaveBeenCalled();
    expect(bubbleBarEl.classList.contains('hidden')).toBe(false);
  });

  it('选区变空后点击不打开金句卡', () => {
    const { editor, bubbleBarEl, onCard } = setup('第一段金句文字\n\n第二段金句文字');
    selectAcrossParagraphs(editor);
    const btn = cardButton(bubbleBarEl);

    editor.commands.setTextSelection(1);
    expect(editor.state.selection.empty).toBe(true);
    mouse(btn, 'mousedown', { button: 0, detail: 1 });
    mouse(btn, 'click', { button: 0, detail: 1 });
    expect(onCard).not.toHaveBeenCalled();
    expect(bubbleBarEl.classList.contains('hidden')).toBe(true);
  });

  it('选区变成节点选择后点击不打开金句卡', () => {
    const { editor, bubbleBarEl, onCard } = setup('前文\n\n---\n\n后文');
    let hrPos = -1;
    editor.state.doc.descendants((node, pos) => {
      if (node.type.name === 'horizontalRule') hrPos = pos;
    });
    expect(hrPos).toBeGreaterThanOrEqual(0);
    editor.view.dispatch(editor.state.tr.setSelection(NodeSelection.create(editor.state.doc, hrPos)));
    expect(editor.state.selection).toBeInstanceOf(NodeSelection);
    const btn = cardButton(bubbleBarEl);

    mouse(btn, 'mousedown', { button: 0, detail: 1 });
    mouse(btn, 'click', { button: 0, detail: 1 });
    expect(onCard).not.toHaveBeenCalled();
    expect(bubbleBarEl.classList.contains('hidden')).toBe(true);
  });

  it('选区只有空白字符时点击只收起浮动栏，不打开金句卡', () => {
    const { editor, bubbleBarEl, onCard } = setup('甲 乙');
    let spacePos = -1;
    editor.state.doc.descendants((node, pos) => {
      if (node.isText && node.text && spacePos < 0) {
        const index = node.text.indexOf(' ');
        if (index >= 0) spacePos = pos + index;
      }
    });
    expect(spacePos).toBeGreaterThanOrEqual(0);
    editor.commands.setTextSelection({ from: spacePos, to: spacePos + 1 });
    expect(editor.state.doc.textBetween(editor.state.selection.from, editor.state.selection.to, '\n')).toBe(' ');
    const btn = cardButton(bubbleBarEl);

    mouse(btn, 'mousedown', { button: 0, detail: 1 });
    mouse(btn, 'click', { button: 0, detail: 1 });
    expect(onCard).not.toHaveBeenCalled();
    expect(bubbleBarEl.classList.contains('hidden')).toBe(true);
  });

  it('键盘激活产生的 click（detail 为 0）也能正常打开金句卡', () => {
    const { editor, bubbleBarEl, onCard } = setup('第一段金句文字\n\n第二段金句文字');
    selectAcrossParagraphs(editor);
    const btn = cardButton(bubbleBarEl);

    const event = new MouseEvent('click', { bubbles: true, cancelable: true, detail: 0, button: 0 });
    btn.dispatchEvent(event);
    expect(event.detail).toBe(0);
    expect(onCard).toHaveBeenCalledTimes(1);
    expect(onCard).toHaveBeenCalledWith('第一段金句文字\n第二段金句文字');
    expect(bubbleBarEl.classList.contains('hidden')).toBe(true);
  });
});

describe('旧内核 closedby="any" 兜底关闭', () => {
  async function boot() {
    expect('closedBy' in HTMLDialogElement.prototype).toBe(false);
    const page = new DOMParser().parseFromString(readFileSync('index.html', 'utf8'), 'text/html');
    document.body.replaceChildren(...page.body.cloneNode(true).childNodes);
    document.querySelectorAll('dialog').forEach((dlg) => {
      dlg.showModal = () => { dlg.open = true; };
      dlg.close = () => { dlg.open = false; dlg.dispatchEvent(new Event('close')); };
    });
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
    vi.stubGlobal('requestAnimationFrame', () => 0);
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
    const media = Object.assign(new EventTarget(), { matches: false });
    vi.stubGlobal('matchMedia', () => media);
    const { bridge } = await import('../../services/bridge');
    vi.spyOn(bridge, 'settingsGet').mockResolvedValue({ autoSave: false, autoCheckUpdate: false });
    vi.spyOn(bridge, 'settingsSet').mockResolvedValue(undefined);
    vi.spyOn(bridge, 'consumeStartupFiles').mockResolvedValue([]);
    vi.spyOn(bridge, 'draftList').mockResolvedValue([]);
    vi.spyOn(bridge, 'draftSave').mockResolvedValue(undefined);
    vi.spyOn(bridge, 'draftClear').mockResolvedValue(undefined);
    vi.spyOn(bridge, 'themesList').mockResolvedValue([]);
    for (const target of [window as EventTarget, document as EventTarget]) {
      const add = target.addEventListener.bind(target);
      vi.spyOn(target, 'addEventListener').mockImplementation((type, listener, options) => {
        cleanup.push(() => target.removeEventListener(type, listener, options));
        add(type, listener, options);
      });
    }
    const win = window as unknown as { __blueV1?: { editor: ReturnType<typeof createBlueEditor> } };
    delete win.__blueV1;
    await import('../../main');
    await vi.waitFor(() => expect(win.__blueV1).toBeTruthy());
    cleanup.push(() => {
      win.__blueV1?.editor.destroy();
      delete win.__blueV1;
    });
    vi.useFakeTimers();
    const dialog = $<HTMLDialogElement>('publish-dialog');
    vi.spyOn(dialog, 'getBoundingClientRect').mockReturnValue(new DOMRect(100, 100, 400, 300));
    return { dialog };
  }

  const point = (type: string, init: PointerEventInit = {}) =>
    new PointerEvent(type, { bubbles: true, cancelable: true, isPrimary: true, button: 0, pointerId: 1, ...init });
  const OUT = { clientX: 20, clientY: 20 };
  const IN = { clientX: 200, clientY: 200 };

  it('首次点遮罩关闭后，再次打开仅有框外 pointerup 不会误关', async () => {
    const { dialog } = await boot();
    const down = (init: PointerEventInit = {}) => point('pointerdown', { ...OUT, ...init });
    const up = (init: PointerEventInit = {}) => point('pointerup', { ...OUT, ...init });

    dialog.showModal();
    expect(dialog.open).toBe(true);
    dialog.dispatchEvent(down());
    dialog.dispatchEvent(up());
    expect(dialog.open).toBe(false);

    // 重开后没有新的 pointerdown，仅有一个落在弹框外的 pointerup，不能误关。
    dialog.showModal();
    expect(dialog.open).toBe(true);
    dialog.dispatchEvent(up());
    expect(dialog.open).toBe(true);

    // 重开后重新从遮罩按下并松开仍能正常关闭。
    dialog.dispatchEvent(down());
    dialog.dispatchEvent(up());
    expect(dialog.open).toBe(false);
  });

  it('只认同一主指针从框外按下到框外松开，取消或切换状态后不误关', async () => {
    const { dialog } = await boot();
    const down = (init: PointerEventInit = {}) => point('pointerdown', { ...OUT, ...init });
    const up = (init: PointerEventInit = {}) => point('pointerup', { ...OUT, ...init });
    dialog.showModal();

    // 框外按下、框内松开
    dialog.dispatchEvent(down());
    dialog.dispatchEvent(point('pointerup', IN));
    expect(dialog.open).toBe(true);

    // 框内按下、框外松开
    dialog.dispatchEvent(point('pointerdown', IN));
    dialog.dispatchEvent(up());
    expect(dialog.open).toBe(true);

    // 不同指针在框外松开
    dialog.dispatchEvent(down({ pointerId: 1 }));
    dialog.dispatchEvent(up({ pointerId: 2 }));
    expect(dialog.open).toBe(true);

    // 右键、非主指针按下
    dialog.dispatchEvent(down({ button: 2 }));
    dialog.dispatchEvent(up());
    expect(dialog.open).toBe(true);
    dialog.dispatchEvent(down({ isPrimary: false }));
    dialog.dispatchEvent(up());
    expect(dialog.open).toBe(true);

    // 按下后触发 pointercancel，残留状态清空
    dialog.dispatchEvent(down());
    dialog.dispatchEvent(point('pointercancel'));
    dialog.dispatchEvent(up());
    expect(dialog.open).toBe(true);

    // 弹窗已关闭时按下不会记下状态，重新打开后框外松手不误关
    dialog.close();
    dialog.dispatchEvent(down());
    dialog.showModal();
    dialog.dispatchEvent(up());
    expect(dialog.open).toBe(true);

    // 临时切换 closedby="none" 时不允许点遮罩关闭，切回 any 后恢复
    dialog.setAttribute('closedby', 'none');
    dialog.dispatchEvent(down());
    dialog.dispatchEvent(up());
    expect(dialog.open).toBe(true);
    dialog.setAttribute('closedby', 'any');
    dialog.dispatchEvent(down());
    dialog.dispatchEvent(up());
    expect(dialog.open).toBe(false);
  });
});
