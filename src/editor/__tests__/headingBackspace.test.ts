import { afterEach, describe, expect, it, vi } from 'vitest';
import { createBlueEditor } from '../createEditor';
import { SlashMenuController } from '../slash';
import { initFindAndCmd, openCmdPalette, type FindCmdDeps } from '../../ui/findAndCmd';

vi.mock('../../ui/skinEngine', () => ({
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
vi.mock('../../ui/fileTree', () => ({
  closeTreeContextMenu: vi.fn(),
  closeWorkspaceDir: vi.fn(),
  getWorkspaceFilesFlat: () => [],
  hasWorkspaceDir: () => false,
}));

const hosts: ReturnType<typeof createBlueEditor>[] = [];
afterEach(() => {
  hosts.splice(0).forEach(host => host.destroy());
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

function setup(markdown: string) {
  const div = () => document.createElement('div');
  const slashMenuEl = div();
  const host = createBlueEditor({
    element: div(), scrollContainer: div(), slashMenuEl, tableBarEl: div(), bubbleBarEl: div(),
    getDocPath: () => '/docs/a.md', isTypewriter: () => false, isFocusMode: () => false,
    onChange: vi.fn(), onSelectionChange: vi.fn(), onOpenCard: vi.fn(), onOpenLink: vi.fn(), onToast: vi.fn(),
  });
  hosts.push(host);
  const { editor } = host;
  const view = editor.view;
  // jsdom 没有真实排版，浮动工具条和斜杠菜单定位所需的坐标用固定值兜底。
  vi.spyOn(view, 'coordsAtPos').mockReturnValue({ left: 0, right: 1, top: 0, bottom: 20 });
  host.setMarkdown(markdown);
  const press = (key: string, options: KeyboardEventInit = {}) => {
    const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...options });
    view.dom.dispatchEvent(event);
    return event;
  };
  return { host, editor, view, slashMenuEl, press };
}

type EditorLike = ReturnType<typeof createBlueEditor>['editor'];

function blockInfo(editor: EditorLike, index: number) {
  const node = editor.state.doc.child(index);
  return {
    type: node.type.name,
    level: node.type.name === 'heading' ? Number(node.attrs.level) : null,
    text: node.textContent,
  };
}

/** 把光标放到第一个标题（含引用块等容器里的标题）的最开头，返回光标位置 */
function cursorAtHeadingStart(editor: EditorLike): number {
  let target = -1;
  editor.state.doc.descendants((node, pos) => {
    if (target < 0 && node.type.name === 'heading') target = pos + 1;
  });
  expect(target).toBeGreaterThan(0);
  editor.commands.setTextSelection(target);
  return target;
}

describe('标题开头 Backspace 逐级退回', () => {
  it('H3 开头连按 Backspace 依次变为 H2 → H1 → 普通段落，文字不丢且光标仍在开头', () => {
    const { editor, press } = setup('### 标题文字\n\n后文');
    const start = cursorAtHeadingStart(editor);

    expect(press('Backspace').defaultPrevented).toBe(true);
    expect(blockInfo(editor, 0)).toEqual({ type: 'heading', level: 2, text: '标题文字' });
    expect(editor.state.selection.from).toBe(start);
    expect(editor.state.selection.$from.parentOffset).toBe(0);

    expect(press('Backspace').defaultPrevented).toBe(true);
    expect(blockInfo(editor, 0)).toEqual({ type: 'heading', level: 1, text: '标题文字' });
    expect(editor.state.selection.from).toBe(start);

    expect(press('Backspace').defaultPrevented).toBe(true);
    expect(blockInfo(editor, 0)).toEqual({ type: 'paragraph', level: null, text: '标题文字' });
    expect(editor.state.selection.from).toBe(start);
    expect(editor.state.selection.$from.parentOffset).toBe(0);

    // 已经是普通段落后不再接管，文档结构与后文保持不变
    expect(editor.state.doc.childCount).toBe(2);
    expect(blockInfo(editor, 1)).toEqual({ type: 'paragraph', level: null, text: '后文' });
  });

  it('H6 逐级退回：H6 → H5 → H4 → H3 → H2 → H1 → 普通段落', () => {
    const { editor, press } = setup('###### 六级标题');
    const start = cursorAtHeadingStart(editor);
    for (const level of [5, 4, 3, 2, 1]) {
      press('Backspace');
      expect(blockInfo(editor, 0)).toEqual({ type: 'heading', level, text: '六级标题' });
      expect(editor.state.selection.from).toBe(start);
      expect(editor.state.selection.$from.parentOffset).toBe(0);
    }
    press('Backspace');
    expect(blockInfo(editor, 0)).toEqual({ type: 'paragraph', level: null, text: '六级标题' });
    expect(editor.state.doc.childCount).toBe(1);
    expect(editor.state.selection.from).toBe(start);
  });

  it.each([
    ['文档第一块', '### 标题文字\n\n后文', 0, 1],
    ['前面有段落', '前文\n\n### 标题文字\n\n后文', 1, 0],
  ])('%s：退回只改标题自身，绝不并入上一段或丢掉后面内容', (_name, markdown, headingIndex, prevIndex) => {
    const { editor, press } = setup(markdown);
    const total = editor.state.doc.childCount;
    const start = cursorAtHeadingStart(editor);
    for (const expected of [{ type: 'heading', level: 2 }, { type: 'heading', level: 1 }, { type: 'paragraph', level: null }]) {
      press('Backspace');
      expect(editor.state.doc.childCount).toBe(total);
      expect(blockInfo(editor, headingIndex)).toEqual({ ...expected, text: '标题文字' });
      expect(editor.state.selection.from).toBe(start);
      if (markdown.startsWith('前文')) {
        expect(blockInfo(editor, prevIndex)).toEqual({ type: 'paragraph', level: null, text: '前文' });
      }
      expect(blockInfo(editor, headingIndex + 1)).toEqual({ type: 'paragraph', level: null, text: '后文' });
    }
  });

  it('每一步都可一步 Undo 恢复原级别', () => {
    const { editor, press } = setup('### 标题文字\n\n后文');
    cursorAtHeadingStart(editor);

    press('Backspace');
    expect(blockInfo(editor, 0)).toMatchObject({ type: 'heading', level: 2 });
    editor.commands.undo();
    expect(blockInfo(editor, 0)).toEqual({ type: 'heading', level: 3, text: '标题文字' });

    press('Backspace');
    press('Backspace');
    expect(blockInfo(editor, 0)).toMatchObject({ type: 'heading', level: 1 });
    // 只撤回最近一步：H1 回到 H2，而不是一路回到 H3
    editor.commands.undo();
    expect(blockInfo(editor, 0)).toEqual({ type: 'heading', level: 2, text: '标题文字' });

    press('Backspace');
    press('Backspace');
    expect(blockInfo(editor, 0)).toMatchObject({ type: 'paragraph', text: '标题文字' });
    editor.commands.undo();
    expect(blockInfo(editor, 0)).toEqual({ type: 'heading', level: 1, text: '标题文字' });
    expect(editor.state.doc.childCount).toBe(2);
  });

  it('光标不在标题开头时不降级，交还原生 Backspace', () => {
    const { editor, press } = setup('### 标题文字\n\n后文');
    // 标题内容从 1 开始，放到「标题」之后
    editor.commands.setTextSelection(3);
    const event = press('Backspace');
    expect(blockInfo(editor, 0)).toEqual({ type: 'heading', level: 3, text: '标题文字' });
    expect(editor.state.selection.from).toBe(3);
    expect(event.defaultPrevented).toBe(false);
  });

  it('选区非空时正常删除选区文字，不把标题降级', () => {
    const { editor, press } = setup('### 标题文字\n\n后文');
    // 选中「题文」
    editor.commands.setTextSelection({ from: 2, to: 4 });
    const event = press('Backspace');
    expect(event.defaultPrevented).toBe(true);
    expect(blockInfo(editor, 0)).toEqual({ type: 'heading', level: 3, text: '标字' });
    expect(editor.state.selection.empty).toBe(true);
  });

  it('输入法组词态不降级', () => {
    const { editor, view, press } = setup('### 标题文字\n\n后文');
    cursorAtHeadingStart(editor);
    vi.spyOn(view, 'composing', 'get').mockReturnValue(true);
    const event = press('Backspace');
    expect(blockInfo(editor, 0)).toEqual({ type: 'heading', level: 3, text: '标题文字' });
    expect(event.defaultPrevented).toBe(false);
  });

  it('输入法按键事件先于 view.composing 到达时不降级，也不拦截默认行为', () => {
    const { editor, press } = setup('### 标题文字\n\n后文');
    cursorAtHeadingStart(editor);
    // 模拟 isComposing 事件与尚未更新的 view.composing 短暂不同步。
    const composing = press('Backspace', { isComposing: true });
    expect(composing.defaultPrevented).toBe(false);
    expect(blockInfo(editor, 0)).toEqual({ type: 'heading', level: 3, text: '标题文字' });
    // 部分浏览器在组词态只给出 keyCode === 229。
    const legacy = new KeyboardEvent('keydown', { key: 'Backspace', bubbles: true, cancelable: true });
    Object.defineProperty(legacy, 'keyCode', { value: 229 });
    editor.view.dom.dispatchEvent(legacy);
    expect(legacy.defaultPrevented).toBe(false);
    expect(blockInfo(editor, 0)).toEqual({ type: 'heading', level: 3, text: '标题文字' });
    // 紧接着的正常退格仍按原逻辑降级并拦截默认行为。
    expect(press('Backspace').defaultPrevented).toBe(true);
    expect(blockInfo(editor, 0)).toEqual({ type: 'heading', level: 2, text: '标题文字' });
  });

  it('输入法按键事件先于 view.composing 到达时，非首段标题既不降级也不并入前文', () => {
    const { editor, view, press } = setup('前文\n\n### 标题\n\n后文');
    cursorAtHeadingStart(editor);
    expect(view.composing).toBe(false);
    const expectUntouched = () => {
      expect(editor.state.doc.childCount).toBe(3);
      expect(blockInfo(editor, 0)).toEqual({ type: 'paragraph', level: null, text: '前文' });
      expect(blockInfo(editor, 1)).toEqual({ type: 'heading', level: 3, text: '标题' });
      expect(blockInfo(editor, 2)).toEqual({ type: 'paragraph', level: null, text: '后文' });
    };
    // isComposing=true 且 view.composing 还没来得及翻转：交还输入法默认行为，不能触发 joinBackward。
    const composing = press('Backspace', { isComposing: true });
    expect(composing.defaultPrevented).toBe(false);
    expectUntouched();
    // 部分浏览器在组词态只给出 keyCode === 229。
    const legacy = new KeyboardEvent('keydown', { key: 'Backspace', bubbles: true, cancelable: true });
    Object.defineProperty(legacy, 'keyCode', { value: 229 });
    view.dom.dispatchEvent(legacy);
    expect(legacy.defaultPrevented).toBe(false);
    expectUntouched();
    // 输入法按键结束后恢复正常退格：只降级标题自身，仍不并入前文。
    const normal = press('Backspace');
    expect(normal.defaultPrevented).toBe(true);
    expect(editor.state.doc.childCount).toBe(3);
    expect(blockInfo(editor, 0)).toEqual({ type: 'paragraph', level: null, text: '前文' });
    expect(blockInfo(editor, 1)).toEqual({ type: 'heading', level: 2, text: '标题' });
    expect(blockInfo(editor, 2)).toEqual({ type: 'paragraph', level: null, text: '后文' });
  });

  it('标题退格后紧接着输入文字分两步撤销：先撤输入，再恢复标题级别', () => {
    const { editor, view, press } = setup('### 标题文字\n\n后文');
    cursorAtHeadingStart(editor);
    expect(press('Backspace').defaultPrevented).toBe(true);
    expect(blockInfo(editor, 0)).toEqual({ type: 'heading', level: 2, text: '标题文字' });
    // 模拟紧接在退格后立即键入 abc。
    view.dispatch(editor.state.tr.insertText('abc'));
    expect(blockInfo(editor, 0)).toEqual({ type: 'heading', level: 2, text: 'abc标题文字' });
    editor.commands.undo();
    expect(blockInfo(editor, 0)).toEqual({ type: 'heading', level: 2, text: '标题文字' });
    editor.commands.undo();
    expect(blockInfo(editor, 0)).toEqual({ type: 'heading', level: 3, text: '标题文字' });
    expect(editor.state.doc.childCount).toBe(2);
  });

  it('H1 退成普通段落后的输入也单独成一步撤销', () => {
    const { editor, view, press } = setup('# 标题文字\n\n后文');
    cursorAtHeadingStart(editor);
    expect(press('Backspace').defaultPrevented).toBe(true);
    expect(blockInfo(editor, 0)).toEqual({ type: 'paragraph', level: null, text: '标题文字' });
    view.dispatch(editor.state.tr.insertText('abc'));
    expect(blockInfo(editor, 0)).toEqual({ type: 'paragraph', level: null, text: 'abc标题文字' });
    editor.commands.undo();
    expect(blockInfo(editor, 0)).toEqual({ type: 'paragraph', level: null, text: '标题文字' });
    editor.commands.undo();
    expect(blockInfo(editor, 0)).toEqual({ type: 'heading', level: 1, text: '标题文字' });
  });

  it('不可编辑状态下不降级', () => {
    const { editor, press } = setup('### 标题文字');
    cursorAtHeadingStart(editor);
    editor.setEditable(false);
    press('Backspace');
    expect(blockInfo(editor, 0)).toEqual({ type: 'heading', level: 3, text: '标题文字' });
  });

  it('引用块内的标题退回时保留外层引用块', () => {
    const { editor, press } = setup('> ### 引用里的标题\n\n后文');
    const quote = () => editor.state.doc.child(0);
    const inner = () => quote().child(0);
    const start = cursorAtHeadingStart(editor);
    expect(quote().type.name).toBe('blockquote');

    press('Backspace');
    expect(quote().type.name).toBe('blockquote');
    expect(inner().type.name).toBe('heading');
    expect(inner().attrs.level).toBe(2);
    expect(inner().textContent).toBe('引用里的标题');
    expect(editor.state.selection.from).toBe(start);

    press('Backspace');
    expect(quote().type.name).toBe('blockquote');
    expect(inner().attrs.level).toBe(1);

    press('Backspace');
    expect(quote().type.name).toBe('blockquote');
    expect(inner().type.name).toBe('paragraph');
    expect(inner().textContent).toBe('引用里的标题');
    expect(editor.state.doc.childCount).toBe(2);
    expect(blockInfo(editor, 1)).toEqual({ type: 'paragraph', level: null, text: '后文' });
    expect(editor.state.selection.$from.parent.type.name).toBe('paragraph');
    expect(editor.state.selection.from).toBe(start);
  });

  it.each([1, 2, 3, 4, 5, 6])('Mod-Alt-%i 仍能把段落设为 %i 级标题', (level) => {
    const { editor, press } = setup('正文');
    editor.commands.setTextSelection(3);
    press(String(level), { ctrlKey: true, altKey: true });
    expect(blockInfo(editor, 0)).toEqual({ type: 'heading', level, text: '正文' });
  });

  it('### 加空格输入规则仍能把段落变成三级标题', () => {
    const { editor, view } = setup('');
    view.dispatch(editor.state.tr.insertText('###'));
    const pos = editor.state.selection.from;
    view.someProp('handleTextInput', fn => fn(view, pos, pos, ' ', () => editor.state.tr));
    expect(blockInfo(editor, 0)).toMatchObject({ type: 'heading', level: 3 });
  });
});

describe('命令面板标题级别命令', () => {
  function initDeps(editor: EditorLike, options: {
    sourceMode?: boolean;
    activeSource?: () => HTMLTextAreaElement | null;
  } = {}) {
    const toast = vi.fn();
    initFindAndCmd({
      isSourceMode: () => options.sourceMode ?? false,
      getActiveSourceInput: options.activeSource,
      getEditorHost: () => ({
        editor, getHeadings: () => [], scrollToPos: () => {}, showFindMatch: () => {},
      }),
      getSettings: () => ({}),
      showToast: toast,
      toggleSidebar: () => {}, switchSidebarPane: () => {}, toggleSplitPane: () => {}, toggleSourceMode: () => {},
      toggleImmersive: () => {}, togglePeek: () => {}, setImmersiveWing: () => {}, resetSplitRatio: () => {},
      setFocusMode: () => {}, isFocusMode: () => false, setTypewriterMode: () => {}, isTypewriterMode: () => false,
      stepEditorFontSize: () => {}, resetEditorFontSize: () => {}, toggleEditorFullWidth: () => {},
      resetSidebarAndEditorWidths: () => {}, runCnTypography: () => {}, copySelectionAsMarkdown: async () => {},
      openFileByPath: async () => ({}),
    } as unknown as FindCmdDeps);
    return toast;
  }

  function runCommand(query: string) {
    if (!document.getElementById('cmd-dialog')) {
      document.body.insertAdjacentHTML('beforeend',
        '<dialog id="cmd-dialog"><input id="cmd-input"><ul id="cmd-list"></ul></dialog>');
      const dlg = document.getElementById('cmd-dialog') as HTMLDialogElement;
      dlg.showModal = () => { dlg.open = true; };
      dlg.close = () => { dlg.open = false; };
    }
    openCmdPalette(query);
    const item = [...document.querySelectorAll<HTMLElement>('#cmd-list .cmd-item')]
      .find(el => el.textContent?.includes(query));
    expect(item).toBeTruthy();
    item!.click();
  }

  it('分屏右栏源码编辑时执行「设为四级标题」不改左栏正文，并提示切回左侧正文', () => {
    const { editor } = setup('第一段\n\n第二段');
    const splitSource = document.createElement('textarea');
    splitSource.value = '## 右栏第二段';
    editor.commands.setTextSelection(2);
    const toast = initDeps(editor, { activeSource: () => splitSource });
    runCommand('设为四级标题');
    expect(blockInfo(editor, 0)).toEqual({ type: 'paragraph', level: null, text: '第一段' });
    expect(blockInfo(editor, 1)).toEqual({ type: 'paragraph', level: null, text: '第二段' });
    expect(splitSource.value).toBe('## 右栏第二段');
    expect(toast).toHaveBeenCalledWith('请切回左侧正文后再修改标题级别');
  });

  it('源码模式下执行标题命令不改正文并提示切回左侧正文', () => {
    const { editor } = setup('## 第一段');
    editor.commands.setTextSelection(2);
    const toast = initDeps(editor, { sourceMode: true });
    runCommand('转为正文段落');
    expect(blockInfo(editor, 0)).toEqual({ type: 'heading', level: 2, text: '第一段' });
    expect(toast).toHaveBeenCalledWith('请切回左侧正文后再修改标题级别');
  });

  it('只读状态不执行标题命令', () => {
    const { editor } = setup('#### 标题');
    editor.commands.setTextSelection(2);
    const toast = initDeps(editor);
    editor.setEditable(false);
    runCommand('设为二级标题');
    expect(blockInfo(editor, 0)).toEqual({ type: 'heading', level: 4, text: '标题' });
    expect(toast).not.toHaveBeenCalled();
  });

  it('重复选择同一级标题仍保持该级别，转为正文段落可取消标题', () => {
    const { editor } = setup('#### 标题');
    editor.commands.setTextSelection(2);
    initDeps(editor);
    runCommand('设为四级标题');
    expect(blockInfo(editor, 0)).toEqual({ type: 'heading', level: 4, text: '标题' });
    runCommand('设为四级标题');
    expect(blockInfo(editor, 0)).toEqual({ type: 'heading', level: 4, text: '标题' });
    runCommand('设为二级标题');
    expect(blockInfo(editor, 0)).toEqual({ type: 'heading', level: 2, text: '标题' });
    runCommand('转为正文段落');
    expect(blockInfo(editor, 0)).toEqual({ type: 'paragraph', level: null, text: '标题' });
  });
});

describe('斜杠菜单标题项', () => {
  const titles = (el: HTMLElement) => [...el.querySelectorAll('.slash-title')].map(node => node.textContent);

  it('菜单包含 h1～h6 六个标题项', () => {
    const { editor, slashMenuEl } = setup('');
    const menu = new SlashMenuController(slashMenuEl, editor);
    editor.commands.insertContent('/');
    menu.update();
    expect(titles(slashMenuEl)).toEqual(expect.arrayContaining([
      '一级标题', '二级标题', '三级标题', '四级标题', '五级标题', '六级标题',
    ]));
  });

  it.each([
    [4, 'h4', 'siji', '四级标题', '####'],
    [5, 'h5', 'wuji', '五级标题', '#####'],
    [6, 'h6', 'liuji', '六级标题', '######'],
  ] as const)('输入 /h4～/h6 或拼音可筛选并插入对应标题', (level, query, pinyin, title, kbd) => {
    for (const typed of [query, pinyin]) {
      const { editor, slashMenuEl } = setup('');
      const menu = new SlashMenuController(slashMenuEl, editor);
      editor.commands.insertContent(`/${typed}`);
      menu.update();
      expect(titles(slashMenuEl)).toEqual([title]);
      expect(slashMenuEl.querySelector('.slash-kbd')?.textContent).toBe(kbd);
      if (typed === pinyin) continue;
      expect(menu.handleKeyDown(new KeyboardEvent('keydown', { key: 'Enter' }))).toBe(true);
      expect(blockInfo(editor, 0)).toMatchObject({ type: 'heading', level });
    }
  });
});
