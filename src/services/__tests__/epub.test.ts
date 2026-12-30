import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { crc32, deflateSync } from 'node:zlib';
import { strFromU8, unzipSync } from 'fflate';
import type { LocalAssetSnapshot } from '../../ui/imageUpload';

vi.mock('../bridge', () => ({
  isMac: () => false,
  resolveLocalFilePath: vi.fn(() => null),
  bridge: { readImageBase64: vi.fn(), readVerifiedLocalAsset: vi.fn() },
  IMAGE_UPLOAD_DEFAULT_PORT: 36677,
  resolveStoredImageUploadPort: vi.fn(() => null),
}));

import { bridge } from '../bridge';
import { exportEpubBytes } from '../epub';
import { freezeLocalAssetSnapshot, ImageUploadRegistry, validateUploadedImageUrl } from '../../ui/imageUpload';

const readImage = vi.mocked(bridge.readImageBase64);
void validateUploadedImageUrl;

function toBase64(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function pngBytes(width = 2, height = 2, padding = 0): Uint8Array {
  const chunk = (name: string, data: Uint8Array) => {
    const buf = Buffer.alloc(data.length + 12);
    buf.writeUInt32BE(data.length);
    buf.write(name, 4);
    buf.set(data, 8);
    buf.writeUInt32BE(crc32(buf.subarray(4, -4)), buf.length - 4);
    return buf;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(height, 4);
  header[8] = 1; // 黑白图，每行另有一个滤波字节
  return new Uint8Array(Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', header),
    ...(padding ? [chunk('paDd', Buffer.alloc(padding))] : []),
    chunk('IDAT', deflateSync(Buffer.alloc((1 + Math.ceil(width / 8)) * height))),
    chunk('IEND', Buffer.alloc(0)),
  ]));
}

const PNG1 = pngBytes(1, 1);
const PNG_B64 = toBase64(PNG1);

function xmlParse(xml: string): Document {
  const doc = new DOMParser().parseFromString(xml, 'application/xml');
  expect(doc.getElementsByTagName('parsererror').length).toBe(0);
  return doc;
}

function unpack(bytes: Uint8Array): Record<string, Uint8Array> {
  return unzipSync(bytes);
}

function textOf(files: Record<string, Uint8Array>, path: string): string {
  return strFromU8(files[path]);
}

function xmlOf(files: Record<string, Uint8Array>, path: string): Document {
  return xmlParse(textOf(files, path));
}

function chapterPaths(files: Record<string, Uint8Array>): string[] {
  return Object.keys(files).filter((name) => /^OEBPS\/chapter-\d{3,}\.xhtml$/.test(name)).sort();
}

function allXmlText(files: Record<string, Uint8Array>): string {
  return Object.entries(files)
    .filter(([name]) => !name.startsWith('OEBPS/images/'))
    .map(([, data]) => strFromU8(data))
    .join('\n');
}

function stubImageLoad(dims: (() => [number, number]) | [number, number] = [1000, 500]) {
  const created: Array<{ crossOrigin: string; referrerPolicy: string; url: string }> = [];
  class LoadedImage {
    url = '';
    crossOrigin = '';
    referrerPolicy = '';
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    naturalWidth = 0;
    naturalHeight = 0;
    constructor() {
      const [width, height] = typeof dims === 'function' ? dims() : dims;
      this.naturalWidth = width;
      this.naturalHeight = height;
      created.push(this);
    }
    set src(value: string) { this.url = value; queueMicrotask(() => this.onload?.()); }
  }
  vi.stubGlobal('Image', LoadedImage);
  return created;
}

function stubCanvasToBlob() {
  const drawn: Array<{ width: number; height: number }> = [];
  const drawImage = vi.fn();
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ drawImage } as unknown as CanvasRenderingContext2D);
  vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation(function (this: HTMLCanvasElement, cb: BlobCallback, type?: string) {
    drawn.push({ width: this.width, height: this.height });
    const bytes = pngBytes(this.width, this.height);
    cb(new Blob([bytes as unknown as BlobPart], { type: type || 'image/png' }));
  });
  return { drawn, drawImage };
}

