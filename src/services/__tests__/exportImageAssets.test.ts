import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../bridge', () => ({
  bridge: { readImageBase64: vi.fn(async () => ({ mime: 'image/png', base64: 'AAAA' })) },
}));

import {
  abortError,
  base64ToBytes,
  classifyImageSource,
  clampTargetSize,
  decodeBase64Bytes,
  decodeValidatedBase64,
  decodeWebpBytesToPng,
  detachImageSources,
  isAbortError,
  isSafeSvgBytes,
  isWebpBytes,
  loadImageElement,
  loadRemoteImagePngBytes,
  rasterizeSvgBytes,
  rasterizeSvgToPngBytes,
  rasterizeToPngBytes,
  rasterizeToPngDataUrl,
  readLocalImageBase64,
  runPool,
  sniffImageFormat,
  sniffPixelCount,
  transcodeBitmapBytesToPng,
  validateBookBitmap,
  withinPixelLimit,
  withExportResolver,
  withSignal,
  EXPORT_IMAGE_LIMITS,
  type ExportImageFormat,
} from '../exportImageAssets';
import { validateUploadedImageUrl, type LocalAssetResolver, type LocalAssetSnapshot } from '../../ui/imageUpload';

function toBase64(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

describe('EPUB 图片原样写入前解码', () => {
  const gif = new Uint8Array(Buffer.from('R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAkwBADs=', 'base64'));

  it('逐帧检查 GIF 位置、码长、跨子块的 LZW 码、像素总数和结束码', async () => {
    const frame = gif.slice(19, -1);
    const two = (second: Uint8Array) => Uint8Array.of(...gif.slice(0, -1), ...second, 0x3b);
    const split = Uint8Array.of(...frame.slice(0, 11), 1, 0x4c, 1, 1, 0);
    expect(await validateBookBitmap(two(split), 'gif')).toBe(true);
    for (const [index, value] of [[1, 1], [3, 1], [5, 0], [7, 0], [10, 255], [12, 255], [13, 0]]) {
      const broken = frame.slice();
      broken[index] = value;
      expect(await validateBookBitmap(two(broken), 'gif')).toBe(false);
    }
    expect(await validateBookBitmap(two(split.slice(0, -2)), 'gif')).toBe(false);
    expect(await validateBookBitmap(two(Uint8Array.of(...frame.slice(0, 11), 1, 0x4c, 0)), 'gif')).toBe(false);
  });

  it('JPEG 顺序和渐进扫描均拒绝保留 EOI 的截断、过满码树及未定义表', async () => {
    // 64×64 灰度图，顺序扫描每块只需 DC 零差值和 EOB 两位。
    const header = 'ffd8ffdb004300' + '01'.repeat(64);
    const dc = 'ffc400140001' + '00'.repeat(16);
    const ac = 'ffc400141001' + '00'.repeat(16);
    const sequential = header + 'ffc0000b080040004001011100' + dc + ac + 'ffda0008010100003f00';
    const progressive = header + 'ffc2000b080040004001011100' + dc + 'ffda0008010100000000';
    const valid = (hex: string) => validateBookBitmap(Buffer.from(hex + 'ffd9', 'hex'), 'jpeg');
    const image = sequential + '00'.repeat(16);
    expect(await valid(image)).toBe(true);
    expect(await valid(image.replace('ffc0', 'ffc1'))).toBe(true);
    expect(await valid(progressive + '00'.repeat(8) + ac + 'ffda0008010100013f00' + '00'.repeat(8))).toBe(true);
    const restart = sequential.replace('ffda', 'ffdd00040020ffda') + '00'.repeat(8) + 'ffd0' + '00'.repeat(8);
    expect(await valid(restart)).toBe(true);
    for (const broken of [sequential + '00', progressive + '00', image.replace(dc, ''), image.replace(ac, ''),
      image.replace(dc, dc.replace('140001', '140003')), image.replace('010100003f', '010200003f'),
      image.replace('ffdb', 'ffe1'), restart.replace('ffd0', 'ffd1'), image + '00']) {
      expect(await valid(broken)).toBe(false);
    }
  });
  it('AC 细化校验 ZRL、非法符号、跨块游程及 EOB 后的校正位', async () => {
    const header = 'ffd8ffdb004300' + '01'.repeat(64) + 'ffc2000b080008000801011100'
      + 'ffc400140001' + '00'.repeat(16) + 'ffda00080101000000007f';
    const ac = (symbol: string) => 'ffc400141001' + '00'.repeat(15) + symbol;
    const check = (end: string, initial: string, refine: string, bits: string) => {
      const hex = header + initial + ac(refine) + 'ffda000801010001' + end + '10' + bits + 'ffd9';
      return validateBookBitmap(Buffer.from(hex, 'hex'), 'jpeg');
    };
    const empty = (end: string) => ac('00') + 'ffda000801010001' + end + '017f';
    expect(await check('10', empty('10'), 'f0', '7f')).toBe(true);
    expect(await check('0f', empty('0f'), 'f0', '7f')).toBe(false);
    expect(await check('01', empty('01'), '11', '7f')).toBe(false);
    expect(await check('01', empty('01'), '02', '7f')).toBe(false);
    expect(await check('01', empty('01'), '10', '3f')).toBe(false);
    // 首扫写入 8 个非零系数，细化时 EOB 后还要读满 8 位。
    const initial = ac('01') + 'ffda00080101000108015555';
    expect(await check('08', initial, '00', '007f')).toBe(true);
    expect(await check('08', initial, '00', '00')).toBe(false);
  });

  // Pillow 编码的 32×24 彩色图（10 次扫描）和每两块重启的 24×16 灰度图。
  it.each([
    ['彩色', '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wgARCAAYACADASIAAhEBAxEB/8QAFwABAQEBAAAAAAAAAAAAAAAABAADBv/EABcBAQEBAQAAAAAAAAAAAAAAAAQFAwb/2gAMAwEAAhADEAAAAeRSxKMhIak1nNFG5BCaPZ//xAAWEAADAAAAAAAAAAAAAAAAAAAAAQP/2gAIAQEAAQUCUxTFMUxTFMUxTFMUxTFM/8QAFxEBAQEBAAAAAAAAAAAAAAAAAwABAv/aAAgBAwEBPwEHgeDvYO9v/8QAFxEBAQEBAAAAAAAAAAAAAAAAAgABA//aAAgBAgEBPwFdpdpLZLb/xAAUEAEAAAAAAAAAAAAAAAAAAAAw/9oACAEBAAY/Ak//xAAUEAEAAAAAAAAAAAAAAAAAAAAw/9oACAEBAAE/IUqqqq//2gAMAwEAAgADAAAAEKewIP/EABYRAQEBAAAAAAAAAAAAAAAAAAAhMf/aAAgBAwEBPxDGsahQv//EABQRAQAAAAAAAAAAAAAAAAAAACD/2gAIAQIBAT8QFbf/xAAXEAEAAwAAAAAAAAAAAAAAAAAAITFh/9oACAEBAAE/EMFEKIUQwYKIUQwYMFEP/9k='],
    ['含 DRI', '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wgALCAAQABgBAREA/8QAFgAAAwAAAAAAAAAAAAAAAAAAAAEC/90ABAAC/9oACAEBAAAAAUf/0Ir/0Wf/xAAcEAABAwUAAAAAAAAAAAAAAAAEAgUjAQMRIiT/2gAIAQEAAQUCxQVxVzuX/9BcDmZtY//RLkDJkA//xAAkEAABAwMDBAMAAAAAAAAAAAACAAEDESHwIiOBBBIxQXGhsf/aAAgBAQAGPwIhFqAWoUV7Sbjcr//QelKSa85UPUN5B+0res/V/9GKZq7RX+HxkE1qxF9PjL//xAAdEAEAAQQDAQAAAAAAAAAAAAABEQAhMYFBUZGh/9oACAEBAAE/IS1Jjth6jBMmqFtPnLkmfs6iv//QY2AggrnM6NWF4BzYV6Ep/9FMiMFxBYn09UwiyMq9CG/iv//aAAgBAQAAABA//9A//9E//8QAGhABAQEBAQEBAAAAAAAAAAAAAREhMUFRAP/aAAgBAQABPxDI0UYO4IgSIQHevlGUrAHCZk36W/v/0GNT8gtHXFTCkTnA75TWXUHkAHL5Xf/RY3CBQ0h1ZSfWejGVopsEGK13xR8f/9k='],
  ])('渐进 JPEG（%s）完整时通过，末次 AC 细化仅剩一字节时拒绝', async (_, base64) => {
    const image = Buffer.from(base64, 'base64');
    expect(await validateBookBitmap(image, 'jpeg')).toBe(true);
    const scan = image.lastIndexOf(Buffer.from('ffda0008010100013f10', 'hex'));
    expect(scan).toBeGreaterThan(0);
    const start = Math.max(scan + 10, image.lastIndexOf(Buffer.from('ffd1', 'hex')) + 2);
    const cut = Buffer.concat([image.subarray(0, start), Buffer.from('00ffd9', 'hex')]);
    expect(await validateBookBitmap(cut, 'jpeg')).toBe(false);
  });

  it.each([[1, 1, true], [4001, 4000, false], [NaN, 1, false], [1, Infinity, false]])('复查自然尺寸 %s × %s 并释放位图', async (width, height, ok) => {
    const close = vi.fn();
    vi.stubGlobal('createImageBitmap', async () => ({ width, height, close }));
    expect(await validateBookBitmap(gif, 'gif')).toBe(ok);
    expect(close).toHaveBeenCalledOnce();
  });
  it.each([true, false])('解码取消或超时后仍释放迟到的位图，手动取消为 %s', async manual => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const close = vi.fn();
    vi.stubGlobal('createImageBitmap', () => new Promise(resolve => setTimeout(() => resolve({ width: 1, height: 1, close }), 6000)));
    const rejected = expect(validateBookBitmap(gif, 'gif', controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
    if (manual) controller.abort();
    else await vi.advanceTimersByTimeAsync(5000);
    await rejected;
    expect(close).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(6000);
    expect(close).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });
});

function pngHeader(width: number, height: number): Uint8Array {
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

function gifBytes(width: number, height: number, version = '9a'): Uint8Array {
  const bytes = new Uint8Array(16);
  bytes.set([0x47, 0x49, 0x46, 0x38, version.charCodeAt(0), version.charCodeAt(1)]);
  bytes[6] = width & 0xff;
  bytes[7] = width >> 8;
  bytes[8] = height & 0xff;
  bytes[9] = height >> 8;
  return bytes;
}

function bmpBytes(width: number, height: number): Uint8Array {
  const bytes = new Uint8Array(32);
  bytes[0] = 0x42;
  bytes[1] = 0x4d;
  const view = new DataView(bytes.buffer);
  view.setInt32(18, width, true);
  view.setInt32(22, height, true);
  return bytes;
}

function jpegBytes(width: number, height: number): Uint8Array {
  const bytes = new Uint8Array(15);
  bytes.set([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x0b, 0x08, height >> 8, height & 0xff, width >> 8, width & 0xff]);
  return bytes;
}

function webpBytes(kind: 'VP8X' | 'VP8 ' | 'VP8L', width: number, height: number): Uint8Array {
  const bytes = new Uint8Array(40);
  bytes.set([0x52, 0x49, 0x46, 0x46]);
  bytes.set([0x57, 0x45, 0x42, 0x50], 8);
  bytes.set([...kind].map((c) => c.charCodeAt(0)), 12);
  const view = new DataView(bytes.buffer);
  if (kind === 'VP8X') {
    bytes[24] = (width - 1) & 0xff;
    bytes[25] = ((width - 1) >> 8) & 0xff;
    bytes[26] = ((width - 1) >> 16) & 0xff;
    bytes[27] = (height - 1) & 0xff;
    bytes[28] = ((height - 1) >> 8) & 0xff;
    bytes[29] = ((height - 1) >> 16) & 0xff;
  } else if (kind === 'VP8 ') {
    view.setUint16(26, width, true);
    view.setUint16(28, height, true);
  } else {
    const bits = ((height - 1) << 14) | (width - 1);
    view.setUint32(21, bits, true);
  }
  return bytes;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('Base64 解码与字节魔数识别', () => {
  it('严格解码拒绝非法字符与长度异常，Word 解码对非法输入抛错', () => {
    expect(Array.from(decodeValidatedBase64('QUJD') || [])).toEqual([65, 66, 67]);
    expect(Array.from(decodeValidatedBase64(' Q U J D \n') || [])).toEqual([65, 66, 67]);
    expect(decodeValidatedBase64('not-base64!!')).toBeNull();
    expect(decodeValidatedBase64('A')).toBeNull();
    expect(decodeValidatedBase64('')).toBeNull();
    expect(() => decodeBase64Bytes('!!!')).toThrow();
    expect(Array.from(base64ToBytes('QUJD'))).toEqual([65, 66, 67]);
  });

  it('按字节魔数识别 PNG/JPEG/GIF/WebP/BMP，拒绝伪造与未知字节', () => {
    const cases: Array<[Uint8Array, ExportImageFormat | null]> = [
      [pngHeader(1, 1), 'png'],
      [pngHeader(1, 1).slice(0, 12), null],
      [jpegBytes(1, 1), 'jpeg'],
      [new Uint8Array([0xff, 0xd8, 0x00, 0x00]), null],
      [gifBytes(1, 1, '9a'), 'gif'],
      [gifBytes(1, 1, '7a'), 'gif'],
      [gifBytes(1, 1, '0a'), null],
      [webpBytes('VP8X', 2, 2), 'webp'],
      [bmpBytes(2, 2), 'bmp'],
      [new Uint8Array([0, 1, 2, 3, 4, 5, 6, 7]), null],
      [new Uint8Array(0), null],
    ];
    for (const [bytes, expected] of cases) expect(sniffImageFormat(bytes)).toBe(expected);
    expect(isWebpBytes(webpBytes('VP8 ', 2, 2))).toBe(true);
    expect(isWebpBytes(pngHeader(1, 1))).toBe(false);
  });

  it('从头部读取像素数并检查 16,000,000 上限', () => {
    expect(sniffPixelCount(pngHeader(4000, 4000))).toBe(16_000_000);
    expect(sniffPixelCount(gifBytes(30, 20))).toBe(600);
    expect(sniffPixelCount(bmpBytes(30, 20))).toBe(600);
    expect(sniffPixelCount(jpegBytes(300, 200))).toBe(60_000);
    expect(sniffPixelCount(webpBytes('VP8X', 300, 200))).toBe(60_000);
    expect(sniffPixelCount(webpBytes('VP8 ', 300, 200))).toBe(60_000);
    expect(sniffPixelCount(webpBytes('VP8L', 300, 200))).toBe(60_000);
    expect(sniffPixelCount(new Uint8Array([1, 2, 3]))).toBeNull();
    expect(sniffPixelCount(jpegBytes(1, 1).slice(0, 4))).toBeNull();
    expect(withinPixelLimit(null)).toBe(true);
    expect(withinPixelLimit(16_000_000)).toBe(true);
    expect(withinPixelLimit(16_000_001)).toBe(false);
    expect(withinPixelLimit(0)).toBe(false);
    expect(withinPixelLimit(-1)).toBe(false);
    expect(withinPixelLimit(Number.POSITIVE_INFINITY)).toBe(false);
    expect(withinPixelLimit(Number.NaN)).toBe(false);
  });

  it('输出尺寸按正文宽度 2 倍缩放，不放大小图，单边不超过 4096 且总像素受限', () => {
    expect(clampTargetSize(2400, 1200, 720, false)).toEqual({ width: 1440, height: 720 });
    expect(clampTargetSize(300, 150, 720, false)).toEqual({ width: 300, height: 150 });
    expect(clampTargetSize(3000, 1500, 1080, false)).toEqual({ width: 2160, height: 1080 });
    expect(clampTargetSize(5000, 5000, 720, false)).toBeNull();
    expect(clampTargetSize(800, 8000, 720, false)).toEqual({ width: 409, height: 4096 });
    expect(clampTargetSize(50, 300_000, 1080, true)).toEqual({ width: 1, height: 4096 });
    expect(clampTargetSize(0, 10, 720, false)).toBeNull();
    expect(clampTargetSize(Number.NaN, 10, 720, false)).toBeNull();
  });

  it('图片来源分类：data、相对/绝对本地路径、file、asset 别名与外链，拒绝 UNC、控制符、设备路径与非本机 asset 主机', () => {
    expect(classifyImageSource('/docs/a.md', 'data:image/png;base64,AAAA')).toEqual({ kind: 'data', src: 'data:image/png;base64,AAAA' });
    expect(classifyImageSource('/docs/a.md', './img/a.png')).toMatchObject({ kind: 'local', path: '/docs/img/a.png' });
    expect(classifyImageSource('C:\\docs\\a.md', 'a.png')).toMatchObject({ kind: 'local', path: 'C:\\docs\\a.png' });
    expect(classifyImageSource('/docs/a.md', 'file:///tmp/a.png')).toMatchObject({ kind: 'local', path: '/tmp/a.png' });
    expect(classifyImageSource('/docs/a.md', 'asset://localhost/docs/a.png')).toMatchObject({ kind: 'local', path: '/docs/a.png' });
    expect(classifyImageSource('/docs/a.md', 'asset://localhost/%2Fdocs%2Fa.png').kind).toBe('invalid');
    expect(classifyImageSource('/docs/a.md', 'http://asset.localhost/C%3A%5Cdocs%5Ca.png')).toMatchObject({ kind: 'local' });
    expect(classifyImageSource('/docs/a.md', 'https://cdn.test/a.png?sig=1')).toMatchObject({ kind: 'remote', url: 'https://cdn.test/a.png?sig=1' });
    expect(classifyImageSource('/docs/a.md', 'asset://evil.test/a.png').kind).toBe('invalid');
    expect(classifyImageSource('/docs/a.md', 'https://asset.localhost.evil.test/a.png').kind).toBe('remote');
    expect(classifyImageSource('/docs/a.md', '//evil.test/a.png').kind).toBe('invalid');
    expect(classifyImageSource('/docs/a.md', 'file://host/share/a.png').kind).toBe('invalid');
    expect(classifyImageSource('/docs/a.md', 'file:///a\u0001.png').kind).toBe('invalid');
    expect(classifyImageSource('/docs/a.md', '\\\\?\\C:\\a.png').kind).toBe('invalid');
    expect(classifyImageSource('/docs/a.md', './a.png\u0000')).toEqual({ kind: 'invalid', src: './a.png\u0000' });
    expect(classifyImageSource('/docs/a.md', './a%00.png').kind).toBe('invalid');
    expect(classifyImageSource('/docs/a.md', './a%0A.png').kind).toBe('invalid');
    expect(classifyImageSource('/docs/a.md', 'asset://localhost/C%3A%5Cdocs%5Ca%00.png').kind).toBe('invalid');
    expect(classifyImageSource(null, './rel.png').kind).toBe('invalid');
    expect(classifyImageSource('/docs/a.md', 'javascript:alert(1)').kind).toBe('invalid');
  });
});

describe('SVG 安全校验与位图转码', () => {
  const encode = (text: string) => new TextEncoder().encode(text);

  it('拒绝 DTD、实体、脚本、事件、foreignObject 与外部引用，允许内部引用', () => {
    const safe = '<svg xmlns="http://www.w3.org/2000/svg" width="100" height="50"><defs><linearGradient id="g"><stop offset="0"/></linearGradient></defs><rect width="100" height="50" fill="url(#g)"/><use href="#g"/></svg>';
    expect(isSafeSvgBytes(encode(safe))).toBe(true);
    const bad = [
      '<!DOCTYPE svg><svg xmlns="http://www.w3.org/2000/svg"/>',
      '<!ENTITY xxe SYSTEM "file:///etc/passwd"><svg xmlns="http://www.w3.org/2000/svg"/>',
      '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
      '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>',
      '<svg xmlns="http://www.w3.org/2000/svg"><foreignObject/></svg>',
      '<svg xmlns="http://www.w3.org/2000/svg"><image href="https://evil.test/x.png"/></svg>',
      '<svg xmlns="http://www.w3.org/2000/svg"><rect style="fill:url(https://evil.test/x)"/></svg>',
      '<svg xmlns="http://www.w3.org/2000/svg"><style>@import url(https://evil.test/a.css);</style></svg>',
      '<svg xmlns="http://www.w3.org/2000/svg"><a href="javascript:alert(1)"/></svg>',
      '<svg xmlns="http://www.w3.org/2000/svg"><unclosed></svg>',
      'not xml at all',
      '<html/>',
    ];
    for (const text of bad) expect(isSafeSvgBytes(encode(text))).toBe(false);
    expect(isSafeSvgBytes(new Uint8Array([0xff, 0xfe, 0xfd]))).toBe(false);
    expect(isSafeSvgBytes(new Uint8Array(0))).toBe(false);
  });

  it('安全 SVG 经隔离 Blob URL 转成 PNG 字节，非法 SVG 不创建对象 URL', async () => {
    const svg = encode('<svg xmlns="http://www.w3.org/2000/svg" width="400" height="200"><rect width="400" height="200"/></svg>');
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
    const createObjectURL = vi.fn(() => 'blob:svg');
    const revokeObjectURL = vi.fn();
    vi.stubGlobal('URL', class extends URL {
      static createObjectURL = createObjectURL;
      static revokeObjectURL = revokeObjectURL;
    });
    const drawImage = vi.fn();
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ drawImage } as unknown as CanvasRenderingContext2D);
    const sizes: Array<{ width: number; height: number }> = [];
    vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation(function (this: HTMLCanvasElement, cb: BlobCallback) {
      sizes.push({ width: this.width, height: this.height });
      cb(new Blob([pngHeader(400, 200) as unknown as BlobPart], { type: 'image/png' }));
    });
    const result = await rasterizeSvgToPngBytes(svg, { contentWidth: 1080, timeoutMs: 5000 });
    expect(result.ok).toBe(true);
    expect(Array.from(result.bytes || [])).toEqual(Array.from(pngHeader(400, 200)));
    expect(createObjectURL).toHaveBeenCalledWith(expect.objectContaining({ type: 'image/svg+xml' }));
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:svg');
    expect(sizes).toEqual([{ width: 800, height: 400 }]);
    createObjectURL.mockClear();
    const rejected = await rasterizeSvgToPngBytes(encode('<svg xmlns="http://www.w3.org/2000/svg"><script/></svg>'), { contentWidth: 1080, timeoutMs: 5000 });
    expect(rejected.ok).toBe(false);
    expect(createObjectURL).not.toHaveBeenCalled();
  });

  it('长图 SVG 路径沿用隔离加载与 data URI 输出', async () => {
    const svg = encode('<svg xmlns="http://www.w3.org/2000/svg" width="400" height="200"><rect width="400" height="200"/></svg>');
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
    vi.stubGlobal('URL', class extends URL {
      static createObjectURL = vi.fn(() => 'blob:svg-data');
      static revokeObjectURL = vi.fn();
    });
    const drawn: Array<{ width: number; height: number }> = [];
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ drawImage: vi.fn() } as unknown as CanvasRenderingContext2D);
    vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockImplementation(function (this: HTMLCanvasElement) {
      drawn.push({ width: this.width, height: this.height });
      return 'data:image/png;base64,U1ZHLg==';
    });
    const result = await rasterizeSvgBytes(svg, 335, 5000, undefined, { validate: false, allowLargeSource: true });
    expect(result).toEqual({ ok: true, dataUrl: 'data:image/png;base64,U1ZHLg==' });
    expect(drawn).toEqual([{ width: 670, height: 335 }]);
  });

  it('WebP/BMP 转码按 2 倍正文宽绘制为 PNG 字节，按原始解码尺寸给 Word 转码，非法时清理资源', async () => {
    const webp = webpBytes('VP8X', 800, 400);
    const created: string[] = [];
    class LoadedImage {
      crossOrigin = '';
      referrerPolicy = '';
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      naturalWidth = 4000;
      naturalHeight = 2000;
      set src(value: string) { created.push(value); queueMicrotask(() => this.onload?.()); }
    }
    vi.stubGlobal('Image', LoadedImage);
    const revokeObjectURL = vi.fn();
    vi.stubGlobal('URL', class extends URL {
      static createObjectURL = vi.fn((blob: Blob) => `blob:${blob.type}`);
      static revokeObjectURL = revokeObjectURL;
    });
    const drawImage = vi.fn();
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ drawImage } as unknown as CanvasRenderingContext2D);
    const sizes: Array<{ width: number; height: number }> = [];
    vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation(function (this: HTMLCanvasElement, cb: BlobCallback) {
      sizes.push({ width: this.width, height: this.height });
      cb(new Blob([pngHeader(this.width, this.height) as unknown as BlobPart], { type: 'image/png' }));
    });
    const webpResult = await transcodeBitmapBytesToPng(webp, 'image/webp', { contentWidth: 1080, timeoutMs: 5000 });
    expect(webpResult.ok).toBe(true);
    expect(sizes).toEqual([{ width: 2160, height: 1080 }]);
    expect(created).toEqual(['blob:image/webp']);
    const bmpResult = await transcodeBitmapBytesToPng(bmpBytes(4000, 2000), 'image/bmp', { contentWidth: 335, timeoutMs: 5000 });
    expect(bmpResult.ok).toBe(true);
    expect(sizes[1]).toEqual({ width: 670, height: 335 });
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:image/webp');
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:image/bmp');

    // Word 沿用只实现 decode() 的图片桩
    class DecodeOnlyImage {
      naturalWidth = 2;
      naturalHeight = 1;
      decode() { return Promise.resolve(); }
    }
    vi.stubGlobal('Image', DecodeOnlyImage);
    const wordPng = await decodeWebpBytesToPng(webp);
    expect(Array.from(wordPng)).toEqual(Array.from(pngHeader(2, 1)));
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:image/webp');
  });

  it('PNG 编码结果头部异常时拒绝', async () => {
    class LoadedImage {
      crossOrigin = '';
      referrerPolicy = '';
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      naturalWidth = 10;
      naturalHeight = 10;
      set src(_value: string) { queueMicrotask(() => this.onload?.()); }
    }
    vi.stubGlobal('Image', LoadedImage);
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ drawImage: vi.fn() } as unknown as CanvasRenderingContext2D);
    vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation((cb: BlobCallback) => {
      cb(new Blob([new Uint8Array([1, 2, 3]) as unknown as BlobPart], { type: 'image/png' }));
    });
    await expect(rasterizeToPngBytes({} as CanvasImageSource, 10, 10, 100, false)).rejects.toThrow('图片编码失败');
    await expect(rasterizeToPngBytes({} as CanvasImageSource, 5000, 5000, 100, false)).rejects.toThrow('图片像素超出上限');
    await expect(loadRemoteImagePngBytes('https://cdn.test/a.png', { contentWidth: 1080, timeoutMs: 5000, signal: AbortSignal.abort() }))
      .rejects.toMatchObject({ name: 'AbortError' });
    vi.restoreAllMocks();
  });

  it('rasterizeToPngDataUrl 校验编码结果并重置画布尺寸', () => {
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ drawImage: vi.fn() } as unknown as CanvasRenderingContext2D);
    let lastWidth = -1;
    vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockImplementation(function (this: HTMLCanvasElement) {
      lastWidth = this.width;
      return 'data:image/png;base64,QUJD';
    });
    expect(rasterizeToPngDataUrl({} as CanvasImageSource, 2400, 1200, 720, false)).toBe('data:image/png;base64,QUJD');
    expect(lastWidth).toBe(1440);
    vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockReturnValue('data:image/jpeg;base64,QUJD');
    expect(() => rasterizeToPngDataUrl({} as CanvasImageSource, 100, 100, 720, false)).toThrow('图片编码失败');
  });
});

