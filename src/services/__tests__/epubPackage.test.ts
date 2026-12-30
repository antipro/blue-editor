import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate';

vi.mock('../epub.css?raw', () => ({
  default: readFileSync(resolve(process.cwd(), 'src/services/epub.css'), 'utf-8'),
}));
import {
  buildEpubPackage,
  buildOcfZip,
  EPUB_ERRORS,
  EPUB_LIMITS,
  EPUB_NAMESPACES,
  escapeXmlAttr,
  escapeXmlText,
  filterXmlChars,
  parseXmlStrict,
  serializeXmlDocument,
  serializeXmlElement,
  validateOcfPath,
  xmlElement,
  xmlText,
  type EpubBookContent,
  type EpubImageAsset,
  type XmlNode,
} from '../epubPackage';

function pngBytes(width = 2, height = 2): Uint8Array {
  const bytes = new Uint8Array(33);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const view = new DataView(bytes.buffer);
  view.setUint32(8, 13);
  bytes.set([0x49, 0x48, 0x44, 0x52], 12);
  view.setUint32(16, width);
  view.setUint32(20, height);
  bytes[24] = 8;
  bytes[25] = 6;
  return bytes;
}

const MIMETYPE = strToU8('application/epub+zip');

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    crc ^= bytes[i];
    for (let j = 0; j < 8; j++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return (crc ^ 0xffffffff) >>> 0;
}

interface ZipEntry {
  name: string;
  method: number;
  flags: number;
  crc: number;
  compressedSize: number;
  size: number;
  localOffset: number;
  extraLength: number;
  commentLength: number;
  data: Uint8Array;
}

function readZip(bytes: Uint8Array): { entries: ZipEntry[]; centralOffset: number; eocdOffset: number; totalEntries: number } {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const eocdOffset = bytes.length - 22;
  expect(view.getUint32(eocdOffset, true)).toBe(0x06054b50);
  const totalEntries = view.getUint16(eocdOffset + 10, true);
  const centralSize = view.getUint32(eocdOffset + 12, true);
  const centralOffset = view.getUint32(eocdOffset + 16, true);
  expect(centralOffset + centralSize).toBe(eocdOffset);
  const entries: ZipEntry[] = [];
  let cursor = centralOffset;
  for (let i = 0; i < totalEntries; i++) {
    expect(view.getUint32(cursor, true)).toBe(0x02014b50);
    const flags = view.getUint16(cursor + 8, true);
    const method = view.getUint16(cursor + 10, true);
    const crc = view.getUint32(cursor + 16, true);
    const compressedSize = view.getUint32(cursor + 20, true);
    const size = view.getUint32(cursor + 24, true);
    const nameLength = view.getUint16(cursor + 28, true);
    const extraLength = view.getUint16(cursor + 30, true);
    const commentLength = view.getUint16(cursor + 32, true);
    const localOffset = view.getUint32(cursor + 42, true);
    const name = strFromU8(bytes.subarray(cursor + 46, cursor + 46 + nameLength));
    // 本地文件头核对
    expect(view.getUint32(localOffset, true)).toBe(0x04034b50);
    expect(view.getUint16(localOffset + 6, true)).toBe(flags);
    expect(view.getUint16(localOffset + 8, true)).toBe(method);
    expect(view.getUint32(localOffset + 14, true)).toBe(crc);
    const localNameLength = view.getUint16(localOffset + 26, true);
    const localExtraLength = view.getUint16(localOffset + 28, true);
    const localName = strFromU8(bytes.subarray(localOffset + 30, localOffset + 30 + localNameLength));
    expect(localName).toBe(name);
    const dataStart = localOffset + 30 + localNameLength + localExtraLength;
    const data = bytes.subarray(dataStart, dataStart + compressedSize);
    entries.push({ name, method, flags, crc, compressedSize, size, localOffset, extraLength, commentLength, data });
    cursor += 46 + nameLength + extraLength + commentLength;
  }
  return { entries, centralOffset, eocdOffset, totalEntries };
}

