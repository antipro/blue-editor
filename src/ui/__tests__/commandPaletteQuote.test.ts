import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createBlueEditor } from '../../editor/createEditor';
import { bindFindAndCmdEvents, initFindAndCmd, openCmdPalette, type FindCmdDeps } from '../findAndCmd';

vi.mock('../skinEngine', () => ({
  activateCustomTheme: vi.fn(),
  applyShowPublishButton: vi.fn(),
  applySkin: vi.fn(),
  captureAppearanceSnapshot: () => ({}),
  closeSkinPopover: vi.fn(),
  getCustomThemes: () => [],
  getDarkSkin: () => 'midnight',
  getLightSkin: () => 'porcelain',
  getThemeMode: () => 'light',
  previewBuiltInSkin: vi.fn(),
  previewCustomTheme: vi.fn(),
  resetCustomAppearance: vi.fn(),
  restoreAppearanceSnapshot: vi.fn(),
  setThemeMode: vi.fn(),
  toggleLightDarkSkin: vi.fn(),
}));
vi.mock('../fileTree', () => ({
  closeTreeContextMenu: vi.fn(),
  closeWorkspaceDir: vi.fn(),
  getWorkspaceFilesFlat: () => [],
  hasWorkspaceDir: () => false,
}));

const page = new DOMParser().parseFromString(readFileSync('index.html', 'utf8'), 'text/html');

// jsdom 未实现 Range 的布局方法，选区浮动条定位时会读取它。
if (typeof Range.prototype.getBoundingClientRect !== 'function') {
  Range.prototype.getBoundingClientRect = () => new DOMRect(0, 0, 0, 0);
}
const hosts: ReturnType<typeof createBlueEditor>[] = [];

beforeEach(() => {
  document.body.replaceChildren(...page.body.cloneNode(true).childNodes);
  document.querySelectorAll('dialog').forEach((dialog) => {
    dialog.showModal = () => { dialog.open = true; };
    dialog.close = () => { dialog.open = false; dialog.dispatchEvent(new Event('close')); };
  });
});

