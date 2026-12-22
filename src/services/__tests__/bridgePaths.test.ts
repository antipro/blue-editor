import { afterEach, expect, it, vi } from 'vitest';
import { bridge, fileUrlToPath, resolveImageDisplaySrc, resolveLocalFilePath } from '../bridge';

const share = '\\\\server\\share';

afterEach(() => vi.unstubAllGlobals());

it('普通读取省略可选字段，保护保存和按需草稿传递准确参数', async () => {
  const path = '/a.md';
  const invoke = vi.fn().mockResolvedValue({ content: '正文', diskBytes: 6 });
  vi.stubGlobal('window', { __TAURI_INTERNALS__: { invoke } });
  await bridge.readTextFile(path);
  await bridge.readTextFile(path, true);
  await bridge.draftRead('a', 88);
  await bridge.writeTextFile(path, '正文', 'LF', { largeFileMode: true });
  expect(invoke.mock.calls.map(call => call[1])).toEqual([{ path }, { path, smallOnly: true }, { id: 'a', savedAt: 88 }, expect.objectContaining({ largeFileMode: true })]);
});

it('重建文件与两种历史快照的参数原样交给桌面端', async () => {
  const invoke = vi.fn().mockResolvedValue('saved');
  vi.stubGlobal('window', { __TAURI_INTERNALS__: { invoke } });
  const path = '/notes/a.md';
  const opts = { saveMode: 'manual', allowCreate: true, createOnly: true, expectedFingerprint: null } as const;
  await bridge.writeTextFile(path, '正文', 'LF', opts);
  expect(invoke.mock.calls[0].slice(0, 2)).toEqual(['write_text_file', { path, content: '正文', eol: 'LF', ...opts }]);
  for (const kind of ['doc', 'backup'] as const) {
    await bridge.historySnap(path, '正文', kind);
    expect(invoke.mock.calls.at(-1)?.slice(0, 2)).toEqual(['history_snap', { docPath: path, content: '正文', kind }]);
  }
});

it.each([
  ['file://server/share/p.png', share + '\\p.png'],
  ['file:///Z:/a.png', 'Z:\\a.png'], ['file:///a/b.png', '/a/b.png'],
  ['file:///C:/bad%.png', ''], ['file:///a%20b%23.png?q#s', '/a b#.png'],
])('转换文件地址 %s', (src, expected) => {
  expect(fileUrlToPath(src)).toBe(expected);
  expect(resolveLocalFilePath(src, null)).toBe(expected || null);
  expect(resolveImageDisplaySrc(src, null)).toBe(expected);
});

it.each([
  ['Z:\\foo.md', './p.png', 'Z:\\p.png'],
  ['Z:\\foo.md', '../p.png', 'Z:\\p.png'],
  ['Z:\\foo.md', '图%20片%23.png#x', 'Z:\\图 片#.png'],
  ['Z:\\foo.md', 'C:/a%20b.png', 'C:\\a b.png'],
  [share + '\\dir\\foo.md', './p.png', share + '\\dir\\p.png'],
  [share + '\\dir\\foo.md', '../p.png', share + '\\p.png'],
  [share + '\\dir\\foo.md', '中文%25.png', share + '\\dir\\中文%.png'],
  [share + '\\dir\\foo.md', '/tmp/a.png', '/tmp/a.png'],
  ['/Users/a/foo.md', './p.png', '/Users/a/p.png'],
  ['/Users/a/foo.md', '../p.png', '/Users/p.png'],
  ['/Users/a/foo.md', '%E4%B8%AD%E6%96%87%20+.png?v=2', '/Users/a/中文 +.png'],
  ['/Users/a/foo.md', share + '\\p.png', share + '\\p.png'],
  ['/Users/a/foo.md', 'file://server/share/p.png', share + '\\p.png'],
])('预览和导出从 %s 读取同一张图片 %s', (doc, src, expected) => {
  expect(resolveLocalFilePath(src, doc)).toBe(expected);
  expect(resolveImageDisplaySrc(src, doc)).toBe(expected);
  const convertFileSrc = vi.fn((path: string) => `asset:${path}`);
  vi.stubGlobal('window', { __TAURI_INTERNALS__: { convertFileSrc } });
  expect(resolveImageDisplaySrc(src, doc)).toBe(`asset:${expected}`);
  expect(convertFileSrc).toHaveBeenCalledOnce();
});

it.each(['http://a/p.png', 'https://a/p.png', 'asset:p', 'data:image/png;base64,AA', 'blob:p'])(
  '外部地址 %s 不当作本地文件读取', (src) => {
    expect(resolveImageDisplaySrc(src, '/foo.md')).toBe(src);
    expect(resolveLocalFilePath(src, '/foo.md')).toBeNull();
  },
);
