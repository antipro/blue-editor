import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { createBlueEditor } from '../../editor/createEditor';
import type { AppSettings } from '../../services/bridge';
import { $ } from '../dom';
import { deferToDialog } from '../tabSafety';

const page = new DOMParser().parseFromString(readFileSync('index.html', 'utf8'), 'text/html');
const cleanup: (() => void)[] = [];
const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms);

function input(id: string, value: string) {
  const el = $<HTMLInputElement>(id);
  el.value = value;
  el.dispatchEvent(new Event('input'));
}

function press(args: KeyboardEventInit): KeyboardEvent {
  const event = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...args });
  window.dispatchEvent(event);
  return event;
}

beforeEach(() => {
  document.body.replaceChildren(...page.body.cloneNode(true).childNodes);
  document.querySelectorAll('dialog').forEach(dlg => {
    dlg.showModal = () => { dlg.open = true; };
    dlg.close = () => { dlg.open = false; dlg.dispatchEvent(new Event('close')); };
  });
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  vi.stubGlobal('requestAnimationFrame', () => 0);
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
  for (const target of [window as EventTarget, document as EventTarget]) {
    const add = target.addEventListener.bind(target);
    vi.spyOn(target, 'addEventListener').mockImplementation((type, listener, options) => {
      cleanup.push(() => target.removeEventListener(type, listener, options));
      add(type, listener, options);
    });
  }
});

afterEach(() => {
  cleanup.splice(0).reverse().forEach(fn => fn());
  document.body.replaceChildren();
  document.body.className = '';
  delete document.documentElement.dataset.skin;
  document.querySelectorAll('#blue-custom-theme-style, #blue-custom-css-style').forEach(el => el.remove());
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.resetModules();
});

type DebugApp = {
  editor: ReturnType<typeof createBlueEditor>;
  getMarkdown(): string;
  runCnTypography(): void;
};

type SetupOptions = {
  consumeStartupFiles?: () => Promise<string[]>;
};

async function setupApp(settingsGet: () => Promise<AppSettings>, options: SetupOptions = {}) {
  const media = Object.assign(new EventTarget(), { matches: false });
  vi.stubGlobal('matchMedia', () => media);
  const runtime = await import('../../services/bridge');
  const { bridge } = runtime;
  vi.spyOn(bridge, 'settingsGet').mockImplementation(settingsGet);
  vi.spyOn(bridge, 'settingsSet').mockResolvedValue(undefined);
  vi.spyOn(bridge, 'consumeStartupFiles').mockImplementation(options.consumeStartupFiles ?? (async () => []));
  vi.spyOn(bridge, 'draftList').mockResolvedValue([]);
  vi.spyOn(bridge, 'draftSave').mockResolvedValue(undefined);
  vi.spyOn(bridge, 'draftClear').mockResolvedValue(undefined);
  vi.spyOn(bridge, 'themesList').mockResolvedValue([]);
  let closeRequest: ((ev: { preventDefault: () => void }) => void | Promise<void>) | undefined;
  vi.spyOn(bridge, 'onWindowCloseRequested').mockImplementation(async cb => {
    closeRequest = cb;
    return () => {};
  });
  const windowDestroy = vi.spyOn(bridge, 'windowDestroy').mockResolvedValue(undefined);
  let menuAction: ((action: string) => void) | undefined;
  const onMenuAction = vi.spyOn(bridge, 'onMenuAction').mockImplementation(async cb => {
    menuAction = cb;
    return () => {};
  });
  const win = window as unknown as { __blueV1?: DebugApp };
  delete win.__blueV1;
  return {
    runtime,
    bridge,
    onMenuAction,
    win,
    windowDestroy,
    menuCaptured: () => !!menuAction,
    requestClose: async () => {
      await closeRequest?.({ preventDefault() {} });
    },
    emitMenuAction: (action: string) => {
      expect(menuAction).toBeTruthy();
      menuAction!(action);
    },
  };
}

async function finishBoot(win: { __blueV1?: DebugApp }): Promise<DebugApp> {
  await vi.waitFor(() => expect(win.__blueV1).toBeTruthy());
  const app = win.__blueV1!;
  app.editor.editor.view.setProps({ handleScrollToSelection: () => true });
  cleanup.push(() => app.editor.destroy());
  vi.useFakeTimers();
  return app;
}