describe('loadImageElement 与取消清理', () => {
  it('成功加载时设置匿名跨域与无来源请求头，返回自然尺寸', async () => {
    const instances: Array<{ crossOrigin: string; referrerPolicy: string }> = [];
    class LoadedImage {
      crossOrigin = '';
      referrerPolicy = '';
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      naturalWidth = 320;
      naturalHeight = 180;
      constructor() { instances.push(this); }
      set src(_value: string) { queueMicrotask(() => this.onload?.()); }
    }
    vi.stubGlobal('Image', LoadedImage);
    const loaded = await loadImageElement('https://cdn.test/a.png', { crossOrigin: true, timeoutMs: 1000 });
    expect(loaded.width).toBe(320);
    expect(loaded.height).toBe(180);
    expect(instances[0].crossOrigin).toBe('anonymous');
    expect(instances[0].referrerPolicy).toBe('no-referrer');
  });

  it('失败、超时与取消时清理监听器、计时器与 src 属性', async () => {
    vi.useFakeTimers();
    const removed: string[] = [];
    class NeverImage {
      crossOrigin = '';
      referrerPolicy = '';
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      srcValue = '';
      get src() { return this.srcValue; }
      set src(value: string) { this.srcValue = value; }
      removeAttribute(name: string) {
        removed.push(name);
        if (name === 'src') this.srcValue = '';
      }
    }
    vi.stubGlobal('Image', NeverImage);
    const timeoutPromise = loadImageElement('https://cdn.test/slow.png', { crossOrigin: true, timeoutMs: 5000 });
    const timeoutAssertion = expect(timeoutPromise).rejects.toThrow('图片加载超时');
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(5000);
    await timeoutAssertion;
    expect(vi.getTimerCount()).toBe(0);
    expect(removed).toContain('src');

    const controller = new AbortController();
    const abortPromise = loadImageElement('https://cdn.test/slow.png', { crossOrigin: true, timeoutMs: 5000, signal: controller.signal });
    const abortAssertion = expect(abortPromise).rejects.toMatchObject({ name: 'AbortError' });
    expect(vi.getTimerCount()).toBe(1);
    controller.abort();
    await abortAssertion;
    expect(vi.getTimerCount()).toBe(0);
    await expect(loadImageElement('https://cdn.test/x.png', { crossOrigin: false, timeoutMs: 1000, signal: controller.signal }))
      .rejects.toMatchObject({ name: 'AbortError' });

    class FailingImage {
      crossOrigin = '';
      referrerPolicy = '';
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      removed: string[] = [];
      set src(_value: string) { queueMicrotask(() => this.onerror?.()); }
      removeAttribute(name: string) { this.removed.push(name); }
    }
    const instances: FailingImage[] = [];
    vi.stubGlobal('Image', class extends FailingImage {
      constructor() { super(); instances.push(this); }
    });
    await expect(loadImageElement('https://cdn.test/fail.png', { crossOrigin: true, timeoutMs: 1000 })).rejects.toThrow('图片加载失败');
    expect(instances[0].removed).toContain('src');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('withSignal 在取消时拒绝，isAbortError 与 abortError 名称稳定', async () => {
    const controller = new AbortController();
    const pending = withSignal(new Promise(() => {}), controller.signal);
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(isAbortError(abortError())).toBe(true);
    expect(isAbortError(new Error('x'))).toBe(false);
  });
});

describe('共享工具与解析器生命周期', () => {
  it('detachImageSources 拆开 picture、移除 source 并把原 src 暂存到 data-blue-src', () => {
    const tpl = document.createElement('template');
    tpl.innerHTML = '<picture><source srcset="a.webp"><img src="a.png" alt="甲" srcset="b.png" loading="lazy" decoding="async" referrerpolicy="no-referrer"></picture><img src="c.png">';
    detachImageSources(tpl.content);
    expect(tpl.content.querySelector('source')).toBeNull();
    expect(tpl.content.querySelector('picture')).toBeNull();
    const imgs = [...tpl.content.querySelectorAll('img')];
    expect(imgs).toHaveLength(2);
    expect(imgs[0].getAttribute('data-blue-src')).toBe('a.png');
    expect(imgs[1].getAttribute('data-blue-src')).toBe('c.png');
    for (const img of imgs) {
      for (const attr of ['src', 'srcset', 'loading', 'decoding', 'referrerpolicy']) {
        expect(img.hasAttribute(attr)).toBe(false);
      }
    }
  });

  it('runPool 限制并发并保持结果顺序', async () => {
    let active = 0;
    let maxActive = 0;
    const results = await runPool([1, 2, 3, 4, 5, 6, 7], 3, async (item) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await Promise.resolve();
      active -= 1;
      return item * 10;
    });
    expect(maxActive).toBe(3);
    expect(results).toEqual([10, 20, 30, 40, 50, 60, 70]);
    expect(await runPool([], 3, async () => 1)).toEqual([]);
  });

  it('withExportResolver 成功、抛错与异步拒绝都只创建一次并释放一次', async () => {
    const dispose = vi.fn();
    const resolve = vi.fn();
    const createResolver = vi.fn(() => ({ resolve, dispose }) as LocalAssetResolver);
    const snapshot: LocalAssetSnapshot = {
      urls: ['https://cdn.test/a.png'],
      candidates: new Map(),
      has: () => true,
      resolve: async () => null,
      createResolver,
    };
    const seen: Array<LocalAssetResolver | null> = [];
    await withExportResolver(snapshot, async (resolver) => {
      seen.push(resolver);
      return 42;
    });
    expect(createResolver).toHaveBeenCalledTimes(1);
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(seen[0]).not.toBeNull();

    createResolver.mockClear();
    dispose.mockClear();
    await expect(withExportResolver(snapshot, async () => { throw new Error('boom'); })).rejects.toThrow('boom');
    expect(createResolver).toHaveBeenCalledTimes(1);
    expect(dispose).toHaveBeenCalledTimes(1);

    createResolver.mockClear();
    dispose.mockClear();
    await expect(withExportResolver(snapshot, () => { throw new Error('sync'); })).rejects.toThrow('sync');
    expect(createResolver).toHaveBeenCalledTimes(1);
    expect(dispose).toHaveBeenCalledTimes(1);

    // 兼容只有 resolve 的旧测试桩
    const legacyResolve = vi.fn(async () => null);
    const legacy: LocalAssetSnapshot = {
      urls: [], candidates: new Map(), has: () => false,
      resolve: legacyResolve,
    };
    let legacyResolver: LocalAssetResolver | null = null;
    await withExportResolver(legacy, async (resolver) => {
      legacyResolver = resolver;
      await resolver!.resolve('https://cdn.test/x.png');
    });
    expect(legacyResolve).toHaveBeenCalledWith('https://cdn.test/x.png');
    expect(() => legacyResolver!.dispose()).not.toThrow();

    let nullSeen: LocalAssetResolver | null | undefined;
    await withExportResolver(null, (resolver) => { nullSeen = resolver; });
    expect(nullSeen).toBeNull();
    await withExportResolver(undefined, (resolver) => { nullSeen = resolver; });
    expect(nullSeen).toBeNull();
  });

  it('本地读取委托 bridge 并校验外链预检规则', async () => {
    const res = await readLocalImageBase64('/docs/a.png');
    expect(res).toEqual({ mime: 'image/png', base64: 'AAAA' });
    expect(validateUploadedImageUrl('https://cdn.test/a.png?sig=1')).toBe('https://cdn.test/a.png?sig=1');
    for (const bad of [
      'http://localhost/a.png', 'http://127.0.0.1/a.png', 'http://192.168.1.2/a.png',
      'https://user:pass@cdn.test/a.png', 'ftp://cdn.test/a.png', '//cdn.test/a.png',
      'https://cdn.test/a.png?x=1 2', 'http://tauri.localhost/a.png', 'https://cdn.test/a.png\\',
    ]) expect(validateUploadedImageUrl(bad)).toBeNull();
    expect(EXPORT_IMAGE_LIMITS.maxImagePixels).toBe(16_000_000);
    expect(EXPORT_IMAGE_LIMITS.networkConcurrency).toBe(3);
    expect(EXPORT_IMAGE_LIMITS.perImageTimeoutMs).toBe(5000);
    expect(EXPORT_IMAGE_LIMITS.assetsTimeoutMs).toBe(15000);
  });
});
