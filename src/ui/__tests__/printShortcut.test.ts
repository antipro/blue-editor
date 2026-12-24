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

async function boot(settings: AppSettings = {}) {
  const media = Object.assign(new EventTarget(), { matches: false });
  vi.stubGlobal('matchMedia', () => media);
  const runtime = await import('../../services/bridge');
  const { bridge } = runtime;
  const prefs = { autoSave: false, autoCheckUpdate: false, ...settings };
  vi.spyOn(bridge, 'settingsGet').mockResolvedValue(prefs);
  vi.spyOn(bridge, 'settingsSet').mockResolvedValue(undefined);
  vi.spyOn(bridge, 'consumeStartupFiles').mockResolvedValue([]);
  vi.spyOn(bridge, 'draftList').mockResolvedValue([]);
  vi.spyOn(bridge, 'draftSave').mockResolvedValue(undefined);
  vi.spyOn(bridge, 'draftClear').mockResolvedValue(undefined);
  vi.spyOn(bridge, 'themesList').mockResolvedValue([]);
  let menuAction: ((action: string) => void) | undefined;
  const onMenuAction = vi.spyOn(bridge, 'onMenuAction').mockImplementation(async cb => {
    menuAction = cb;
    return () => {};
  });
  const win = window as unknown as { __blueV1?: { editor: ReturnType<typeof createBlueEditor> } };
  delete win.__blueV1;
  await import('../../main');
  await vi.waitFor(() => expect(win.__blueV1).toBeTruthy());
  const editor = win.__blueV1!.editor;
  editor.editor.view.setProps({ handleScrollToSelection: () => true });
  cleanup.push(() => editor.destroy());
  vi.useFakeTimers();
  return {
    runtime,
    bridge,
    onMenuAction,
    emitMenuAction: (action: string) => {
      expect(menuAction).toBeTruthy();
      menuAction!(action);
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
