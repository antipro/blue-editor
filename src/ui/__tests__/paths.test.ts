import { describe, expect, it } from 'vitest';
import {
  basename, dirname, isPathInside, isSamePath, normalizeLegacyDriveRoot,
  normPath, replacePathPrefix, resolveLocalPath,
} from '../paths';

const share = '\\\\server\\share';

describe('根目录与文件名', () => {
  it.each([
    ['Z:\\foo.md', 'Z:\\', 'foo.md'], ['C:\\foo.md', 'C:\\', 'foo.md'],
    ['Z:/foo.md', 'Z:/', 'foo.md'], ['Z:\\', 'Z:\\', 'Z:\\'],
    ['Z:\\dir\\foo.md', 'Z:\\dir', 'foo.md'],
    [share, share, 'share'], [share + '\\', share, 'share'],
    [share + '\\foo.md', share, 'foo.md'], ['/foo.md', '/', 'foo.md'],
    ['/', '/', '/'], ['/a/b.md', '/a', 'b.md'],
  ])('%s 的父目录和名称', (path, parent, name) => {
    expect(dirname(path)).toBe(parent);
    expect(basename(path)).toBe(name);
  });

  it('没有文件名时使用默认名称', () => {
    expect(basename(null)).toBe('未命名.md');
    expect(basename('')).toBe('未命名.md');
  });

  it('Windows 盘符和共享路径忽略大小写，POSIX 路径保留大小写', () => {
    expect(isSamePath('C:\\M\\A.md', 'c:/m/a.md')).toBe(true);
    expect(isSamePath(share + '\\A.md', '//SERVER/SHARE/a.md')).toBe(true);
    expect(normPath('/M/A.md')).toBe('/M/A.md');
    expect(isSamePath('/M/A.md', '/M/a.md')).toBe(false);
    expect(isPathInside('/M/A.md', '/m')).toBe(false);
    expect(replacePathPrefix('/M/A.md', '/m', '/new')).toBe('/M/A.md');
    expect(replacePathPrefix('/M/A.md', '/M', '/new')).toBe('/new/A.md');
  });

  it('保留根目录，只有旧设置里的纯盘符需要补全', () => {
    expect(normPath('Z:\\')).toBe('z:/');
    expect(normPath(share + '\\a.md')).toBe('//server/share/a.md');
    expect(normPath('/')).toBe('/');
    expect(isSamePath('Z:', 'Z:\\')).toBe(false);
    expect(isSamePath('Z:\\a.md', 'z:/A.md')).toBe(true);
    expect(normalizeLegacyDriveRoot('Z:')).toBe('Z:\\');
    expect(normalizeLegacyDriveRoot('c:')).toBe('c:\\');
    for (const path of ['', 'Z:foo', 'Z:/', share, '/', 'xx:', '1:']) {
      expect(normalizeLegacyDriveRoot(path)).toBe(path);
    }
  });
});

describe('目录边界', () => {
  it.each([
    ['Z:\\a.md', 'Z:\\', true], ['Z:\\foobar', 'Z:\\foo', false],
    ['Z:\\a.md', 'Z:', false], ['/a.md', '/', true], [share, '/', false],
    [share + '\\a.md', share, true], [share + '2', share, false],
  ] as const)('%s 是否位于 %s', (child, parent, inside) => {
    expect(isPathInside(child, parent)).toBe(inside);
  });

  it.each([
    ['Z:\\foobar\\x.md', 'Z:\\foo', 'Z:\\abc', 'Z:\\foobar\\x.md'],
    ['Z:\\foo', 'z:/FOO/', 'Z:\\abc', 'Z:\\abc'],
    ['Z:\\foo\\X.md', 'z:/foo', share, share + '\\X.md'],
    [share + '\\x.md', share, 'C:\\', 'C:\\x.md'],
    ['Z:/a.md', 'Z:\\', '/', '/a.md'], ['/a.md', '/', '/docs', '/docs/a.md'],
  ])('替换 %s 的目录', (full, oldDir, newDir, expected) => {
    expect(replacePathPrefix(full, oldDir, newDir)).toBe(expected);
  });
});

it.each([
  ['Z:\\foo.md', '../p.png', 'Z:\\p.png'], ['C:\\foo.md', './a/../p.png', 'C:\\p.png'],
  [share + '\\foo.md', '../../p.png', share + '\\p.png'],
  [share + '\\dir\\foo.md', '..\\..\\p.png', share + '\\p.png'],
  ['/foo.md', '../../p.png', '/p.png'], ['/a/b.md', '../c.md?q=1#s', '/c.md'],
  ['/a/b.md', '%E4%B8%AD%E6%96%87.md#sec', '/a/中文.md'],
  ['Z:/foo.md', 'a%20b%23%2520.md', 'Z:\\a b#%20.md'],
  ['/foo.md', 'bad%.png', '/bad%.png'], ['/foo.md', '#sec', ''],
  ['/foo.md', 'Z:/a%20b.md#sec', 'Z:\\a b.md'],
  ['/foo.md', share + '\\a%20b.md', share + '\\a b.md'],
  ['Z:/foo.md', '/Users/a/p.png', '/Users/a/p.png'],
  ['/foo.md', '/Users/alice/Library/Application%20Support/a.png', '/Users/alice/Library/Application Support/a.png'],
  ['/foo.md', 'C:/Users/alice/My%20Pictures/a.png', 'C:\\Users\\alice\\My Pictures\\a.png'],
  ['/foo.md', '/Users/alice/100%测试.png', '/Users/alice/100%测试.png'],
  ['/foo.md', 'C:/Users/alice/100%测试.png', 'C:\\Users\\alice\\100%测试.png'],
  ['/foo.md', 'file:///Users/alice/Library/Application%20Support/a.png', '/Users/alice/Library/Application Support/a.png'],
  ['/foo.md', 'file:///D:/Pics/A%23B.png', 'D:\\Pics\\A#B.png'],
  ['/foo.md', 'file:///D:/Pics/A%2520B.png', 'D:\\Pics\\A%20B.png'],
  ['/foo.md', 'D:/Pics/A%23B.png', 'D:\\Pics\\A#B.png'],
  ['/foo.md', 'D:/Pics/A%2520B.png', 'D:\\Pics\\A%20B.png'],
  ['D:/docs/a.md', './A%23B.png', 'D:\\docs\\A#B.png'],
  ['D:/docs/a.md', './A%2520B.png', 'D:\\docs\\A%20B.png'],
])('从 %s 解析 %s', (doc, ref, expected) => {
  expect(resolveLocalPath(doc, ref)).toBe(expected);
});
