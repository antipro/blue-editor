import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../bridge', () => ({ bridge: { readImageBase64: vi.fn() } }));

import { bridge } from '../bridge';
import { ARTICLE_IMAGE_LIMITS, prepareArticleImages } from '../articleImageAssets';
import { freezeLocalAssetSnapshot, ImageUploadRegistry } from '../../ui/imageUpload';

const readImage = vi.mocked(bridge.readImageBase64);

function host(html: string): HTMLElement {
  const el = document.createElement('div');
  el.innerHTML = html;
  return el;
}

function toBase64(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function pngHeader(width: number, height: number): string {
  const bytes = new Uint8Array(33);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const view = new DataView(bytes.buffer);
  view.setUint32(8, 13);
  bytes.set([0x49, 0x48, 0x44, 0x52], 12);
  view.setUint32(16, width);
  view.setUint32(20, height);
  bytes[24] = 8;
  bytes[25] = 6;
  return toBase64(bytes);
}

const SMALL_PNG = pngHeader(1, 1);

function placeholders(root: ParentNode): string[] {
  return [...root.querySelectorAll('.blue-img-placeholder')].map((el) => el.textContent || '');
}

class FailingImage {
  crossOrigin = '';
  referrerPolicy = '';
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  naturalWidth = 0;
  naturalHeight = 0;
  set src(_value: string) { queueMicrotask(() => this.onerror?.()); }
}

function stubCanvas(dataUrl = 'data:image/png;base64,QUJD') {
  const drawn: Array<{ width: number; height: number; image: unknown }> = [];
  const drawImage = vi.fn();
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ drawImage } as unknown as CanvasRenderingContext2D);
  vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockImplementation(function (this: HTMLCanvasElement) {
    drawn.push({ width: this.width, height: this.height, image: null });
    return dataUrl;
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

describe('图片地址分类与占位', () => {
  it('不受支持或无法解析的图片地址保留占位并汇总提示', async () => {
    const root = host([
      '<img src="javascript:alert(1)" alt="坏地址">',
      '<img src="data:text/html;base64,AAAA">',
      '<img src="//evil.test/a.png">',
      '<img src="./rel.png">',
      '<img src="https://">',
    ].join(''));
    const result = await prepareArticleImages(root, { docPath: null, contentWidth: 720 });
    expect(readImage).not.toHaveBeenCalled();
    expect(root.querySelectorAll('img')).toHaveLength(0);
    expect(placeholders(root)).toEqual(['坏地址', '图片未加载', '图片未加载', '图片未加载', '图片未加载']);
    expect(result.warnings).toEqual(['有 5 张图片地址不受支持，已保留占位']);
    expect(result.embeddedBytes).toBe(0);
  });

  it('合法 data URI 原样保留并计入嵌入大小', async () => {
    const data = 'data:image/png;base64,AAAA';
    const root = host(`<img src="${data}" alt="内嵌">`);
    const result = await prepareArticleImages(root, { docPath: null, contentWidth: 720 });
    expect(root.querySelector('img')?.getAttribute('src')).toBe(data);
    expect(result.embeddedBytes).toBe(data.length);
    expect(result.warnings).toEqual([]);
  });
});

describe('本地图片内联', () => {
  it('相对路径、带空格与 %20 路径、file:// 与 asset:// 都走统一本地解析', async () => {
    readImage.mockResolvedValue({ mime: 'image/png', base64: SMALL_PNG });
    const root = host([
      '<img src="./pic.png">',
      '<img src="C:/My Docs/pic.png">',
      '<img src="C:/My%20Docs/pic.png">',
      '<img src="file:///Users/me/my%20pic.png">',
      '<img src="asset://localhost/C%3A%5CUsers%5Cme%5Cpic.png">',
      '<img src="http://asset.localhost/C%3A%5CUsers%5Cme%5Cpic2.png">',
    ].join(''));
    const result = await prepareArticleImages(root, { docPath: '/docs/article.md', contentWidth: 720 });
    const paths = readImage.mock.calls.map((call) => call[0]);
    expect(paths).toContain('/docs/pic.png');
    expect(paths).toContain('C:\\My Docs\\pic.png');
    expect(paths).toContain('/Users/me/my pic.png');
    expect(paths).toContain('C:\\Users\\me\\pic.png');
    expect(paths).toContain('C:\\Users\\me\\pic2.png');
    const imgs = [...root.querySelectorAll('img')];
    expect(imgs).toHaveLength(6);
    for (const img of imgs) expect(img.getAttribute('src')).toBe(`data:image/png;base64,${SMALL_PNG}`);
    expect(result.warnings).toEqual([]);
    expect(result.embeddedBytes).toBe(6 * `data:image/png;base64,${SMALL_PNG}`.length);
  });

  it('相同本地图片只读取一次', async () => {
    readImage.mockResolvedValue({ mime: 'image/jpeg', base64: '/9j/4AAQ' });
    const root = host('<img src="./same.jpg"><img src="./same.jpg" alt="重复">');
    const result = await prepareArticleImages(root, { docPath: '/docs/a.md', contentWidth: 720 });
    expect(readImage).toHaveBeenCalledTimes(1);
    const srcs = [...root.querySelectorAll('img')].map((img) => img.getAttribute('src'));
    expect(srcs).toEqual(['data:image/jpeg;base64,/9j/4AAQ', 'data:image/jpeg;base64,/9j/4AAQ']);
    // 两处都写入正文，合计按两份计算
    expect(result.embeddedBytes).toBe(2 * 'data:image/jpeg;base64,/9j/4AAQ'.length);
  });

  it('读取失败、不支持的格式、非法内容与超大像素均保留占位', async () => {
    readImage.mockImplementation(async (path: string) => {
      if (path.endsWith('missing.png')) throw new Error('读取失败');
      if (path.endsWith('bad.tiff')) return { mime: 'image/tiff', base64: 'AAAA' };
      if (path.endsWith('broken.png')) return { mime: 'image/png', base64: 'not-base64!!' };
      if (path.endsWith('huge.png')) return { mime: 'image/png', base64: pngHeader(5000, 5000) };
      return { mime: 'image/png', base64: SMALL_PNG };
    });
    const root = host([
      '<img src="./missing.png" alt="缺图">',
      '<img src="./bad.tiff">',
      '<img src="./broken.png" alt="坏数据">',
      '<img src="./huge.png" alt="巨图">',
      '<img src="./ok.png">',
    ].join(''));
    const result = await prepareArticleImages(root, { docPath: '/docs/a.md', contentWidth: 720 });
    expect(placeholders(root)).toEqual(['缺图', '图片未加载', '坏数据', '巨图']);
    expect(root.querySelectorAll('img')).toHaveLength(1);
    expect(root.querySelector('img')?.getAttribute('src')).toBe(`data:image/png;base64,${SMALL_PNG}`);
    expect(result.warnings).toEqual([
      '有 3 张本地图片未能读取，已保留占位',
      '有 1 张图片过大，已保留占位',
    ]);
  });

  it('本地 SVG 绝不内联原始标记：栅格化失败保留占位', async () => {
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"><script>alert(2)</script><rect width="10" height="10"/></svg>';
    const base64 = toBase64(new TextEncoder().encode(svg));
    readImage.mockResolvedValue({ mime: 'image/svg+xml', base64 });
    vi.stubGlobal('Image', FailingImage);
    const createObjectURL = vi.fn(() => 'blob:svg');
    const revokeObjectURL = vi.fn();
    vi.stubGlobal('URL', class extends URL {
      static createObjectURL = createObjectURL;
      static revokeObjectURL = revokeObjectURL;
    });
    const root = host('<img src="./vector.svg" alt="矢量图">');
    const result = await prepareArticleImages(root, { docPath: '/docs/a.md', contentWidth: 720 });
    expect(createObjectURL).toHaveBeenCalledOnce();
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:svg');
    expect(root.querySelector('img, svg, script')).toBeNull();
    expect(root.innerHTML).not.toContain('onload');
    expect(root.innerHTML).not.toContain('base64');
    expect(placeholders(root)).toEqual(['矢量图']);
    expect(result.warnings).toEqual(['有 1 张本地图片未能读取，已保留占位']);
  });

  it('本地 SVG 可安全光栅化为静态 PNG data URI', async () => {
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="400" height="200"><rect width="400" height="200" fill="red"/></svg>';
    readImage.mockResolvedValue({ mime: 'image/svg+xml', base64: toBase64(new TextEncoder().encode(svg)) });
    class LoadedImage {
      crossOrigin = '';
      referrerPolicy = '';
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      naturalWidth = 800;
      naturalHeight = 400;
      set src(_value: string) { queueMicrotask(() => this.onload?.()); }
    }
    vi.stubGlobal('Image', LoadedImage);
    const revokeObjectURL = vi.fn();
    vi.stubGlobal('URL', class extends URL {
      static createObjectURL = vi.fn(() => 'blob:svg');
      static revokeObjectURL = revokeObjectURL;
    });
    const { drawn } = stubCanvas('data:image/png;base64,U1ZHLg==');
    const root = host('<img src="./vector.svg" alt="矢量图">');
    const result = await prepareArticleImages(root, { docPath: '/docs/a.md', contentWidth: 335 });
    const img = root.querySelector('img')!;
    expect(img.getAttribute('src')).toBe('data:image/png;base64,U1ZHLg==');
    expect(root.innerHTML).not.toContain('<svg');
    expect(drawn[0]).toMatchObject({ width: 670, height: 335 });
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:svg');
    expect(result.warnings).toEqual([]);
  });

  it('Typora 带空格路径（未编码）也能正确解析', async () => {
    readImage.mockResolvedValue({ mime: 'image/png', base64: SMALL_PNG });
    const root = host('<img src="C:/My Documents/图 片.png">');
    await prepareArticleImages(root, { docPath: 'C:\\docs\\a.md', contentWidth: 720 });
    expect(readImage).toHaveBeenCalledWith('C:\\My Documents\\图 片.png');
  });
});

describe('外链网络图片', () => {
  it('以匿名跨域、无来源请求头加载，并按 2 倍正文宽度等比缩成 PNG', async () => {
    const created: Array<{ crossOrigin: string; referrerPolicy: string }> = [];
    const dims = [[2400, 1200], [800, 8000]];
    class LoadedImage {
      crossOrigin = '';
      referrerPolicy = '';
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      naturalWidth = 0;
      naturalHeight = 0;
      constructor() {
        const [width, height] = dims.shift()!;
        this.naturalWidth = width;
        this.naturalHeight = height;
        created.push(this);
      }
      set src(_value: string) { queueMicrotask(() => this.onload?.()); }
    }
    vi.stubGlobal('Image', LoadedImage);
    const { drawn, drawImage } = stubCanvas('data:image/png;base64,QUJD');
    const root = host('<img src="https://cdn.test/big.png"><img src="http://cdn.test/small.png">');
    const result = await prepareArticleImages(root, { docPath: null, contentWidth: 720 });
    expect(created).toHaveLength(2);
    for (const img of created) {
      expect(img.crossOrigin).toBe('anonymous');
      expect(img.referrerPolicy).toBe('no-referrer');
    }
    expect(drawImage).toHaveBeenCalledTimes(2);
    expect(drawn.map(({ width, height }) => ({ width, height }))).toEqual([
      { width: 1440, height: 720 },
      { width: 800, height: 8000 },
    ]);
    const srcs = [...root.querySelectorAll('img')].map((img) => img.getAttribute('src'));
    expect(srcs).toEqual(['data:image/png;base64,QUJD', 'data:image/png;base64,QUJD']);
    expect(result.warnings).toEqual([]);
  });

  it('跨域受限或加载失败时保留 alt 占位并汇总提示', async () => {
    vi.stubGlobal('Image', FailingImage);
    const root = host('<img src="https://a.test/1.png" alt="甲图"><img src="https://b.test/2.png">');
    const result = await prepareArticleImages(root, { docPath: null, contentWidth: 720 });
    expect(root.querySelectorAll('img')).toHaveLength(0);
    expect(placeholders(root)).toEqual(['甲图', '图片未加载']);
    expect(result.warnings).toEqual(['有 2 张网络图片未能加载，已保留占位']);
    expect(root.innerHTML).not.toContain('https://');
  });

  it.each([[5000, 4000, 1440, 1152], [800, 8000, 800, 8000]])('长图按正文宽度缩放 %s × %s 的 SVG，不限制单边', async (width, height, w, h) => {
    vi.stubGlobal('Image', class {
      naturalWidth = width;
      naturalHeight = height;
      onload?: () => void;
      set src(_value: string) { queueMicrotask(() => this.onload?.()); }
    });
    vi.stubGlobal('URL', class extends URL {
      static createObjectURL() { return 'blob:test'; }
      static revokeObjectURL() {}
    });
    readImage.mockResolvedValue({ mime: 'image/svg+xml', base64: btoa(`<svg width="${width}" height="${height}"/>`) });
    const { drawn } = stubCanvas();
    const root = host('<img src="./test.svg">');
    const result = await prepareArticleImages(root, { docPath: '/docs/a.md', contentWidth: 720 });
    expect(result.warnings).toEqual([]);
    expect(drawn[0]).toMatchObject({ width: w, height: h });
  });

  it('超过 16 MP 的网络图片不进入画布并保留占位', async () => {
    class HugeImage {
      crossOrigin = '';
      referrerPolicy = '';
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      naturalWidth = 5000;
      naturalHeight = 4000;
      set src(_value: string) { queueMicrotask(() => this.onload?.()); }
    }
    vi.stubGlobal('Image', HugeImage);
    const { drawImage } = stubCanvas();
    const root = host('<img src="https://cdn.test/huge.png" alt="巨图">');
    const result = await prepareArticleImages(root, { docPath: null, contentWidth: 720 });
    expect(drawImage).not.toHaveBeenCalled();
    expect(placeholders(root)).toEqual(['巨图']);
    expect(result.warnings).toEqual(['有 1 张图片过大，已保留占位']);
  });

  it('相同外链图片只加载一次', async () => {
    let constructed = 0;
    class LoadedImage {
      crossOrigin = '';
      referrerPolicy = '';
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      naturalWidth = 100;
      naturalHeight = 100;
      constructor() { constructed += 1; }
      set src(_value: string) { queueMicrotask(() => this.onload?.()); }
    }
    vi.stubGlobal('Image', LoadedImage);
    stubCanvas('data:image/png;base64,REVV');
    const root = host('<img src="https://cdn.test/same.png" alt="一"><img src="https://cdn.test/same.png" alt="二">');
    const result = await prepareArticleImages(root, { docPath: null, contentWidth: 720 });
    expect(constructed).toBe(1);
    expect([...root.querySelectorAll('img')].map((img) => img.getAttribute('src'))).toEqual([
      'data:image/png;base64,REVV',
      'data:image/png;base64,REVV',
    ]);
    expect(result.warnings).toEqual([]);
  });

  it('网络图片并发不超过 3 张', async () => {
    let active = 0;
    let maxActive = 0;
    class SlowImage {
      crossOrigin = '';
      referrerPolicy = '';
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      naturalWidth = 100;
      naturalHeight = 100;
      set src(_value: string) {
        active += 1;
        maxActive = Math.max(maxActive, active);
        setTimeout(() => { active -= 1; this.onload?.(); }, 15);
      }
    }
    vi.stubGlobal('Image', SlowImage);
    stubCanvas('data:image/png;base64,QUJD');
    const root = host(Array.from({ length: 7 }, (_, i) => `<img src="https://cdn.test/${i}.png">`).join(''));
    const result = await prepareArticleImages(root, { docPath: null, contentWidth: 720 });
    expect(maxActive).toBeLessThanOrEqual(ARTICLE_IMAGE_LIMITS.networkConcurrency);
    expect(maxActive).toBe(3);
    expect(root.querySelectorAll('img')).toHaveLength(7);
    expect(result.warnings).toEqual([]);
  });

  it('单张网络图片超过 5 秒超时后保留占位', async () => {
    vi.useFakeTimers();
    class NeverImage {
      crossOrigin = '';
      referrerPolicy = '';
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      set src(_value: string) { /* 永不返回 */ }
    }
    vi.stubGlobal('Image', NeverImage);
    const root = host('<img src="https://slow.test/a.png" alt="慢图">');
    const pending = prepareArticleImages(root, { docPath: null, contentWidth: 720 });
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(4_999);
    expect(root.querySelector('img')).not.toBeNull();
    await vi.advanceTimersByTimeAsync(1);
    const result = await pending;
    expect(placeholders(root)).toEqual(['慢图']);
    expect(result.warnings).toEqual(['有 1 张网络图片未能加载，已保留占位']);
  });

  it('资源准备阶段总超时 15 秒，未完成的图片全部按占位处理', async () => {
    vi.useFakeTimers();
    class NeverImage {
      crossOrigin = '';
      referrerPolicy = '';
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      set src(_value: string) { /* 永不返回 */ }
    }
    vi.stubGlobal('Image', NeverImage);
    const root = host(Array.from({ length: 10 }, (_, i) => `<img src="https://slow.test/${i}.png" alt="图${i}">`).join(''));
    const pending = prepareArticleImages(root, { docPath: null, contentWidth: 720 });
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(14_999);
    expect(root.querySelectorAll('.blue-img-placeholder')).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    const result = await pending;
    expect(placeholders(root)).toHaveLength(10);
    expect(result.warnings).toEqual(['有 10 张网络图片未能加载，已保留占位']);
  });

  it('处理前立即剥离 src，外部取消后抛出 AbortError 并清理定时器', async () => {
    vi.useFakeTimers();
    class NeverImage {
      crossOrigin = '';
      referrerPolicy = '';
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      set src(_value: string) { /* 永不返回 */ }
    }
    vi.stubGlobal('Image', NeverImage);
    const root = host('<img src="https://slow.test/a.png" alt="慢图">');
    const controller = new AbortController();
    const pending = prepareArticleImages(root, { docPath: null, contentWidth: 720, signal: controller.signal });
    expect(root.querySelector('img')?.hasAttribute('src')).toBe(false);
    await Promise.resolve();
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('嵌入体积与像素限制', () => {
  it('累计嵌入超过上限时后续图片改为占位', async () => {
    const chunk = 'A'.repeat(7_000_000);
    const data = `data:image/png;base64,${chunk}`;
    const root = document.createElement('div');
    const first = document.createElement('img');
    first.setAttribute('src', data);
    const second = document.createElement('img');
    second.setAttribute('src', data);
    second.setAttribute('alt', '第二张');
    root.append(first, second);
    const result = await prepareArticleImages(root, { docPath: null, contentWidth: 720 });
    expect(root.querySelectorAll('img')).toHaveLength(1);
    expect(root.querySelector('img')?.getAttribute('src')).toBe(data);
    expect(placeholders(root)).toEqual(['第二张']);
    expect(result.warnings).toEqual(['有 1 张图片过大，已保留占位']);
    expect(result.embeddedBytes).toBe(data.length);
    expect(data.length).toBeLessThan(ARTICLE_IMAGE_LIMITS.maxEmbedBytes);
  });

  it('本地图片原始体积超过上限时直接占位，不读入正文', async () => {
    readImage.mockResolvedValue({ mime: 'image/png', base64: 'A'.repeat(Math.ceil(ARTICLE_IMAGE_LIMITS.maxEmbedBytes * 4 / 3) + 8) });
    const root = host('<img src="./big.png" alt="大图">');
    const result = await prepareArticleImages(root, { docPath: '/docs/a.md', contentWidth: 720 });
    expect(root.querySelector('img')).toBeNull();
    expect(placeholders(root)).toEqual(['大图']);
    expect(result.warnings).toEqual(['有 1 张图片过大，已保留占位']);
  });
});

describe('当次导出复用上传前的本地副本', () => {
  const verifiedPng = { matched: true, mime: 'image/png', base64: SMALL_PNG };
  function snapshotFor(map: Record<string, { matched: boolean; mime?: string; base64?: string; reason?: string } | null>) {
    return {
      urls: Object.keys(map),
      candidates: new Map(),
      has: (url: string) => Object.prototype.hasOwnProperty.call(map, url),
      resolve: vi.fn(async (url: string) => map[url] ?? null),
    };
  }

  it('校验通过的本地副本优先复用，不发起网络加载并计入复用张数', async () => {
    let constructed = 0;
    class ShouldNotLoad {
      crossOrigin = '';
      referrerPolicy = '';
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      constructor() { constructed += 1; }
      set src(_value: string) { /* 不应加载网络图 */ }
    }
    vi.stubGlobal('Image', ShouldNotLoad);
    const localAssets = snapshotFor({ 'https://cdn.test/a.png': verifiedPng });
    const root = host('<img src="https://cdn.test/a.png" alt="甲">');
    const result = await prepareArticleImages(root, { docPath: '/docs/a.md', contentWidth: 720, localAssets });
    expect(localAssets.resolve).toHaveBeenCalledTimes(1);
    expect(localAssets.resolve).toHaveBeenCalledWith('https://cdn.test/a.png');
    expect(constructed).toBe(0);
    expect(root.querySelector('img')?.getAttribute('src')).toBe(`data:image/png;base64,${SMALL_PNG}`);
    expect(result.reusedLocalCount).toBe(1);
    expect(result.failedCount).toBe(0);
    expect(result.warnings).toEqual([]);
  });

  it('校验失败或未命中时退回原外链加载逻辑', async () => {
    class LoadedImage {
      crossOrigin = '';
      referrerPolicy = '';
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      naturalWidth = 100;
      naturalHeight = 80;
      set src(_value: string) { queueMicrotask(() => this.onload?.()); }
    }
    vi.stubGlobal('Image', LoadedImage);
    stubCanvas('data:image/png;base64,QUJD');
    const localAssets = snapshotFor({ 'https://cdn.test/a.png': { matched: false, reason: 'sha1_mismatch' } });
    const root = host('<img src="https://cdn.test/a.png" alt="甲">');
    const result = await prepareArticleImages(root, { docPath: '/docs/a.md', contentWidth: 720, localAssets });
    expect(localAssets.resolve).toHaveBeenCalledTimes(1);
    expect(root.querySelector('img')?.getAttribute('src')).toBe('data:image/png;base64,QUJD');
    expect(result.reusedLocalCount).toBe(0);
    expect(result.failedCount).toBe(0);
    expect(result.warnings).toEqual([]);
  });

  it('同一地址出现多次时跳过本地副本复用，仍按外链去重加载', async () => {
    let constructed = 0;
    class LoadedImage {
      crossOrigin = '';
      referrerPolicy = '';
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      naturalWidth = 100;
      naturalHeight = 100;
      constructor() { constructed += 1; }
      set src(_value: string) { queueMicrotask(() => this.onload?.()); }
    }
    vi.stubGlobal('Image', LoadedImage);
    stubCanvas('data:image/png;base64,REVV');
    const localAssets = snapshotFor({ 'https://cdn.test/a.png': verifiedPng });
    const root = host('<img src="https://cdn.test/a.png" alt="一"><img src="https://cdn.test/a.png" alt="二">');
    const result = await prepareArticleImages(root, { docPath: '/docs/a.md', contentWidth: 720, localAssets });
    expect(localAssets.resolve).not.toHaveBeenCalled();
    expect(constructed).toBe(1);
    expect(result.reusedLocalCount).toBe(0);
    expect([...root.querySelectorAll('img')].map((img) => img.getAttribute('src'))).toEqual([
      'data:image/png;base64,REVV',
      'data:image/png;base64,REVV',
    ]);
  });

  it('校验通过的本地副本格式不受支持时退回外链，仍失败则保留占位并计入失败张数', async () => {
    vi.stubGlobal('Image', FailingImage);
    const localAssets = snapshotFor({ 'https://cdn.test/a.png': { matched: true, mime: 'image/tiff', base64: 'AAAA' } });
    const root = host('<img src="https://cdn.test/a.png" alt="坏副本">');
    const result = await prepareArticleImages(root, { docPath: '/docs/a.md', contentWidth: 720, localAssets });
    expect(localAssets.resolve).toHaveBeenCalledTimes(1);
    expect(placeholders(root)).toEqual(['坏副本']);
    expect(result.reusedLocalCount).toBe(0);
    expect(result.failedCount).toBe(1);
    expect(result.warnings).toEqual(['有 1 张网络图片未能加载，已保留占位']);
  });

  it('M4 每次长图渲染都临时创建并释放本地副本字节缓存：切换选项再次渲染会重新向后端校验指纹', async () => {
    class ShouldNotLoad {
      crossOrigin = '';
      referrerPolicy = '';
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      set src(_value: string) { /* 不应加载网络图 */ }
    }
    vi.stubGlobal('Image', ShouldNotLoad);
    const readVerified = vi.fn(async () => verifiedPng);
    const registry = new ImageUploadRegistry();
    const url = 'https://cdn.test/a.png';
    registry.add({
      windowScoped: true, tabId: 'tab-1', docPath: '/docs/a.md', loadGen: 3, nodeToken: 'n1',
      url, relPath: 'a.assets/a.png', sha1: 'a'.repeat(40), size: 100,
    });
    const localAssets = freezeLocalAssetSnapshot({
      registry, tabId: 'tab-1', docPath: '/docs/a.md', loadGen: 3, markdown: `![图](${url})`, readVerified,
    });
    for (let i = 0; i < 2; i++) {
      const root = host(`<img src="${url}" alt="甲">`);
      const result = await prepareArticleImages(root, { docPath: '/docs/a.md', contentWidth: 720, localAssets });
      expect(result.reusedLocalCount).toBe(1);
      expect(result.failedCount).toBe(0);
      expect(root.querySelector('img')?.getAttribute('src')).toBe(`data:image/png;base64,${SMALL_PNG}`);
    }
    // 两次渲染各自校验一次，不会跨渲染复用上一条 base64 字节
    expect(readVerified).toHaveBeenCalledTimes(2);
  });
});

describe('长图导出解析器生命周期（共享 withExportResolver）', () => {
  it('每次渲染只创建一次解析器并只释放一次，取消时也只释放一次', async () => {
    class LoadedImage {
      crossOrigin = '';
      referrerPolicy = '';
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      naturalWidth = 100;
      naturalHeight = 80;
      set src(_value: string) { queueMicrotask(() => this.onload?.()); }
    }
    vi.stubGlobal('Image', LoadedImage);
    stubCanvas('data:image/png;base64,QUJD');
    const dispose = vi.fn();
    const resolve = vi.fn(async () => null);
    const createResolver = vi.fn(() => ({ resolve, dispose }));
    const localAssets = {
      urls: ['https://cdn.test/a.png'],
      candidates: new Map(),
      has: (url: string) => url === 'https://cdn.test/a.png',
      resolve: async () => null,
      createResolver,
    };
    const root = host('<img src="https://cdn.test/a.png" alt="甲">');
    const result = await prepareArticleImages(root, { docPath: '/docs/a.md', contentWidth: 720, localAssets });
    expect(createResolver).toHaveBeenCalledTimes(1);
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(resolve).toHaveBeenCalledTimes(1);
    expect(result.warnings).toEqual([]);
    expect(root.querySelector('img')?.getAttribute('src')).toBe('data:image/png;base64,QUJD');

    createResolver.mockClear();
    dispose.mockClear();
    class NeverImage {
      crossOrigin = '';
      referrerPolicy = '';
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      set src(_value: string) { /* 永不返回 */ }
    }
    vi.stubGlobal('Image', NeverImage);
    const controller = new AbortController();
    const pending = prepareArticleImages(host('<img src="https://slow.test/a.png">'), {
      docPath: '/docs/a.md', contentWidth: 720, signal: controller.signal, localAssets,
    });
    await Promise.resolve();
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(createResolver).toHaveBeenCalledTimes(1);
    expect(dispose).toHaveBeenCalledTimes(1);
  });

  it('没有图片时提前返回，不创建解析器', async () => {
    const createResolver = vi.fn(() => ({ resolve: vi.fn(async () => null), dispose: vi.fn() }));
    const localAssets = {
      urls: [], candidates: new Map(), has: () => false, resolve: async () => null, createResolver,
    };
    const result = await prepareArticleImages(host('<p>纯文字</p>'), { docPath: '/docs/a.md', contentWidth: 720, localAssets });
    expect(result).toEqual({ warnings: [], embeddedBytes: 0, reusedLocalCount: 0, failedCount: 0 });
    expect(createResolver).not.toHaveBeenCalled();
  });
});