async function boot(settings: AppSettings = {}) {
  const prefs = { autoSave: false, autoCheckUpdate: false, ...settings };
  const app = await setupApp(() => Promise.resolve(prefs));
  await import('../../main');
  const ready = await finishBoot(app.win);
  return { ...app, editor: ready.editor };
}

/** 启动卡在读取设置之前：此时菜单监听已注册，但设置与会话恢复尚未完成 */
async function bootBeforeReady() {
  let release!: (prefs: AppSettings) => void;
  const gate = new Promise<AppSettings>(resolve => { release = resolve; });
  const app = await setupApp(() => gate);
  await import('../../main');
  // 等设置读取开始后再返回：此时菜单监听与全局快捷键监听都已注册，启动流程正好卡在放行之前
  await vi.waitFor(() => expect(app.bridge.settingsGet).toHaveBeenCalled());
  return {
    ...app,
    async finish() {
      release({ autoSave: false, autoCheckUpdate: false });
      return finishBoot(app.win);
    },
  };
}

describe('全局打印快捷键 Ctrl+P / ⌘+P', () => {
  it.each(['ctrlKey', 'metaKey'])('%s+P 触发排版打印并阻止浏览器默认打印', async mod => {
    await boot();
    const print = vi.spyOn(window, 'print').mockImplementation(() => {});
    const event = press({ key: 'p', [mod]: true });
    expect(event.defaultPrevented).toBe(true);
    await tick();
    expect(print).toHaveBeenCalledOnce();
    expect($('publish-print')).toBeTruthy();
    expect(document.body.classList.contains('printing-article')).toBe(true);
    window.dispatchEvent(new Event('afterprint'));
    expect(document.getElementById('publish-print')).toBeNull();
    expect(document.body.classList.contains('printing-article')).toBe(false);
  });

  it.each(['ctrlKey', 'metaKey'])('%s+Shift+P 仍打开命令面板，不触发打印', async mod => {
    await boot();
    const print = vi.spyOn(window, 'print').mockImplementation(() => {});
    const event = press({ key: 'P', [mod]: true, shiftKey: true });
    await tick();
    expect(event.defaultPrevented).toBe(true);
    expect($<HTMLDialogElement>('cmd-dialog').open).toBe(true);
    expect(print).not.toHaveBeenCalled();
  });

  it.each(['ctrlKey', 'metaKey'])('%s+Alt+P 不误触发打印', async mod => {
    await boot();
    const print = vi.spyOn(window, 'print').mockImplementation(() => {});
    const event = press({ key: 'p', [mod]: true, altKey: true });
    await tick();
    expect(event.defaultPrevented).toBe(false);
    expect(print).not.toHaveBeenCalled();
  });

  it('输入法组词态按下 Ctrl/⌘+P 不触发打印', async () => {
    await boot();
    const print = vi.spyOn(window, 'print').mockImplementation(() => {});
    const composingEvent = press({ key: 'p', ctrlKey: true, isComposing: true });
    const keyCodeEvent = press({ key: 'p', metaKey: true, keyCode: 229 });
    await tick();
    expect(composingEvent.defaultPrevented).toBe(false);
    expect(keyCodeEvent.defaultPrevented).toBe(false);
    expect(print).not.toHaveBeenCalled();
  });

  it('弹窗打开时 deferToDialog 拦截 Ctrl/⌘+P，且不影响 Shift/Alt 组合与急救键', () => {
    document.body.innerHTML = '<dialog open><input></dialog>';
    for (const mod of ['ctrlKey', 'metaKey']) {
      const event = new KeyboardEvent('keydown', { key: 'p', [mod]: true, cancelable: true });
      expect(deferToDialog(event)).toBe(true);
      expect(event.defaultPrevented).toBe(true);
    }
    const shift = new KeyboardEvent('keydown', { key: 'P', ctrlKey: true, shiftKey: true, cancelable: true });
    expect(deferToDialog(shift)).toBe(true);
    expect(shift.defaultPrevented).toBe(false);
    const alt = new KeyboardEvent('keydown', { key: 'p', metaKey: true, altKey: true, cancelable: true });
    expect(deferToDialog(alt)).toBe(true);
    expect(alt.defaultPrevented).toBe(false);
  });

  it('弹窗打开时按 Ctrl/⌘+P 被拦截，不会触发打印', async () => {
    await boot();
    const print = vi.spyOn(window, 'print').mockImplementation(() => {});
    $<HTMLDialogElement>('settings-dialog').showModal();
    const event = press({ key: 'p', ctrlKey: true });
    await tick();
    expect(event.defaultPrevented).toBe(true);
    expect(print).not.toHaveBeenCalled();
  });

  it('400ms 内重复触发只打印一次，超过窗口后可再次打印', async () => {
    await boot();
    const print = vi.spyOn(window, 'print').mockImplementation(() => {});
    const { printCurrentDocument } = await import('../publishDialog');
    const first = printCurrentDocument();
    const second = printCurrentDocument();
    const third = printCurrentDocument();
    await tick();
    await Promise.all([first, second, third]);
    expect(print).toHaveBeenCalledOnce();
    window.dispatchEvent(new Event('afterprint'));
    await printCurrentDocument();
    expect(print).toHaveBeenCalledOnce();
    await tick(400);
    await printCurrentDocument();
    expect(print).toHaveBeenCalledTimes(2);
    window.dispatchEvent(new Event('afterprint'));
  });
});