afterEach(() => {
  hosts.splice(0).forEach(host => host.destroy());
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

function setup(markdown: string) {
  const div = () => document.createElement('div');
  const onToast = vi.fn();
  const host = createBlueEditor({
    element: div(), scrollContainer: div(), slashMenuEl: div(), tableBarEl: div(), bubbleBarEl: div(),
    getDocPath: () => '/docs/a.md', isTypewriter: () => false, isFocusMode: () => false,
    onChange: vi.fn(), onSelectionChange: vi.fn(), onOpenCard: vi.fn(), onOpenLink: vi.fn(), onToast,
  });
  hosts.push(host);
  const { editor } = host;
  editor.view.setProps({ handleScrollToSelection: () => true });
  vi.spyOn(editor.view, 'coordsAtPos').mockReturnValue({ left: 0, right: 1, top: 0, bottom: 20 } as DOMRect);
  host.setMarkdown(markdown);
  return { editor, onToast };
}

function initDeps(editor: ReturnType<typeof createBlueEditor>['editor'], options: {
  sourceMode?: boolean;
  activeSource?: () => HTMLTextAreaElement | null;
  settings?: Record<string, unknown>;
  headings?: Array<{ level: number; text: string; pos: number }>;
  setOutlineDock?: (target: 'left' | 'right') => void;
} = {}) {
  const toast = vi.fn();
  const deps: Record<string, unknown> = {
    isSourceMode: () => options.sourceMode ?? false,
    getActiveSourceInput: options.activeSource,
    getActiveTabId: () => 'tab-1',
    getEditorHost: () => ({
      editor, getHeadings: () => options.headings ?? [], scrollToPos: () => {}, showFindMatch: () => {},
    }),
    getSettings: () => options.settings ?? {},
    showToast: toast,
    toggleSidebar: () => {}, switchSidebarPane: () => {}, toggleSplitPane: () => {}, toggleSourceMode: () => {},
    toggleImmersive: () => {}, togglePeek: () => {}, setImmersiveWing: () => {}, resetSplitRatio: () => {},
    setFocusMode: () => {}, isFocusMode: () => false, setTypewriterMode: () => {}, isTypewriterMode: () => false,
    stepEditorFontSize: () => {}, resetEditorFontSize: () => {}, toggleEditorFullWidth: () => {},
    resetSidebarAndEditorWidths: () => {}, runCnTypography: () => {}, copySelectionAsMarkdown: async () => {},
    openFileByPath: async () => ({}),
  };
  if (options.setOutlineDock) deps.setOutlineDock = options.setOutlineDock;
  initFindAndCmd(deps as unknown as FindCmdDeps);
  return toast;
}

function itemByTitle(title: string): HTMLElement | undefined {
  return [...document.querySelectorAll<HTMLElement>('#cmd-list .cmd-item')]
    .find(el => (el.querySelector('.cmd-item-title')?.textContent || '').trim() === title);
}

describe('命令面板「引用块」条目', () => {
  it('标明 Ctrl+Shift+B，点击后切换引用块且支持撤销', () => {
    const { editor } = setup('第一段\n\n第二段');
    editor.commands.setTextSelection({ from: 1, to: 3 });
    initDeps(editor);
    openCmdPalette('引用块');
    const item = itemByTitle('引用块');
    expect(item).toBeTruthy();
    expect(item!.querySelector('.cmd-item-kbd')?.textContent).toBe('Ctrl+Shift+B');
    expect(item!.querySelector('.cmd-item-sub')?.textContent).toContain('引用');

    item!.click();
    expect(document.querySelector<HTMLDialogElement>('#cmd-dialog')?.open).toBe(false);
    expect(editor.state.doc.child(0).type.name).toBe('blockquote');
    expect(editor.state.doc.child(0).textContent).toBe('第一段');
    expect(editor.state.doc.child(1).type.name).toBe('paragraph');

    editor.commands.undo();
    expect(editor.state.doc.child(0).type.name).toBe('paragraph');
  });

  it('源码模式下不误改正文，并提示切回左侧正文', () => {
    const { editor } = setup('第一段');
    editor.commands.setTextSelection({ from: 1, to: 3 });
    const toast = initDeps(editor, { sourceMode: true });
    openCmdPalette('引用块');
    itemByTitle('引用块')!.click();
    expect(editor.state.doc.child(0).type.name).toBe('paragraph');
    expect(toast).toHaveBeenCalledWith('请切回左侧正文后再切换引用块');
  });

  it('分屏右栏源码正在编辑时不误改左栏正文', () => {
    const { editor } = setup('第一段');
    editor.commands.setTextSelection({ from: 1, to: 3 });
    const splitSource = document.createElement('textarea');
    splitSource.value = '右栏源码';
    const toast = initDeps(editor, { activeSource: () => splitSource });
    openCmdPalette('引用块');
    itemByTitle('引用块')!.click();
    expect(editor.state.doc.child(0).type.name).toBe('paragraph');
    expect(splitSource.value).toBe('右栏源码');
    expect(toast).toHaveBeenCalledWith('请切回左侧正文后再切换引用块');
  });

  it('只读状态下执行引用块命令不改动文档也不弹提示', () => {
    const { editor } = setup('一段文字');
    editor.commands.setTextSelection({ from: 1, to: 3 });
    const toast = initDeps(editor);
    editor.setEditable(false);
    openCmdPalette('引用块');
    itemByTitle('引用块')!.click();
    expect(editor.state.doc.child(0).type.name).toBe('paragraph');
    expect(toast).not.toHaveBeenCalled();
  });

  it('光标在表格单元格内时与浮条一致地拒绝切换并轻提示，表格原样保留', () => {
    const { editor } = setup('| 列一 | 列二 |\n| --- | --- |\n| 单元格 | 内容 |');
    expect(editor.state.doc.firstChild?.type.name).toBe('table');
    let cellTextPos = -1;
    editor.state.doc.descendants((node, pos) => {
      if (cellTextPos < 0 && node.isText && node.text?.includes('单元格')) cellTextPos = pos + 1;
    });
    expect(cellTextPos).toBeGreaterThan(0);
    editor.commands.setTextSelection(cellTextPos);
    expect(editor.isActive('table')).toBe(true);
    const before = editor.state.doc.toJSON();
    const toast = initDeps(editor);
    openCmdPalette('引用块');
    itemByTitle('引用块')!.click();
    expect(toast).toHaveBeenCalledWith('表格内暂不支持切换引用块');
    expect(editor.state.doc.toJSON()).toEqual(before);
    expect(editor.isActive('blockquote')).toBe(false);
  });
});

describe('命令面板平台修饰键文案', () => {
  it('macOS 下「复制选区为 Markdown」说明与快捷键提示使用 ⌘ 而不是写死 Ctrl', () => {
    const { editor } = setup('正文');
    editor.commands.setTextSelection(2);
    initDeps(editor);
    Object.defineProperty(navigator, 'platform', { value: 'MacIntel', configurable: true });
    try {
      openCmdPalette('复制选区为 Markdown');
      const item = itemByTitle('复制选区为 Markdown');
      expect(item).toBeTruthy();
      const text = item!.textContent || '';
      expect(text).toContain('⌘+Alt+C');
      expect(text).not.toContain('Ctrl+Alt+C');
      expect(item!.querySelector('.cmd-item-kbd')?.textContent).toBe('源码 · ⌘+Alt+C');
    } finally {
      Reflect.deleteProperty(navigator, 'platform');
      document.querySelector<HTMLDialogElement>('#cmd-dialog')?.close();
    }
  });

  it('非 macOS 下「复制选区为 Markdown」使用 Ctrl', () => {
    const { editor } = setup('正文');
    editor.commands.setTextSelection(2);
    initDeps(editor);
    openCmdPalette('复制选区为 Markdown');
    const item = itemByTitle('复制选区为 Markdown');
    const text = item!.textContent || '';
    expect(text).toContain('Ctrl+Alt+C');
    expect(text).not.toContain('⌘');
    expect(item!.querySelector('.cmd-item-kbd')?.textContent).toBe('源码 · Ctrl+Alt+C');
    document.querySelector<HTMLDialogElement>('#cmd-dialog')?.close();
  });
});

describe('命令面板快捷键文案', () => {
  it('「转为正文段落」标明 Ctrl+Alt+0', () => {
    const { editor } = setup('## 标题');
    editor.commands.setTextSelection(2);
    initDeps(editor);
    openCmdPalette('转为正文段落');
    const item = itemByTitle('转为正文段落');
    expect(item).toBeTruthy();
    expect(item!.querySelector('.cmd-item-kbd')?.textContent).toBe('Ctrl+Alt+0');
    document.querySelector<HTMLDialogElement>('#cmd-dialog')?.close();
  });

  it('大纲停靠命令紧挨「大纲目录」按当前偏好切换名称，默认列表内可见且不影响原目录与标题命令', () => {
    const { editor } = setup('正文');
    editor.commands.setTextSelection(2);
    const headings = [{ level: 1, text: '第一章', pos: 1 }];
    const setOutlineDock = vi.fn();
    initDeps(editor, { settings: {}, headings, setOutlineDock });
    openCmdPalette();
    const items = [...document.querySelectorAll<HTMLElement>('#cmd-list .cmd-item')];
    expect(items.length).toBeLessThanOrEqual(37);
    const titles = items.map(el => el.querySelector('.cmd-item-title')?.textContent?.trim());
    expect(titles).toContain('大纲目录');
    expect(titles).toContain('大纲停靠到右侧');
    expect(titles).not.toContain('大纲收回左侧');
    // 紧挨着「大纲目录」之后新增一项
    expect(titles.indexOf('大纲停靠到右侧')).toBe(titles.indexOf('大纲目录') + 1);
    // 原有「跳转到：标题」命令仍在（带查询时完整列出）
    openCmdPalette('跳转到：第一章');
    expect(itemByTitle('跳转到：第一章')).toBeTruthy();
    document.querySelector<HTMLDialogElement>('#cmd-dialog')?.close();
    // 仅打开列表不会执行动作
    expect(setOutlineDock).not.toHaveBeenCalled();
    // 老的局部模拟对象未提供 setOutlineDock 时也能正常列出命令
    initDeps(editor, { settings: {} });
    openCmdPalette('大纲停靠到右侧');
    expect(itemByTitle('大纲停靠到右侧')).toBeTruthy();
    document.querySelector<HTMLDialogElement>('#cmd-dialog')?.close();
  });

  it('偏好为右侧时显示「大纲收回左侧」：点击与回车都先关弹窗再传明确目标方向', () => {
    const { editor } = setup('正文');
    editor.commands.setTextSelection(2);
    const setOutlineDock = vi.fn();
    initDeps(editor, { settings: { outlineDock: 'right' }, setOutlineDock });
    openCmdPalette('大纲收回左侧');
    const item = itemByTitle('大纲收回左侧');
    expect(item).toBeTruthy();
    expect(itemByTitle('大纲停靠到右侧')).toBeUndefined();
    const seenOpen: boolean[] = [];
    setOutlineDock.mockImplementation(() => { seenOpen.push(document.querySelector<HTMLDialogElement>('#cmd-dialog')!.open); });
    item!.click();
    expect(setOutlineDock).toHaveBeenCalledWith('left');
    expect(document.querySelector<HTMLDialogElement>('#cmd-dialog')?.open).toBe(false);
    expect(seenOpen).toEqual([false]);

    // 回车执行当前选中项
    openCmdPalette('大纲收回左侧');
    bindFindAndCmdEvents();
    const dialog = document.querySelector<HTMLDialogElement>('#cmd-dialog')!;
    const input = document.querySelector<HTMLInputElement>('#cmd-input')!;
    setOutlineDock.mockClear();
    const seenEnter: boolean[] = [];
    setOutlineDock.mockImplementation(() => { seenEnter.push(dialog.open); });
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    expect(setOutlineDock).toHaveBeenCalledWith('left');
    expect(dialog.open).toBe(false);
    expect(seenEnter).toEqual([false]);

    // 切换为左侧偏好后恢复显示「大纲停靠到右侧」，点击传 'right'
    initDeps(editor, { settings: { outlineDock: 'left' }, setOutlineDock });
    openCmdPalette('大纲');
    setOutlineDock.mockClear();
    itemByTitle('大纲停靠到右侧')!.click();
    expect(setOutlineDock).toHaveBeenCalledWith('right');
  });

  it('「复制选区为 Markdown」说明 Ctrl+Alt+C 仅在源码模式下生效，富文本正文里被代码块快捷键占用', () => {
    const { editor } = setup('正文');
    editor.commands.setTextSelection(2);
    initDeps(editor);
    openCmdPalette('复制选区为 Markdown');
    const item = itemByTitle('复制选区为 Markdown');
    expect(item).toBeTruthy();
    const text = item!.textContent || '';
    expect(text).toContain('Ctrl+Alt+C');
    expect(text).toContain('源码模式');
    expect(text).toContain('代码块快捷键占用');
    const kbd = item!.querySelector('.cmd-item-kbd')?.textContent || '';
    expect(kbd).toContain('源码');
    expect(kbd).toContain('Ctrl+Alt+C');
    document.querySelector<HTMLDialogElement>('#cmd-dialog')?.close();
  });
});