/** 只接受首项 STORE、无额外字段、无加密、无数据描述符、CRC 与解压内容一致的 OCF 样本 */
function assertOcfFirstItem(bytes: Uint8Array): void {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  expect(view.getUint32(0, true)).toBe(0x04034b50);
  expect(view.getUint16(4, true)).toBe(20);
  expect(view.getUint16(6, true)).toBe(0);
  expect(view.getUint16(8, true)).toBe(0);
  expect(view.getUint16(26, true)).toBe(8);
  expect(view.getUint16(28, true)).toBe(0);
  expect(view.getUint32(14, true)).toBe(crc32(MIMETYPE));
  expect(view.getUint32(18, true)).toBe(20);
  expect(view.getUint32(22, true)).toBe(20);
  expect(strFromU8(bytes.subarray(30, 38))).toBe('mimetype');
  expect(strFromU8(bytes.subarray(38, 58))).toBe('application/epub+zip');
  expect(view.getUint32(58, true)).toBe(0x04034b50);
  const { entries, centralOffset } = readZip(bytes);
  expect(strFromU8(bytes.subarray(centralOffset + 46, centralOffset + 54))).toBe('mimetype');
  expect(entries[0]).toMatchObject({
    name: 'mimetype', method: 0, flags: 0, crc: crc32(MIMETYPE), compressedSize: 20, size: 20, localOffset: 0,
  });
  expect(entries[0].extraLength).toBe(0);
  expect(entries[0].commentLength).toBe(0);
  expect(view.getUint16(entries[0].localOffset + 28, true)).toBe(0);
  expect(strFromU8(unzipSync(bytes).mimetype)).toBe('application/epub+zip');
}

describe('XML 严格写入', () => {
  it('按 XML 1.0 合法码点过滤并保留 emoji、NBSP 与合法代理对，剔除孤立代理和非法控制符', () => {
    const raw = '甲\u0000\u0008\u000b\u000c\u001f\uFFFF\uFFFE\uD800\uDC00乙😀\uD800\uD83D\uD83D\uDE00\u00a0';
    expect(filterXmlChars(raw)).toBe('甲\u{10000}乙😀😀\u00a0');
    expect(escapeXmlText('a&b<c>d"e\'f ]]> \u00a0')).toBe('a&amp;b&lt;c&gt;d"e\'f ]]&gt; \u00a0');
    expect(escapeXmlText('x&nbsp;')).toBe('x&amp;nbsp;');
    expect(escapeXmlAttr('a"b\tc\nd\re&f<g>')).toBe('a&quot;b&#9;c&#10;d&#13;e&amp;f&lt;g&gt;');
  });

  it('属性统一双引号、空元素自闭合、非法元素名与重复属性被拒绝', () => {
    const el = xmlElement('root', [['a', '1"2'], ['b', 'x\ty']], [
      xmlElement('empty', [], []),
      xmlElement('p', [], [xmlText('甲 & < > 😀')]),
    ]);
    const xml = serializeXmlDocument(el);
    expect(xml.startsWith('<?xml version="1.0" encoding="UTF-8"?>\n')).toBe(true);
    expect(xml).toContain('a="1&quot;2"');
    expect(xml).toContain('b="x&#9;y"');
    expect(xml).toContain('<empty/>');
    expect(xml).not.toContain('&nbsp;');
    const doc = parseXmlStrict(xml, { root: 'root' });
    expect(doc.documentElement.textContent).toContain('甲 & < > 😀');
    expect(() => serializeXmlElement(xmlElement('bad name'))).toThrow(EPUB_ERRORS.invalidStructure);
    expect(() => serializeXmlElement(xmlElement('p', [['a', '1'], ['a', '2']]))).toThrow(EPUB_ERRORS.invalidStructure);
  });

  it('严格解析拒绝损坏 XML、错误根元素与错误命名空间', () => {
    expect(() => parseXmlStrict('<root><p></root>', { root: 'root' })).toThrow(EPUB_ERRORS.invalidStructure);
    expect(() => parseXmlStrict('<other xmlns="urn:test"/>', { root: 'root', namespace: 'urn:test' })).toThrow(EPUB_ERRORS.invalidStructure);
    expect(() => parseXmlStrict('<root xmlns="urn:other"/>', { root: 'root', namespace: 'urn:test' })).toThrow(EPUB_ERRORS.invalidStructure);
    expect(parseXmlStrict('<root xmlns="urn:test"/>', { root: 'root', namespace: 'urn:test' }).documentElement.localName).toBe('root');
  });
});