describe('macOS 原生菜单转发 menu:action', () => {
  it('print：无弹窗时调用打印，有弹窗时忽略', async () => {
    const { emitMenuAction } = await boot();
    const print = vi.spyOn(window, 'print').mockImplementation(() => {});
    emitMenuAction('print');
    await tick();
    expect(print).toHaveBeenCalledOnce();
    window.dispatchEvent(new Event('afterprint'));
    await tick(400);
    $<HTMLDialogElement>('settings-dialog').showModal();
    emitMenuAction('print');
    await tick();
    expect(print).toHaveBeenCalledOnce();
    expect($('publish-print')).toBeNull();
  });

  it('settings：打开设置弹窗，重复动作不叠加', async () => {
    const { emitMenuAction } = await boot();
    emitMenuAction('settings');
    await tick();
    expect($<HTMLDialogElement>('settings-dialog').open).toBe(true);
    emitMenuAction('settings');
    await tick();
    expect($<HTMLDialogElement>('settings-dialog').open).toBe(true);
  });

  it('非 Tauri 环境 onMenuAction 返回空清理函数', async () => {
    const { bridge } = await import('../../services/bridge');
    const off = await bridge.onMenuAction(() => {});
    expect(typeof off).toBe('function');
    expect(() => off()).not.toThrow();
  });
});

