import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Editor } from '@tiptap/core';
import StarterKit from '@tiptap/starter-kit';
import { RawHtmlBlock } from '../extensions';
import { createBlueEditor } from '../createEditor';
import { decodeRawHtmlB64, isAllowedImage, markdownToCleanHtml, markdownToEditorHtml } from '../../services/markdown';
import { resolveImageDisplaySrc } from '../../services/bridge';
import { resolveLocalPath } from '../../ui/paths';

const hosts: ReturnType<typeof createBlueEditor>[] = [];
afterEach(() => {
  hosts.splice(0).forEach(host => host.destroy());
  document.body.replaceChildren();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  vi.resetModules();
});

function parseFragment(html: string): DocumentFragment {
  const template = document.createElement('template');
  template.innerHTML = html;
  return template.content;
}

function setup(markdown: string, docPath: string | null = '/docs/a.md') {
  const div = () => document.createElement('div');
  const onChange = vi.fn();
  const onOpenLink = vi.fn();
  const onToast = vi.fn();
  const tableBarEl = div();
  const bubbleBarEl = div();
  const host = createBlueEditor({
    element: div(), scrollContainer: div(), slashMenuEl: div(), tableBarEl, bubbleBarEl,
    getDocPath: () => docPath, getTabId: () => 'tab-1',
    isTypewriter: () => false, isFocusMode: () => false,
    onChange, onSelectionChange: vi.fn(), onOpenCard: vi.fn(), onOpenLink, onToast,
  });
  hosts.push(host);
  host.setMarkdown(markdown);
  const { editor } = host;
  editor.view.setProps({ handleScrollToSelection: () => true });
  vi.spyOn(editor.view, 'coordsAtPos').mockReturnValue({ left: 10, right: 20, top: 20, bottom: 35 } as DOMRect);
  return { host, editor, view: editor.view, tableBarEl, bubbleBarEl, onChange, onOpenLink, onToast };
}

function imageAttrs(host: ReturnType<typeof createBlueEditor>): Array<{ src: unknown; alt: unknown; title: unknown }> {
  const out: Array<{ src: unknown; alt: unknown; title: unknown }> = [];
  host.editor.state.doc.descendants(node => {
    if (node.type.name === 'image') out.push({ src: node.attrs.src, alt: node.attrs.alt, title: node.attrs.title });
  });
  return out;
}

