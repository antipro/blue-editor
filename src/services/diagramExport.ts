// 单张 Mermaid 图表导出：独立 SVG 文件与带主题底色的 PNG，复用桌面端另存为与浏览器下载。
import { bridge, isTauri } from './bridge';
import type { DiagramFrame } from './mermaid';
import { diagramPng, safeDiagramColor } from './mermaidPng';

export type DiagramFormat = 'svg' | 'png';

const SVG_NS = 'http://www.w3.org/2000/svg';
const MAX_BASE_LENGTH = 60;
const DEFAULT_BASE = 'mermaid-diagram';

function invalid(): never {
  throw new Error('图表内容无法导出');
}

// Windows 保留设备名；COM/LPT 还认 Unicode 上标数字 ¹²³。带点后缀（如 CON.foo、COM¹.note）同样保留。
const RESERVED_DEVICE_RE = /^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])$/i;

/** 把标题整理成安全的文件名主体：去掉路径与 Windows 非法字符，并限制长度。 */
function safeBaseName(baseName?: string): string {
  let base = typeof baseName === 'string' ? baseName : '';
  // 只取最后一段，避免把路径分隔符或目录名带进文件名。
  base = (base.split(/[\\/]/).pop() ?? '').trim();
  // 文档名常见的扩展名不重复带进导出文件名。
  base = base.replace(/\.(?:md|markdown|mdown|txt)$/i, '');
  base = base
    .replace(/[\\/:*?"<>|\u0000-\u001f\u007f]/g, '')
    .replace(/\s+/g, ' ')
    .replace(/^[\s.]+|[\s.]+$/g, '');
  // 先剥离末尾已有的 .svg / .png（含重复后缀）并清理首尾空白与末尾点号，避免拼接目标扩展名后出现 b.svg.svg，
  // 也避免「CON .svg」剥完扩展名才露出保留设备名。
  base = base.replace(/(?:\.(?:svg|png))+$/i, '').replace(/^[\s.]+|[\s.]+$/g, '');
  base = [...base].slice(0, MAX_BASE_LENGTH).join('').replace(/[\s.]+$/g, '');
  // 设备名只看第一个点之前的部分（忽略大小写与首尾空白），命中后加下划线前缀。
  if (RESERVED_DEVICE_RE.test(base.split('.')[0].trim())) base = `_${base}`;
  return base || DEFAULT_BASE;
}

/** 生成带扩展名的默认导出文件名。 */
export function diagramFileName(format: DiagramFormat, baseName?: string): string {
  return `${safeBaseName(baseName)}.${format}`;
}

/** 导出独立 SVG 文件：补齐 XML 声明与命名空间，并按需在最底层铺上主题底色。 */
export function exportDiagramSvg(frame: DiagramFrame, bgColor?: string): Uint8Array {
  const doc = new DOMParser().parseFromString(frame.svg, 'image/svg+xml');
  const root = doc.documentElement;
  if (!root || doc.querySelector('parsererror') || root.localName !== 'svg'
    || (root.namespaceURI && root.namespaceURI !== SVG_NS)) invalid();
  if (root.namespaceURI !== SVG_NS) {
    // 未声明命名空间的片段补上默认 xmlns，独立打开时浏览器才会按 SVG 渲染。
    root.setAttribute('xmlns', SVG_NS);
  }
  const color = safeDiagramColor(bgColor);
  if (color) {
    const rect = root.namespaceURI === SVG_NS ? doc.createElementNS(SVG_NS, 'rect') : doc.createElement('rect');
    // 有 viewBox 时按它的起点与宽高铺底，负坐标或非零起点也能盖满整张画布。
    const box = root.getAttribute('viewBox')?.trim().split(/[\s,]+/).map(Number);
    const valid = box?.length === 4 && box.every(Number.isFinite) && box[2] > 0 && box[3] > 0;
    const [x, y, width, height] = valid ? box : [0, 0, '100%', '100%'];
    rect.setAttribute('x', String(x));
    rect.setAttribute('y', String(y));
    rect.setAttribute('width', String(width));
    rect.setAttribute('height', String(height));
    rect.setAttribute('fill', color);
    root.insertBefore(rect, root.firstChild);
  }
  const svg = new XMLSerializer().serializeToString(root);
  return new TextEncoder().encode(`<?xml version="1.0" encoding="UTF-8"?>\n${svg}`);
}

/** 导出高清 PNG（沿用平台导出的尺寸上限），底色跟随当前图表主题。 */
export async function exportDiagramPng(frame: DiagramFrame, bgColor?: string, signal?: AbortSignal) {
  return diagramPng(frame, 'platform', signal, { background: bgColor });
}

/**
 * 保存单张图表：桌面端弹系统另存为对话框（取消返回 'cancelled'），
 * 纯浏览器环境回落默认文件名直接下载。
 */
export async function saveDiagramFile(
  format: DiagramFormat, frame: DiagramFrame, bgColor?: string, baseName?: string,
): Promise<'saved' | 'cancelled'> {
  const name = diagramFileName(format, baseName);
  const filterName = format === 'svg' ? 'SVG 矢量图' : 'PNG 图片';
  const desktop = isTauri();
  const picked = await bridge.pickSaveFile(name, filterName, [format]);
  let target = name;
  if (desktop) {
    if (!picked) return 'cancelled';
    if (!picked.toLowerCase().endsWith(`.${format}`)) {
      throw new Error(`文件名需要以 .${format} 结尾，请加上扩展名后重试`);
    }
    target = picked;
  }
  const bytes = format === 'svg'
    ? exportDiagramSvg(frame, bgColor)
    : (await exportDiagramPng(frame, bgColor)).bytes;
  await bridge.writeBinaryFile(target, bytes);
  return 'saved';
}
