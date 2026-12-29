import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Editor } from '@tiptap/core';
import StarterKit from '@tiptap/starter-kit';
import { bindFindAndCmdEvents, initFindAndCmd, type FindCmdDeps } from '../findAndCmd';

vi.mock('../skinEngine', () => ({}));

const page = new DOMParser().parseFromString(readFileSync('index.html', 'utf8'), 'text/html');
const editors: Editor[] = [];

beforeEach(() => {
  document.body.replaceChildren(...page.body.cloneNode(true).childNodes);
});

afterEach(() => {
  editors.splice(0).forEach(editor => editor.destroy());
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

const el = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const count = () => el('find-count').textContent;
const click = (id: string) => el(id).click();
function typeInto(id: string, value: string) {
  const input = el<HTMLInputElement>(id);
  input.value = value;
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

function setupSource(text: string, term: string, replacement: string) {
  const showFindMatch = vi.fn();
  const showToast = vi.fn();
  initFindAndCmd({
    isSourceMode: () => true,
    getEditorHost: () => ({ editor: {}, showFindMatch }),
    showToast,
  } as unknown as FindCmdDeps);
  bindFindAndCmdEvents();
  const src = el<HTMLTextAreaElement>('source-editor');
  src.value = text;
  el<HTMLInputElement>('replace-input').value = replacement;
  typeInto('find-input', term);
  return { src, showFindMatch, showToast };
}

function setupRich(html: string, term: string, replacement: string, showToast = vi.fn()) {
  const editor = new Editor({ extensions: [StarterKit], content: html });
  editors.push(editor);
  const showFindMatch = vi.fn();
  initFindAndCmd({
    isSourceMode: () => false,
    getEditorHost: () => ({ editor, showFindMatch }),
    showToast,
  } as unknown as FindCmdDeps);
  bindFindAndCmdEvents();
  el<HTMLInputElement>('replace-input').value = replacement;
  typeInto('find-input', term);
  return { editor, showFindMatch, showToast };
}

describe('逐个替换从当前位置往后继续', () => {
  it('源码模式从中间替换后跳到后方，跳过刚生成的新词，到文末折回文首', () => {
    const { src } = setupSource('项目一 项目二 项目三', '项目', '新项目');
    expect(count()).toBe('1/3');
    click('find-next');
    expect(count()).toBe('2/3');
    click('replace-one');
    expect(src.value).toBe('项目一 新项目二 项目三');
    expect(count()).toBe('3/3');
    expect([src.selectionStart, src.selectionEnd]).toEqual([9, 11]);
    click('replace-one');
    expect(src.value).toBe('项目一 新项目二 新项目三');
    expect(count()).toBe('1/3');
    expect([src.selectionStart, src.selectionEnd]).toEqual([0, 2]);
  });

  it('源码模式替换为空字符串后继续向后找，没有匹配时归零并清掉高亮', () => {
    const { src, showFindMatch } = setupSource('项目一 项目二', '项目', '');
    expect(count()).toBe('1/2');
    click('replace-one');
    expect(src.value).toBe('一 项目二');
    expect(count()).toBe('1/1');
    expect([src.selectionStart, src.selectionEnd]).toEqual([2, 4]);
    click('replace-one');
    expect(src.value).toBe('一 二');
    expect(count()).toBe('0/0');
    expect(showFindMatch).toHaveBeenLastCalledWith(null);
  });

  it('富文本模式从中间替换后继续往后找，新词里的旧词不重复命中，文末折回', () => {
    const { editor, showFindMatch } = setupRich('<p>项目一 项目二 项目三</p>', '项目', '新项目');
    expect(count()).toBe('1/3');
    expect(showFindMatch).toHaveBeenLastCalledWith({ from: 1, to: 3 });
    click('find-next');
    expect(count()).toBe('2/3');
    expect(showFindMatch).toHaveBeenLastCalledWith({ from: 5, to: 7 });
    click('replace-one');
    expect(editor.getText()).toBe('项目一 新项目二 项目三');
    expect(count()).toBe('3/3');
    expect(showFindMatch).toHaveBeenLastCalledWith({ from: 10, to: 12 });
    click('replace-one');
    expect(editor.getText()).toBe('项目一 新项目二 新项目三');
    expect(count()).toBe('1/3');
    expect(showFindMatch).toHaveBeenLastCalledWith({ from: 1, to: 3 });
  });

  it('富文本模式替换为空字符串后继续向后找，没有匹配时归零并清掉高亮', () => {
    const { editor, showFindMatch } = setupRich('<p>项目一 项目二</p>', '项目', '');
    click('find-next');
    expect(count()).toBe('2/2');
    click('replace-one');
    expect(editor.getText()).toBe('项目一 二');
    expect(count()).toBe('1/1');
    expect(showFindMatch).toHaveBeenLastCalledWith({ from: 1, to: 3 });
    click('replace-one');
    expect(editor.getText()).toBe('一 二');
    expect(count()).toBe('0/0');
    expect(showFindMatch).toHaveBeenLastCalledWith(null);
  });

  it('源码模式逐个替换紧邻重叠匹配时不跳过中间匹配', () => {
    const { src } = setupSource('aaaa aa', 'aa', 'a');
    expect(count()).toBe('1/3');
    click('replace-one');
    expect(src.value).toBe('aaa aa');
    expect(count()).toBe('1/2');
    expect([src.selectionStart, src.selectionEnd]).toEqual([1, 3]);
  });

  it('富文本模式逐个替换紧邻重叠匹配时不跳过中间匹配', () => {
    const { editor, showFindMatch } = setupRich('<p>aaaa aa</p>', 'aa', 'a');
    expect(count()).toBe('1/3');
    expect(showFindMatch).toHaveBeenLastCalledWith({ from: 1, to: 3 });
    click('replace-one');
    expect(editor.getText()).toBe('aaa aa');
    expect(count()).toBe('1/2');
    // 富文本位置从段落内容的 1 开始，正文第 2、3 个字符对应 [2,4)
    expect(showFindMatch).toHaveBeenLastCalledWith({ from: 2, to: 4 });
  });

  it('全部替换后的撤销提示按平台显示按键', () => {
    const { showToast } = setupRich('<p>项目一 项目二 项目三</p>', '项目', '新项目');
    click('replace-all');
    expect(showToast).toHaveBeenLastCalledWith('已替换 3 处（可按 Ctrl+Z 撤销）');
    Object.defineProperty(navigator, 'platform', { configurable: true, value: 'MacIntel' });
    try {
      click('replace-all');
      expect(showToast).toHaveBeenLastCalledWith('已替换 3 处（可按 ⌘+Z 撤销）');
    } finally {
      delete (navigator as unknown as { platform?: string }).platform;
    }
  });
});

describe('逐个替换保留跨锚点合并出的匹配', () => {
  it('源码模式 aabb 找 ab 换空串后剩余 ab 仍显示 1/1 并可继续替换', () => {
    const { src } = setupSource('aabb', 'ab', '');
    expect(count()).toBe('1/1');
    expect([src.selectionStart, src.selectionEnd]).toEqual([1, 3]);
    click('replace-one');
    expect(src.value).toBe('ab');
    expect(count()).toBe('1/1');
    expect([src.selectionStart, src.selectionEnd]).toEqual([0, 2]);
    click('replace-one');
    expect(src.value).toBe('');
    expect(count()).toBe('0/0');
  });

  it('富文本模式 aabb 找 ab 换空串后剩余 ab 仍显示 1/1 并可继续替换', () => {
    const { editor, showFindMatch } = setupRich('<p>aabb</p>', 'ab', '');
    expect(count()).toBe('1/1');
    expect(showFindMatch).toHaveBeenLastCalledWith({ from: 2, to: 4 });
    click('replace-one');
    expect(editor.getText()).toBe('ab');
    expect(count()).toBe('1/1');
    expect(showFindMatch).toHaveBeenLastCalledWith({ from: 1, to: 3 });
    click('replace-one');
    expect(editor.getText()).toBe('');
    expect(count()).toBe('0/0');
    expect(showFindMatch).toHaveBeenLastCalledWith(null);
  });

  it('源码模式 aabb ab 找 ab 换空串后剩 ab ab 显示 2/2，点下一处回到 1/2 的第一个 ab', () => {
    const { src } = setupSource('aabb ab', 'ab', '');
    expect(count()).toBe('1/2');
    expect([src.selectionStart, src.selectionEnd]).toEqual([1, 3]);
    click('replace-one');
    expect(src.value).toBe('ab ab');
    expect(count()).toBe('2/2');
    expect([src.selectionStart, src.selectionEnd]).toEqual([3, 5]);
    click('find-next');
    expect(count()).toBe('1/2');
    expect([src.selectionStart, src.selectionEnd]).toEqual([0, 2]);
  });

  it('富文本模式 aabb ab 找 ab 换空串后剩 ab ab 显示 2/2，点下一处回到 1/2 的第一个 ab', () => {
    const { editor, showFindMatch } = setupRich('<p>aabb ab</p>', 'ab', '');
    expect(count()).toBe('1/2');
    expect(showFindMatch).toHaveBeenLastCalledWith({ from: 2, to: 4 });
    click('replace-one');
    expect(editor.getText()).toBe('ab ab');
    expect(count()).toBe('2/2');
    expect(showFindMatch).toHaveBeenLastCalledWith({ from: 4, to: 6 });
    click('find-next');
    expect(count()).toBe('1/2');
    expect(showFindMatch).toHaveBeenLastCalledWith({ from: 1, to: 3 });
  });

  it('源码模式 项目 项目 找 项目 换 新项目 选中后方项目并显示 2/2', () => {
    const { src } = setupSource('项目 项目', '项目', '新项目');
    expect(count()).toBe('1/2');
    click('replace-one');
    expect(src.value).toBe('新项目 项目');
    expect(count()).toBe('2/2');
    expect([src.selectionStart, src.selectionEnd]).toEqual([4, 6]);
  });

  it('富文本模式 项目 项目 找 项目 换 新项目 选中后方项目并显示 2/2', () => {
    const { editor, showFindMatch } = setupRich('<p>项目 项目</p>', '项目', '新项目');
    expect(count()).toBe('1/2');
    expect(showFindMatch).toHaveBeenLastCalledWith({ from: 1, to: 3 });
    click('replace-one');
    expect(editor.getText()).toBe('新项目 项目');
    expect(count()).toBe('2/2');
    expect(showFindMatch).toHaveBeenLastCalledWith({ from: 5, to: 7 });
  });
});

describe('查找条统一按 Esc 退出', () => {
  function setupBar() {
    const showFindMatch = vi.fn();
    initFindAndCmd({
      isSourceMode: () => true,
      getEditorHost: () => ({ editor: {}, showFindMatch }),
      showToast: vi.fn(),
    } as unknown as FindCmdDeps);
    bindFindAndCmdEvents();
    const bar = el('findbar');
    bar.classList.remove('hidden');
    return {
      bar,
      src: el<HTMLTextAreaElement>('source-editor'),
      replace: el<HTMLInputElement>('replace-input'),
      showFindMatch,
    };
  }
  const escape = (target: Element, init: KeyboardEventInit = {}) => {
    const event = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true, ...init });
    target.dispatchEvent(event);
    return event;
  };

  it.each(['find-input', 'replace-input', 'find-next', 'replace-one'])(
    '焦点在 %s 上按 Esc 关闭查找条并把焦点交还正文',
    id => {
      const { bar, src, showFindMatch } = setupBar();
      const target = el(id);
      target.focus();
      const focus = vi.spyOn(src, 'focus');
      const event = escape(target);
      expect(event.defaultPrevented).toBe(true);
      expect(bar.classList.contains('hidden')).toBe(true);
      expect(focus).toHaveBeenCalledTimes(1);
      expect(document.activeElement).toBe(src);
      expect(showFindMatch).toHaveBeenLastCalledWith(null);
    }
  );

  it('中文输入法组词期间按 Esc 不关闭查找条', () => {
    const { bar, replace } = setupBar();
    replace.focus();
    escape(replace, { isComposing: true });
    expect(bar.classList.contains('hidden')).toBe(false);
    const legacy = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    Object.defineProperty(legacy, 'keyCode', { value: 229 });
    replace.dispatchEvent(legacy);
    expect(bar.classList.contains('hidden')).toBe(false);
    escape(replace);
    expect(bar.classList.contains('hidden')).toBe(true);
  });

  it('富文本模式在替换框按 Esc 关闭后焦点回到编辑器', () => {
    const editor = new Editor({ extensions: [StarterKit], content: '<p>项目一</p>' });
    editors.push(editor);
    initFindAndCmd({
      isSourceMode: () => false,
      getEditorHost: () => ({ editor, showFindMatch: vi.fn() }),
      showToast: vi.fn(),
    } as unknown as FindCmdDeps);
    bindFindAndCmdEvents();
    const bar = el('findbar');
    bar.classList.remove('hidden');
    const replace = el<HTMLInputElement>('replace-input');
    replace.focus();
    const focus = vi.spyOn(editor.view, 'focus');
    escape(replace);
    expect(bar.classList.contains('hidden')).toBe(true);
    expect(focus).toHaveBeenCalledTimes(1);
  });
});
