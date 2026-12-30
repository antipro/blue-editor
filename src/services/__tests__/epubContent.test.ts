import { afterEach, describe, expect, it, vi } from 'vitest';
import { strFromU8, unzipSync } from 'fflate';

vi.mock('../bridge', () => ({
  isMac: () => false,
  resolveLocalFilePath: vi.fn(() => null),
  bridge: { readImageBase64: vi.fn(), readVerifiedLocalAsset: vi.fn() },
  IMAGE_UPLOAD_DEFAULT_PORT: 36677,
  resolveStoredImageUploadPort: vi.fn(() => null),
}));

import { exportEpubBytes, type EpubExportInput } from '../epub';
import { crc32, deflateSync } from 'node:zlib';
import { prepareEpubDocument, resolveEpubMedia } from '../epubContent';
import { EPUB_LIMITS } from '../epubPackage';

function toBase64(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function pngBytes(width = 2, height = 2): Uint8Array {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(height, 4);
  header[8] = 1;
  const bytes = [Buffer.from('89504e470d0a1a0a', 'hex')];
  function chunk(tag: string, data: Buffer) {
    const encoded = Buffer.concat([Buffer.alloc(4), Buffer.from(tag), data, Buffer.alloc(4)]);
    encoded.writeUInt32BE(data.length);
    encoded.writeUInt32BE(crc32(encoded.subarray(4, -4)), encoded.length - 4);
    bytes.push(encoded);
  }
  chunk('IHDR', header);
  chunk('IDAT', deflateSync(Buffer.alloc((1 + Math.ceil(width / 8)) * height)));
  chunk('IEND', Buffer.alloc(0));
  return new Uint8Array(Buffer.concat(bytes));
}

function pngDataUri(width = 2, height = 2): string {
  return `data:image/png;base64,${toBase64(pngBytes(width, height))}`;
}

function unpack(bytes: Uint8Array): Record<string, Uint8Array> {
  return unzipSync(bytes);
}

function textOf(files: Record<string, Uint8Array>, path: string): string {
  return strFromU8(files[path]);
}

function xmlOf(files: Record<string, Uint8Array>, path: string): Document {
  const doc = new DOMParser().parseFromString(textOf(files, path), 'application/xml');
  expect(doc.getElementsByTagName('parsererror').length).toBe(0);
  return doc;
}

function chapterPaths(files: Record<string, Uint8Array>): string[] {
  return Object.keys(files).filter((name) => /^OEBPS\/chapter-\d{3,}\.xhtml$/.test(name)).sort();
}

function navLabels(files: Record<string, Uint8Array>): string[] {
  const nav = xmlOf(files, 'OEBPS/nav.xhtml');
  return [...nav.getElementsByTagName('a')].map((a) => a.textContent || '');
}

function navHrefs(files: Record<string, Uint8Array>): string[] {
  const nav = xmlOf(files, 'OEBPS/nav.xhtml');
  return [...nav.getElementsByTagName('a')].map((a) => a.getAttribute('href') || '');
}

function allXmlText(files: Record<string, Uint8Array>): string {
  return Object.entries(files)
    .filter(([name]) => !name.startsWith('OEBPS/images/'))
    .map(([, data]) => strFromU8(data))
    .join('\n');
}

function exportInput(markdown: string, extra: Partial<EpubExportInput> = {}): EpubExportInput {
  return {
    title: '测试文档.md',
    markdown,
    filePath: null,
    softLineBreaks: false,
    ...extra,
  };
}

function stubFailingImages(countBox: { count: number }) {
  class FailingImage {
    crossOrigin = '';
    referrerPolicy = '';
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    constructor() { countBox.count += 1; }
    set src(_value: string) { queueMicrotask(() => this.onerror?.()); }
  }
  vi.stubGlobal('Image', FailingImage);
}

it('正文、折叠块和脚注全程留在惰性文档，图片地址不写入 DOM', async () => {
  const data = pngDataUri();
  const prepared = prepareEpubDocument(exportInput(`![图](${data})[^n]\n\n<details><summary>图</summary>\n\n![图](${data})\n\n</details>\n\n[^n]: ![图](${data})`));
  const root = prepared.chapters[0];
  expect(root.ownerDocument.defaultView).toBeNull();
  expect(root.querySelectorAll('img')).toHaveLength(3);
  expect(root.querySelector('img[src]')).toBeNull();
  const stats = { reusedLocalCount: 0, missingImageCount: 0, mathFallbackCount: 0, diagramFallbackCount: 0 };
  expect(await resolveEpubMedia(prepared, { resolver: null, stats })).toHaveLength(1);
  expect(root.querySelector('img[src]')).toBeNull();
  expect([...root.querySelectorAll('img')].map(img => prepared.imagePaths.get(img))).toEqual(Array(3).fill('images/img-0001.png'));
});

it('拒绝截断图片，包括只缺末尾的 PNG 和 GIF', async () => {
  const gif = Buffer.from('R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==', 'base64');
  const inputs = [pngBytes().slice(0, 33), pngBytes().slice(0, -1), gif.slice(0, 10), gif.slice(0, -1), Uint8Array.of(255, 216, 255, 224)];
  const md = inputs.map((image, i) => `![坏](data:image/${i < 2 ? 'png' : i < 4 ? 'gif' : 'jpeg'};base64,${toBase64(image)})`).join('\n\n');
  const { bytes, stats } = await exportEpubBytes(exportInput(md));
  expect(stats.missingImageCount).toBe(5);
  expect(Object.keys(unpack(bytes)).some(name => name.startsWith('OEBPS/images/'))).toBe(false);
});

it('公式和回退公式的编号均不占用作者锚点', async () => {
  const md = '$x$ 与 $\\unknown{x}$\n\n<a id="m0001"></a>\n\n<a id="m0002"></a>\n\n[一](#m0001) [二](#m0002)';
  const files = unpack((await exportEpubBytes(exportInput(md))).bytes);
  const chapter = xmlOf(files, chapterPaths(files)[0]);
  const ids = [...chapter.querySelectorAll('[id]')].map(el => el.id);
  expect(new Set(ids).size).toBe(ids.length);
  expect(ids).toEqual(expect.arrayContaining(['a0001', 'a0002', 'm0001', 'm0002']));
  expect(chapter.querySelector('a[href="#a0001"]')?.textContent).toBe('一');
  expect(chapter.querySelector('a[href="#a0002"]')?.textContent).toBe('二');
  expect([...xmlOf(files, 'OEBPS/formulas.xhtml').querySelectorAll('a')].map(a => a.getAttribute('href')))
    .toEqual(['chapter-001.xhtml#m0001', 'chapter-001.xhtml#m0002']);
});

it('空标题不触发切章，目录从前言开始', async () => {
  const files = unpack((await exportEpubBytes(exportInput(`#\n\n${'文'.repeat(1200)}\n\n# 第二\n\n内容`))).bytes);
  expect(chapterPaths(files)).toHaveLength(1);
  expect(navLabels(files)).toEqual(['前言', '第二']);
  expect(navHrefs(files)[0]).toBe('chapter-001.xhtml#start-001');
});

it('列表、图题和多表题错误保序降级，合法的表题锚点及起始序号保留', async () => {
  const md = '<div><li>项目</li><figure>前<figcaption>图题</figcaption>后</figure><figure><figcaption>甲</figcaption>中<figcaption>乙</figcaption></figure><ul>文字<li>项</li></ul><table><caption>一</caption><caption>二</caption><tr><td>三</td></tr></table><table><caption id="cap">表题</caption><tr><td>值</td></tr></table><ol start="5"><li>第五</li></ol></div>\n\n[表题](#cap)';
  const files = unpack((await exportEpubBytes(exportInput(md))).bytes);
  const doc = xmlOf(files, chapterPaths(files)[0]);
  expect(doc.querySelector('div > p')?.textContent).toBe('项目');
  expect(doc.querySelector('figcaption, a a, p div, p p')).toBeNull();
  expect(doc.querySelector('body')?.textContent).toContain('项目前图题后甲中乙文字项一二三表题值第五');
  expect(doc.querySelectorAll('table')).toHaveLength(1);
  expect(doc.querySelector('table > caption')?.id).toBe('a0001');
  expect(doc.querySelector('a')?.getAttribute('href')).toBe('#a0001');
  expect(doc.querySelector('ol')?.getAttribute('start')).toBe('5');
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('EPUB 拆章与目录', () => {
  const withBody = (length: number, between = '') => `# 甲\n\n${between}${'a'.repeat(length)}\n\n# 乙\n\n尾`;

  it('可见正文 1199 与 1200 码点边界：不足 1200 强制单章但保留目录，达到 1200 按 H1 拆章', async () => {
    const short = await exportEpubBytes(exportInput(withBody(1196)));
    let files = unpack(short.bytes);
    expect(chapterPaths(files)).toEqual(['OEBPS/chapter-001.xhtml']);
    expect(navLabels(files)).toEqual(['甲', '乙']);
    expect(navHrefs(files)).toEqual(['chapter-001.xhtml#h0001', 'chapter-001.xhtml#h0002']);
    const shortChapter = xmlOf(files, 'OEBPS/chapter-001.xhtml');
    expect(shortChapter.documentElement.textContent).toContain('甲');
    expect(shortChapter.documentElement.textContent).toContain('乙');
    expect(shortChapter.documentElement.textContent).toContain('尾');

    const long = await exportEpubBytes(exportInput(withBody(1197)));
    files = unpack(long.bytes);
    expect(chapterPaths(files)).toEqual(['OEBPS/chapter-001.xhtml', 'OEBPS/chapter-002.xhtml']);
    const ch1 = xmlOf(files, 'OEBPS/chapter-001.xhtml');
    const ch2 = xmlOf(files, 'OEBPS/chapter-002.xhtml');
    expect(ch1.getElementsByTagName('h1')).toHaveLength(1);
    expect(ch1.getElementsByTagName('h1')[0].textContent).toBe('甲');
    expect(ch2.getElementsByTagName('h1')[0].textContent).toBe('乙');
    expect(ch2.documentElement.textContent).toContain('尾');
    expect(navHrefs(files)).toEqual(['chapter-001.xhtml#h0001', 'chapter-002.xhtml#h0002']);
  });

  it('媒体少于 4 项时短文保持单章，媒体达到 4 项后按标题拆章', async () => {
    const body = 'a'.repeat(1196);
    const three = `# 甲\n\n${body}\n\n![]()\n\n![]()\n\n![]()\n\n# 乙\n\n尾`;
    const four = `# 甲\n\n${body}\n\n![]()\n\n![]()\n\n![]()\n\n![]()\n\n# 乙\n\n尾`;
    const { bytes: b3 } = await exportEpubBytes(exportInput(three));
    const files3 = unpack(b3);
    expect(chapterPaths(files3)).toEqual(['OEBPS/chapter-001.xhtml']);
    expect(navLabels(files3)).toEqual(['甲', '乙']);
    const { bytes: b4 } = await exportEpubBytes(exportInput(four));
    const files4 = unpack(b4);
    expect(chapterPaths(files4)).toEqual(['OEBPS/chapter-001.xhtml', 'OEBPS/chapter-002.xhtml']);
  });

  it('多 H1 拆章、前言保留并进入导航最前', async () => {
    const long = '正'.repeat(1300);
    const markdown = [
      '前言段落',
      '',
      '# 第一章',
      '',
      long,
      '',
      '# 第二章',
      '',
      long,
    ].join('\n');
    const { bytes } = await exportEpubBytes(exportInput(markdown));
    const files = unpack(bytes);
    expect(chapterPaths(files)).toEqual(['OEBPS/chapter-001.xhtml', 'OEBPS/chapter-002.xhtml']);
    expect(navLabels(files)).toEqual(['前言', '第一章', '第二章']);
    expect(navHrefs(files)).toEqual([
      'chapter-001.xhtml#start-001',
      'chapter-001.xhtml#h0001',
      'chapter-002.xhtml#h0002',
    ]);
    const ch1 = xmlOf(files, 'OEBPS/chapter-001.xhtml');
    expect(ch1.body.textContent?.startsWith('前言段落')).toBe(true);
    expect(ch1.getElementsByTagName('h1')).toHaveLength(1);
  });

  it('连续标题留在同章直到有实质内容，最后只剩标题的分段并回上章，不生成空章不丢标题', async () => {
    const long = '正'.repeat(1300);
    const continuous = `# A\n# B\n${long}`;
    let files = unpack((await exportEpubBytes(exportInput(continuous))).bytes);
    expect(chapterPaths(files)).toEqual(['OEBPS/chapter-001.xhtml']);
    expect(navLabels(files)).toEqual(['A', 'B']);
    let ch = xmlOf(files, 'OEBPS/chapter-001.xhtml');
    expect([...ch.getElementsByTagName('h1')].map((h) => h.textContent)).toEqual(['A', 'B']);

    const trailing = `# A\n${long}\n# B\n# C`;
    files = unpack((await exportEpubBytes(exportInput(trailing))).bytes);
    expect(chapterPaths(files)).toEqual(['OEBPS/chapter-001.xhtml']);
    expect(navLabels(files)).toEqual(['A', 'B', 'C']);
    ch = xmlOf(files, 'OEBPS/chapter-001.xhtml');
    expect([...ch.getElementsByTagName('h1')].map((h) => h.textContent)).toEqual(['A', 'B', 'C']);

    const middle = `# A\n${long}\n# B\n# C\n${long}`;
    files = unpack((await exportEpubBytes(exportInput(middle))).bytes);
    expect(chapterPaths(files)).toEqual(['OEBPS/chapter-001.xhtml', 'OEBPS/chapter-002.xhtml']);
    const ch2 = xmlOf(files, 'OEBPS/chapter-002.xhtml');
    expect([...ch2.getElementsByTagName('h1')].map((h) => h.textContent)).toEqual(['B', 'C']);
    expect(navLabels(files)).toEqual(['A', 'B', 'C']);
  });

  it('单 H1 多 H2 按 H2 拆章并生成两级导航', async () => {
    const long = '正'.repeat(1300);
    const markdown = `# 总标题\n\n导语${long}\n\n## 第一节\n\n${long}\n\n## 第二节\n\n${long}`;
    const files = unpack((await exportEpubBytes(exportInput(markdown))).bytes);
    expect(chapterPaths(files)).toEqual(['OEBPS/chapter-001.xhtml', 'OEBPS/chapter-002.xhtml']);
    expect(navLabels(files)).toEqual(['总标题', '第一节', '第二节']);
    expect(navHrefs(files)).toEqual([
      'chapter-001.xhtml#h0001',
      'chapter-001.xhtml#h0002',
      'chapter-002.xhtml#h0003',
    ]);
    const nav = xmlOf(files, 'OEBPS/nav.xhtml');
    const topItems = [...nav.querySelectorAll('nav > ol > li')];
    expect(topItems).toHaveLength(1);
    expect(topItems[0].querySelectorAll(':scope > ol > li')).toHaveLength(2);
    const ncx = xmlOf(files, 'OEBPS/toc.ncx');
    const depth = [...ncx.getElementsByTagName('meta')].find((m) => m.getAttribute('name') === 'dtb:depth');
    expect(depth?.getAttribute('content')).toBe('2');
  });

  it('跳级 H4 挂在最近上级下，嵌套标题与代码/引用里的 # 不参与拆章与目录', async () => {
    const long = '正'.repeat(1300);
    const markdown = [
      '# 顶层',
      '',
      long,
      '',
      '#### 跳级标题',
      '',
      '跳级正文',
      '',
      '# 第二顶层',
      '',
      '第二正文',
      '',
      '```md',
      '# 代码里的标题',
      '```',
      '',
      '> # 引用里的标题',
      '',
      '- # 列表里的标题',
    ].join('\n');
    const files = unpack((await exportEpubBytes(exportInput(markdown))).bytes);
    expect(chapterPaths(files)).toEqual(['OEBPS/chapter-001.xhtml', 'OEBPS/chapter-002.xhtml']);
    expect(navLabels(files)).toEqual(['顶层', '跳级标题', '第二顶层']);
    const nav = xmlOf(files, 'OEBPS/nav.xhtml');
    const h4 = [...nav.querySelectorAll('a')].find((a) => a.textContent === '跳级标题');
    expect(h4?.parentElement?.parentElement?.parentElement?.querySelector(':scope > a')?.textContent).toBe('顶层');
    const ch1 = xmlOf(files, 'OEBPS/chapter-001.xhtml');
    const ch2 = xmlOf(files, 'OEBPS/chapter-002.xhtml');
    expect(ch2.querySelector('pre code')?.textContent).toContain('# 代码里的标题');
    expect(ch2.querySelector('blockquote h1')?.textContent).toBe('引用里的标题');
    expect(ch2.querySelector('li h1')?.textContent).toBe('列表里的标题');
    expect(ch2.querySelector('blockquote h1')?.hasAttribute('id')).toBe(false);
    expect(ch1.documentElement.textContent).toContain(long);
  });

  it('空锚点跟随紧邻的标题移动到下一章', async () => {
    const long = '正'.repeat(1300);
    const markdown = [
      '# 第一章',
      '',
      long,
      '',
      '[跳到锚点](#before-second)',
      '',
      '<a id="before-second"></a>',
      '',
      '# 第二章',
      '',
      long,
    ].join('\n');
    const files = unpack((await exportEpubBytes(exportInput(markdown))).bytes);
    expect(chapterPaths(files)).toEqual(['OEBPS/chapter-001.xhtml', 'OEBPS/chapter-002.xhtml']);
    const ch1 = xmlOf(files, 'OEBPS/chapter-001.xhtml');
    const ch2 = xmlOf(files, 'OEBPS/chapter-002.xhtml');
    const anchor = [...ch2.querySelectorAll('[id]')].find((el) => el.getAttribute('id') === 'a0001');
    expect(anchor).not.toBeNull();
    expect(ch1.querySelector('#a0001')).toBeNull();
    const link = [...ch1.getElementsByTagName('a')].find((a) => a.textContent === '跳到锚点');
    expect(link?.getAttribute('href')).toBe('chapter-002.xhtml#a0001');
  });
});

describe('EPUB 锚点与脚注往返', () => {
  it('标题原文、忽略大小写、短名、紧凑形式、显式 name 与错误百分号', async () => {
    const md = [
      '# Hello World!',
      '',
      '[原文](#Hello%20World%21) [小写](#hello%20world%21) [短名](#hello-world) [紧凑](#HelloWorld) [错误编码](#%E0%A4%A) [空片段](#)',
      '',
      '<a name="legacy-anchor"></a>',
      '',
      '[显式 name](#legacy-anchor)',
    ].join('\n');
    const files = unpack((await exportEpubBytes(exportInput(md, { filePath: '/docs/a.md' }))).bytes);
    const chapter = xmlOf(files, 'OEBPS/chapter-001.xhtml');
    const anchors = [...chapter.getElementsByTagName('a')];
    const byText = (text: string) => anchors.find((a) => a.textContent === text);
    expect(byText('原文')?.getAttribute('href')).toBe('#h0001');
    expect(byText('小写')?.getAttribute('href')).toBe('#h0001');
    expect(byText('短名')?.getAttribute('href')).toBe('#h0001');
    expect(byText('紧凑')?.getAttribute('href')).toBe('#h0001');
    expect(byText('错误编码')).toBeUndefined();
    expect(chapter.documentElement.textContent).toContain('错误编码');
    expect(byText('空片段')?.getAttribute('href')).toBe('#start-001');
    expect(byText('显式 name')?.getAttribute('href')).toBe('#a0001');
    const named = [...chapter.querySelectorAll('[id]')].find((el) => el.getAttribute('id') === 'a0001');
    expect(named?.tagName).toBe('span');
  });

  it('同章脚注引用、多个返回链接、脚注内链接与脚注内图片都能到达目标', async () => {
    const md = [
      '# 唯一章',
      '',
      `引用[^a] 再次[^a]。${pngDataUri(2, 2).length ? '' : ''}`,
      '',
      `![脚注图](${pngDataUri(3, 3)})`,
      '',
      '## 章节目标',
      '',
      '[^a]: 脚注正文 [回章节](#章节目标) 与 ![脚注小图](data:image/png;base64,AAAA)',
    ].join('\n');
    const { bytes, stats } = await exportEpubBytes(exportInput(md));
    const files = unpack(bytes);
    const chapter = xmlOf(files, 'OEBPS/chapter-001.xhtml');
    const noterefs = [...chapter.getElementsByTagName('a')].filter((a) => a.getAttribute('epub:type') === 'noteref');
    expect(noterefs.map((a) => a.getAttribute('href'))).toEqual(['#fn0001', '#fn0001']);
    expect(noterefs.map((a) => a.getAttribute('id'))).toEqual(['ref0001', 'ref0002']);
    const aside = [...chapter.getElementsByTagName('aside')][0];
    expect(aside.getAttribute('id')).toBe('fn0001');
    expect(aside.getAttribute('epub:type')).toBe('footnote');
    const backlinks = [...aside.getElementsByTagName('a')].filter((a) => a.getAttribute('epub:type') === 'backlink');
    expect(backlinks.map((a) => a.getAttribute('href'))).toEqual(['#ref0001', '#ref0002']);
    const innerLink = [...aside.getElementsByTagName('a')].find((a) => a.textContent === '回章节');
    expect(innerLink?.getAttribute('href')).toBe('#h0002');
    expect(aside.querySelectorAll('.blue-img-placeholder')).toHaveLength(1);
    expect(chapter.querySelectorAll('img')).toHaveLength(1);
    expect(stats.missingImageCount).toBe(1);
    // 脚注区位于最后一章末尾
    const body = chapter.body;
    expect(body.children[body.children.length - 1].tagName).toBe('section');
    expect(body.children[body.children.length - 1].getAttribute('epub:type')).toBe('footnotes');
  });

  it('脚注正文里指向其他章节的链接按脚注所在章（末章）重写', async () => {
    const long = '正'.repeat(1300);
    const md = [
      '# 第一章',
      '',
      `${long} 引用[^n]`,
      '',
      '# 第二章',
      '',
      long,
      '',
      '[^n]: 看[首章](#第一章)',
    ].join('\n');
    const files = unpack((await exportEpubBytes(exportInput(md))).bytes);
    const ch2 = xmlOf(files, 'OEBPS/chapter-002.xhtml');
    const aside = ch2.getElementsByTagName('aside')[0];
    const link = [...aside.getElementsByTagName('a')].find((a) => a.textContent === '首章');
    expect(link?.getAttribute('href')).toBe('chapter-001.xhtml#h0001');
  });

  it('空片段在第二章指向第二章起点', async () => {
    const long = '正'.repeat(1300);
    const md = `# 第一章\n\n${long}\n\n# 第二章\n\n[回顶](#)\n\n${long}`;
    const files = unpack((await exportEpubBytes(exportInput(md))).bytes);
    const ch2 = xmlOf(files, 'OEBPS/chapter-002.xhtml');
    const link = [...ch2.getElementsByTagName('a')].find((a) => a.textContent === '回顶');
    expect(link?.getAttribute('href')).toBe('#start-002');
  });
});

describe('EPUB 隐私、净化与样式', () => {
  it('非法 Markdown 图片、引用式、原始 HTML、嵌套 details 与脚注内图片的标记全部零泄漏', async () => {
    const box = { count: 0 };
    stubFailingImages(box);
    const md = [
      '# 隐私测试',
      '',
      '![ALT_SUCCESS](data:image/png;base64,AAAA?query=QUERY_SUCCESS "TITLE_SUCCESS")',
      '',
      '![ALT_REJECTED](//invalid.test/a.png?sig=SIG_REJECTED "TITLE_REJECTED")',
      '',
      '![ALT_JS](javascript:bad?token=TOKEN_JS)',
      '',
      '![ALT_SVG](data:image/svg+xml;base64,PHN2Zz4=)',
      '',
      '![ALT_REF][refsig]',
      '',
      '![ALT_MISSING][missing-ref]',
      '',
      '![ALT_EMPTY]()',
      '',
      '<img src="https://cdn.example.invalid/raw.png?sig=SIG_RAW" alt="ALT_RAW" title="TITLE_RAW" onerror="ERR_RAW">',
      '',
      '<picture><source srcset="https://cdn.example.invalid/src.png?sig=SIG_SRC"><img src="https://cdn.example.invalid/fallback.png?sig=SIG_FB" alt="ALT_PICTURE"></picture>',
      '',
      '<a href="https://outer.example.invalid/rawpic?sig=SIG_RAW_OUTER"><picture><source srcset="https://cdn.example.invalid/source.png?sig=SIG_RAW_SRC"><img src="https://cdn.example.invalid/rawpic.png?sig=SIG_RAW_INNER" alt="ALT_RAW_PICTURE"></picture></a>',
      '',
      '[![ALT_OUTER_IMG](https://cdn.example.invalid/outer.png?sig=SIG_OUTER_IMG "TITLE_OUTER_IMG")](https://outer.example.invalid/go?sig=SIG_OUTER_LINK)',
      '',
      '<details open><summary>SUMMARY_TITLE</summary>外层正文 ![ALT_DETAILS](https://cdn.example.invalid/details.png?sig=SIG_DETAILS)',
      '',
      '<details><summary>INNER_TITLE</summary>内层正文 ![ALT_INNER](//invalid.test/inner.png?sig=SIG_INNER)</details>',
      '',
      '</details>',
      '',
      '脚注引用[^fn1]。',
      '',
      '[refsig]: https://cdn.example.invalid/ref.png?sig=SIG_REF',
      '',
      '[^fn1]: 脚注正文 ![ALT_FOOT](https://cdn.example.invalid/foot.png?sig=SIG_FOOT "TITLE_FOOT")',
    ].join('\n');
    const { bytes, stats } = await exportEpubBytes(exportInput(md));
    const files = unpack(bytes);
    const all = allXmlText(files) + '\n' + Object.keys(files).join('\n');
    for (const marker of [
      'ALT_', 'TITLE_', 'SIG_', 'QUERY_', 'TOKEN_', 'ERR_', 'SIG_SRC', 'SIG_FB', 'SIG_OUTER', 'invalid.test',
      'cdn.example.invalid', 'outer.example.invalid', 'javascript:', 'data:image', 'base64',
    ]) {
      expect(all).not.toContain(marker);
    }
    const chapter = xmlOf(files, 'OEBPS/chapter-001.xhtml');
    const placeholders = [...chapter.querySelectorAll('.blue-img-placeholder')];
    expect(placeholders.length).toBeGreaterThanOrEqual(9);
    expect(placeholders.every((el) => el.textContent === '[图片未能嵌入]')).toBe(true);
    expect(chapter.getElementsByTagName('details')).toHaveLength(0);
    expect(chapter.getElementsByTagName('summary')).toHaveLength(0);
    expect(chapter.documentElement.textContent).toContain('外层正文');
    expect(chapter.documentElement.textContent).toContain('内层正文');
    expect(chapter.documentElement.textContent).toContain('脚注正文');
    expect(chapter.querySelectorAll('img')).toHaveLength(0);
    expect(stats.missingImageCount).toBe(placeholders.length);
    // 只有合法远程 URL 才尝试加载；被拒绝的 javascript、协议相对、SVG data、空目标均不发起请求
    expect(box.count).toBe(7);
  });

  it('脚本、表单、事件属性、外来 MathML/SVG 与 style 中的外部 URL 被整棵丢弃', async () => {
    const md = [
      '# 安全',
      '',
      '<div onclick="CLICK_MARK" style="background:url(https://evil.invalid/x.png)">',
      '<script>SCRIPT_MARK</script>',
      '<form><input value="FORM_MARK"><button>BUTTON_MARK</button></form>',
      '<svg xmlns="http://www.w3.org/2000/svg"><text>SVG_MARK</text></svg>',
      '<math xmlns="http://www.w3.org/1998/Math/MathML"><mi>MATH_MARK</mi></math>',
      '安全文字 <a href="javascript:JS_MARK">链接文字</a>',
      '</div>',
      '',
      '<!-- COMMENT_MARK -->',
    ].join('\n');
    const { bytes } = await exportEpubBytes(exportInput(md));
    const files = unpack(bytes);
    const all = allXmlText(files);
    for (const marker of ['CLICK_MARK', 'SCRIPT_MARK', 'FORM_MARK', 'BUTTON_MARK', 'SVG_MARK', 'MATH_MARK', 'JS_MARK', 'evil.invalid', 'COMMENT_MARK']) {
      expect(all).not.toContain(marker);
    }
    expect(all).not.toMatch(/onclick|style=|javascript:|<script|<form|<svg|<math/i);
    const chapter = xmlOf(files, 'OEBPS/chapter-001.xhtml');
    expect(chapter.documentElement.textContent).toContain('安全文字');
    expect(chapter.documentElement.textContent).toContain('链接文字');
    expect([...chapter.getElementsByTagName('a')].filter((a) => a.hasAttribute('href'))).toHaveLength(0);
  });

  it('任务清单、表格、提示框与软换行在 EPUB 中静态输出', async () => {
    const md = [
      '# 内容',
      '',
      '- [x] 已完成',
      '- [ ] 未完成',
      '  - [x] 子任务',
      '',
      '| 列一 | 列二 |',
      '| --- | --- |',
      '| 甲 | 乙 |',
      '',
      '> [!TIP]',
      '> 提示内容',
      '',
      '第一行',
      '第二行',
    ].join('\n');
    const on = unpack((await exportEpubBytes(exportInput(md, { softLineBreaks: true }))).bytes);
    const off = unpack((await exportEpubBytes(exportInput(md, { softLineBreaks: false }))).bytes);
    const chapterOn = xmlOf(on, 'OEBPS/chapter-001.xhtml');
    const chapterOff = xmlOf(off, 'OEBPS/chapter-001.xhtml');
    expect(chapterOn.querySelector('input')).toBeNull();
    expect(chapterOn.querySelector('ul.tasks')).not.toBeNull();
    expect(chapterOn.documentElement.textContent).toContain('☑ 已完成');
    expect(chapterOn.documentElement.textContent).toContain('☐ 未完成');
    expect(chapterOn.documentElement.textContent).toContain('☑ 子任务');
    expect(chapterOn.querySelector('.table-scroll')).toBeNull();
    expect(chapterOn.querySelector('.callout .callout-head')?.textContent).toBe('提示');
    expect(chapterOn.querySelectorAll('p br').length).toBeGreaterThanOrEqual(1);
    expect(chapterOn.documentElement.textContent).toContain('第一行');
    expect(chapterOn.documentElement.textContent).toContain('第二行');
    expect(chapterOff.querySelectorAll('p br')).toHaveLength(0);
    expect(chapterOff.documentElement.textContent).toContain('第一行 第二行');
    // 样式表不含颜色、背景、固定像素字号与外部资源
    const css = textOf(on, 'OEBPS/style.css');
    expect(css).toContain('body { line-height: 1.6;');
    expect(css).not.toMatch(/(?:^|[;{\s])(?:color|background(?:-color)?)\s*:|font-size\s*:\s*\d+(?:px|pt)|@font-face|@import|url\(/i);
  });
});

describe('EPUB 预算与边界', () => {
  it('16,000,000 像素上下界：恰好 16M 保留，超出占位', async () => {
    const exact = pngDataUri(4000, 4000);
    const over = pngDataUri(4000, 4001);
    const md = `![恰好](${exact})\n\n![超出](${over})`;
    const { bytes, stats } = await exportEpubBytes(exportInput(md));
    const files = unpack(bytes);
    expect(Object.keys(files).filter((name) => name.startsWith('OEBPS/images/'))).toEqual(['OEBPS/images/img-0001.png']);
    expect(stats.missingImageCount).toBe(1);
    const chapter = xmlOf(files, 'OEBPS/chapter-001.xhtml');
    expect(chapter.getElementsByTagName('img')).toHaveLength(1);
    expect(chapter.querySelectorAll('.blue-img-placeholder')).toHaveLength(1);
  });

  it('伪装成 PNG 的本地 data URI 与损坏的 base64 被拒绝', async () => {
    const gifHeader = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 1, 0, 1, 0]);
    const fake = `data:image/png;base64,${toBase64(gifHeader)}`;
    const md = `![伪造](${fake})\n\n![坏数据](data:image/png;base64,AAAA)`;
    const files = unpack((await exportEpubBytes(exportInput(md))).bytes);
    expect(Object.keys(files).filter((name) => name.startsWith('OEBPS/images/'))).toHaveLength(0);
    const chapter = xmlOf(files, 'OEBPS/chapter-001.xhtml');
    expect(chapter.querySelectorAll('.blue-img-placeholder')).toHaveLength(2);
  });

  it('XML 与 CSS 合计超过 8 MiB 时导出抛出拆稿提示', async () => {
    const markdown = `# 大\n\n${'a'.repeat(EPUB_LIMITS.maxXmlCssBytes + 1024)}`;
    await expect(exportEpubBytes(exportInput(markdown))).rejects.toThrow('分篇导出');
  }, 30_000);
});