describe('Typora 带空格本地图片路径兼容', () => {
  it.each([
    ['![image-1](/Users/alice/Library/Application Support/typora-user-images/image-1.png)', '/Users/alice/Library/Application Support/typora-user-images/image-1.png', 'image-1', null],
    ['![图](C:\\Users\\alice\\My Pictures\\截图 1.jpg)', 'C:/Users/alice/My Pictures/截图 1.jpg', '图', null],
    ['![图](C:/Users/alice/My Pictures/截图 1.jpg)', 'C:/Users/alice/My Pictures/截图 1.jpg', '图', null],
    ['![图](./assets/my image 1.png)', './assets/my image 1.png', '图', null],
    ['![图](./assets/my image (1).png)', './assets/my image (1).png', '图', null],
    ['![图](../imgs/a b.webp)', '../imgs/a b.webp', '图', null],
    ['![图](file:///Users/alice/Library/Application Support/a.png)', '/Users/alice/Library/Application Support/a.png', '图', null],
    ['![alt](/Users/alice/Library/Application Support/a.png "说明")', '/Users/alice/Library/Application Support/a.png', 'alt', '说明'],
  ])('识别未用尖括号包裹的图片语法 %s', (source, src, alt, title) => {
    const root = parseFragment(markdownToEditorHtml(source));
    const img = root.querySelector('img');
    expect(img).not.toBeNull();
    expect(img!.getAttribute('src')).toBe(src);
    expect(img!.getAttribute('alt')).toBe(alt);
    expect(img!.getAttribute('title')).toBe(title);
  });

  it('不把普通正文里的方括号文字误认成图片', () => {
    for (const source of ['![不是图](这里有 空格 说明)', '![不是图](not image)', '![图](图片 说明.txt)']) {
      const root = parseFragment(markdownToEditorHtml(source));
      expect(root.querySelector('img'), source).toBeNull();
      expect(root.textContent.trim(), source).toBe(source);
    }
  });

  it('不改写代码块、行内代码、缩进代码、数学公式和原始 HTML 的原文', () => {
    const rawHtml = '<div>\n![图](./assets/my image 7.png)\n</div>';
    const source = [
      '```md',
      '![图](./assets/my image 1.png)',
      '```',
      '',
      '~~~',
      '![图](./assets/my image 2.png)',
      '~~~',
      '',
      '    ![图](./assets/my image 3.png)',
      '',
      '`![图](./assets/my image 4.png)`',
      '',
      '$$',
      '![图](./assets/my image 5.png)',
      '$$',
      '',
      '\\[',
      '![图](./assets/my image 6.png)',
      '\\]',
      '',
      '$a^2 + b^2$ 和 \\(x_1 + x_2\\)',
      '',
      rawHtml,
      '',
      '已用尖括号：![图](<./assets/my image 8.png>)',
    ].join('\n');
    const html = markdownToEditorHtml(source);
    const root = parseFragment(html);
    expect(root.querySelectorAll('pre')).toHaveLength(3);
    expect(root.querySelectorAll('pre')[0].textContent).toContain('![图](./assets/my image 1.png)');
    expect(root.querySelectorAll('pre')[1].textContent).toContain('![图](./assets/my image 2.png)');
    expect(root.querySelectorAll('pre')[2].textContent).toContain('![图](./assets/my image 3.png)');
    expect([...root.querySelectorAll('p code')].map(el => el.textContent)).toEqual(['![图](./assets/my image 4.png)']);
    const formulas = [...root.querySelectorAll('[data-latex]')].map(el => el.getAttribute('data-latex'));
    expect(formulas).toEqual(['![图](./assets/my image 5.png)', '![图](./assets/my image 6.png)', 'a^2 + b^2', 'x_1 + x_2']);
    const raw = decodeRawHtmlB64(root.querySelector('[data-raw-b64]')?.getAttribute('data-raw-b64') || '');
    expect(raw.trimEnd()).toBe(rawHtml);
    const images = [...root.querySelectorAll('img')].map(img => img.getAttribute('src'));
    expect(images).toEqual(['./assets/my image 8.png']);
  });

  it('危险协议和普通文本仍由 isAllowedImage 拦截', () => {
    for (const src of ['javascript:alert(1)', 'vbscript:msgbox(1)', 'data:text/html;base64,QQ==', 'data:image/svg+xml;base64,QQ==']) {
      expect(isAllowedImage(src)).toBe(false);
      const root = parseFragment(markdownToEditorHtml(`![图](${src})`));
      expect(root.querySelector('img'), src).toBeNull();
    }
  });

  it('打开含空格路径不标脏，保存重开两轮后图片节点和真实路径保持完整', () => {
    const source = [
      '![image-1](/Users/alice/Library/Application Support/typora-user-images/image-1.png)',
      '',
      '![Windows](C:\\Users\\alice\\My Pictures\\截图 1.jpg)',
      '',
      '![Windows正斜杠](C:/Users/alice/My Pictures/截图 2.jpg)',
      '',
      '![相对](./assets/my image 1.png)',
      '',
      '![上级](../imgs/a b.webp)',
      '',
      '![文件地址](file:///Users/alice/Library/Application Support/a.png)',
      '',
      '![带标题](/Users/alice/Library/Application Support/b.png "说明")',
    ].join('\n');
    const { host, onChange } = setup(source);
    expect(onChange).not.toHaveBeenCalled();
    const expected = [
      { src: '/Users/alice/Library/Application Support/typora-user-images/image-1.png', alt: 'image-1', title: null },
      { src: 'C:/Users/alice/My Pictures/截图 1.jpg', alt: 'Windows', title: null },
      { src: 'C:/Users/alice/My Pictures/截图 2.jpg', alt: 'Windows正斜杠', title: null },
      { src: './assets/my image 1.png', alt: '相对', title: null },
      { src: '../imgs/a b.webp', alt: '上级', title: null },
      { src: '/Users/alice/Library/Application Support/a.png', alt: '文件地址', title: null },
      { src: '/Users/alice/Library/Application Support/b.png', alt: '带标题', title: '说明' },
    ];
    expect(imageAttrs(host)).toEqual(expected);
    const saved = host.getMarkdown();
    for (let round = 0; round < 2; round++) {
      host.setMarkdown(saved);
      expect(imageAttrs(host)).toEqual(expected);
      expect(host.getMarkdown()).toBe(saved);
    }
    expect(saved).toContain('![image-1](</Users/alice/Library/Application Support/typora-user-images/image-1.png>)');
    expect(saved).toContain('![带标题](</Users/alice/Library/Application Support/b.png> "说明")');
  });

  it('本地含空格和中文的绝对/相对路径都能解析成可显示的图片地址', () => {
    const { view } = setup([
      '![绝对](/Users/alice/Library/Application%20Support/a.png)',
      '',
      '![盘符](C:/Users/alice/My%20Pictures/a.png)',
      '',
      '![Typora](/Users/alice/Library/Application Support/typora-user-images/a.png)',
      '',
      '![相对](./assets/my image 1.png)',
      '',
      '![中文](./图片/我的 截图.png)',
    ].join('\n\n'));
    // 行内图片的 DOM 里会带 ProseMirror-separator 占位 img，按 src 过滤掉。
    expect([...view.dom.querySelectorAll('img[src]')].map(img => img.getAttribute('src'))).toEqual([
      '/Users/alice/Library/Application Support/a.png',
      'C:\\Users\\alice\\My Pictures\\a.png',
      '/Users/alice/Library/Application Support/typora-user-images/a.png',
      '/docs/assets/my image 1.png',
      '/docs/图片/我的 截图.png',
    ]);
    expect(resolveLocalPath('/docs/a.md', '/Users/alice/Library/Application%20Support/a.png')).toBe('/Users/alice/Library/Application Support/a.png');
    expect(resolveImageDisplaySrc('C:/Users/alice/My%20Pictures/a.png', '/docs/a.md')).toBe('C:\\Users\\alice\\My Pictures\\a.png');
  });
});

