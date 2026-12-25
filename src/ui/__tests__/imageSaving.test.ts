import { afterEach, expect, it, vi } from 'vitest';
import { createBlueEditor } from '../../editor/createEditor';
import { bridge, resolveImageDisplaySrc } from '../../services/bridge';
import { isAllowedImage, markdownToCleanHtml, markdownToEditorHtml, renderSplitPreview } from '../../services/markdown';

const hosts: ReturnType<typeof createBlueEditor>[] = [];
afterEach(() => {
  hosts.splice(0).forEach(host => host.destroy());
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function setup(path: string | null) {
  const div = () => document.createElement('div');
  const onToast = vi.fn();
  const onSharedAsset = vi.fn();
  const host = createBlueEditor({
    element: div(), scrollContainer: div(), slashMenuEl: div(), tableBarEl: div(), bubbleBarEl: div(),
    getDocPath: () => path, getTabId: () => path || '未命名',
    getAssetOptions: () => ({ assetDirMode: 'shared', assetDirName: '图片 目录' }), onSharedAsset,
    isTypewriter: () => false, isFocusMode: () => false, onToast,
    onChange: vi.fn(), onSelectionChange: vi.fn(), onOpenCard: vi.fn(), onOpenLink: vi.fn(),
  });
  hosts.push(host);
  const view = host.editor.view;
  const paste = () => {
    const file = { name: '照[片].png', type: 'image/png', arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer };
    const event = { clipboardData: { files: [file] }, preventDefault: vi.fn() } as unknown as ClipboardEvent;
    view.props.handlePaste!.call(view, view, event, undefined!);
  };
  return { host, view, paste, onToast, onSharedAsset, change: (to: string | null) => { path = to; } };
}

it('共用图片按段编码一次，文件名中的方括号可往返', async () => {
  const path = '/docs/a.md';
  const { host, paste, onSharedAsset } = setup(path);
  const save = vi.spyOn(bridge, 'saveAsset').mockResolvedValue('图片 目录/a(b)#%20.png');
  paste();
  expect(await host.waitForImages()).toBe(true);
  expect(save).toHaveBeenCalledWith(path, '照[片].png', new Uint8Array([1, 2, 3]), { assetDirMode: 'shared', assetDirName: '图片 目录' });
  expect(onSharedAsset).toHaveBeenCalledWith(path);
  const md = host.getMarkdown();
  expect(md).toContain('![照\\[片\\].png](%E5%9B%BE%E7%89%87%20%E7%9B%AE%E5%BD%95/a%28b%29%23%2520.png)');
  host.setMarkdown(md);
  expect(host.getMarkdown()).toBe(md);
});

it('异步插图期间切页再返回也不向新加载的正文插图', async () => {
  const { host, paste, change } = setup('/a.md');
  let finish!: (src: string) => void;
  const save = vi.spyOn(bridge, 'saveAsset').mockImplementation(() => new Promise(resolve => { finish = resolve; }));
  paste();
  await vi.waitFor(() => expect(save).toHaveBeenCalled());
  change('/b.md');
  host.setMarkdown('第二篇');
  change('/a.md');
  host.setMarkdown('第一篇');
  const pending = host.waitForImages();
  finish('assets/p.png');
  expect(await pending).toBe(false);
  expect(host.getMarkdown()).toBe('第一篇\n');
});

it('切换目录刷新同名图显示地址，正文仍为相对路径，分屏源码也能显示', () => {
  const { host, change, view } = setup('/a/a.md');
  const md = '![图](assets/p.png)';
  host.setMarkdown(md);
  expect(view.dom.querySelector('img[src]')?.getAttribute('src')).toBe('/a/assets/p.png');
  change('/b/b.md');
  host.setMarkdown(md);
  expect(view.dom.querySelector('img[src]')?.getAttribute('src')).toBe('/b/assets/p.png');
  expect(host.getMarkdown()).toBe(md + '\n');
  const { fragment } = renderSplitPreview(md, src => resolveImageDisplaySrc(src, '/b/b.md'));
  expect(fragment.querySelector('img')?.getAttribute('src')).toBe('/b/assets/p.png');
});

it('未命名内嵌图片重载仍保留，拒绝其他 data 地址', async () => {
  const { host, paste, view } = setup(null);
  paste();
  expect(await host.waitForImages()).toBe(true);
  const md = host.getMarkdown();
  expect(md).toContain('data:image/png;base64,AQID');
  host.setMarkdown(md);
  expect(host.getMarkdown()).toBe(md);
  for (const src of ['data:text/html;base64,AQID', 'data:image/svg+xml;base64,AQID', 'data:image/png,abc']) {
    host.editor.commands.setContent(`<img src="${src}">`);
    expect(view.dom.querySelector('img')).toBeNull();
  }
});

function typeImage(src: string) {
  const { view } = setup('/docs/a.md');
  view.setProps({ handleScrollToSelection: () => true });
  for (const char of `![图](${src})`) {
    const { from, to } = view.state.selection;
    const insert = () => view.state.tr.insertText(char, from, to);
    if (!view.someProp('handleTextInput', handler => handler(view, from, to, char, insert))) {
      view.dispatch(insert());
    }
  }
  return view.state.doc;
}

it.each(['javascript:alert(1)', 'file:///etc/passwd', 'data:image/svg+xml;base64,AQID'])('富文本手输禁用图片地址 %s 保留原文', src => {
  const doc = typeImage(src);
  doc.descendants(node => { expect(node.type.name).not.toBe('image'); });
  expect(doc.textContent).toBe(`![图](${src})`);
});

it.each(['assets/a.png', 'https://example.org/a.png', ...['png', 'jpeg', 'gif', 'webp'].map(type => `data:image/${type};base64,AQID`)])('富文本手输允许的地址 %s 生成图片', src => {
  const doc = typeImage(src);
  const images: unknown[] = [];
  doc.descendants(node => { if (node.type.name === 'image') images.push(node.toJSON()); });
  expect(images).toContainEqual(expect.objectContaining({
    attrs: expect.objectContaining({ alt: '图', src }),
  }));
});

it('Markdown、HTML 粘贴与预览共用同一套图片地址规则', () => {
  const { host, view } = setup(null);
  const blocked = [
    'javascript:alert(1)', 'vbscript:msgbox(1)', 'java\nscript:alert(1)', ' javascript:bad',
    'file:///etc/hosts', 'blob:https://example.org/x', 'ftp://example.org/img', 'custom:foo', '//example.org/a',
    'data:image/svg+xml;base64,AQID', 'data:text/html;base64,AQID', 'data:image/png;base64,====',
  ];
  for (const src of blocked) {
    expect(isAllowedImage(src), src).toBe(false);
    host.editor.commands.setContent(`<img src="${src}">`);
    expect(view.dom.querySelector('img'), src).toBeNull();
    const tpl = document.createElement('template');
    tpl.innerHTML = markdownToCleanHtml(`<img src="${src}">`);
    expect(tpl.content.querySelector('img[src]'), src).toBeNull();
    expect(markdownToEditorHtml(`![图](${src})`), src).not.toContain('<img');
  }
  for (const src of ['a.png', '../图/a.png', '/docs/a.png', 'C:\\docs\\a.png', 'D:/docs/a.png',
    'https://example.org/p.png', 'http://localhost:123/p.png', 'asset:///docs/images/a.png', 'https://asset.localhost/a',
    ...['png', 'jpeg', 'gif', 'webp'].map(type => `data:image/${type};base64,AQID`)]) {
    expect(isAllowedImage(src), src).toBe(true);
    host.editor.commands.setContent(`<img src="${src}">`);
    expect(view.dom.querySelector('img[src]'), src).not.toBeNull();
    expect(markdownToEditorHtml(`![图](${src})`), src).toContain('<img');
  }
});

it.each(['onerror', 'onabort'])('FileReader %s 会通知等待关闭的任务并清理', async event => {
  const { host, paste, onToast } = setup(null);
  vi.stubGlobal('FileReader', class {
    readAsDataURL() { (this as unknown as Record<string, () => void>)[event](); }
  });
  paste();
  expect(await host.waitForImages()).toBe(false);
  expect(onToast).toHaveBeenCalledWith(expect.stringContaining('无法读取图片'));
  expect(await host.waitForImages()).toBe(true);
});

it('图片目录允许中文空格，拒绝路径、保留设备名和文档专用目录', async () => {
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {} }));
  const { assetDirectoryError } = await import('../settingsDialog');
  for (const bad of ['a/b', 'a\\b', 'a..b', 'a:b', 'a?', 'foo.AsSeTs', 'nul.txt', 'COM1', 'lpt9', 'aux', 'foo ', 'bar.', 'a\nb', '\t', '\r\n', '\u0085', 'COM¹', 'com².txt', 'COM³', 'LPT¹', 'LPT²', 'lpt³.jpg']) {
    expect(assetDirectoryError(bad)).not.toBe('');
  }
  expect(assetDirectoryError('笔记 图片')).toBe('');
  expect(assetDirectoryError('')).toBe('');
});
