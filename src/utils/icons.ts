/**
 * 极简纯线条桌面矢量图标库：统一使用 currentColor 与 1.75 线宽，消除系统字符混排差异
 */

export type IconName =
  | 'sidebar'
  | 'plus'
  | 'close'
  | 'command'
  | 'split'
  | 'code'
  | 'publish'
  | 'settings'
  | 'help'
  | 'sun'
  | 'moon'
  | 'system'
  | 'palette'
  | 'folder'
  | 'folderOpen'
  | 'file'
  | 'chevronRight'
  | 'chevronDown'
  | 'search'
  | 'h1'
  | 'h2'
  | 'h3'
  | 'h4'
  | 'h5'
  | 'h6'
  | 'table'
  | 'callout'
  | 'task'
  | 'quote'
  | 'math'
  | 'hr'
  | 'bold'
  | 'italic'
  | 'strike'
  | 'link'
  | 'card'
  | 'copy'
  | 'check'
  | 'trash'
  | 'rowAbove'
  | 'rowBelow'
  | 'colLeft'
  | 'colRight'
  | 'delRow'
  | 'delCol'
  | 'alignLeft'
  | 'alignCenter'
  | 'alignRight'
  | 'winMin'
  | 'winMax'
  | 'winRestore'
  | 'winClose'
  | 'typography'
  | 'focus'
  | 'typewriter'
  | 'history'
  | 'layout'
  | 'image'
  | 'keyboard'
  | 'mobile'
  | 'desktop'
  | 'refresh'
  | 'external'
  | 'star'
  | 'edit'
  | 'folderPlus'
  | 'filePlus'
  | 'fitWidth'
  | 'zoomOut'
  | 'zoomIn'
  | 'expand'
  | 'download';

interface IconDef {
  body: string;
  viewBox?: string;
  strokeWidth?: string;
}