describe('OCF ZIP32 容器', () => {
  it('首项字节、中央目录、EOCD 与解包结果全部符合 OCF 要求', () => {
    const container = strToU8('<?xml version="1.0" encoding="UTF-8"?><container/>');
    const zip = buildOcfZip([
      { path: 'META-INF/container.xml', bytes: container, store: false },
      { path: 'OEBPS/content.opf', bytes: strToU8('<package/>'), store: false },
      { path: 'OEBPS/images/img-0001.png', bytes: pngBytes(), store: true },
    ]);
    assertOcfFirstItem(zip);
    const { entries } = readZip(zip);
    expect(entries.map((e) => e.name)).toEqual([
      'mimetype', 'META-INF/container.xml', 'OEBPS/content.opf', 'OEBPS/images/img-0001.png',
    ]);
    expect(entries[1].method).toBe(8);
    expect(entries[2].method).toBe(8);
    expect(entries[3].method).toBe(0);
    expect(entries[0].flags).toBe(0);
    expect(entries.every((e) => e.flags === 0 && e.extraLength === 0 && e.commentLength === 0)).toBe(true);
    // 固定时间戳 2000-01-01 00:00:00（DOS 时间与日期字段）
    const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
    expect(view.getUint16(10, true)).toBe(0);
    expect(view.getUint16(12, true)).toBe(((2000 - 1980) << 9) | (1 << 5) | 1);
    const unzipped = unzipSync(zip);
    expect(Object.keys(unzipped)).toEqual([
      'mimetype', 'META-INF/container.xml', 'OEBPS/content.opf', 'OEBPS/images/img-0001.png',
    ]);
    expect(strFromU8(unzipped['META-INF/container.xml'])).toBe(strFromU8(container));
    expect(Array.from(unzipped['OEBPS/images/img-0001.png'])).toEqual(Array.from(pngBytes()));
  });

  it('反例：首项被压缩、带 extra、前置文件、缺少 mimetype 都不能通过 OCF 首项校验', () => {
    const namespace: Record<string, Uint8Array> = Object.create(null);
    void namespace;
    const compressedFirst = zipSync({ mimetype: [MIMETYPE, { level: 6 }] }, { level: 6 });
    expect(() => assertOcfFirstItem(compressedFirst)).toThrow();
    const withExtra = zipSync({
      mimetype: [MIMETYPE, { level: 0, extra: { 42: new Uint8Array([1]) } }],
    }, { level: 6 });
    expect(() => assertOcfFirstItem(withExtra)).toThrow();
    const integerFirst = zipSync(Object.assign(Object.create(null), {
      0: strToU8('x'),
      mimetype: [MIMETYPE, { level: 0 }],
    }), { level: 6 });
    expect(() => assertOcfFirstItem(integerFirst)).toThrow();
    const wrongOrder = zipSync(Object.assign(Object.create(null), {
      'META-INF/container.xml': strToU8('<container/>'),
      mimetype: [MIMETYPE, { level: 0 }],
    }), { level: 6 });
    expect(() => assertOcfFirstItem(wrongOrder)).toThrow();
    const onlyOther = zipSync(Object.assign(Object.create(null), {
      'META-INF/container.xml': strToU8('<container/>'),
    }), { level: 6 });
    expect(() => assertOcfFirstItem(onlyOther)).toThrow();
  });

  it('反例：CRC 错误与中央目录偏移错误会被字节核对发现', () => {
    const zip = buildOcfZip([{ path: 'META-INF/container.xml', bytes: strToU8('<container/>') }]);
    const badCrc = zip.slice();
    badCrc[14] ^= 0xff;
    expect(() => readZip(badCrc)).toThrow();
    const badOffset = zip.slice();
    const eocd = badOffset.length - 22;
    new DataView(badOffset.buffer).setUint32(eocd + 16, 9999, true);
    expect(() => readZip(badOffset)).toThrow();
    const truncated = zip.slice(0, zip.length - 5);
    expect(() => readZip(truncated)).toThrow();
  });

  it('拒绝重复路径、非 ASCII、绝对路径、..、整数键与达到上限的条目数', () => {
    const one = () => strToU8('x');
    expect(() => validateOcfPath('a/b.txt')).not.toThrow();
    for (const bad of ['', '/abs.txt', 'a//b.txt', 'a/../b.txt', '../x', 'a\\b', 'a/中文.txt', 'C:/x', '123', '0123', 'a/', './x']) {
      expect(() => validateOcfPath(bad)).toThrow(EPUB_ERRORS.invalidStructure);
    }
    expect(() => buildOcfZip([
      { path: 'OEBPS/a.xml', bytes: one() },
      { path: 'OEBPS/a.xml', bytes: one() },
    ])).toThrow(EPUB_ERRORS.invalidStructure);
    expect(() => buildOcfZip([{ path: 'mimetype', bytes: one() }])).toThrow(EPUB_ERRORS.invalidStructure);
    expect(() => buildOcfZip([{ path: '中文.xml', bytes: one() }])).toThrow(EPUB_ERRORS.invalidStructure);
    expect(() => buildOcfZip([{ path: '/abs.xml', bytes: one() }])).toThrow(EPUB_ERRORS.invalidStructure);
    expect(() => buildOcfZip([{ path: 'a/../b.xml', bytes: one() }])).toThrow(EPUB_ERRORS.invalidStructure);
    expect(() => buildOcfZip([{ path: '42', bytes: one() }])).toThrow(EPUB_ERRORS.invalidStructure);
    const tooMany = Array.from({ length: EPUB_LIMITS.maxZipEntries - 1 }, (_, i) => ({ path: `f${i}.txt`, bytes: one() }));
    // 加上 mimetype 共 65,535 项，应直接拒绝
    expect(tooMany.length + 1).toBe(EPUB_LIMITS.maxZipEntries);
    expect(() => buildOcfZip(tooMany)).toThrow(EPUB_ERRORS.contentTooLarge);
  });
});

