import { afterEach, expect, it, vi } from 'vitest';
import { createBlueEditor } from '../createEditor';

let host: ReturnType<typeof createBlueEditor> | undefined;

afterEach(() => {
  host?.destroy();
  host = undefined;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  document.body.replaceChildren();
});

function setup(markdown = '|甲|乙|\n| --- | --- |\n|一|二|') {
  const div = () => document.createElement('div');
  const tableBarEl = div();
  host = createBlueEditor({
    element: div(), scrollContainer: div(), slashMenuEl: div(), tableBarEl, bubbleBarEl: div(),
    getDocPath: () => null, isTypewriter: () => false, isFocusMode: () => false,
    onChange: vi.fn(), onSelectionChange: vi.fn(), onOpenCard: vi.fn(), onOpenLink: vi.fn(), onToast: vi.fn(),
  });
  host.setMarkdown(markdown);
  const { editor } = host;
  editor.view.setProps({ handleScrollToSelection: () => true });
  let cellPos = -1;
  editor.state.doc.descendants((node, pos) => {
    if (node.isText && node.text === '一') cellPos = pos;
  });
  expect(cellPos).toBeGreaterThan(0);
  editor.commands.setTextSelection(cellPos);
  return { editor, tableBarEl };
}

function button(tableBarEl: HTMLElement, title: string) {
  const btn = tableBarEl.querySelector<HTMLButtonElement>(`button[title="${title}"]`);
  expect(btn).not.toBeNull();
  return btn!;
}

function mouseDown(el: Element, init: MouseEventInit = {}) {
  const event = new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0, ...init });
  el.dispatchEvent(event);
  return event;
}

function dimensions(editor: ReturnType<typeof createBlueEditor>['editor']) {
  let rows = 0;
  let cells = 0;
  editor.state.doc.descendants(node => {
    if (node.type.name === 'tableRow') rows++;
    if (node.type.name === 'tableCell' || node.type.name === 'tableHeader') cells++;
  });
  return { rows, cols: rows ? cells / rows : 0 };
}

const nonLeftClicks: Array<[string, MouseEventInit]> = [
  ['右键', { button: 2 }],
  ['中键', { button: 1 }],
  ['Control+左键', { button: 0, ctrlKey: true }],
];

it.each(nonLeftClicks)('%s 点删行、删列不触发，也不拦截默认行为', (_name, init) => {
  const { editor, tableBarEl } = setup();
  expect(dimensions(editor)).toEqual({ rows: 2, cols: 2 });
  for (const title of ['删除当前行', '删除当前列']) {
    const event = mouseDown(button(tableBarEl, title), init);
    expect(event.defaultPrevented).toBe(false);
  }
  expect(dimensions(editor)).toEqual({ rows: 2, cols: 2 });
});

it.each(nonLeftClicks)('%s 点增删行列都不触发', (_name, init) => {
  const { editor, tableBarEl } = setup();
  for (const title of ['在上方插入行', '在下方插入行', '在左侧插入列', '在右侧插入列']) {
    const event = mouseDown(button(tableBarEl, title), init);
    expect(event.defaultPrevented).toBe(false);
  }
  expect(dimensions(editor)).toEqual({ rows: 2, cols: 2 });
});

it('正常左键增删行列继续生效', () => {
  const { editor, tableBarEl } = setup();
  const click = (title: string) => {
    const event = mouseDown(button(tableBarEl, title));
    expect(event.defaultPrevented).toBe(true);
  };
  click('在上方插入行');
  expect(dimensions(editor).rows).toBe(3);
  click('在下方插入行');
  expect(dimensions(editor).rows).toBe(4);
  click('在左侧插入列');
  expect(dimensions(editor).cols).toBe(3);
  click('在右侧插入列');
  expect(dimensions(editor).cols).toBe(4);
  click('删除当前行');
  expect(dimensions(editor).rows).toBe(3);
  click('删除当前列');
  expect(dimensions(editor).cols).toBe(3);
});

it.each(nonLeftClicks)('%s 点删表不进入确认、不删表，也不拦截默认行为', (_name, init) => {
  const { editor, tableBarEl } = setup();
  const del = button(tableBarEl, '删除整个表格');
  const event = mouseDown(del, init);
  expect(event.defaultPrevented).toBe(false);
  expect(del.textContent).toBe('删表');
  expect(del.classList.contains('confirming')).toBe(false);
  expect(editor.view.dom.querySelectorAll('table')).toHaveLength(1);
});

it('两次左键确认删表正常生效，期间右键、中键、Control+左键不改确认状态', () => {
  vi.useFakeTimers();
  const { editor, tableBarEl } = setup();
  const del = button(tableBarEl, '删除整个表格');

  const first = mouseDown(del);
  expect(first.defaultPrevented).toBe(true);
  expect(del.textContent).toBe('确认删表？');
  expect(del.classList.contains('confirming')).toBe(true);

  for (const [, init] of nonLeftClicks) {
    const event = mouseDown(del, init);
    expect(event.defaultPrevented).toBe(false);
    expect(del.textContent).toBe('确认删表？');
    expect(del.classList.contains('confirming')).toBe(true);
    expect(editor.view.dom.querySelectorAll('table')).toHaveLength(1);
  }

  // 右键其他操作按钮也不能把删表的确认状态清掉。
  const other = mouseDown(button(tableBarEl, '删除当前行'), { button: 2 });
  expect(other.defaultPrevented).toBe(false);
  expect(del.textContent).toBe('确认删表？');
  expect(dimensions(editor)).toEqual({ rows: 2, cols: 2 });

  const second = mouseDown(del);
  expect(second.defaultPrevented).toBe(true);
  expect(editor.view.dom.querySelectorAll('table')).toHaveLength(0);
  expect(del.textContent).toBe('删表');
});