describe('菜单动作与快捷键共用状态保护', () => {
  const tabCount = () => document.querySelectorAll('#tabbar .tab-item').length;

  it('公式浮层打开时拦住新建/打开/关闭标签/中文排版，打印与普通浮层不受影响', async () => {
    const { emitMenuAction, bridge, editor } = await boot();
    const pickOpenFile = vi.spyOn(bridge, 'pickOpenFile').mockResolvedValue(null);
    const app = (window as unknown as { __blueV1: DebugApp }).__blueV1;
    editor.editor.commands.setContent('<p>我用github写Python</p>');
    const before = app.getMarkdown();
    const pop = $('math-popover');
    expect(pop.getAttribute('role')).toBe('dialog');
    pop.classList.remove('hidden');
    $<HTMLTextAreaElement>('math-input').value = 'E=mc^2';

    emitMenuAction('new-tab');
    expect(tabCount()).toBe(1);
    emitMenuAction('open-file');
    expect(pickOpenFile).not.toHaveBeenCalled();
    emitMenuAction('close-tab');
    expect(tabCount()).toBe(1);
    emitMenuAction('cn-typography');
    expect(app.getMarkdown()).toBe(before);

    const print = vi.spyOn(window, 'print').mockImplementation(() => {});
    emitMenuAction('print');
    await tick();
    expect(print).toHaveBeenCalledOnce();
    window.dispatchEvent(new Event('afterprint'));

    // 同样是 role="dialog" 的写作偏好浮层不能误伤
    pop.classList.add('hidden');
    $('width-popover').classList.remove('hidden');
    emitMenuAction('new-tab');
    expect(tabCount()).toBe(2);
  });

  it('输入法组词期间中文排版不改写正文，组词结束后恢复', async () => {
    const { emitMenuAction, editor } = await boot();
    const app = (window as unknown as { __blueV1: DebugApp }).__blueV1;
    editor.editor.commands.setContent('<p>我用github写Python</p>');
    const before = app.getMarkdown();
    const scroll = $('wysiwyg-scroll');
    scroll.dispatchEvent(new Event('compositionstart', { bubbles: true }));
    try {
      emitMenuAction('cn-typography');
      expect(app.getMarkdown()).toBe(before);
      app.runCnTypography();
      expect(app.getMarkdown()).toBe(before);
    } finally {
      scroll.dispatchEvent(new Event('compositionend', { bubbles: true }));
    }
    await tick();
    emitMenuAction('cn-typography');
    expect(app.getMarkdown()).toContain('我用 GitHub 写 Python');
  });

  it('斜杠菜单打开时，大纲目录、新建标签与沉浸模式不执行', async () => {
    const { emitMenuAction } = await boot();
    $('slash-menu').classList.remove('hidden');
    emitMenuAction('outline');
    expect(document.querySelector<HTMLElement>('#immersive-peek-host .peek-menu')?.hidden).toBe(true);
    emitMenuAction('new-tab');
    expect(tabCount()).toBe(1);
    emitMenuAction('immersive');
    expect(document.body.classList.contains('immersive-mode')).toBe(false);
  });

  it('查找框聚焦时，大纲目录菜单不抢焦点', async () => {
    const { emitMenuAction } = await boot();
    emitMenuAction('find');
    expect($('findbar').classList.contains('hidden')).toBe(false);
    expect(document.activeElement?.id).toBe('find-input');
    emitMenuAction('outline');
    expect(document.querySelector<HTMLElement>('#immersive-peek-host .peek-menu')?.hidden).toBe(true);
  });

  it('原生 <dialog open> 弹窗打开时，新建/关闭标签等动作被忽略', async () => {
    const { emitMenuAction } = await boot();
    $<HTMLDialogElement>('settings-dialog').showModal();
    emitMenuAction('new-tab');
    emitMenuAction('close-tab');
    expect(tabCount()).toBe(1);
  });

  it('代码语言搜索框与 HTML 源码框内按快捷键规则拦截或放行菜单动作', async () => {
    const { emitMenuAction } = await boot();
    const print = vi.spyOn(window, 'print').mockImplementation(() => {});
    const langInput = document.createElement('input');
    langInput.className = 'code-lang-search';
    document.body.append(langInput);
    langInput.focus();
    try {
      emitMenuAction('new-tab');
      expect(tabCount()).toBe(1);
      emitMenuAction('print');
      await tick();
      expect(print).toHaveBeenCalledOnce();
      window.dispatchEvent(new Event('afterprint'));
      await tick(400);
    } finally {
      langInput.remove();
    }

    const rawHtml = document.createElement('textarea');
    rawHtml.className = 'raw-html-source';
    document.body.append(rawHtml);
    rawHtml.focus();
    try {
      emitMenuAction('new-tab');
      expect(tabCount()).toBe(1);
      emitMenuAction('source-mode');
      expect($('source-editor').classList.contains('hidden')).toBe(false);
    } finally {
      rawHtml.remove();
    }
  });

  it('启动设置与会话恢复完成前忽略依赖文档的菜单动作，完成后恢复', async () => {
    const app = await bootBeforeReady();
    const pickOpenFile = vi.spyOn(app.bridge, 'pickOpenFile').mockResolvedValue(null);
    const print = vi.spyOn(window, 'print').mockImplementation(() => {});
    app.emitMenuAction('new-tab');
    app.emitMenuAction('open-file');
    app.emitMenuAction('print');
    expect(tabCount()).toBe(0);
    expect(pickOpenFile).not.toHaveBeenCalled();
    expect(print).not.toHaveBeenCalled();
    await app.finish();
    expect(tabCount()).toBe(1);
    app.emitMenuAction('new-tab');
    expect(tabCount()).toBe(2);
  });

  it('consumeStartupFiles 失败时仍能完成启动，菜单动作和正常退出不被永久拦住', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const app = await setupApp(() => Promise.resolve({ autoSave: false, autoCheckUpdate: false }), {
      consumeStartupFiles: () => Promise.reject(new Error('读取启动文件失败')),
    });
    await import('../../main');
    await finishBoot(app.win);
    expect(error).toHaveBeenCalledWith('读取启动待打开文件失败：', expect.any(Error));
    expect(tabCount()).toBe(1);
    app.emitMenuAction('new-tab');
    expect(tabCount()).toBe(2);
    await app.requestClose();
    expect(app.windowDestroy).toHaveBeenCalledOnce();
  });

  it('启动流程中途抛错时同样放行启动标记，菜单动作和正常退出不被永久拦住', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const app = await setupApp(() => Promise.reject(new Error('读取设置失败')));
    await import('../../main');
    await vi.waitFor(() => expect(error).toHaveBeenCalledWith('启动失败：', expect.any(Error)));
    expect(tabCount()).toBe(0);
    app.emitMenuAction('new-tab');
    expect(tabCount()).toBe(1);
    await app.requestClose();
    expect(app.windowDestroy).toHaveBeenCalledOnce();
  });

  it('斜杠菜单打开时，按 Ctrl/⌘+N 或 Ctrl+W 不会新增或关闭标签，菜单自身按键不受影响', async () => {
    const { bridge } = await boot();
    const pickOpenFile = vi.spyOn(bridge, 'pickOpenFile').mockResolvedValue(null);
    $('slash-menu').classList.remove('hidden');
    const ctrlN = press({ key: 'n', ctrlKey: true });
    const metaN = press({ key: 'n', metaKey: true });
    const ctrlO = press({ key: 'o', ctrlKey: true });
    const ctrlW = press({ key: 'w', ctrlKey: true });
    expect(tabCount()).toBe(1);
    expect(pickOpenFile).not.toHaveBeenCalled();
    expect([ctrlN.defaultPrevented, metaN.defaultPrevented, ctrlO.defaultPrevented, ctrlW.defaultPrevented])
      .toEqual([true, true, true, true]);
    // 菜单自己的方向键、确认键与取消键不归文档快捷键管，不能被误拦
    for (const key of ['ArrowDown', 'ArrowUp', 'Enter', 'Tab', 'Escape']) {
      expect(press({ key }).defaultPrevented).toBe(false);
    }
    $('slash-menu').classList.add('hidden');
    press({ key: 'n', ctrlKey: true });
    expect(tabCount()).toBe(2);
  });

  it('公式浮层打开时，按 Ctrl/⌘+N 不会新增标签，确认与取消按键不被误拦', async () => {
    await boot();
    const pop = $('math-popover');
    pop.classList.remove('hidden');
    press({ key: 'n', ctrlKey: true });
    press({ key: 'n', metaKey: true });
    press({ key: 'w', ctrlKey: true });
    expect(tabCount()).toBe(1);
    expect(press({ key: 'Escape' }).defaultPrevented).toBe(false);
    expect(press({ key: 'Enter', ctrlKey: true }).defaultPrevented).toBe(false);
    pop.classList.add('hidden');
    press({ key: 'n', ctrlKey: true });
    expect(tabCount()).toBe(2);
  });

  it('启动恢复完成前，按 Ctrl/⌘+N 不会新增标签，完成后恢复', async () => {
    const app = await bootBeforeReady();
    expect(tabCount()).toBe(0);
    const ctrlN = press({ key: 'n', ctrlKey: true });
    const metaN = press({ key: 'n', metaKey: true });
    expect(ctrlN.defaultPrevented).toBe(true);
    expect(metaN.defaultPrevented).toBe(true);
    expect(tabCount()).toBe(0);
    expect(press({ key: 'Escape' }).defaultPrevented).toBe(false);
    await app.finish();
    expect(tabCount()).toBe(1);
    press({ key: 'n', ctrlKey: true });
    expect(tabCount()).toBe(2);
  });
});