// 图标路径字典：Windows 窗口三键采用 16x16 网格和更细线宽以对齐屏幕像素
const ICON_DEFS: Record<IconName, IconDef> = {
  sidebar: {
    body: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M9 4v16"/>',
  },
  plus: {
    body: '<path d="M12 5v14M5 12h14"/>',
  },
  close: {
    body: '<path d="M18 6 6 18M6 6l12 12"/>',
  },
  command: {
    body: '<path d="M18 3a3 3 0 0 0-3 3v12a3 3 0 0 0 3 3 3 3 0 0 0 3-3 3 3 0 0 0-3-3H6a3 3 0 0 0-3 3 3 3 0 0 0 3 3 3 3 0 0 0 3-3V6a3 3 0 0 0-3-3 3 3 0 0 0-3 3 3 3 0 0 0 3 3h12a3 3 0 0 0 3-3 3 3 0 0 0-3-3z"/>',
  },
  split: {
    body: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M12 4v16"/>',
  },
  code: {
    body: '<path d="m8 8-4 4 4 4M16 8l4 4-4 4M13.5 5l-3 14"/>',
  },
  publish: {
    body: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><path d="M12 3v12"/><path d="m7 8 5-5 5 5"/>',
  },
  settings: {
    body: '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/>',
  },
  help: {
    body: '<circle cx="12" cy="12" r="9"/><path d="M9.5 9.2a2.6 2.6 0 0 1 5 .8c0 1.6-2.5 2.1-2.5 3.6"/><path d="M12 17.2h.01"/>',
  },
  sun: {
    body: '<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M4.93 19.07l1.41-1.41M17.66 6.34l1.41-1.41"/>',
  },
  moon: {
    body: '<path d="M20.5 14.5A8.5 8.5 0 1 1 9.5 3.5a6.8 6.8 0 0 0 11 11z"/>',
  },
  system: {
    body: '<rect x="3" y="4" width="18" height="12" rx="2"/><path d="M8 20h8M12 16v4"/>',
  },
  palette: {
    body: '<circle cx="13.5" cy="6.5" r=".7" fill="currentColor"/><circle cx="17.5" cy="10.5" r=".7" fill="currentColor"/><circle cx="8.5" cy="7.5" r=".7" fill="currentColor"/><circle cx="6.5" cy="12.5" r=".7" fill="currentColor"/><path d="M12 2C6.5 2 2 6.5 2 12s4.5 10 10 10c.93 0 1.65-.75 1.65-1.69 0-.44-.18-.84-.44-1.13-.26-.29-.44-.69-.44-1.13a1.65 1.65 0 0 1 1.65-1.65h2c3.05 0 5.58-2.48 5.58-5.5C22 6.08 17.52 2 12 2z"/>',
  },
  folder: {
    body: '<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7z"/>',
  },
  folderOpen: {
    body: '<path d="m6 14 1.5-2.9A2 2 0 0 1 9.24 10H20a2 2 0 0 1 1.94 2.5l-1.54 6a2 2 0 0 1-1.95 1.5H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h3.9a2 2 0 0 1 1.69.9l.81 1.2a2 2 0 0 0 1.67.9H18a2 2 0 0 1 2 2v2"/>',
  },
  file: {
    body: '<path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8l-5-5z"/><path d="M14 3v5h5"/>',
  },
  chevronRight: {
    body: '<path d="m9 6 6 6-6 6"/>',
  },
  chevronDown: {
    body: '<path d="m6 9 6 6 6-6"/>',
  },
  search: {
    body: '<circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/>',
  },
  h1: {
    body: '<path d="M4 6v12M12 6v12M4 12h8"/><path d="m17 10 2-2v10"/>',
  },
  h2: {
    body: '<path d="M4 6v12M11 6v12M4 12h7"/><path d="M15.5 10.5a2.5 2.5 0 0 1 4.8.8c0 2-4.8 3.7-4.8 6.7h5"/>',
  },
  h3: {
    body: '<path d="M4 6v12M11 6v12M4 12h7"/><path d="M15.5 9.5a2.3 2.3 0 0 1 4.5.7 2.2 2.2 0 0 1-2 2.1 2.3 2.3 0 0 1 2.2 2.3 2.5 2.5 0 0 1-4.7 1"/>',
  },
  h4: {
    body: '<path d="M4 6v12M11 6v12M4 12h7"/><path d="M16.5 10v4H21"/><path d="M21 10v8"/>',
  },
  h5: {
    body: '<path d="M4 6v12M11 6v12M4 12h7"/><path d="M20.5 8h-4.5v4.2h1.8a2.6 2.6 0 0 1 0 5.2h-2.2a2.2 2.2 0 0 1-1.6-.7"/>',
  },
  h6: {
    body: '<path d="M4 6v12M11 6v12M4 12h7"/><path d="M19.5 8.5a3.2 3.2 0 0 0-4.7 1.4c-.9 1.6-1 4-.3 5.8a2.7 2.7 0 0 0 5-.2 2.6 2.6 0 0 0-2.5-3.5 3 3 0 0 0-2.6 1.9"/>',
  },
  table: {
    body: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 10h18M3 15h18M10 4v16"/>',
  },
  callout: {
    body: '<circle cx="12" cy="12" r="9"/><path d="M12 8v5M12 16.2h.01"/>',
  },
  task: {
    body: '<rect x="4" y="4" width="16" height="16" rx="3"/><path d="m8.5 12 2.5 2.5 4.5-5"/>',
  },
  quote: {
    body: '<path d="M10 11H6a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h3a1 1 0 0 1 1 1v6c0 2.5-1.5 4.2-4 5"/><path d="M19 11h-4a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h3a1 1 0 0 1 1 1v6c0 2.5-1.5 4.2-4 5"/>',
  },
  math: {
    body: '<path d="M18 6H6l6 6-6 6h12"/>',
  },
  hr: {
    body: '<path d="M4 12h16"/><path d="M7 6h10M7 18h10" stroke-dasharray="2 3"/>',
  },
  bold: {
    body: '<path d="M7 5h6a3.5 3.5 0 0 1 0 7H7V5z"/><path d="M7 12h7a3.5 3.5 0 0 1 0 7H7v-7z"/>',
  },
  italic: {
    body: '<path d="M19 5h-9M14 19H5M15 5 9 19"/>',
  },
  strike: {
    body: '<path d="M16 7.5A3.5 3.5 0 0 0 12.5 5H10a3 3 0 0 0 0 6h4a3 3 0 0 1 0 6h-3a3.5 3.5 0 0 1-3.5-2.5"/><path d="M4 12h16"/>',
  },
  link: {
    body: '<path d="M10 13a5 5 0 0 0 7.07 0l2.12-2.12a5 5 0 0 0-7.07-7.07L10.9 5"/><path d="M14 11a5 5 0 0 0-7.07 0L4.81 13.1a5 5 0 0 0 7.07 7.07L13.1 19"/>',
  },
  card: {
    body: '<rect x="4" y="3" width="16" height="18" rx="2.5"/><path d="M8 8h8M8 12h8M8 16h4"/>',
  },
  copy: {
    body: '<rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>',
  },
  fitWidth: {
    body: '<path d="M4 9V6a2 2 0 0 1 2-2h3"/><path d="M15 4h3a2 2 0 0 1 2 2v3"/><path d="M20 15v3a2 2 0 0 1-2 2h-3"/><path d="M9 20H6a2 2 0 0 1-2-2v-3"/><rect x="9" y="9" width="6" height="6" rx="1"/>',
  },
  zoomOut: {
    body: '<circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/><path d="M8 11h6"/>',
  },
  zoomIn: {
    body: '<circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/><path d="M11 8v6"/><path d="M8 11h6"/>',
  },
  expand: {
    body: '<path d="M4 9V5a1 1 0 0 1 1-1h4"/><path d="M15 4h4a1 1 0 0 1 1 1v4"/><path d="M20 15v4a1 1 0 0 1-1 1h-4"/><path d="M9 20H5a1 1 0 0 1-1-1v-4"/>',
  },
  download: {
    body: '<path d="M4 16v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2"/><path d="M12 4v11"/><path d="m7.5 10.5 4.5 4.5 4.5-4.5"/>',
  },
  check: {
    body: '<path d="m5 12.5 4.5 4.5L19 7"/>',
  },
  trash: {
    body: '<path d="M4 7h16"/><path d="M10 11v6M14 11v6"/><path d="M6 7l1 12a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-12"/><path d="M9 7V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v3"/>',
  },
  rowAbove: {
    body: '<rect x="4" y="11" width="16" height="9" rx="1.5"/><path d="M4 15.5h16M12 3v5M9.5 5.5h5"/>',
  },
  rowBelow: {
    body: '<rect x="4" y="4" width="16" height="9" rx="1.5"/><path d="M4 8.5h16M12 16v5M9.5 18.5h5"/>',
  },
  colLeft: {
    body: '<rect x="11" y="4" width="9" height="16" rx="1.5"/><path d="M15.5 4v16M5.5 9.5v5M3 12h5"/>',
  },
  colRight: {
    body: '<rect x="4" y="4" width="9" height="16" rx="1.5"/><path d="M8.5 4v16M18.5 9.5v5M16 12h5"/>',
  },
  delRow: {
    body: '<rect x="3" y="8" width="18" height="8" rx="1.5"/><path d="M9 3h6M9 21h6M10 10l4 4M14 10l-4 4"/>',
  },
  delCol: {
    body: '<rect x="8" y="3" width="8" height="18" rx="1.5"/><path d="M3 9v6M21 9v6M10 10l4 4M14 10l-4 4"/>',
  },
  alignLeft: {
    body: '<path d="M4 6h16M4 12h10M4 18h14"/>',
  },
  alignCenter: {
    body: '<path d="M4 6h16M7 12h10M5 18h14"/>',
  },
  alignRight: {
    body: '<path d="M4 6h16M10 12h10M6 18h14"/>',
  },
  winMin: {
    viewBox: '0 0 16 16',
    strokeWidth: '1.3',
    body: '<path d="M3 8h10"/>',
  },
  winMax: {
    viewBox: '0 0 16 16',
    strokeWidth: '1.3',
    body: '<rect x="3.5" y="3.5" width="9" height="9" rx="1"/>',
  },
  winRestore: {
    viewBox: '0 0 16 16',
    strokeWidth: '1.3',
    body: '<rect x="3.5" y="5.5" width="7" height="7" rx="1"/><path d="M5.5 5.5V4a1 1 0 0 1 1-1h5.5a1 1 0 0 1 1 1v5.5a1 1 0 0 1-1 1H10.5"/>',
  },
  winClose: {
    viewBox: '0 0 16 16',
    strokeWidth: '1.3',
    body: '<path d="M3.5 3.5l9 9M12.5 3.5l-9 9"/>',
  },
  typography: {
    body: '<path d="M4 7V5h16v2M12 5v14M9 19h6"/>',
  },
  focus: {
    body: '<path d="M4 8V5a1 1 0 0 1 1-1h3M16 4h3a1 1 0 0 1 1 1v3M20 16v3a1 1 0 0 1-1 1h-3M8 20H5a1 1 0 0 1-1-1v-3"/><circle cx="12" cy="12" r="3"/>',
  },
  typewriter: {
    body: '<rect x="6" y="3" width="12" height="7" rx="1"/><path d="M4 10h16a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2z"/><path d="M7 14h2M11 14h2M15 14h2M8 17h8"/>',
  },
  history: {
    body: '<path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/><path d="M12 7v5l3 2"/>',
  },
  layout: {
    body: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M8 4v16M16 4v16"/>',
  },
  image: {
    body: '<rect x="3" y="4" width="18" height="16" rx="2"/><circle cx="8.5" cy="9.5" r="1.5"/><path d="m21 15-5-5L5 20"/>',
  },
  keyboard: {
    body: '<rect x="2" y="6" width="20" height="12" rx="2"/><path d="M6 10h.01M10 10h.01M14 10h.01M18 10h.01M7 14h10"/>',
  },
  mobile: {
    body: '<rect x="7" y="2" width="10" height="20" rx="2"/><path d="M11 18h2"/>',
  },
  desktop: {
    body: '<rect x="2" y="3" width="20" height="14" rx="2"/><path d="M8 21h8M12 17v4"/>',
  },
  refresh: {
    body: '<path d="M21 12a9 9 0 1 1-2.64-6.36"/><path d="M21 3v6h-6"/>',
  },
  external: {
    body: '<path d="M15 3h6v6M10 14 21 3M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/>',
  },
  star: {
    body: '<path d="m12 3 2.85 5.77 6.37.93-4.61 4.49 1.09 6.35L12 17.54l-5.7 3 1.09-6.35L2.78 9.7l6.37-.93L12 3z"/>',
  },
  edit: {
    body: '<path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z"/>',
  },
  folderPlus: {
    body: '<path d="M12 10v6M9 13h6"/><path d="M20 19a2 2 0 0 0 2-2V9a2 2 0 0 0-2-2h-7l-2-2H5a2 2 0 0 0-2 2v10a2 2 0 0 0 2 2z"/>',
  },
  filePlus: {
    body: '<path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8l-5-5z"/><path d="M14 3v5h5"/><path d="M12 12v6M9 15h6"/>',
  },
};

/**
 * 生成规范的内联 SVG 图标 HTML 字符串，继承当前文字颜色
 */
export function iconSvg(name: IconName, size = 15, className = ''): string {
  const def = ICON_DEFS[name];
  const cls = className ? `ui-ico ${className}` : 'ui-ico';
  const viewBox = def.viewBox || '0 0 24 24';
  const strokeWidth = def.strokeWidth || '1.75';
  return `<svg class="${cls}" width="${size}" height="${size}" viewBox="${viewBox}" fill="none" stroke="currentColor" stroke-width="${strokeWidth}" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">${def.body}</svg>`;
}
