// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { bridge } from '../bridge';
import { diagramFileName, exportDiagramPng, exportDiagramSvg, saveDiagramFile } from '../diagramExport';
import type { DiagramFrame } from '../mermaid';
import * as pngService from '../mermaidPng';
import { diagramPng, safeDiagramColor } from '../mermaidPng';

const NS = 'http://www.w3.org/2000/svg';
const decoder = new TextDecoder();

function frame(
  svg = `<svg xmlns="${NS}" viewBox="-20 -10 200 100" width="200" height="100"><text>中文</text></svg>`,
  width = 200, height = 100,
): DiagramFrame {
  return { svg, width, height, diagramType: 'flowchart' };
}

function desktop() {
  (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
}

afterEach(() => {
  delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('exportDiagramSvg', () => {
  it('带 XML 声明与 xmlns，保留中文内容且只声明一次', () => {
    const bytes = exportDiagramSvg(frame());
    expect(bytes.constructor.name).toBe('Uint8Array');
    expect(bytes.byteLength).toBeGreaterThan(0);
    const text = decoder.decode(bytes);
    expect(text.startsWith('<?xml version="1.0" encoding="UTF-8"?>\n<svg')).toBe(true);
    expect(text.match(/<\?xml/g)).toHaveLength(1);
    expect(text).toContain('xmlns="http://www.w3.org/2000/svg"');
    expect(text).toContain('中文');
    expect(text).not.toContain('<rect');
  });

  it('缺少 xmlns 的 svg 片段自动补齐命名空间', () => {
    const text = decoder.decode(exportDiagramSvg(frame('<svg viewBox="0 0 10 10"><text>x</text></svg>', 10, 10)));
    expect(text).toContain('xmlns="http://www.w3.org/2000/svg"');
    const doc = new DOMParser().parseFromString(text, 'image/svg+xml');
    expect(doc.querySelector('parsererror')).toBeNull();
    expect(doc.documentElement.namespaceURI).toBe(NS);
  });

  it('拒绝无法解析、根元素不是 svg 或命名空间异常的内容', () => {
    expect(() => exportDiagramSvg(frame('<svg><g></svg>'))).toThrow('无法导出');
    expect(() => exportDiagramSvg(frame('<div>x</div>'))).toThrow('无法导出');
    expect(() => exportDiagramSvg(frame(''))).toThrow('无法导出');
    expect(() => exportDiagramSvg(frame('<svg xmlns="http://example.com/ns"><g/></svg>'))).toThrow('无法导出');
  });

  it('深色主题底色按 viewBox 起点与宽高铺满整张画布，并位于最底层', () => {
    const text = decoder.decode(exportDiagramSvg(frame(), '#1e2228'));
    const doc = new DOMParser().parseFromString(text, 'image/svg+xml');
    expect(doc.querySelector('parsererror')).toBeNull();
    const root = doc.documentElement;
    const first = root.firstElementChild!;
    expect(first.localName).toBe('rect');
    expect(first.getAttribute('x')).toBe('-20');
    expect(first.getAttribute('y')).toBe('-10');
    expect(first.getAttribute('width')).toBe('200');
    expect(first.getAttribute('height')).toBe('100');
    expect(first.getAttribute('fill')).toBe('#1e2228');
    expect(first.nextElementSibling!.localName).toBe('text');
  });

  it('没有 viewBox 时按百分比铺满，接受 rgb()/rgba() 底色', () => {
    const plain = '<svg xmlns="http://www.w3.org/2000/svg"><text>x</text></svg>';
    for (const color of ['rgb(24, 39, 64)', 'rgba(24, 39, 64, 0.85)', '#abc', '#FFFFFF']) {
      const text = decoder.decode(exportDiagramSvg(frame(plain, 10, 10), color));
      const root = new DOMParser().parseFromString(text, 'image/svg+xml').documentElement;
      const rect = root.firstElementChild!;
      expect(rect.localName).toBe('rect');
      expect(rect.getAttribute('x')).toBe('0');
      expect(rect.getAttribute('y')).toBe('0');
      expect(rect.getAttribute('width')).toBe('100%');
      expect(rect.getAttribute('height')).toBe('100%');
      expect(rect.getAttribute('fill')).toBe(color);
    }
  });

  it('不传或传入非法底色时不插入矩形，也不会把非法内容写进文件', () => {
    for (const color of [undefined, '', 'red', '#12', '#gggggg', 'url(javascript:alert(1))', '#fff" onload="alert(1)']) {
      const text = decoder.decode(exportDiagramSvg(frame(), color));
      expect(text).not.toContain('<rect');
      expect(text).not.toContain('onload');
      expect(text).not.toContain('javascript');
    }
  });
});

describe('颜色校验', () => {
  it.each(['#1e2228', '#FFFFFF', '#abc', 'rgb(24, 39, 64)', 'rgba(24, 39, 64, 0.85)', ' rgb( 1 , 2 , 3 ) '])(
    '接受合法颜色 %s', color => {
      expect(safeDiagramColor(color)).toBe(color.trim());
    });

  it.each(['', 'red', '#12', '#12345', '#gggggg', 'rgb(256, 0, 0)', 'rgba(0, 0, 0, 2)', 'rgb(1,2,3);background:url(x)',
    'var(--ui-bg)', 'rgb(1 2 3 / 50%)', null, undefined, 123])('拒绝非法颜色 %s', color => {
    expect(safeDiagramColor(color)).toBeUndefined();
  });
});

describe('PNG 导出', () => {
  it('exportDiagramPng 走平台尺寸并把背景色传给转换器', async () => {
    const item = frame();
    const bytes = new Uint8Array([137, 80, 78, 71]);
    const convert = vi.spyOn(pngService, 'diagramPng').mockResolvedValue({ bytes, width: 10, height: 5 });
    const control = new AbortController();
    const result = await exportDiagramPng(item, '#1e2228', control.signal);
    expect(result).toEqual({ bytes, width: 10, height: 5 });
    expect(convert).toHaveBeenCalledExactlyOnceWith(item, 'platform', control.signal, { background: '#1e2228' });
  });

  class FakeImage {
    naturalWidth = 200;
    naturalHeight = 100;
    onload: () => void;
    onerror: () => void;
    removeAttribute = vi.fn();
    set src(_value: string) { this.onload?.(); }
  }
  const ctx = { fillStyle: '', fillRect: vi.fn(), drawImage: vi.fn() };

  it('diagramPng 使用自定义底色，非法值回退白色，未传保持原有默认', async () => {
    vi.stubGlobal('Image', FakeImage);
    vi.stubGlobal('URL', class extends URL {
      static createObjectURL = () => 'blob:test';
      static revokeObjectURL = () => {};
    });
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(() => ctx as unknown as CanvasRenderingContext2D);
    vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation(cb => {
      const bytes = new Uint8Array(24);
      const header = new DataView(bytes.buffer);
      [0x89504e47, 0x0d0a1a0a, 13, 0x49484452, 400, 200].forEach((n, i) => header.setUint32(i * 4, n));
      cb(new Blob([bytes], { type: 'image/png' }));
    });
    ctx.fillStyle = '';
    await diagramPng(frame(), 'platform', undefined, { background: '#1e2228' });
    expect(ctx.fillStyle).toBe('#1e2228');
    ctx.fillStyle = '';
    await diagramPng(frame(), 'platform', undefined, { background: 'red;url(x)' });
    expect(ctx.fillStyle).toBe('#FFFFFF');
    ctx.fillStyle = '';
    await diagramPng(frame(), 'platform');
    expect(ctx.fillStyle).toBe('#FFFFFF');
    ctx.fillStyle = '';
    await diagramPng(frame(), 'platform', undefined, {});
    expect(ctx.fillStyle).toBe('#FFFFFF');
  });
});

describe('默认文件名', () => {
  it('过滤路径分隔符与 Windows 非法字符，并限制长度', () => {
    expect(diagramFileName('png')).toBe('mermaid-diagram.png');
    expect(diagramFileName('svg', '')).toBe('mermaid-diagram.svg');
    expect(diagramFileName('png', '架构设计.md')).toBe('架构设计.png');
    expect(diagramFileName('svg', 'C:\\Users\\me\\笔记:第一版?.md')).toBe('笔记第一版.svg');
    expect(diagramFileName('png', '/tmp/dir/flow')).toBe('flow.png');
    expect(diagramFileName('png', '  ..  ')).toBe('mermaid-diagram.png');
    expect(diagramFileName('png', 'CON')).toBe('_CON.png');
    expect(diagramFileName('png', 'a*b|c<d>e"f.md')).toBe('abcdef.png');
    expect(diagramFileName('png', '图'.repeat(120))).toBe('图'.repeat(60) + '.png');
  });

  it('Windows 保留设备名带点后缀同样转义（检查第一个点之前的部分）', () => {
    expect(diagramFileName('png', 'CON.foo')).toBe('_CON.foo.png');
    expect(diagramFileName('svg', 'COM1.note')).toBe('_COM1.note.svg');
    expect(diagramFileName('png', 'LPT1.txt')).toBe('_LPT1.png');
    expect(diagramFileName('svg', 'aux.图表')).toBe('_aux.图表.svg');
    expect(diagramFileName('svg', 'CON.svg')).toBe('_CON.svg');
    expect(diagramFileName('png', 'CON.svg')).toBe('_CON.png');
    // 扩展名与设备名之间夹着空白、或使用 Unicode 上标数字，同样要识别为保留设备名。
    expect(diagramFileName('svg', 'CON .svg')).toBe('_CON.svg');
    expect(diagramFileName('png', 'CON .SVG.png')).toBe('_CON.png');
    expect(diagramFileName('svg', 'COM¹.note')).toBe('_COM¹.note.svg');
    expect(diagramFileName('png', 'LPT³.txt')).toBe('_LPT³.png');
    // 非保留名即使带点也不改写。
    expect(diagramFileName('png', 'console.foo')).toBe('console.foo.png');
  });

  it('拼接目标扩展名前剥离末尾已有的 .svg / .png，不出现重复后缀', () => {
    expect(diagramFileName('svg', 'b.svg')).toBe('b.svg');
    expect(diagramFileName('png', 'b.png')).toBe('b.png');
    expect(diagramFileName('png', 'b.svg')).toBe('b.png');
    expect(diagramFileName('svg', 'b.png')).toBe('b.svg');
    expect(diagramFileName('svg', 'b.SVG')).toBe('b.svg');
    expect(diagramFileName('svg', 'b.svg.svg')).toBe('b.svg');
    expect(diagramFileName('png', '架构.svg')).toBe('架构.png');
  });
});

describe('saveDiagramFile', () => {
  it('桌面端取消另存为返回 cancelled，不转换也不写入', async () => {
    desktop();
    const pick = vi.spyOn(bridge, 'pickSaveFile').mockResolvedValue(null);
    const write = vi.spyOn(bridge, 'writeBinaryFile').mockResolvedValue();
    const convert = vi.spyOn(pngService, 'diagramPng');
    await expect(saveDiagramFile('png', frame(), '#1e2228', '图表')).resolves.toBe('cancelled');
    expect(pick).toHaveBeenCalledWith('图表.png', 'PNG 图片', ['png']);
    expect(convert).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
  });

  it.each(['png', 'svg'] as const)('另存为路径缺少 .%s 扩展名时抛出中文提示', async format => {
    desktop();
    vi.spyOn(bridge, 'pickSaveFile').mockResolvedValue('C:\\out\\diagram');
    const write = vi.spyOn(bridge, 'writeBinaryFile').mockResolvedValue();
    await expect(saveDiagramFile(format, frame(), '#1e2228')).rejects.toThrow(/扩展名/);
    await expect(saveDiagramFile(format, frame(), '#1e2228')).rejects.toThrow(`.${format}`);
    expect(write).not.toHaveBeenCalled();
  });

  it('桌面端保存 SVG 写入完整字节，扩展名大小写不敏感', async () => {
    desktop();
    const pick = vi.spyOn(bridge, 'pickSaveFile').mockResolvedValue('C:\\out\\架构.SVG');
    const write = vi.spyOn(bridge, 'writeBinaryFile').mockResolvedValue();
    await expect(saveDiagramFile('svg', frame(), '#1e2228', '架构.md')).resolves.toBe('saved');
    expect(pick).toHaveBeenCalledWith('架构.svg', 'SVG 矢量图', ['svg']);
    expect(write).toHaveBeenCalledTimes(1);
    const [path, bytes] = write.mock.calls[0];
    expect(path).toBe('C:\\out\\架构.SVG');
    const text = decoder.decode(bytes);
    expect(text).toContain('<?xml version="1.0" encoding="UTF-8"?>');
    expect(text).toContain('fill="#1e2228"');
  });

  it('桌面端保存 PNG 写入转换后的图片字节并透传底色', async () => {
    desktop();
    const bytes = new Uint8Array([137, 80, 78, 71]);
    const convert = vi.spyOn(pngService, 'diagramPng').mockResolvedValue({ bytes, width: 10, height: 5 });
    const item = frame();
    vi.spyOn(bridge, 'pickSaveFile').mockResolvedValue('D:\\图\\a.png');
    const write = vi.spyOn(bridge, 'writeBinaryFile').mockResolvedValue();
    await expect(saveDiagramFile('png', item, '#182740', '图')).resolves.toBe('saved');
    expect(convert).toHaveBeenCalledExactlyOnceWith(item, 'platform', undefined, { background: '#182740' });
    expect(write).toHaveBeenCalledWith('D:\\图\\a.png', bytes);
  });

  it('纯浏览器环境按默认文件名直接下载', async () => {
    const write = vi.spyOn(bridge, 'writeBinaryFile').mockResolvedValue();
    await expect(saveDiagramFile('svg', frame(), '#ffffff')).resolves.toBe('saved');
    expect(write.mock.calls[0][0]).toBe('mermaid-diagram.svg');
    expect(decoder.decode(write.mock.calls[0][1])).toContain('fill="#ffffff"');
    const bytes = new Uint8Array([137, 80, 78, 71]);
    vi.spyOn(pngService, 'diagramPng').mockResolvedValue({ bytes, width: 1, height: 1 });
    await expect(saveDiagramFile('png', frame(), '#ffffff', '报告/第一版.md')).resolves.toBe('saved');
    expect(write.mock.calls[1][0]).toBe('第一版.png');
    expect(write.mock.calls[1][1]).toBe(bytes);
  });

  it('写入失败向上抛出，由调用方提示', async () => {
    vi.spyOn(bridge, 'writeBinaryFile').mockRejectedValue(new Error('磁盘已满'));
    await expect(saveDiagramFile('svg', frame())).rejects.toThrow('磁盘已满');
  });
});