describe('分屏选区分流', () => {
  function stubRangeRects() {
    // jsdom 没有实现 Range 的布局矩形方法，补上最小桩避免选区变化时气泡条定位报错
    const rect = { top: 0, bottom: 10, left: 0, right: 10, width: 10, height: 10 };
    for (const method of ['getClientRects', 'getBoundingClientRect'] as const) {
      const original = Object.getOwnPropertyDescriptor(Range.prototype, method);
      Object.defineProperty(Range.prototype, method, {
        configurable: true,
        value: () => (method === 'getClientRects' ? [rect] : rect),
      });
      cleanup.push(() => {
        if (original) Object.defineProperty(Range.prototype, method, original);
        else Reflect.deleteProperty(Range.prototype, method);
      });
    }
  }

  async function bootSplit() {
    const app = await boot();
    $('btn-split').click();
    const right = $<HTMLTextAreaElement>('split-source');
    input('split-source', '甲段落 **加粗** 乙段落');
    await tick();
    return { ...app, right };
  }

  it('左富文本右源码时，复制为 Markdown 与金句卡读取右侧源码选区', async () => {
    stubRangeRects();
    const { emitMenuAction, editor, right } = await bootSplit();
    const start = right.value.indexOf('**加粗**');
    expect(start).toBeGreaterThanOrEqual(0);
    right.focus();
    right.setSelectionRange(start, start + '**加粗**'.length);
    expect(document.activeElement).toBe(right);
    // 左侧富文本同时保留另一处选区，不能误读左侧
    editor.editor.commands.setTextSelection({ from: 1, to: 3 });
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { clipboard: { writeText } });

    emitMenuAction('copy-md');
    await tick();
    expect(writeText).toHaveBeenCalledWith('**加粗**');
    emitMenuAction('publish-card');
    await tick();
    expect($<HTMLTextAreaElement>('card-text').value).toBe('**加粗**');
  });

  it('右侧源码未选中而左侧富文本有选区时，仍读取左侧富文本选区', async () => {
    stubRangeRects();
    const { emitMenuAction, editor, right } = await bootSplit();
    right.focus();
    right.setSelectionRange(0, 0);
    right.blur();
    editor.editor.view.focus();
    editor.editor.commands.setTextSelection({ from: 1, to: 3 });
    expect(document.activeElement).not.toBe(right);
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { clipboard: { writeText } });

    emitMenuAction('copy-md');
    await tick();
    expect(writeText).toHaveBeenCalledWith('甲段');
    emitMenuAction('publish-card');
    await tick();
    expect($<HTMLTextAreaElement>('card-text').value).toBe('甲段');
  });
});