describe('文档内本地链接在编辑器内打开', () => {
  it('渲染出的链接不带 target/rel，并放行本地路径、拒绝危险协议', () => {
    const { view, editor } = setup([
      '[相对](./my note.md)',
      '',
      '[绝对](/Users/alice/My Notes/a.md)',
      '',
      '[盘符](C:\\Users\\alice\\My Notes\\a.md)',
      '',
      '[文件](file:///Users/alice/My%20Notes/a.md)',
      '',
      '[外链](https://example.org/a)',
    ].join('\n\n'));
    const anchors = [...view.dom.querySelectorAll('a')];
    expect(anchors.map(a => a.getAttribute('href'))).toEqual([
      './my note.md',
      '/Users/alice/My Notes/a.md',
      'C:/Users/alice/My Notes/a.md',
      'file:///Users/alice/My%20Notes/a.md',
      'https://example.org/a',
    ]);
    expect(anchors.every(a => !a.hasAttribute('target') && !a.hasAttribute('rel'))).toBe(true);
    expect(anchors[0].getAttribute('title')).toBe('Ctrl/Cmd + 点击打开文档');
    expect(anchors[4].getAttribute('title')).toBe('Ctrl/Cmd + 点击打开链接');
    for (const href of ['javascript:alert(1)', 'vbscript:alert(1)', 'data:text/html,bad']) {
      editor.commands.setContent(`<p><a href="${href}">危险</a></p>`);
      expect(view.dom.querySelector('a'), href).toBeNull();
      expect(editor.commands.setLink({ href }), href).toBe(false);
    }
  });

  it('Markdown 里含空格的本地 .md 链接也能识别并保持原文往返', () => {
    const { view, host } = setup('[笔记](./我的 笔记.md)\n\n[带锚点](../docs/my notes/a.md#第二节)\n\n[标题](C:\\Users\\alice\\My Notes\\b.md "说明")');
    const anchors = [...view.dom.querySelectorAll('a')];
    expect(anchors.map(a => a.getAttribute('href'))).toEqual([
      './我的 笔记.md',
      '../docs/my notes/a.md#第二节',
      'C:/Users/alice/My Notes/b.md',
    ]);
    expect(anchors[2].getAttribute('title')).toBe('说明');
    const before = host.editor.getJSON();
    const saved = host.getMarkdown();
    for (let round = 0; round < 2; round++) {
      host.setMarkdown(saved);
      expect(host.editor.getJSON()).toEqual(before);
      expect(host.getMarkdown()).toBe(saved);
    }
  });

  it('普通左键只拦截原生跳转，Ctrl/Cmd 点击、中键和非编辑态点击才打开链接', () => {
    const { view, editor, onOpenLink } = setup('[说明](./other.md) [网页](https://example.org/a)');
    const local = view.dom.querySelector<HTMLAnchorElement>('a[href="./other.md"]')!;
    const external = view.dom.querySelector<HTMLAnchorElement>('a[href="https://example.org/a"]')!;

    const plain = new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 });
    local.dispatchEvent(plain);
    expect(plain.defaultPrevented).toBe(true);
    expect(onOpenLink).not.toHaveBeenCalled();

    const down = new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0, ctrlKey: true });
    local.dispatchEvent(down);
    expect(down.defaultPrevented).toBe(true);
    expect(onOpenLink).not.toHaveBeenCalled();
    const ctrlClick = new MouseEvent('click', { bubbles: true, cancelable: true, button: 0, ctrlKey: true });
    local.dispatchEvent(ctrlClick);
    expect(ctrlClick.defaultPrevented).toBe(true);
    expect(onOpenLink).toHaveBeenLastCalledWith('./other.md');
    expect(onOpenLink).toHaveBeenCalledTimes(1);

    const metaClick = new MouseEvent('click', { bubbles: true, cancelable: true, button: 0, metaKey: true });
    external.dispatchEvent(metaClick);
    expect(metaClick.defaultPrevented).toBe(true);
    expect(onOpenLink).toHaveBeenLastCalledWith('https://example.org/a');

    const middle = new MouseEvent('auxclick', { bubbles: true, cancelable: true, button: 1 });
    local.dispatchEvent(middle);
    expect(middle.defaultPrevented).toBe(true);
    expect(onOpenLink).toHaveBeenLastCalledWith('./other.md');
    expect(onOpenLink).toHaveBeenCalledTimes(3);

    editor.setEditable(false);
    const readOnly = new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 });
    local.dispatchEvent(readOnly);
    expect(readOnly.defaultPrevented).toBe(true);
    expect(onOpenLink).toHaveBeenLastCalledWith('./other.md');
    expect(onOpenLink).toHaveBeenCalledTimes(4);
  });

  it('原始 HTML 块里的本地文档链接也交给编辑器打开', () => {
    const { view, onOpenLink } = setup('<div><a href="./other.md">本地文档</a> <a href="https://example.org/a">网页</a></div>');
    const block = view.dom.querySelector('.raw-html-block')!;
    const local = block.querySelector<HTMLAnchorElement>('a[href="./other.md"]')!;
    const web = block.querySelector<HTMLAnchorElement>('a[href="https://example.org/a"]')!;
    const localClick = new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 });
    local.dispatchEvent(localClick);
    expect(localClick.defaultPrevented).toBe(true);
    expect(onOpenLink).toHaveBeenLastCalledWith('./other.md');
    const webClick = new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 });
    web.dispatchEvent(webClick);
    expect(webClick.defaultPrevented).toBe(true);
    expect(onOpenLink).toHaveBeenLastCalledWith('https://example.org/a');
    expect(onOpenLink).toHaveBeenCalledTimes(2);
  });

  it('原始 HTML 折叠标题里的链接点击与中键都交给编辑器打开，点击标题文字仍保留原生折叠', () => {
    const { view, onOpenLink } = setup('<details><summary><a href="./my%20doc.md#章节">文档摘要</a></summary>正文</details>');
    const details = view.dom.querySelector('details')!;
    const summary = details.querySelector('summary')!;
    const link = summary.querySelector<HTMLAnchorElement>('a')!;
    expect(link).not.toBeNull();
    expect(link.getAttribute('href')).toBe('./my%20doc.md#章节');
    const bubbled = vi.fn();
    document.body.addEventListener('click', bubbled);

    const click = new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 });
    link.dispatchEvent(click);
    expect(click.defaultPrevented).toBe(true);
    expect(onOpenLink).toHaveBeenCalledTimes(1);
    expect(onOpenLink).toHaveBeenLastCalledWith('./my%20doc.md#章节');
    expect(bubbled).not.toHaveBeenCalled();

    const middle = new MouseEvent('auxclick', { bubbles: true, cancelable: true, button: 1 });
    link.dispatchEvent(middle);
    expect(middle.defaultPrevented).toBe(true);
    expect(onOpenLink).toHaveBeenCalledTimes(2);
    expect(onOpenLink).toHaveBeenLastCalledWith('./my%20doc.md#章节');

    // 点在折叠标题本身（不是链接）时不拦截默认展开，也不打开文档
    const summaryClick = new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 });
    summary.dispatchEvent(summaryClick);
    expect(summaryClick.defaultPrevented).toBe(false);
    expect(onOpenLink).toHaveBeenCalledTimes(2);
    document.body.removeEventListener('click', bubbled);
  });

  it('原始 HTML 同页标题链接统一交给主控回调，保留原始锚点写法', () => {
    const { view, onOpenLink } = setup([
      '<div><a href="#hello-world">英文</a> <a href="#%E7%AC%AC%E4%BA%8C%E8%8A%82-%E5%AE%89%E8%A3%85">中文编码</a> <a href="#第二节-安装">中文</a></div>',
      '',
      '## Hello World',
      '',
      '## 第二节 安装',
    ].join('\n'));
    const links = [...view.dom.querySelectorAll<HTMLAnchorElement>('.raw-html-block a')];
    expect(links.map(a => a.getAttribute('href'))).toEqual([
      '#hello-world', '#%E7%AC%AC%E4%BA%8C%E8%8A%82-%E5%AE%89%E8%A3%85', '#第二节-安装',
    ]);
    for (const link of links) {
      const click = new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 });
      link.dispatchEvent(click);
      expect(click.defaultPrevented).toBe(true);
      expect(onOpenLink).toHaveBeenLastCalledWith(link.getAttribute('href'));
    }
    expect(onOpenLink.mock.calls.map(call => call[0])).toEqual([
      '#hello-world', '#%E7%AC%AC%E4%BA%8C%E8%8A%82-%E5%AE%89%E8%A3%85', '#第二节-安装',
    ]);
  });

  it('没有传入 onOpenLink 的独立编辑器保留原始 HTML 同页锚点的本地滚动兜底', () => {
    const el = document.createElement('div');
    document.body.append(el);
    const originalScroll = HTMLElement.prototype.scrollIntoView;
    const scrollIntoView = vi.fn();
    HTMLElement.prototype.scrollIntoView = scrollIntoView;
    const raw = '<div><a href="#%E7%AB%A0%E8%8A%82">跳转</a></div>';
    const escaped = raw.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const editor = new Editor({
      element: el,
      extensions: [StarterKit, RawHtmlBlock],
      content: `<h2>章节</h2><div data-type="raw-html-block" data-raw="${escaped}"></div>`,
    });
    try {
      const link = el.querySelector<HTMLAnchorElement>('.raw-html-block a')!;
      expect(link).not.toBeNull();
      const click = new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 });
      link.dispatchEvent(click);
      expect(click.defaultPrevented).toBe(true);
      expect(scrollIntoView).toHaveBeenCalledTimes(1);
      expect(scrollIntoView.mock.instances[0]).toBe(editor.view.dom.querySelector('h2'));
    } finally {
      editor.destroy();
      el.remove();
      HTMLElement.prototype.scrollIntoView = originalScroll;
    }
  });

  it('选区在链接上时气泡栏显示「打开」按钮，用 click 触发打开回调', () => {
    const { editor, bubbleBarEl, onOpenLink } = setup('见 [说明](./other.md) 文字');
    const btn = bubbleBarEl.querySelector<HTMLButtonElement>('button[title="打开链接"]')!;
    expect(btn).not.toBeNull();
    expect(btn.classList.contains('hidden')).toBe(true);
    editor.commands.setTextSelection({ from: 3, to: 5 });
    expect(bubbleBarEl.classList.contains('hidden')).toBe(false);
    expect(btn.classList.contains('hidden')).toBe(false);
    const down = new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 });
    btn.dispatchEvent(down);
    expect(down.defaultPrevented).toBe(true);
    expect(onOpenLink).not.toHaveBeenCalled();
    btn.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }));
    expect(onOpenLink).toHaveBeenCalledTimes(1);
    expect(onOpenLink).toHaveBeenCalledWith('./other.md');
    expect(bubbleBarEl.classList.contains('hidden')).toBe(true);

    editor.commands.setTextSelection({ from: 1, to: 2 });
    expect(btn.classList.contains('hidden')).toBe(true);
  });

  it('Clean HTML 也能识别含空格图片与本地链接', () => {
    const html = markdownToCleanHtml('![图](./assets/my image.png) [笔记](./我的 笔记.md)');
    expect(html).toContain('<img src="./assets/my image.png" alt="图">');
    expect(html).toContain('<a href="./我的 笔记.md">笔记</a>');
  });
});