beforeEach(() => {
  readImage.mockReset();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('exportEpubBytes 基础与结构', () => {
  it('导出单章 EPUB 并可通过严格 XML 解析', async () => {
    const { bytes, stats } = await exportEpubBytes({
      title: '测试.md',
      markdown: '# 标题\n\n正文内容',
      filePath: null,
      softLineBreaks: false,
    }, { now: new Date('2024-01-02T03:04:05Z'), uuid: '11111111-1111-4111-8111-111111111111' });
    const files = unpack(bytes);
    expect(Object.keys(files)).toEqual([
      'mimetype', 'META-INF/container.xml', 'OEBPS/content.opf', 'OEBPS/nav.xhtml', 'OEBPS/toc.ncx',
      'OEBPS/style.css', 'OEBPS/chapter-001.xhtml',
    ]);
    const opf = xmlOf(files, 'OEBPS/content.opf');
    expect(opf.documentElement.namespaceURI).toBe('http://www.idpf.org/2007/opf');
    expect(opf.getElementsByTagName('dc:identifier')[0].textContent).toBe('urn:uuid:11111111-1111-4111-8111-111111111111');
    expect(opf.getElementsByTagName('dc:title')[0].textContent).toBe('标题');
    expect(opf.getElementsByTagName('dc:language')[0].textContent).toBe('zh-CN');
    expect(opf.getElementsByTagName('meta')[0].textContent).toBe('2024-01-02T03:04:05Z');
    expect(opf.querySelector('spine')?.getAttribute('toc')).toBe('ncx');
    const chapter = xmlOf(files, 'OEBPS/chapter-001.xhtml');
    expect(chapter.documentElement.namespaceURI).toBe('http://www.w3.org/1999/xhtml');
    expect(chapter.querySelector('body')?.getAttribute('id')).toBe('start-001');
    expect(chapter.querySelector('h1')?.getAttribute('id')).toBe('h0001');
    expect(stats).toEqual({ reusedLocalCount: 0, missingImageCount: 0, diagramFallbackCount: 0, mathFallbackCount: 0 });
  });

  it('空文档抛出明确中文错误，不写空书', async () => {
    for (const markdown of ['', '   \n\n', '---', '<!-- 注释 -->']) {
      await expect(exportEpubBytes({ title: '', markdown, filePath: null, softLineBreaks: false }))
        .rejects.toThrow('当前文档为空，暂无可导出的内容');
    }
  });

  it('书名取首个非空 H1，缺失时取去路径和文稿后缀的标签名，再缺失用未命名；语言按正文启发式判断', async () => {
    const first = await exportEpubBytes({
      title: 'C:\\docs\\草稿标题.md',
      markdown: '正文 english words only\n\n# 实际书名\n\n更多中文。',
      filePath: null,
      softLineBreaks: false,
    });
    let files = unpack(first.bytes);
    let opf = xmlOf(files, 'OEBPS/content.opf');
    expect(opf.getElementsByTagName('dc:title')[0].textContent).toBe('实际书名');
    expect(opf.getElementsByTagName('dc:language')[0].textContent).toBe('zh-CN');

    const second = await exportEpubBytes({
      title: 'folder/我的稿件.markdown',
      markdown: 'This paragraph is entirely English.',
      filePath: null,
      softLineBreaks: false,
    });
    files = unpack(second.bytes);
    opf = xmlOf(files, 'OEBPS/content.opf');
    expect(opf.getElementsByTagName('dc:title')[0].textContent).toBe('我的稿件');
    expect(opf.getElementsByTagName('dc:language')[0].textContent).toBe('en');

    const third = await exportEpubBytes({
      title: '',
      markdown: 'Plain English text only.',
      filePath: null,
      softLineBreaks: false,
    });
    files = unpack(third.bytes);
    opf = xmlOf(files, 'OEBPS/content.opf');
    expect(opf.getElementsByTagName('dc:title')[0].textContent).toBe('未命名');
    expect(opf.getElementsByTagName('dc:language')[0].textContent).toBe('en');
  });

  it('中文、emoji、非法 XML 字符、&nbsp;、引号与 ]]> 都输出合法 XML', async () => {
    const markdown = '# 标题 😀\n\n正文 & < > "引号" ]]> &nbsp; \u0000 \uFFFF 结束\uD800孤立';
    const { bytes } = await exportEpubBytes({ title: 'x', markdown, filePath: null, softLineBreaks: false });
    const files = unpack(bytes);
    const chapter = xmlOf(files, 'OEBPS/chapter-001.xhtml');
    const text = chapter.querySelector('p')?.textContent ?? '';
    expect(text).toContain('& < > "引号" ]]>');
    expect(text).toContain('\u00a0');
    expect(text).not.toContain('\u0000');
    expect(text).not.toContain('\uFFFF');
    const raw = textOf(files, 'OEBPS/chapter-001.xhtml');
    expect(raw).not.toContain('&nbsp;');
    expect(raw.includes('\u00a0') || raw.includes('&#160;')).toBe(true);
  });
});

describe('exportEpubBytes 图片与隐私', () => {
  it('data URI PNG 按原字节保留，缺失与非法图片统一占位且所有敏感标记零泄漏', async () => {
    class FailingImage {
      crossOrigin = '';
      referrerPolicy = '';
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      set src(_value: string) { queueMicrotask(() => this.onerror?.()); }
    }
    vi.stubGlobal('Image', FailingImage);
    const data = `data:image/png;base64,${toBase64(pngBytes(3, 4))}`;
    const markdown = [
      '# 隐私标题',
      '',
      `![原图说明](${data})`,
      '',
      '![SECRET_ALT_A](//invalid.test/x.png?sig=SECRET_SIG_A "SECRET_TITLE_A")',
      '',
      '![SECRET_ALT_B](javascript:alert("SECRET_SIG_B"))',
      '',
      '<img src="https://cdn.example.invalid/raw.png?sig=SECRET_SIG_C" alt="SECRET_ALT_C" title="SECRET_TITLE_C" onerror="alert(1)">',
      '',
      `[![SECRET_ALT_D](${data}?sig=SECRET_SIG_D)](https://outer.invalid/link?sig=SECRET_SIG_E)`,
      '',
      '<picture><source srcset="https://cdn.example.invalid/src.png?sig=SECRET_SIG_F"><img src="data:image/png;base64,AAAA" alt="SECRET_ALT_F"></picture>',
      '',
      '![TOKEN_G](data:image/png;base64,AAAA)',
    ].join('\n');
    const { bytes, stats } = await exportEpubBytes({ title: '隐私.md', markdown, filePath: null, softLineBreaks: false });
    const files = unpack(bytes);
    const all = allXmlText(files);
    for (const marker of ['SECRET_ALT', 'SECRET_TITLE', 'SECRET_SIG', 'invalid.test', 'cdn.example.invalid', 'outer.invalid', 'javascript:', 'base64,AAAA']) {
      expect(all).not.toContain(marker);
    }
    for (const name of Object.keys(files)) {
      expect(name).not.toContain('raw.png');
    }
    expect(Object.keys(files).filter((name) => name.startsWith('OEBPS/images/'))).toEqual(['OEBPS/images/img-0001.png']);
    expect(files['OEBPS/images/img-0001.png']).toEqual(pngBytes(3, 4));
    const chapter = xmlOf(files, 'OEBPS/chapter-001.xhtml');
    const imgs = [...chapter.querySelectorAll('img')];
    expect(imgs).toHaveLength(1);
    expect(imgs.every((img) => img.getAttribute('src') === 'images/img-0001.png')).toBe(true);
    expect(imgs.map((img) => img.getAttribute('alt'))).toEqual(['插图 1']);
    const placeholders = [...chapter.querySelectorAll('.blue-img-placeholder')].map((el) => el.textContent);
    expect(placeholders.every((text) => text === '[图片未能嵌入]')).toBe(true);
    expect(placeholders).toHaveLength(6);
    expect(stats.missingImageCount).toBe(6);
    expect(stats.reusedLocalCount).toBe(0);
    // 外层可点击图片的 a 被解包，不再有指向外部的链接
    expect(chapter.querySelectorAll('a[href]')).toHaveLength(0);
  });

  it('远程图片经匿名无来源加载并转静态 PNG，普通本地 PNG 原字节保留', async () => {
    readImage.mockResolvedValue({ mime: 'image/png', base64: PNG_B64 });
    const created = stubImageLoad([3000, 1500]);
    const { drawn } = stubCanvasToBlob();
    const markdown = '![本地](./local.png)\n\n![远程](https://cdn.test/remote.jpg?sig=KEEP_ONE)';
    const { bytes } = await exportEpubBytes({ title: 't', markdown, filePath: '/docs/a.md', softLineBreaks: false });
    const files = unpack(bytes);
    expect(readImage).toHaveBeenCalledWith('/docs/local.png');
    expect(created).toHaveLength(1);
    expect(created[0].crossOrigin).toBe('anonymous');
    expect(created[0].referrerPolicy).toBe('no-referrer');
    expect(drawn).toEqual([{ width: 2160, height: 1080 }]);
    expect(Object.keys(files).filter((name) => name.startsWith('OEBPS/images/'))).toEqual([
      'OEBPS/images/img-0001.png', 'OEBPS/images/img-0002.png',
    ]);
    expect(files['OEBPS/images/img-0001.png']).toEqual(PNG1);
    expect(files['OEBPS/images/img-0002.png']).toEqual(pngBytes(2160, 1080));
    const all = allXmlText(files);
    expect(all).not.toContain('KEEP_ONE');
    expect(all).not.toContain('cdn.test');
    expect(all).not.toContain('local.png');
  });

  it('本地 WebP 与安全 SVG 转静态 PNG，带 DTD 或脚本的 SVG 拒绝并占位', async () => {
    const webp = Uint8Array.from(atob('UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA'), (c) => c.charCodeAt(0));
    const safeSvg = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg" width="400" height="200"><rect width="400" height="200" fill="red"/></svg>');
    const badSvg = new TextEncoder().encode('<!DOCTYPE svg [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
    const evilSvg = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"><foreignObject><div xmlns="http://www.w3.org/1999/xhtml">x</div></foreignObject></svg>');
    readImage.mockImplementation(async (path: string) => {
      if (path.endsWith('a.webp')) return { mime: 'image/webp', base64: toBase64(webp) };
      if (path.endsWith('b.svg')) return { mime: 'image/svg+xml', base64: toBase64(safeSvg) };
      if (path.endsWith('bad.svg')) return { mime: 'image/svg+xml', base64: toBase64(badSvg) };
      if (path.endsWith('evil.svg')) return { mime: 'image/svg+xml', base64: toBase64(evilSvg) };
      return { mime: 'image/png', base64: PNG_B64 };
    });
    stubImageLoad([800, 400]);
    const { drawn } = stubCanvasToBlob();
    const markdown = '![a](./a.webp)\n\n![b](./b.svg)\n\n![坏](./bad.svg)\n\n![恶](./evil.svg)';
    const { bytes, stats } = await exportEpubBytes({ title: 't', markdown, filePath: '/docs/a.md', softLineBreaks: false });
    const files = unpack(bytes);
    expect(Object.keys(files).filter((name) => name.startsWith('OEBPS/images/'))).toEqual([
      'OEBPS/images/img-0001.png', 'OEBPS/images/img-0002.png',
    ]);
    expect(drawn.map((d) => ({ width: d.width, height: d.height }))).toEqual([
      { width: 800, height: 400 }, { width: 800, height: 400 },
    ]);
    expect(stats.missingImageCount).toBe(2);
    const chapter = xmlOf(files, 'OEBPS/chapter-001.xhtml');
    expect([...chapter.querySelectorAll('.blue-img-placeholder')]).toHaveLength(2);
    expect(allXmlText(files)).not.toContain('foreignObject');
    expect(allXmlText(files)).not.toContain('ENTITY');
  });

  it('上传候选仅在命中原表且文档内只出现一次时复用，失败回退外链', async () => {
    stubImageLoad([100, 100]);
    stubCanvasToBlob();
    const resolve = vi.fn(async (url: string) => (url.includes('good')
      ? { matched: true, mime: 'image/png', base64: PNG_B64 }
      : { matched: false, reason: 'sha1_mismatch' }));
    const snapshotFor = (map: Record<string, unknown>): LocalAssetSnapshot => ({
      urls: Object.keys(map),
      candidates: new Map(),
      has: (url: string) => Object.prototype.hasOwnProperty.call(map, url),
      resolve: resolve as unknown as LocalAssetSnapshot['resolve'],
    });
    const markdown = [
      '![好](https://cdn.test/good.png)',
      '',
      '![坏](https://cdn.test/bad.png)',
      '',
      '![重复](https://cdn.test/repeat.png)',
      '',
      '![重复2](https://cdn.test/repeat.png)',
      '',
      '![未选](https://cdn.test/plain.png)',
    ].join('\n');
    const localAssets = snapshotFor({
      'https://cdn.test/good.png': true,
      'https://cdn.test/bad.png': true,
      'https://cdn.test/repeat.png': true,
    });
    const { bytes, stats } = await exportEpubBytes({ title: 't', markdown, filePath: null, softLineBreaks: false }, { localAssets });
    const files = unpack(bytes);
    expect(resolve).toHaveBeenCalledTimes(2);
    expect(resolve.mock.calls.map((call) => call[0])).toEqual(['https://cdn.test/good.png', 'https://cdn.test/bad.png']);
    expect(stats.reusedLocalCount).toBe(1);
    expect(stats.missingImageCount).toBe(0);
    expect(files['OEBPS/images/img-0001.png']).toEqual(PNG1);
  });

  it('同一来源重复出现只占一次字节预算与一份资源，失败出现多处则多处占位', async () => {
    const data = `data:image/png;base64,${PNG_B64}`;
    const markdown = `![一](${data})\n\n![二](${data})\n\n![坏](data:image/png;base64,AAAA)\n\n![坏二](data:image/png;base64,AAAA)`;
    const { bytes, stats } = await exportEpubBytes({ title: 't', markdown, filePath: null, softLineBreaks: false });
    const files = unpack(bytes);
    expect(Object.keys(files).filter((name) => name.startsWith('OEBPS/images/'))).toEqual(['OEBPS/images/img-0001.png']);
    const chapter = xmlOf(files, 'OEBPS/chapter-001.xhtml');
    expect([...chapter.querySelectorAll('img')].map((img) => img.getAttribute('src'))).toEqual([
      'images/img-0001.png', 'images/img-0001.png',
    ]);
    expect([...chapter.querySelectorAll('.blue-img-placeholder')]).toHaveLength(2);
    expect(stats.missingImageCount).toBe(2);
  });

  it('超过 16,000,000 像素的图片不进入画布并占位', async () => {
    readImage.mockResolvedValue({ mime: 'image/png', base64: toBase64(pngBytes(5000, 5000)) });
    const { bytes, stats } = await exportEpubBytes({
      title: 't', markdown: '![巨图](./huge.png)', filePath: '/docs/a.md', softLineBreaks: false,
    });
    expect(Object.keys(unpack(bytes)).filter((name) => name.startsWith('OEBPS/images/'))).toHaveLength(0);
    expect(stats.missingImageCount).toBe(1);
  });
});

describe('exportEpubBytes 脚注、公式与链接', () => {
  it('脚注引用与返回链接跨章往返，重复引用各有返回链接', async () => {
    const longText = '正文内容'.repeat(320);
    const markdown = [
      '# 第一章',
      '',
      `${longText} 引用[^note] 再一次[^note]。`,
      '',
      '# 第二章',
      '',
      `更多正文${longText}`,
      '',
      '[^note]: 脚注正文 **加粗**',
    ].join('\n');
    const { bytes } = await exportEpubBytes({ title: 't', markdown, filePath: null, softLineBreaks: false });
    const files = unpack(bytes);
    expect(chapterPaths(files)).toEqual(['OEBPS/chapter-001.xhtml', 'OEBPS/chapter-002.xhtml']);
    const ch1 = xmlOf(files, 'OEBPS/chapter-001.xhtml');
    const ch2 = xmlOf(files, 'OEBPS/chapter-002.xhtml');
    const noterefs = [...ch1.getElementsByTagName('a')].filter((a) => a.getAttribute('epub:type') === 'noteref');
    expect(noterefs.map((a) => a.textContent)).toEqual(['1', '1']);
    expect(noterefs.map((a) => a.getAttribute('id'))).toEqual(['ref0001', 'ref0002']);
    expect(noterefs.every((a) => a.getAttribute('href') === 'chapter-002.xhtml#fn0001')).toBe(true);
    expect(noterefs[0].parentElement?.tagName).toBe('sup');
    const aside = [...ch2.getElementsByTagName('aside')].find((a) => a.getAttribute('epub:type') === 'footnote');
    expect(aside?.getAttribute('id')).toBe('fn0001');
    expect(aside?.textContent).toContain('脚注正文 加粗');
    const backs = [...(aside?.getElementsByTagName('a') ?? [])].filter((a) => a.getAttribute('epub:type') === 'backlink');
    expect(backs.map((a) => a.getAttribute('href'))).toEqual(['chapter-001.xhtml#ref0001', 'chapter-001.xhtml#ref0002']);
    expect(ch2.documentElement.textContent).toContain('注释');
    expect(ch1.querySelector('.notes')).toBeNull();
    // 反向核对每个引用 id 都能被返回链接命中
    const refIds = new Set(noterefs.map((a) => a.getAttribute('id')));
    for (const back of backs) expect(refIds.has((back.getAttribute('href') || '').split('#')[1])).toBe(true);
  });

  it('公式输出单份 Presentation MathML，失败公式回退原文并生成 formulas.xhtml', async () => {
    const markdown = [
      '# 公式章',
      '',
      '行内 $x^2 + \\frac{a}{b}$ 与根式 $\\sqrt{x}$。',
      '',
      '$$ \\int_{-\\infty}^{+\\infty} e^{-x^2} dx = \\sqrt{\\pi} $$',
      '',
      '未知命令 $\\badcommand{x}$',
      '',
      '非法字符 $a\u0001b$',
    ].join('\n');
    const { bytes, stats } = await exportEpubBytes({ title: 't', markdown, filePath: null, softLineBreaks: false });
    const files = unpack(bytes);
    expect(files['OEBPS/formulas.xhtml']).toBeTruthy();
    expect(stats.mathFallbackCount).toBe(2);
    const chapter = xmlOf(files, 'OEBPS/chapter-001.xhtml');
    const maths = [...chapter.getElementsByTagName('math')];
    expect(maths).toHaveLength(3);
    for (const math of maths) expect(math.namespaceURI).toBe('http://www.w3.org/1998/Math/MathML');
    expect(maths[0].getAttribute('display')).toBe('inline');
    expect(maths[0].getAttribute('alttext')).toBe('x^2 + \\frac{a}{b}');
    expect(maths[0].getElementsByTagName('mfrac')).toHaveLength(1);
    expect(maths[0].getElementsByTagName('msup')).toHaveLength(1);
    expect(maths[2].getAttribute('display')).toBe('block');
    expect(chapter.querySelectorAll('.katex, .katex-html, annotation, annotation-xml')).toHaveLength(0);
    const fallbackCodes = [...chapter.querySelectorAll('code')];
    expect(fallbackCodes.map((c) => c.textContent?.trim())).toEqual(['\\badcommand{x}', 'ab']);
    const links = [...chapter.querySelectorAll('a')].map((a) => a.getAttribute('href'));
    expect(links).toContain('formulas.xhtml#f-ch001');
    expect(chapter.documentElement.textContent).toContain('查看本章公式原文');
    const opf = xmlOf(files, 'OEBPS/content.opf');
    const chapterItem = [...opf.getElementsByTagName('item')].find((item) => item.getAttribute('href') === 'chapter-001.xhtml');
    expect(chapterItem?.getAttribute('properties')).toBe('mathml');
    const spine = [...opf.getElementsByTagName('itemref')];
    expect(spine[spine.length - 1].getAttribute('idref')).toBe('formulas');
    expect(spine[spine.length - 1].getAttribute('linear')).toBe('no');
    const formulas = xmlOf(files, 'OEBPS/formulas.xhtml');
    expect(formulas.querySelector('#f-ch001')).not.toBeNull();
    const back = [...formulas.querySelectorAll('a')].map((a) => a.getAttribute('href'));
    expect(back).toEqual([
      'chapter-001.xhtml#m0001', 'chapter-001.xhtml#m0002', 'chapter-001.xhtml#m0003',
      'chapter-001.xhtml#m0004', 'chapter-001.xhtml#m0005',
    ]);
    expect(formulas.documentElement.textContent).toContain('x^2 + \\frac{a}{b}');
  });

  it('只有坏公式时不生成 formulas.xhtml，章节不加 mathml 属性', async () => {
    const { bytes, stats } = await exportEpubBytes({
      title: 't', markdown: '# 坏公式\n\n文字 $\\badcommand{x}$ 结束', filePath: null, softLineBreaks: false,
    });
    const files = unpack(bytes);
    expect(files['OEBPS/formulas.xhtml']).toBeUndefined();
    expect(stats.mathFallbackCount).toBe(1);
    const opf = xmlOf(files, 'OEBPS/content.opf');
    const chapterItem = [...opf.getElementsByTagName('item')].find((item) => item.getAttribute('href') === 'chapter-001.xhtml');
    expect(chapterItem?.hasAttribute('properties')).toBe(false);
    const chapter = xmlOf(files, 'OEBPS/chapter-001.xhtml');
    expect(chapter.querySelector('code')?.textContent).toBe('\\badcommand{x}');
  });

  it('内部锚点支持显式 ID、同名标题、中文 slug 与百分号编码，跨章链接带章节文件名', async () => {
    const longText = '段落内容'.repeat(320);
    const markdown = [
      '# 第一章 开始',
      '',
      '<a id="custom"></a>',
      '',
      longText,
      '',
      '## 重复标题',
      '',
      '## 重复标题',
      '',
      '跳到[显式](#custom)、[同名二](#重复标题-1)、[中文编码](#%E9%87%8D%E5%A4%8D%E6%A0%87%E9%A2%98)、[跨章](a.md#第二章)、[自己](a.md#custom)、[坏锚点](#不存在)。',
      '',
      '# 第二章',
      '',
      '回[第一章](#第一章-开始)。',
    ].join('\n');
    const { bytes } = await exportEpubBytes({ title: 't', markdown, filePath: '/docs/a.md', softLineBreaks: false });
    const files = unpack(bytes);
    expect(chapterPaths(files)).toEqual(['OEBPS/chapter-001.xhtml', 'OEBPS/chapter-002.xhtml']);
    const ch1 = xmlOf(files, 'OEBPS/chapter-001.xhtml');
    const ch2 = xmlOf(files, 'OEBPS/chapter-002.xhtml');
    const anchorTargets = new Map<string, string>();
    for (const id of ch1.querySelectorAll('[id]')) anchorTargets.set(id.getAttribute('id') || '', 'chapter-001.xhtml');
    for (const id of ch2.querySelectorAll('[id]')) anchorTargets.set(id.getAttribute('id') || '', 'chapter-002.xhtml');
    const links = [...ch1.querySelectorAll('a[href]')];
    const hrefs = links.map((a) => a.getAttribute('href'));
    expect(hrefs).toContain('#a0001');
    expect(hrefs).toContain('#h0003');
    expect(hrefs).toContain('#h0002');
    expect(hrefs).toContain('chapter-002.xhtml#h0004');
    expect(hrefs).toContain('#a0001');
    expect(ch1.documentElement.textContent).toContain('坏锚点');
    expect(links.some((a) => a.textContent === '坏锚点')).toBe(false);
    const back = ch2.querySelector('a[href]')?.getAttribute('href');
    expect(back).toBe('chapter-001.xhtml#h0001');
    for (const href of hrefs) {
      if (!href) continue;
      const [file, id] = href.split('#');
      if (!file) expect(anchorTargets.has(id)).toBe(true);
      else expect(anchorTargets.get(id)).toBe(file);
    }
    const nav = xmlOf(files, 'OEBPS/nav.xhtml');
    expect([...nav.querySelectorAll('a')].map((a) => [a.textContent, a.getAttribute('href')])).toEqual([
      ['第一章 开始', 'chapter-001.xhtml#h0001'],
      ['重复标题', 'chapter-001.xhtml#h0002'],
      ['重复标题', 'chapter-001.xhtml#h0003'],
      ['第二章', 'chapter-002.xhtml#h0004'],
    ]);
  });

  it('外链只保留合法无凭证无查询串的绝对 HTTP(S) 链接，其余解包留文字', async () => {
    const markdown = [
      '[正常](https://example.com/path#part)',
      '[带查询](https://example.com/a?sig=SECRET_QUERY)',
      '[凭证](https://user:pass@example.com/a)',
      '[协议相对](//evil.test/a)',
      '[本地](./local.md)',
      '[JS](javascript:alert(1))',
      '[应用内](http://tauri.localhost/index)',
    ].join(' ');
    const { bytes } = await exportEpubBytes({ title: 't', markdown, filePath: '/docs/a.md', softLineBreaks: false });
    const files = unpack(bytes);
    const chapter = xmlOf(files, 'OEBPS/chapter-001.xhtml');
    const anchors = [...chapter.querySelectorAll('a[href]')];
    expect(anchors.map((a) => [a.textContent, a.getAttribute('href')])).toEqual([['正常', 'https://example.com/path#part']]);
    expect(chapter.documentElement.textContent).toContain('带查询');
    expect(chapter.documentElement.textContent).toContain('JS');
    expect(allXmlText(files)).not.toContain('SECRET_QUERY');
    expect(allXmlText(files)).not.toContain('javascript:');
  });
});

describe('exportEpubBytes 本地副本解析器与取消', () => {
  const createResolver = vi.fn();
  const dispose = vi.fn();
  const resolve = vi.fn();

  beforeEach(() => {
    createResolver.mockReset();
    dispose.mockReset();
    resolve.mockReset();
  });

  function snapshot(overrides: Partial<LocalAssetSnapshot> = {}): LocalAssetSnapshot {
    return {
      urls: ['https://cdn.test/a.png'],
      candidates: new Map(),
      has: (url: string) => url === 'https://cdn.test/a.png',
      resolve: resolve as unknown as LocalAssetSnapshot['resolve'],
      createResolver: createResolver as unknown as LocalAssetSnapshot['createResolver'],
      ...overrides,
    } as LocalAssetSnapshot;
  }

  const jpegHeader = 'ffd8ffdb004300' + '01'.repeat(64);
  const tables = 'ffc400140001' + '00'.repeat(16) + 'ffc400141001' + '00'.repeat(16);
  it.each([
    ['顺序扫描', 'jpeg', jpegHeader + 'ffc0000b080040004001011100' + tables + 'ffda0008010100003f0000ffd9'],
    // 64 块各需一位 EOB，末次 AC 细化只剩 8 位，仍保留 EOI。
    ['渐进 AC 细化截断', 'jpeg', jpegHeader + 'ffc2000b080040004001011100' + tables
      + 'ffda0008010100000000' + '00'.repeat(8) + 'ffda0008010100013f01' + '00'.repeat(8)
      + 'ffda0008010100013f1000ffd9'],
    ['多帧', 'gif', '47494638396101000100800000000000ffffff2c00000000010001000002024c01002c0000000001000100000203ffffff003b'],
  ])('损坏的 %s %s 在正文和本地计缺图，匹配副本回退一次原网址', async (_, format, data) => {
    const base64 = Buffer.from(data, 'hex').toString('base64');
    const mime = `image/${format}`;
    readImage.mockResolvedValue({ mime, base64 });
    createResolver.mockReturnValue({ resolve, dispose });
    resolve.mockResolvedValue({ matched: true, mime, base64 });
    const requests = stubImageLoad();
    stubCanvasToBlob();
    const markdown = `![内嵌](data:${mime};base64,${base64})\n\n![本地](./bad.${format})\n\n![远程](https://cdn.test/a.png)`;
    const { stats, bytes } = await exportEpubBytes({ title: 't', markdown, filePath: '/docs/a.md', softLineBreaks: false }, { localAssets: snapshot() });
    expect(stats).toMatchObject({ reusedLocalCount: 0, missingImageCount: 2 });
    expect(readImage).toHaveBeenCalledOnce();
    expect(resolve).toHaveBeenCalledOnce();
    expect(requests.map(image => image.url)).toEqual(['https://cdn.test/a.png']);
    expect(Object.keys(unpack(bytes)).filter(path => /\.(gif|jpe?g)$/.test(path))).toEqual([]);
  });

  it.each(['截断', '超时'])('副本%s后只请求一次原地址，忽略迟到结果', async mode => {
    vi.useFakeTimers();
    createResolver.mockReturnValue({ resolve, dispose });
    let finish: (value: unknown) => void = () => {};
    resolve.mockReturnValue(mode === '截断'
      ? Promise.resolve({ matched: true, mime: 'image/png', base64: toBase64(PNG1.slice(0, 33)) })
      : new Promise(done => { finish = done; }));
    const requests: string[] = [];
    vi.stubGlobal('Image', class {
      naturalWidth = 10;
      naturalHeight = 10;
      onload?: () => void;
      set src(value: string) { requests.push(value); this.onload?.(); }
    });
    stubCanvasToBlob();
    const pending = exportEpubBytes({ title: 't', markdown: '![a](https://cdn.test/a.png)', filePath: null, softLineBreaks: false }, { localAssets: snapshot() });
    if (mode === '超时') {
      await vi.advanceTimersByTimeAsync(4999);
      expect(requests).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);
    }
    const { stats } = await pending;
    finish({ matched: true, mime: 'image/png', base64: PNG_B64 });
    await Promise.resolve();
    expect(stats).toMatchObject({ reusedLocalCount: 0, missingImageCount: 0 });
    expect(requests).toEqual(['https://cdn.test/a.png']);
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('折叠块和正文共享来源时跳过副本核验并只加载一次', async () => {
    createResolver.mockReturnValue({ resolve, dispose });
    const requests = stubImageLoad();
    stubCanvasToBlob();
    const markdown = '![正文][p]\n\n<details><summary>详情</summary>\n\n![图][p]\n\n</details>\n\n[p]: https://cdn.test/a.png';
    const { bytes, stats } = await exportEpubBytes({ title: 't', markdown, filePath: null, softLineBreaks: false }, { localAssets: snapshot() });
    expect(resolve).not.toHaveBeenCalled();
    expect(requests).toHaveLength(1);
    expect(stats.missingImageCount).toBe(0);
    expect(xmlOf(unpack(bytes), 'OEBPS/chapter-001.xhtml').querySelectorAll('img')).toHaveLength(2);
  });

  it('阶段截止后不再启动第四张图片的副本核验', async () => {
    vi.useFakeTimers();
    readImage.mockImplementation(() => new Promise(() => {}));
    createResolver.mockReturnValue({ resolve, dispose });
    const markdown = '![1](a.png) ![2](b.png) ![3](c.png) ![4](https://cdn.test/a.png)';
    const pending = exportEpubBytes({ title: 't', markdown, filePath: '/docs/a.md', softLineBreaks: false }, { localAssets: snapshot() });
    await vi.advanceTimersByTimeAsync(15000);
    expect((await pending).stats.missingImageCount).toBe(4);
    expect(readImage).toHaveBeenCalledTimes(3);
    expect(resolve).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('生成阶段只创建一次解析器并只释放一次，不调用旧 resolve', async () => {
    createResolver.mockReturnValue({ resolve, dispose });
    resolve.mockResolvedValue({ matched: true, mime: 'image/png', base64: PNG_B64 });
    const { stats } = await exportEpubBytes({
      title: 't', markdown: '![a](https://cdn.test/a.png)', filePath: null, softLineBreaks: false,
    }, { localAssets: snapshot() });
    expect(createResolver).toHaveBeenCalledTimes(1);
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(resolve).toHaveBeenCalledTimes(1);
    expect(stats.reusedLocalCount).toBe(1);
  });

  it('兼容只有 resolve 没有 createResolver 的旧测试桩', async () => {
    resolve.mockResolvedValue({ matched: true, mime: 'image/png', base64: PNG_B64 });
    const legacy = snapshot({ createResolver: undefined });
    const { stats } = await exportEpubBytes({
      title: 't', markdown: '![a](https://cdn.test/a.png)', filePath: null, softLineBreaks: false,
    }, { localAssets: legacy });
    expect(resolve).toHaveBeenCalledTimes(1);
    expect(stats.reusedLocalCount).toBe(1);
  });

  it('失败、取消与空稿时已创建的解析器只释放一次，空稿与预取消不创建解析器', async () => {
    createResolver.mockReturnValue({ resolve, dispose });
    resolve.mockRejectedValue(new Error('校验失败'));
    stubImageLoad([100, 100]);
    stubCanvasToBlob();
    await exportEpubBytes({
      title: 't', markdown: '![a](https://cdn.test/a.png)', filePath: null, softLineBreaks: false,
    }, { localAssets: snapshot() });
    expect(createResolver).toHaveBeenCalledTimes(1);
    expect(dispose).toHaveBeenCalledTimes(1);

    createResolver.mockClear();
    dispose.mockClear();
    await expect(exportEpubBytes({ title: '', markdown: '   ', filePath: null, softLineBreaks: false }, { localAssets: snapshot() }))
      .rejects.toThrow('当前文档为空，暂无可导出的内容');
    expect(createResolver).not.toHaveBeenCalled();

    const controller = new AbortController();
    controller.abort();
    await expect(exportEpubBytes(
      { title: 't', markdown: '# 标题\n\n正文', filePath: null, softLineBreaks: false },
      { localAssets: snapshot(), signal: controller.signal },
    )).rejects.toMatchObject({ name: 'AbortError' });
    expect(createResolver).not.toHaveBeenCalled();
  });

  it('等待远程图片期间取消会抛出 AbortError 并释放解析器与计时器', async () => {
    vi.useFakeTimers();
    class NeverImage {
      crossOrigin = '';
      referrerPolicy = '';
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      set src(_value: string) { /* 永不返回 */ }
    }
    vi.stubGlobal('Image', NeverImage);
    createResolver.mockReturnValue({ resolve, dispose });
    const controller = new AbortController();
    const pending = exportEpubBytes({
      title: 't', markdown: '![a](https://cdn.test/slow.png)', filePath: null, softLineBreaks: false,
    }, { localAssets: snapshot({ has: () => false }), signal: controller.signal });
    await Promise.resolve();
    await Promise.resolve();
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(createResolver).toHaveBeenCalledTimes(1);
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('exportEpubBytes 媒体预算与 Mermaid', () => {
  it.each([false, true])('首个图表收到中止信号，后续图表不启动，手动取消为 %s', async manual => {
    vi.useFakeTimers();
    const draw = vi.fn(() => new Promise(() => {}));
    const batch = vi.fn((_target: string, _signal: AbortSignal) => draw);
    vi.doMock('../mermaidExport', () => ({ createDiagramPngBatch: batch }));
    vi.resetModules();
    try {
      const { exportEpubBytes: run } = await import('../epub');
      const controller = new AbortController();
      const markdown = '```mermaid\nflowchart TD\nA-->B\n```\n\n'.repeat(3);
      const pending = run({ title: 't', markdown, filePath: null, softLineBreaks: false }, { signal: controller.signal });
      if (manual) {
        controller.abort();
        await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
      } else {
        await vi.advanceTimersByTimeAsync(15000);
        expect((await pending).stats.diagramFallbackCount).toBe(3);
      }
      expect(draw).toHaveBeenCalledTimes(1);
      expect(batch.mock.calls[0][1].aborted).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.doUnmock('../mermaidExport');
      vi.resetModules();
    }
  });

  it('图表生成成功时写入 figure 与 PNG 资源，失败时保留转义源码并计数', async () => {
    const src = 'flowchart TD\nA[开始] --> B[结束]';
    vi.doMock('../mermaidExport', async (importOriginal) => {
      const actual = await importOriginal<typeof import('../mermaidExport')>();
      return {
        ...actual,
        createDiagramPngBatch: (_target: string, _signal?: AbortSignal) => {
          let calls = 0;
          return async (_source: string) => {
            calls += 1;
            return calls === 1 ? { bytes: pngBytes(120, 80), width: 120, height: 80, name: '流程图' } : undefined;
          };
        },
      };
    });
    vi.resetModules();
    const { exportEpubBytes: exportFresh } = await import('../epub');
    const markdown = `# 图表\n\n\`\`\`mermaid\n${src}\n\`\`\`\n\n\`\`\`mermaid\nbroken\n\`\`\``;
    const { bytes, stats } = await exportFresh({ title: 't', markdown, filePath: null, softLineBreaks: false });
    const files = unpack(bytes);
    expect(files['OEBPS/images/img-0001.png']).toEqual(pngBytes(120, 80));
    const chapter = xmlOf(files, 'OEBPS/chapter-001.xhtml');
    expect(chapter.querySelector('figure.diagram img')?.getAttribute('src')).toBe('images/img-0001.png');
    expect(chapter.querySelector('figure.diagram img')?.getAttribute('alt')).toBe('流程图');
    expect(chapter.querySelector('pre code')?.textContent?.trim()).toBe('broken');
    expect(stats.diagramFallbackCount).toBe(1);
    vi.doUnmock('../mermaidExport');
    vi.resetModules();
  });

  it('图片与 Mermaid 合计超过 12 MiB 时按文档顺序接纳，超限普通图占位、图表保留源码', async () => {
    // 用合法辅助块扩充两张可解码的 PNG。
    const bigB64 = toBase64(pngBytes(10, 10, 7 * 1024 * 1024));
    const otherB64 = toBase64(pngBytes(11, 11, 7 * 1024 * 1024));
    const markdown = `![大](data:image/png;base64,${bigB64})\n\n![大二](data:image/png;base64,${otherB64})`;
    const { bytes, stats } = await exportEpubBytes({ title: 't', markdown, filePath: null, softLineBreaks: false });
    const files = unpack(bytes);
    expect(Object.keys(files).filter((name) => name.startsWith('OEBPS/images/'))).toEqual(['OEBPS/images/img-0001.png']);
    expect(stats.missingImageCount).toBe(1);
  }, 60_000);
});