describe('打印快照覆盖所见即所得、源码与分屏', () => {
  it.each(['所见即所得', '源码', '分屏'])('%s模式复用 printSnapshot 输出排版正文', async mode => {
    await boot();
    const print = vi.spyOn(window, 'print').mockImplementation(() => {});
    const { printCurrentDocument } = await import('../publishDialog');
    $('btn-source').click();
    input('source-editor', '## 最新正文');
    if (mode !== '源码') $('btn-source').click();
    if (mode === '分屏') {
      $('btn-split').click();
      input('split-source', '## 右栏新稿');
    }
    await printCurrentDocument();
    expect(print).toHaveBeenCalledOnce();
    expect(document.body.classList.contains('printing-article')).toBe(true);
    const sheet = $('publish-print');
    expect(sheet.querySelector('.doc h2')?.textContent).toBe(mode === '分屏' ? '右栏新稿' : '最新正文');
    expect(sheet.querySelector('textarea')).toBeNull();
    expect(sheet.querySelector('style')?.media).toBe('print');
    window.dispatchEvent(new Event('afterprint'));
    expect(document.getElementById('publish-print')).toBeNull();
    expect(document.body.classList.contains('printing-article')).toBe(false);
  });

  it('空文档提示没有可打印内容，不弹出系统打印', async () => {
    await boot();
    const print = vi.spyOn(window, 'print').mockImplementation(() => {});
    const { printCurrentDocument } = await import('../publishDialog');
    $('btn-source').click();
    input('source-editor', '   ');
    await printCurrentDocument();
    expect(print).not.toHaveBeenCalled();
    expect($('toast').textContent).toBe('当前文档为空，暂无可打印内容');
  });

  it('打印抛错时提示失败并清理临时快照', async () => {
    await boot();
    vi.spyOn(window, 'print').mockImplementationOnce(() => { throw new Error('打印失败'); });
    const { printCurrentDocument } = await import('../publishDialog');
    await printCurrentDocument();
    expect($('toast').textContent).toBe('无法打印，请检查系统打印设置后重试');
    expect(document.getElementById('publish-print')).toBeNull();
    expect(document.body.classList.contains('printing-article')).toBe(false);
  });
});