describe('主控 handleOpenLink 本地文档与锚点', () => {
  async function bootMain(files: Record<string, string>, startup: string[] = ['/docs/a.md']) {
    vi.resetModules();
    const { bridge } = await import('../../services/bridge');
    const html = new DOMParser().parseFromString(readFileSync('index.html', 'utf8'), 'text/html');
    document.body.replaceChildren(...html.body.cloneNode(true).childNodes);
    document.querySelectorAll('dialog').forEach(dialog => {
      dialog.showModal = () => { (dialog as HTMLDialogElement).open = true; };
      dialog.close = () => { (dialog as HTMLDialogElement).open = false; dialog.dispatchEvent(new Event('close')); };
    });
    vi.stubGlobal('matchMedia', () => Object.assign(new EventTarget(), { matches: false }));
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
    vi.stubGlobal('requestAnimationFrame', () => 0);
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
    const originalScroll = HTMLElement.prototype.scrollIntoView;
    const scrollIntoView = vi.fn();
    HTMLElement.prototype.scrollIntoView = scrollIntoView;
    vi.spyOn(bridge, 'settingsGet').mockResolvedValue({ autoCheckUpdate: false, autoSave: false });
    vi.spyOn(bridge, 'settingsSet').mockResolvedValue(undefined);
    vi.spyOn(bridge, 'consumeStartupFiles').mockResolvedValue(startup);
    vi.spyOn(bridge, 'draftList').mockResolvedValue([]);
    vi.spyOn(bridge, 'draftSave').mockResolvedValue(undefined);
    vi.spyOn(bridge, 'draftClear').mockResolvedValue(undefined);
    vi.spyOn(bridge, 'themesList').mockResolvedValue([]);
    const readTextFile = vi.spyOn(bridge, 'readTextFile').mockImplementation(async (path: string) => {
      if (!(path in files)) throw new Error(`[NOT_FOUND] 找不到文件：${path}`);
      return {
        path, name: path.split('/').pop() || path, content: files[path],
        eol: 'LF' as const, encoding: 'utf8', fingerprint: `fp-${path}`,
      };
    });
    const openExternal = vi.spyOn(bridge, 'openExternal').mockResolvedValue(undefined);
    const cleanupListeners: (() => void)[] = [];
    for (const target of [window as EventTarget, document as EventTarget]) {
      const add = target.addEventListener.bind(target);
      vi.spyOn(target, 'addEventListener').mockImplementation((type, listener, options) => {
        cleanupListeners.push(() => target.removeEventListener(type, listener, options));
        add(type, listener, options);
      });
    }
    const win = window as unknown as {
      __blueV1?: {
        editor: ReturnType<typeof createBlueEditor>;
        getMarkdown(): string;
        handleOpenLink(href: string): Promise<void>;
      };
    };
    delete win.__blueV1;
    await import('../../main');
    await vi.waitFor(() => expect(win.__blueV1).toBeTruthy());
    const app = win.__blueV1!;
    app.editor.editor.view.setProps({ handleScrollToSelection: () => true });
    const cleanup = () => {
      app.editor.destroy();
      delete win.__blueV1;
      cleanupListeners.reverse().forEach(fn => fn());
      HTMLElement.prototype.scrollIntoView = originalScroll;
      document.body.replaceChildren();
    };
    return { app, readTextFile, openExternal, scrollIntoView, cleanup };
  }

  it('站外链接交给系统浏览器，应用自身地址绝不外跳', async () => {
    const booted = await bootMain({ '/docs/a.md': '正文' });
    try {
      for (const href of ['https://example.org/page', 'http://example.org/page', 'mailto:a@example.org']) {
        await booted.app.handleOpenLink(href);
      }
      expect(booted.openExternal.mock.calls.map(call => call[0])).toEqual([
        'https://example.org/page', 'http://example.org/page', 'mailto:a@example.org',
      ]);
      booted.openExternal.mockClear();
      for (const href of [
        'http://tauri.localhost/other.md', 'https://tauri.localhost/other.md',
        'http://tauri.localhost:1420/other.md', 'http://asset.localhost/other.md',
        'http:tauri.localhost/other.md', 'https://TAURI.localhost./other.md',
        'tauri://localhost/other.md',
      ]) {
        await booted.app.handleOpenLink(href);
      }
      expect(booted.openExternal).not.toHaveBeenCalled();
      expect(booted.readTextFile).toHaveBeenCalledTimes(1);
    } finally {
      booted.cleanup();
    }
  });

  it('相对、绝对和 file:// 文档链接都在编辑器内打开，文件不存在给出温和提示', async () => {
    const booted = await bootMain({
      '/docs/a.md': '[相对](./other.md) [空格](./my%20notes.md) [普通文件](./pic.png)',
      '/docs/other.md': '# 另一个文档\n\n正文',
      '/docs/my notes.md': '空格文件',
      '/Users/alice/Library/Application Support/abs.md': '绝对文件',
      '/Users/alice/My Notes/file.md': '文件协议',
      'C:\\Users\\alice\\My Notes\\win.md': '盘符文件',
    });
    try {
      await booted.app.handleOpenLink('./other.md');
      expect(booted.readTextFile).toHaveBeenLastCalledWith('/docs/other.md');
      expect(booted.app.getMarkdown()).toContain('另一个文档');
      await booted.app.handleOpenLink('./my%20notes.md');
      expect(booted.readTextFile).toHaveBeenLastCalledWith('/docs/my notes.md');
      expect(booted.app.getMarkdown()).toContain('空格文件');
      await booted.app.handleOpenLink('/Users/alice/Library/Application%20Support/abs.md');
      expect(booted.readTextFile).toHaveBeenLastCalledWith('/Users/alice/Library/Application Support/abs.md');
      expect(booted.app.getMarkdown()).toContain('绝对文件');
      await booted.app.handleOpenLink('C:/Users/alice/My%20Notes/win.md');
      expect(booted.readTextFile).toHaveBeenLastCalledWith('C:\\Users\\alice\\My Notes\\win.md');
      expect(booted.app.getMarkdown()).toContain('盘符文件');
      await booted.app.handleOpenLink('file:///Users/alice/My%20Notes/file.md');
      expect(booted.readTextFile).toHaveBeenLastCalledWith('/Users/alice/My Notes/file.md');
      expect(booted.app.getMarkdown()).toContain('文件协议');
      expect(booted.openExternal).not.toHaveBeenCalled();
      // 已打开过的标签直接切换，不重复读盘
      const reads = booted.readTextFile.mock.calls.length;
      await booted.app.handleOpenLink('/docs/a.md');
      expect(booted.readTextFile.mock.calls.length).toBe(reads);
      expect(booted.app.getMarkdown()).toContain('[相对](./other.md)');
      // 普通文件链接不打开也不外跳
      await booted.app.handleOpenLink('./pic.png');
      expect(booted.readTextFile.mock.calls.length).toBe(reads);
      expect(booted.openExternal).not.toHaveBeenCalled();
      // 不存在的文档给出温和提示
      await booted.app.handleOpenLink('./missing.md');
      expect(document.getElementById('toast')!.textContent).toBe('找不到链接指向的文件');
      expect(booted.openExternal).not.toHaveBeenCalled();
    } finally {
      booted.cleanup();
    }
  });

  it('未保存文档无法打开相对路径，但绝对路径和 file:// 仍可直接打开', async () => {
    const booted = await bootMain({
      '/docs/other.md': '另一篇',
      '/Users/alice/Notes/abs.md': '绝对文件',
      '/Users/alice/Notes/file.md': '文件协议',
    }, []);
    try {
      await booted.app.handleOpenLink('./other.md');
      expect(document.getElementById('toast')!.textContent).toBe('当前文档还没保存，无法打开相对路径链接');
      expect(booted.readTextFile).not.toHaveBeenCalled();
      await booted.app.handleOpenLink('/Users/alice/Notes/abs.md');
      expect(booted.readTextFile).toHaveBeenLastCalledWith('/Users/alice/Notes/abs.md');
      expect(booted.app.getMarkdown()).toContain('绝对文件');
      await booted.app.handleOpenLink('file:///Users/alice/Notes/file.md');
      expect(booted.readTextFile).toHaveBeenLastCalledWith('/Users/alice/Notes/file.md');
      expect(booted.app.getMarkdown()).toContain('文件协议');
      expect(booted.openExternal).not.toHaveBeenCalled();
    } finally {
      booted.cleanup();
    }
  });

  it('在编辑器里 Ctrl+点击本地链接会直接切到目标文档，普通左键不会触发', async () => {
    const booted = await bootMain({
      '/docs/a.md': '见 [说明](./other.md)',
      '/docs/other.md': '# 另一个文档\n\n正文',
    });
    try {
      const view = booted.app.editor.editor.view;
      const anchor = view.dom.querySelector<HTMLAnchorElement>('a[href="./other.md"]')!;
      expect(anchor).not.toBeNull();
      const plain = new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 });
      anchor.dispatchEvent(plain);
      expect(plain.defaultPrevented).toBe(true);
      expect(booted.readTextFile).toHaveBeenCalledTimes(1);
      const ctrl = new MouseEvent('click', { bubbles: true, cancelable: true, button: 0, ctrlKey: true });
      anchor.dispatchEvent(ctrl);
      expect(ctrl.defaultPrevented).toBe(true);
      await vi.waitFor(() => expect(booted.app.getMarkdown()).toContain('另一个文档'));
      expect(booted.readTextFile).toHaveBeenLastCalledWith('/docs/other.md');
      expect(booted.openExternal).not.toHaveBeenCalled();
    } finally {
      booted.cleanup();
    }
  });

  it('文内锚点按标题文本/slug 定位，跨文档链接带锚点也会滚到对应标题', async () => {
    const booted = await bootMain({
      '/docs/a.md': '# 开头\n\n## 第二节 安装\n\n正文内容',
      '/docs/target.md': '# 另一篇\n\n## 目标 小节\n\n结束',
    });
    try {
      await booted.app.handleOpenLink('#第二节-安装');
      let heading = booted.app.editor.getHeadings().find(h => h.text === '第二节 安装')!;
      expect(booted.app.editor.editor.state.selection.from).toBe(heading.pos + 1);
      await booted.app.handleOpenLink('#%E5%BC%80%E5%A4%B4');
      heading = booted.app.editor.getHeadings().find(h => h.text === '开头')!;
      expect(booted.app.editor.editor.state.selection.from).toBe(heading.pos + 1);
      await booted.app.handleOpenLink('./target.md#%E7%9B%AE%E6%A0%87-%E5%B0%8F%E8%8A%82');
      expect(booted.app.getMarkdown()).toContain('结束');
      heading = booted.app.editor.getHeadings().find(h => h.text === '目标 小节')!;
      expect(booted.app.editor.editor.state.selection.from).toBe(heading.pos + 1);
      expect(booted.openExternal).not.toHaveBeenCalled();
    } finally {
      booted.cleanup();
    }
  });

  it('富文本原始 HTML 折叠标题里的文档链接在编辑器内打开，不离开当前页面', async () => {
    const booted = await bootMain({
      '/docs/a.md': '<details><summary><a href="./my%20doc.md#章节">文档摘要</a></summary>正文</details>',
      '/docs/my doc.md': '# 目标文档\n\n## 章节\n\n目标正文',
    });
    try {
      const view = booted.app.editor.editor.view;
      const link = view.dom.querySelector<HTMLAnchorElement>('.raw-html-block summary a')!;
      expect(link).not.toBeNull();
      expect(link.getAttribute('href')).toBe('./my%20doc.md#章节');
      const click = new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 });
      link.dispatchEvent(click);
      expect(click.defaultPrevented).toBe(true);
      await vi.waitFor(() => expect(booted.app.getMarkdown()).toContain('目标正文'));
      expect(booted.readTextFile).toHaveBeenCalledTimes(2);
      expect(booted.readTextFile).toHaveBeenLastCalledWith('/docs/my doc.md');
      const heading = booted.app.editor.getHeadings().find(h => h.text === '章节')!;
      await vi.waitFor(() => expect(booted.app.editor.editor.state.selection.from).toBe(heading.pos + 1));
      expect(booted.openExternal).not.toHaveBeenCalled();
    } finally {
      booted.cleanup();
    }
  });

  it('原始 HTML 里的同页标题链接按主控规则定位：空格、大小写和中文编码都能命中', async () => {
    const booted = await bootMain({
      '/docs/a.md': [
        '<div><a href="#hello-world">英文</a> <a href="#%E7%AC%AC%E4%BA%8C%E8%8A%82-%E5%AE%89%E8%A3%85">中文编码</a></div>',
        '',
        '## Hello World',
        '',
        '中间正文',
        '',
        '## 第二节 安装',
        '',
        '结尾正文',
      ].join('\n'),
    });
    try {
      const view = booted.app.editor.editor.view;
      const links = [...view.dom.querySelectorAll<HTMLAnchorElement>('.raw-html-block a')];
      expect(links.map(a => a.getAttribute('href'))).toEqual([
        '#hello-world', '#%E7%AC%AC%E4%BA%8C%E8%8A%82-%E5%AE%89%E8%A3%85',
      ]);
      const hello = booted.app.editor.getHeadings().find(h => h.text === 'Hello World')!;
      const second = booted.app.editor.getHeadings().find(h => h.text === '第二节 安装')!;

      const first = new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 });
      links[0].dispatchEvent(first);
      expect(first.defaultPrevented).toBe(true);
      await vi.waitFor(() => expect(booted.app.editor.editor.state.selection.from).toBe(hello.pos + 1));

      const secondClick = new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 });
      links[1].dispatchEvent(secondClick);
      expect(secondClick.defaultPrevented).toBe(true);
      await vi.waitFor(() => expect(booted.app.editor.editor.state.selection.from).toBe(second.pos + 1));
      expect(booted.openExternal).not.toHaveBeenCalled();
      expect(booted.readTextFile).toHaveBeenCalledTimes(1);
    } finally {
      booted.cleanup();
    }
  });

  it('源码分屏预览里点击本地文档链接会在编辑器内打开并定位到目标标题，不会让页面跳走', async () => {
    const booted = await bootMain({
      '/docs/a.md': '[说明](./my doc.md#章节)\n\n# 开头\n\n## 当前章节\n\n正文',
      '/docs/my doc.md': '# 目标文档\n\n## 章节\n\n目标正文',
    });
    try {
      document.getElementById('btn-source')!.click();
      document.getElementById('btn-split')!.click();
      const preview = document.getElementById('split-preview')!;
      expect(preview.classList.contains('hidden')).toBe(false);
      const link = preview.querySelector<HTMLAnchorElement>('a')!;
      expect(link).not.toBeNull();
      // 预览里是原始 href 属性，绝不是浏览器解析后的绝对地址
      expect(link.getAttribute('href')).toContain('my');
      expect(link.getAttribute('href')).not.toMatch(/^https?:/);
      const click = new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 });
      link.dispatchEvent(click);
      expect(click.defaultPrevented).toBe(true);
      await vi.waitFor(() => expect(booted.app.getMarkdown()).toContain('目标正文'));
      expect(booted.readTextFile).toHaveBeenCalledTimes(2);
      expect(booted.readTextFile).toHaveBeenLastCalledWith('/docs/my doc.md');
      const source = document.getElementById('source-editor') as HTMLTextAreaElement;
      const expected = booted.app.getMarkdown().indexOf('## 章节');
      expect(expected).toBeGreaterThan(0);
      await vi.waitFor(() => expect(source.selectionStart).toBe(expected));
      expect(source.selectionEnd).toBe(expected);
      expect(booted.openExternal).not.toHaveBeenCalled();
    } finally {
      booted.cleanup();
    }
  });

  it('源码分屏预览中键点击链接会阻止默认动作并打开文档，同页锚点在源码模式也能定位', async () => {
    const booted = await bootMain({
      '/docs/a.md': '[中键打开](./other.md)\n\n[跳到目标](#hello-world)\n\n# 开头\n\n## Hello World\n\n正文',
      '/docs/other.md': '# 另一篇\n\n内容',
    });
    try {
      document.getElementById('btn-source')!.click();
      document.getElementById('btn-split')!.click();
      const preview = document.getElementById('split-preview')!;
      const links = [...preview.querySelectorAll<HTMLAnchorElement>('a')];
      const anchorLink = links.find(a => a.getAttribute('href') === './other.md')!;
      const pageLink = links.find(a => (a.getAttribute('href') || '').startsWith('#'))!;
      expect(anchorLink).toBeTruthy();
      expect(pageLink).toBeTruthy();
      expect(pageLink.getAttribute('href')).toBe('#hello-world');

      // 同页标题锚点：源码编辑器选区跳到对应标题行
      const source = document.getElementById('source-editor') as HTMLTextAreaElement;
      const headingIndex = source.value.indexOf('## Hello World');
      expect(headingIndex).toBeGreaterThan(0);
      const pageClick = new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 });
      pageLink.dispatchEvent(pageClick);
      expect(pageClick.defaultPrevented).toBe(true);
      await vi.waitFor(() => expect(source.selectionStart).toBe(headingIndex));
      expect(source.selectionEnd).toBe(headingIndex);

      // 中键：按下阻止自动滚动，auxclick 阻止新标签页并打开目标文档
      const down = new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 1 });
      anchorLink.dispatchEvent(down);
      expect(down.defaultPrevented).toBe(true);
      const middle = new MouseEvent('auxclick', { bubbles: true, cancelable: true, button: 1 });
      anchorLink.dispatchEvent(middle);
      expect(middle.defaultPrevented).toBe(true);
      await vi.waitFor(() => expect(booted.app.getMarkdown()).toContain('另一篇'));
      expect(booted.readTextFile).toHaveBeenCalledTimes(2);
      expect(booted.readTextFile).toHaveBeenLastCalledWith('/docs/other.md');
      expect(booted.openExternal).not.toHaveBeenCalled();
    } finally {
      booted.cleanup();
    }
  });
});