function sampleBook(): EpubBookContent {
  const math = xmlElement('math', [
    ['xmlns', EPUB_NAMESPACES.mathml],
    ['display', 'inline'],
    ['alttext', 'x^2'],
  ], [
    xmlElement('msup', [], [xmlElement('mi', [], [xmlText('x')]), xmlElement('mn', [], [xmlText('2')])]),
  ]);
  const img: EpubImageAsset = {
    id: 'img0001',
    href: 'images/img-0001.png',
    mediaType: 'image/png',
    extension: 'png',
    bytes: pngBytes(4, 4),
  };
  const ch1Body: XmlNode[] = [
    xmlElement('h1', [['id', 'h0001']], [xmlText('第一章 甲 & 乙')]),
    xmlElement('p', [], [
      xmlText('正文 emoji 😀 与 '),
      xmlElement('a', [['href', 'chapter-002.xhtml#h0002']], [xmlText('跳转')]),
      xmlText(' 和 '),
      xmlElement('span', [['class', 'math-inline'], ['id', 'm0001']], [math]),
    ]),
    xmlElement('p', [], [xmlElement('img', [['src', 'images/img-0001.png'], ['alt', '插图 1']])]),
  ];
  const ch2Body: XmlNode[] = [
    xmlElement('h2', [['id', 'h0002']], [xmlText('第二章')]),
    xmlElement('p', [], [xmlElement('a', [['href', 'chapter-001.xhtml#h0001']], [xmlText('返回')])]),
  ];
  return {
    title: '样书标题',
    language: 'zh-CN',
    chapters: [
      { id: 'c001', href: 'chapter-001.xhtml', title: '第一章 甲 & 乙', startId: 'start-001', body: ch1Body, hasMath: true },
      { id: 'c002', href: 'chapter-002.xhtml', title: '第二章', startId: 'start-002', body: ch2Body, hasMath: false },
    ],
    nav: [
      {
        label: '第一章 甲 & 乙',
        href: 'chapter-001.xhtml#h0001',
        children: [{ label: '第二章', href: 'chapter-002.xhtml#h0002', children: [] }],
      },
    ],
    images: [img],
    formulas: [{
      chapterNumber: 1,
      anchor: 'f-ch001',
      chapterHref: 'chapter-001.xhtml',
      chapterTitle: '第一章 甲 & 乙',
      items: [{
        chapterNumber: 1, chapterHref: 'chapter-001.xhtml', anchor: 'm0001', latex: 'x^2', display: false,
      }],
    }],
  };
}