describe('打印准备超时与系统打印异步拒绝', () => {
  it('图片解码永不返回时超时清理快照并释放锁，迟到的旧解码不再调起打印', async ({ onTestFinished }) => {
    await boot();
    let resolveDecode!: () => void;
    const original = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, 'decode');
    Object.defineProperty(HTMLImageElement.prototype, 'decode', {
      configurable: true,
      writable: true,
      value: () => new Promise<void>(resolve => { resolveDecode = resolve; }),
    });
    onTestFinished(() => {
      if (original) Object.defineProperty(HTMLImageElement.prototype, 'decode', original);
      else Reflect.deleteProperty(HTMLImageElement.prototype, 'decode');
    });
    const print = vi.spyOn(window, 'print').mockImplementation(() => {});
    const { printCurrentDocument } = await import('../publishDialog');
    $('btn-source').click();
    input('source-editor', '![图](https://example.com/a.png)\n\n正文');
    const first = printCurrentDocument();
    await tick();
    expect($('publish-print')).toBeTruthy();
    expect(resolveDecode).toBeTypeOf('function');
    expect(document.body.classList.contains('printing-article')).toBe(true);
    expect(print).not.toHaveBeenCalled();
    // 准备阶段 10 秒超时：提交等待结束、清理快照与打印态、提示超时并释放打印锁。
    await tick(10_000);
    await first;
    expect(document.getElementById('publish-print')).toBeNull();
    expect(document.body.classList.contains('printing-article')).toBe(false);
    expect($('toast').textContent).toBe('图片加载超时，已取消本次打印，请稍后重试');
    expect(print).not.toHaveBeenCalled();
    // 换成纯文字文档后立即按 Ctrl+P 能正常调起打印。
    input('source-editor', '纯文字正文');
    const retry = press({ key: 'p', ctrlKey: true });
    expect(retry.defaultPrevented).toBe(true);
    await tick();
    expect(print).toHaveBeenCalledOnce();
    expect($('publish-print')?.textContent).toContain('纯文字正文');
    window.dispatchEvent(new Event('afterprint'));
    expect(document.getElementById('publish-print')).toBeNull();
    // 迟到的旧图片解码完成后，不能再调起打印或重建快照。
    resolveDecode();
    await tick();
    expect(print).toHaveBeenCalledOnce();
    expect(document.getElementById('publish-print')).toBeNull();
    expect(document.body.classList.contains('printing-article')).toBe(false);
  });

  it('上一轮迟到的 afterprint 不会清掉新一轮图片解码期间的准备超时', async ({ onTestFinished }) => {
    await boot();
    let resolveDecode!: () => void;
    const original = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, 'decode');
    Object.defineProperty(HTMLImageElement.prototype, 'decode', {
      configurable: true,
      writable: true,
      value: () => new Promise<void>(resolve => { resolveDecode = resolve; }),
    });
    onTestFinished(() => {
      if (original) Object.defineProperty(HTMLImageElement.prototype, 'decode', original);
      else Reflect.deleteProperty(HTMLImageElement.prototype, 'decode');
    });
    const print = vi.spyOn(window, 'print').mockImplementation(() => {});
    const { printCurrentDocument } = await import('../publishDialog');
    $('btn-source').click();
    // 第一轮纯文字打印已进入系统打印阶段，但 afterprint 还没回来。
    input('source-editor', '第一轮正文');
    await printCurrentDocument();
    await tick();
    expect(print).toHaveBeenCalledOnce();
    expect($('publish-print')?.textContent).toContain('第一轮正文');
    // 过了防重入窗口，第二轮图片文档卡在永不返回的解码上。
    await tick(400);
    input('source-editor', '![图](https://example.com/a.png)\n\n第二轮正文');
    const second = printCurrentDocument();
    await tick();
    expect($('publish-print')?.textContent).toContain('第二轮正文');
    expect(resolveDecode).toBeTypeOf('function');
    expect(document.body.classList.contains('printing-article')).toBe(true);
    expect(print).toHaveBeenCalledOnce();
    // 上一轮的 afterprint 迟到：不能清掉新一轮的快照，也不能清掉它的 10 秒准备超时。
    window.dispatchEvent(new Event('afterprint'));
    expect($('publish-print')?.textContent).toContain('第二轮正文');
    expect(document.body.classList.contains('printing-article')).toBe(true);
    await tick(10_000);
    await second;
    expect(document.getElementById('publish-print')).toBeNull();
    expect(document.body.classList.contains('printing-article')).toBe(false);
    expect($('toast').textContent).toBe('图片加载超时，已取消本次打印，请稍后重试');
    expect(print).toHaveBeenCalledOnce();
    // 超时已释放打印锁：换成纯文字文档后仍能正常打印。
    input('source-editor', '纯文字正文');
    await printCurrentDocument();
    expect(print).toHaveBeenCalledTimes(2);
    expect($('publish-print')?.textContent).toContain('纯文字正文');
    window.dispatchEvent(new Event('afterprint'));
    expect(document.getElementById('publish-print')).toBeNull();
    // 迟到的旧图片解码完成后，不再调起打印或重建快照。
    resolveDecode();
    await tick();
    expect(print).toHaveBeenCalledTimes(2);
    expect(document.getElementById('publish-print')).toBeNull();
    expect(document.body.classList.contains('printing-article')).toBe(false);
  });

  it('window.print 返回 rejected Promise 时捕获错误、清理快照并释放打印锁', async () => {
    await boot();
    const print = vi.spyOn(window, 'print').mockImplementationOnce(
      () => Promise.reject(new Error('打印被拒绝')) as unknown as void);
    const { printCurrentDocument } = await import('../publishDialog');
    $('btn-source').click();
    input('source-editor', '正文内容');
    await printCurrentDocument();
    await tick();
    expect(print).toHaveBeenCalledOnce();
    expect($('toast').textContent).toBe('无法打印，请检查系统打印设置后重试');
    expect(document.getElementById('publish-print')).toBeNull();
    expect(document.body.classList.contains('printing-article')).toBe(false);
    // 锁已释放：超过防重入窗口后再次打印可正常调起。
    await tick(400);
    await printCurrentDocument();
    expect(print).toHaveBeenCalledTimes(2);
    window.dispatchEvent(new Event('afterprint'));
    expect(document.getElementById('publish-print')).toBeNull();
  });
});

describe('阻止冒泡的输入框内 Ctrl/⌘+P 仍被捕获', () => {
  it.each([
    ['HTML 源码编辑框', 'textarea', 'raw-html-source'],
    ['代码语言搜索框', 'input', 'code-lang-search'],
  ])('%s内阻止冒泡后仍进入统一打印入口', async (_name, tag, className) => {
    await boot();
    const print = vi.spyOn(window, 'print').mockImplementation(() => {});
    const field = document.createElement(tag);
    field.className = className;
    field.addEventListener('keydown', event => event.stopPropagation());
    document.body.append(field);
    try {
      const event = new KeyboardEvent('keydown', { key: 'p', ctrlKey: true, bubbles: true, cancelable: true });
      field.dispatchEvent(event);
      expect(event.defaultPrevented).toBe(true);
      await tick();
      expect(print).toHaveBeenCalledOnce();
      window.dispatchEvent(new Event('afterprint'));
      expect(document.getElementById('publish-print')).toBeNull();
    } finally {
      field.remove();
    }
  });

  it('公式输入框内阻止冒泡后按 ⌘+P 仍进入统一打印入口', async () => {
    await boot();
    const print = vi.spyOn(window, 'print').mockImplementation(() => {});
    const field = $<HTMLTextAreaElement>('math-input');
    field.addEventListener('keydown', event => event.stopPropagation());
    const event = new KeyboardEvent('keydown', { key: 'p', metaKey: true, bubbles: true, cancelable: true });
    field.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
    await tick();
    expect(print).toHaveBeenCalledOnce();
    window.dispatchEvent(new Event('afterprint'));
    expect(document.getElementById('publish-print')).toBeNull();
  });

  it('弹窗打开时输入框内阻止冒泡的 Ctrl/⌘+P 仍被 deferToDialog 拦截，不触发打印', async () => {
    await boot();
    const print = vi.spyOn(window, 'print').mockImplementation(() => {});
    const field = document.createElement('textarea');
    field.className = 'raw-html-source';
    const dialog = document.createElement('dialog');
    dialog.setAttribute('open', '');
    dialog.append(field);
    document.body.append(dialog);
    try {
      const event = new KeyboardEvent('keydown', { key: 'p', metaKey: true, bubbles: true, cancelable: true });
      field.dispatchEvent(event);
      expect(event.defaultPrevented).toBe(true);
      await tick();
      expect(print).not.toHaveBeenCalled();
    } finally {
      dialog.remove();
    }
  });
});