describe('EPUB 3 整书打包与清单对账', () => {
  it('OPF、nav、NCX、章节、公式页与资源双向对账，所有 XML 严格解析且命名空间正确', () => {
    const book = sampleBook();
    const bytes = buildEpubPackage(book, {
      now: new Date('2024-05-06T07:08:09.123Z'),
      uuid: '22222222-2222-4222-8222-222222222222',
    });
    assertOcfFirstItem(bytes);
    const files = unzipSync(bytes);
    const names = Object.keys(files);
    expect(names).toEqual([
      'mimetype', 'META-INF/container.xml', 'OEBPS/content.opf', 'OEBPS/nav.xhtml', 'OEBPS/toc.ncx',
      'OEBPS/style.css', 'OEBPS/chapter-001.xhtml', 'OEBPS/chapter-002.xhtml', 'OEBPS/formulas.xhtml',
      'OEBPS/images/img-0001.png',
    ]);
    for (const imageFile of Object.keys(files).filter((name) => name.startsWith('OEBPS/images/'))) {
      expect(names.includes(imageFile)).toBe(true);
    }
    const xmlPaths = names.filter((name) => /\.(?:xml|opf|ncx|xhtml)$/.test(name));
    expect(xmlPaths).toHaveLength(7);
    const docs = new Map<string, Document>();
    for (const path of xmlPaths) {
      const xml = strFromU8(files[path]);
      expect(new TextDecoder('utf-8', { fatal: true }).decode(files[path])).toBe(xml);
      expect(xml.startsWith('<?xml version="1.0" encoding="UTF-8"?>')).toBe(true);
      expect(xml).not.toContain('&nbsp;');
      expect(xml).not.toMatch(/<!DOCTYPE|<!ENTITY/i);
      const doc = new DOMParser().parseFromString(xml, 'application/xml');
      expect(doc.getElementsByTagName('parsererror')).toHaveLength(0);
      docs.set(path, doc);
    }
    const container = docs.get('META-INF/container.xml')!;
    expect(container.documentElement.namespaceURI).toBe(EPUB_NAMESPACES.container);
    const rootfile = container.getElementsByTagName('rootfile')[0];
    expect(rootfile.getAttribute('full-path')).toBe('OEBPS/content.opf');
    expect(rootfile.getAttribute('media-type')).toBe('application/oebps-package+xml');
    expect(files['OEBPS/content.opf']).toBeTruthy();

    const opf = docs.get('OEBPS/content.opf')!;
    expect(opf.documentElement.namespaceURI).toBe(EPUB_NAMESPACES.opf);
    expect(opf.documentElement.getAttribute('version')).toBe('3.0');
    expect(opf.documentElement.getAttribute('unique-identifier')).toBe('uid');
    const identifier = opf.getElementsByTagName('dc:identifier')[0];
    expect(identifier.getAttribute('id')).toBe('uid');
    expect(identifier.textContent).toBe('urn:uuid:22222222-2222-4222-8222-222222222222');
    expect(opf.getElementsByTagName('dc:title')[0].textContent).toBe('样书标题');
    expect(opf.getElementsByTagName('dc:language')[0].textContent).toBe('zh-CN');
    const metas = [...opf.getElementsByTagName('meta')];
    expect(metas).toHaveLength(1);
    expect(metas[0].getAttribute('property')).toBe('dcterms:modified');
    expect(metas[0].textContent).toBe('2024-05-06T07:08:09Z');
    expect(opf.getElementsByTagName('dc:creator')).toHaveLength(0);

    const items = [...opf.getElementsByTagName('item')];
    const manifestIds = items.map((item) => item.getAttribute('id'));
    const manifestHrefs = items.map((item) => item.getAttribute('href'));
    expect(new Set(manifestIds).size).toBe(manifestIds.length);
    expect(new Set(manifestHrefs).size).toBe(manifestHrefs.length);
    const navItems = items.filter((item) => item.getAttribute('properties') === 'nav');
    expect(navItems).toHaveLength(1);
    expect(navItems[0].getAttribute('id')).toBe('nav');
    expect(navItems[0].getAttribute('href')).toBe('nav.xhtml');
    const mathItems = items.filter((item) => (item.getAttribute('properties') || '').includes('mathml'));
    expect(mathItems.map((item) => item.getAttribute('href'))).toEqual(['chapter-001.xhtml']);
    // ZIP 去掉前三个专用文件后的 OEBPS 路径集合严格等于 manifest 的 href 集合
    const zipOebps = names
      .filter((name) => name.startsWith('OEBPS/') && name !== 'OEBPS/content.opf')
      .map((name) => name.slice('OEBPS/'.length));
    expect(new Set(zipOebps)).toEqual(new Set(manifestHrefs));
    expect(zipOebps).toHaveLength(manifestHrefs.length);
    // 清单媒体类型与扩展名/文件头核对
    for (const item of items) {
      const href = item.getAttribute('href')!;
      if (href.startsWith('images/')) {
        const mediaType = item.getAttribute('media-type');
        const ext = href.split('.').pop();
        const data = files[`OEBPS/${href}`];
        expect(data[0]).toBe(0x89);
        expect(data[1]).toBe(0x50);
        expect(ext).toBe('png');
        expect(mediaType).toBe('image/png');
      }
    }
    // 书脊顺序：章节依次恰好一次，公式页在末尾且 nonlinear
    const spine = [...opf.getElementsByTagName('spine')][0];
    expect(spine.getAttribute('toc')).toBe('ncx');
    const itemrefs = [...spine.getElementsByTagName('itemref')];
    expect(itemrefs.map((ref) => ref.getAttribute('idref'))).toEqual(['c001', 'c002', 'formulas']);
    expect(itemrefs.map((ref) => ref.getAttribute('linear'))).toEqual([null, null, 'no']);
    for (const ref of itemrefs) expect(manifestIds).toContain(ref.getAttribute('idref'));

    // 逐文件解析 XHTML：链接、图片、CSS 引用都能对应到 ZIP 内真实目标与片段
    const ids = new Map<string, Set<string>>();
    for (const [path, doc] of docs) {
      ids.set(path, new Set([...doc.querySelectorAll('[id]')].map((el) => el.getAttribute('id')!)));
    }
    const resolveRelative = (basePath: string, href: string): { path: string; fragment: string } => {
      const [target, fragment = ''] = href.split('#');
      if (!target) return { path: basePath, fragment };
      const baseDir = basePath.slice(0, basePath.lastIndexOf('/') + 1);
      const parts = `${baseDir}${target}`.split('/');
      const stack: string[] = [];
      for (const part of parts) {
        if (part === '' || part === '.') continue;
        if (part === '..') { if (!stack.length) throw new Error('escape'); stack.pop(); continue; }
        stack.push(part);
      }
      return { path: stack.join('/'), fragment };
    };
    const referencedImages = new Set<string>();
    const referencedCss = new Set<string>();
    for (const [path, doc] of docs) {
      if (!path.endsWith('.xhtml')) continue;
      for (const img of doc.querySelectorAll('img')) {
        if (img.closest('math')) continue;
        const src = img.getAttribute('src')!;
        const resolved = resolveRelative(path, src);
        expect(names).toContain(resolved.path);
        referencedImages.add(resolved.path);
      }
      for (const link of doc.querySelectorAll('link')) {
        const resolved = resolveRelative(path, link.getAttribute('href')!);
        expect(names).toContain(resolved.path);
        referencedCss.add(resolved.path);
      }
      for (const a of doc.querySelectorAll('a[href]')) {
        const href = a.getAttribute('href')!;
        if (/^https?:/i.test(href)) continue;
        const resolved = resolveRelative(path, href);
        expect(names).toContain(resolved.path);
        if (resolved.fragment) expect(ids.get(resolved.path)?.has(resolved.fragment)).toBe(true);
      }
      for (const img of doc.querySelectorAll('img')) {
        if (!img.closest('math')) expect(new Set(ids.get(path)!.values()).size).toBe(ids.get(path)!.size);
      }
    }
    expect(referencedImages).toEqual(new Set(['OEBPS/images/img-0001.png']));
    expect(referencedCss).toEqual(new Set(['OEBPS/style.css']));

    // nav 与 NCX 的层级、顺序与目标一致；nav 只有一个且不出现在书脊
    const nav = docs.get('OEBPS/nav.xhtml')!;
    expect(nav.documentElement.namespaceURI).toBe(EPUB_NAMESPACES.xhtml);
    expect(nav.documentElement.getAttribute('lang')).toBe('zh-CN');
    expect(nav.documentElement.getAttribute('xml:lang')).toBe('zh-CN');
    const navEls = [...nav.getElementsByTagName('nav')];
    expect(navEls).toHaveLength(1);
    expect(navEls[0].getAttribute('epub:type')).toBe('toc');
    const navLinks = [...navEls[0].querySelectorAll('a')].map((a) => [a.textContent, a.getAttribute('href')]);
    expect(navLinks).toEqual([
      ['第一章 甲 & 乙', 'chapter-001.xhtml#h0001'],
      ['第二章', 'chapter-002.xhtml#h0002'],
    ]);
    const ncx = docs.get('OEBPS/toc.ncx')!;
    expect(ncx.documentElement.namespaceURI).toBe(EPUB_NAMESPACES.ncx);
    expect(ncx.documentElement.getAttribute('version')).toBe('2005-1');
    expect(ncx.documentElement.getAttribute('xml:lang')).toBe('zh-CN');
    const ncxMetas = Object.fromEntries([...ncx.getElementsByTagName('meta')].map((m) => [m.getAttribute('name'), m.getAttribute('content')]));
    expect(ncxMetas).toEqual({
      'dtb:uid': 'urn:uuid:22222222-2222-4222-8222-222222222222',
      'dtb:depth': '2',
      'dtb:totalPageCount': '0',
      'dtb:maxPageNumber': '0',
    });
    expect(ncx.querySelector('docTitle > text')?.textContent?.trim()).toBe('样书标题');
    const navPoints = [...ncx.getElementsByTagName('navPoint')];
    expect(navPoints.map((p) => [p.getAttribute('id'), p.getAttribute('playOrder'), p.firstElementChild?.querySelector('navLabel > text')?.textContent?.trim(), p.querySelector('content')?.getAttribute('src')])).toEqual([
      ['n1', '1', '第一章 甲 & 乙', 'chapter-001.xhtml#h0001'],
      ['n2', '2', '第二章', 'chapter-002.xhtml#h0002'],
    ]);
    expect(navPoints[0].getElementsByTagName('navPoint')).toHaveLength(1);
    expect(navPoints[1].getElementsByTagName('navPoint')).toHaveLength(0);

    // 公式页与章节返回链接
    const formulas = docs.get('OEBPS/formulas.xhtml')!;
    expect(formulas.documentElement.namespaceURI).toBe(EPUB_NAMESPACES.xhtml);
    const section = formulas.querySelector('#f-ch001')!;
    expect(section.querySelector('a')?.getAttribute('href')).toBe('chapter-001.xhtml#m0001');
    expect(section.querySelector('pre code')?.textContent).toBe('x^2');
    const chapter1 = docs.get('OEBPS/chapter-001.xhtml')!;
    const math = chapter1.getElementsByTagName('math')[0];
    expect(math.namespaceURI).toBe(EPUB_NAMESPACES.mathml);
    expect(math.parentElement?.getAttribute('id')).toBe('m0001');
    expect(chapter1.getElementsByTagName('annotation')).toHaveLength(0);
    // CSS 与原文一致
    expect(strFromU8(files['OEBPS/style.css'])).toContain('body { line-height: 1.6;');
    expect(strFromU8(files['OEBPS/style.css'])).not.toMatch(/color\s*:|background\s*:|font-size\s*:\s*\d+px|@font-face|url\(/i);
  });

  it('同一资源允许多次引用，孤儿图、缺图和无地址图片均拒绝', () => {
    const book = sampleBook();
    book.chapters[1].body.push(xmlElement('img', [['src', book.images[0].href], ['alt', '重复']]));
    expect(() => buildEpubPackage(book)).not.toThrow();
    expect(() => buildEpubPackage({ ...book, images: [] })).toThrow(EPUB_ERRORS.invalidStructure);
    const orphan = { ...book.images[0], id: 'img0002', href: 'images/img-0002.png' };
    expect(() => buildEpubPackage({ ...book, images: [...book.images, orphan] })).toThrow(EPUB_ERRORS.invalidStructure);
    book.chapters[0].body.push(xmlElement('img'));
    expect(() => buildEpubPackage(book)).toThrow(EPUB_ERRORS.invalidStructure);
  });

  it('清单重复 id/href、空章节、损坏内容会被拒绝', () => {
    const book = sampleBook();
    book.images = [book.images[0], { ...book.images[0] }];
    expect(() => buildEpubPackage(book)).toThrow(EPUB_ERRORS.invalidStructure);
    const empty = sampleBook();
    empty.chapters = [];
    expect(() => buildEpubPackage(empty)).toThrow(EPUB_ERRORS.invalidStructure);
    const badName = sampleBook();
    badName.chapters[0].body.push(xmlElement('script', [], [xmlText('alert(1)')]));
    // 结构校验本身只检查 XML 合法性，非法标签由正文层净化拦截；此处验证 XML 写入遇到坏元素名会停止
    expect(() => serializeXmlElement(xmlElement('bad name'))).toThrow(EPUB_ERRORS.invalidStructure);
  });

  it('XML 与 CSS 合计超过 8 MiB 时停止打包', () => {
    const book = sampleBook();
    const huge = 'x'.repeat(EPUB_LIMITS.maxXmlCssBytes + 1024);
    book.chapters = [{
      id: 'c001', href: 'chapter-001.xhtml', title: '大章节', startId: 'start-001',
      body: [xmlElement('h1', [['id', 'h0001']], [xmlText('大章节')]), xmlElement('p', [], [xmlText(huge)])],
      hasMath: false,
    }];
    book.nav = [{ label: '大章节', href: 'chapter-001.xhtml#h0001', children: [] }];
    book.images = [];
    delete book.formulas;
    expect(() => buildEpubPackage(book)).toThrow(EPUB_ERRORS.contentTooLarge);
  });

  it('书名与章节标题为空时回退为未命名，UUID 自动生成且为 urn:uuid 形式', () => {
    const book = sampleBook();
    book.title = '';
    book.chapters[0].title = '';
    const bytes = buildEpubPackage(book);
    const files = unzipSync(bytes);
    const opf = new DOMParser().parseFromString(strFromU8(files['OEBPS/content.opf']), 'application/xml');
    expect(opf.getElementsByTagName('dc:title')[0].textContent).toBe('未命名');
    expect(opf.getElementsByTagName('dc:identifier')[0].textContent).toMatch(/^urn:uuid:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    const chapter = new DOMParser().parseFromString(strFromU8(files['OEBPS/chapter-001.xhtml']), 'application/xml');
    expect(chapter.querySelector('head title')?.textContent).toBe('未命名');
  });

  it('最终 ZIP 超过 16 MiB 时抛出指定的中文错误', async () => {
    const actual = await vi.importActual<typeof import('fflate')>('fflate');
    vi.resetModules();
    vi.doMock('fflate', () => ({ ...actual, zipSync: () => new Uint8Array(EPUB_LIMITS.maxZipBytes + 1) }));
    try {
      const fresh = await import('../epubPackage');
      expect(() => fresh.buildEpubPackage(sampleBook())).toThrow('电子书过大，请压缩图片或分篇导出');
      vi.doMock('fflate', () => ({ ...actual, zipSync: () => new Uint8Array(EPUB_LIMITS.maxZipBytes) }));
      vi.resetModules();
      const freshExact = await import('../epubPackage');
      expect(freshExact.buildEpubPackage(sampleBook()).byteLength).toBe(EPUB_LIMITS.maxZipBytes);
    } finally {
      vi.doUnmock('fflate');
      vi.resetModules();
    }
  });
});
