import type { DiagramTheme } from './mermaid';
import { migrateSkinId } from '../styles/skins';

const defaults = new Map(Object.entries({
  porcelain: 'FCFEFF E1EEF2 FFFFFF EDF4F8 C9DBE3 9EB9CA 20354A 102D4C 1954BC 526880',
  paper: 'FFF4DB EDDBBA FFFAEC F5E7CA D8C3A1 B59975 443126 722D21 9F3021 715741',
  editorial: 'F5F6EC D8E2D6 FAFCF5 E6ECDF C0CEBD 8EA38F 242F29 103F30 005B40 4F6256',
  midnight: '182740 0D172C 203150 101C32 304562 4D6687 D6E3F8 E7F5FF 7DCFFF 93ABCF',
  obsidian: '1C1E1B 10110F 262823 131512 373B33 53594C E0E3D9 F4F6ED B7D77D 9EA593',
  dusk: '201C18 161311 2A241F 181512 3B332B 564A3E E5DCD0 F5EEE4 D4A36A 9D8F7F',
}));
const tokens = 'bg panel card code-bg border border2 text heading accent muted'.split(' ');
const white = '#FFFFFF', black = '#000000';
function colors(skin: string) {
  return (defaults.get(skin) ?? defaults.get('porcelain')).split(' ').map(hex => '#' + hex);
}
function rgb(color: string) {
  return [1, 3, 5].map(start => parseInt(color.slice(start, start + 2), 16));
}
function hex(channels: number[]) {
  return '#' + channels.map(n => Math.round(n).toString(16).padStart(2, '0')).join('').toUpperCase();
}
function mix(a: string, b: string, p: number) {
  const end = rgb(b);
  return hex(rgb(a).map((n, i) => n * (1 - p) + end[i] * p));
}
function dark(color: string) {
  const [r, g, b] = rgb(color);
  return 0.299 * r + 0.587 * g + 0.114 * b < 140;
}
function luminance(color: string) {
  const [r, g, b] = rgb(color).map(n => n / 255).map(c => c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
export function diagramContrast(a: string, b: string) {
  const x = luminance(a), y = luminance(b);
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}
function ink(bg: string) {
  return diagramContrast(bg, white) > diagramContrast(bg, black) ? white : black;
}
function adjust(from: string, to: string, against: string, ratio: number) {
  for (let i = 0; i < 20; i++) {
    const candidate = mix(from, to, i / 20);
    if (diagramContrast(candidate, against) >= ratio) return candidate;
  }
  return to;
}
function palette(accent: string, night: boolean) {
  const seeds = night ? '7DCFFF 80DAB5 E8B278 C3A6EC E89BAE 85C9D5 BFCE82 DAA18B A8B5F0 79CEC7 DCA4D3 C6B697'
    : '1954BC 267764 A56329 77549D A34F67 39768A 69752F 965D46 535E98 287B78 905884 786B4D';
  const list = seeds.split(' ').map((seed, i) => i ? mix('#' + seed, accent, 0.12) : accent);
  const base = rgb(accent);
  const distances = list.map(c => Math.hypot(...rgb(c).map((n, i) => n - base[i])));
  if (distances[1] < 48) {
    const far = distances.indexOf(Math.max(...distances));
    [list[1], list[far]] = [list[far], list[1]];
  }
  return list;
}
function buildTheme([bg, panel, card, code, border, border2, text, heading, accent, muted]: string[]): DiagramTheme {
  const night = dark(bg);
  if (diagramContrast(text, bg) < 4.5) text = ink(bg);
  if (diagramContrast(heading, bg) < 4.5) heading = ink(bg);
  const surface = (color: string) => adjust(color, bg, text, 4.5);
  const line = (color: string) => adjust(color, text, bg, 3);
  const variables: Record<string, string | number | boolean> = {
    fontFamily: 'Arial, "PingFang SC", "Microsoft YaHei", sans-serif', fontSize: '15px',
    commitLabelFontSize: '13px', tagLabelFontSize: '13px', strokeWidth: '1.5px', darkMode: night,
    gridColor: mix(border, border2, 0.25), pieOuterStrokeColor: border, pieOpacity: 1,
  };
  function set(color: string, keys: string) {
    for (const key of keys.split(' ')) variables[key] = color;
  }
  set(bg, 'background edgeLabelBackground flowchartEdgeLabelBackground stateEdgeLabelBackground erEdgeLabelBackground erMarkerFill pieStrokeColor');
  set(surface(mix(card, accent, night ? 0.14 : 0.09)), 'primaryColor mainBkg actorBkg stateBkg taskBkgColor tagLabelBackground');
  set(surface(mix(panel, accent, 0.08)), 'secondaryColor commitLabelBackground noteBkgColor labelBoxBkgColor');
  set(surface(code), 'tertiaryColor clusterBkg sectionBkgColor');
  set(line(mix(border2, accent, 0.48)), 'primaryBorderColor secondaryBorderColor tertiaryBorderColor nodeBorder clusterBorder actorBorder taskBorderColor tagLabelBorder tagBorder noteBorderColor labelBoxBorderColor');
  set(line(mix(muted, accent, 0.18)), 'lineColor arrowheadColor transitionColor actorLineColor signalColor');
  set(text, 'textColor primaryTextColor secondaryTextColor tertiaryTextColor nodeTextColor flowchartEdgeLabelColor actorTextColor signalTextColor stateLabelColor transitionLabelColor stateEdgeLabelColor classText erEdgeLabelColor taskTextColor commitLabelColor tagLabelColor pieLegendTextColor noteTextColor labelTextColor loopTextColor');
  // 引擎默认会派生相对色，独立 SVG 需要明确的颜色值。
  set(surface(card), 'rowOdd altSectionBkgColor compositeTitleBackground');
  set(surface(code), 'altBackground rowEven rectBkgColor sectionBkgColor2 doneTaskBkgColor excludeBkgColor');
  set(surface(mix(card, accent, 0.24)), 'activationBkgColor activeTaskBkgColor');
  set(surface(mix(card, '#ED6558', 0.22)), 'critBkgColor');
  set(line(accent), 'activationBorderColor activeTaskBorderColor');
  set(line(muted), 'doneTaskBorderColor mutedBorder flowchartSymbolColor pieEmptyStrokeColor commitLineColor');
  set(line('#CC4433'), 'critBorderColor todayLineColor');
  set(bg, 'classEdgeLabelBackground compositeBackground embedBkg flowchartEmbedFrameBkg stateEmbedFrameBkg');
  set(text, 'compositeTitleColor classEdgeLabelColor erRowOddTextColor erRowEvenTextColor taskTextDarkColor taskTextOutsideColor critTextColor vertLineColor');
  variables.sequenceNumberColor = ink(variables.signalColor as string);
  set(heading, 'titleColor pieTitleTextColor');
  const pieText = night ? '#101820' : white;
  variables.pieSectionTextColor = pieText;
  palette(accent, night).forEach((color, i) => {
    variables[`pie${i + 1}`] = adjust(color, night ? white : black, pieText, 4.5);
    variables[`cScale${i}`] = color;
    variables[`cScaleLabel${i}`] = variables[`cScaleInv${i}`] = ink(color);
    if (i < 8) {
      const branch = line(color);
      variables[`git${i}`] = branch;
      variables[`gitBranchLabel${i}`] = variables[`gitInv${i}`] = ink(branch);
    }
  });
  return Object.freeze({ key: JSON.stringify(variables), variables: Object.freeze(variables) });
}
const paper = colors('porcelain');
paper[0] = paper[2] = white;
const printTheme = buildTheme(paper);
export function paperDiagramTheme() { return printTheme; }

// 长图导出只按内置皮肤取色，不读取 DOM 或用户自定义 CSS。
const builtinThemes = new Map<string, DiagramTheme>();
export function builtinDiagramTheme(skin?: string | null): DiagramTheme {
  const id = migrateSkinId(skin);
  let theme = builtinThemes.get(id);
  if (!theme) {
    theme = buildTheme(colors(id));
    builtinThemes.set(id, theme);
  }
  return theme;
}

function sample(value: string, base: string): string | undefined {
  if (!value) return;
  if (/^#[\da-f]{6}$/i.test(value)) return value.toUpperCase();
  if (/^#[\da-f]{3}$/i.test(value)) return value.replace(/[\da-f]/gi, '$&$&').toUpperCase();
  if (/^(inherit|initial|unset|revert|currentColor)$|var\(/i.test(value)) return;
  const probe = document.createElement('span');
  probe.style.setProperty('color', value, 'important');
  if (!probe.style.color) return;
  probe.hidden = true;
  try {
    document.body.append(probe);
    const computed = getComputedStyle(probe).color;
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 1;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.fillStyle = base;
    ctx.fillRect(0, 0, 1, 1);
    ctx.fillStyle = computed;
    ctx.fillRect(0, 0, 1, 1);
    return hex(Array.from(ctx.getImageData(0, 0, 1, 1).data.slice(0, 3)));
  } catch { return; } finally { probe.remove(); }
}
export function readDiagramTheme(): DiagramTheme {
  const root = document.documentElement;
  const builtin = colors(root.dataset.skin);
  const style = getComputedStyle(root);
  const raw = tokens.map(name => style.getPropertyValue('--ui-' + name).trim());
  const bg = sample(raw[0], builtin[0]) ?? builtin[0];
  const flipped = dark(bg) !== dark(builtin[0]);
  const fallback = flipped ? colors(dark(bg) ? 'midnight' : 'porcelain') : builtin;
  return buildTheme(raw.map((value, i) => {
    if (!i) return bg;
    const result = sample(value, bg);
    return !result || (flipped && result === builtin[i]) ? fallback[i] : result;
  }));
}

const listeners = new Set<(theme: DiagramTheme) => void>();
let lastTheme: DiagramTheme;
let lastDay: string;
let debounce: ReturnType<typeof setTimeout>;
let midnight: ReturnType<typeof setTimeout>;
let media: MediaQueryList;
function dayKey(date: Date) { return `${date.toDateString()}/${date.getTimezoneOffset()}`; }
function update() {
  if (!listeners.size) return;
  const theme = readDiagramTheme();
  const today = dayKey(new Date());
  if (theme.key === lastTheme.key && today === lastDay) return;
  lastDay = today;
  lastTheme = theme;
  for (const fn of listeners) fn(theme);
}
export function scheduleDiagramThemeRead() {
  if (!listeners.size) return;
  clearTimeout(debounce);
  debounce = setTimeout(update, 100);
}
function scheduleMidnight() {
  clearTimeout(midnight);
  if (!listeners.size) return;
  const tomorrow = new Date().setHours(24, 0, 0, 0);
  midnight = setTimeout(checkDiagramDate, Math.max(1, tomorrow - Date.now()));
}
export function checkDiagramDate() {
  if (!listeners.size) return;
  if (dayKey(new Date()) !== lastDay) update();
  scheduleMidnight();
}
export function subscribeDiagramTheme(fn: (theme: DiagramTheme) => void): () => void {
  const listener = (theme: DiagramTheme) => fn(theme);
  listeners.add(listener);
  if (listeners.size === 1) {
    lastTheme = readDiagramTheme();
    lastDay = dayKey(new Date());
    scheduleMidnight();
    document.addEventListener('visibilitychange', checkDiagramDate);
    media = window.matchMedia?.('(prefers-color-scheme: dark)');
    if (media?.addEventListener) media.addEventListener('change', scheduleDiagramThemeRead);
    else media?.addListener(scheduleDiagramThemeRead);
  }
  return () => {
    if (!listeners.delete(listener) || listeners.size) return;
    clearTimeout(debounce);
    clearTimeout(midnight);
    document.removeEventListener('visibilitychange', checkDiagramDate);
    if (media?.removeEventListener) media.removeEventListener('change', scheduleDiagramThemeRead);
    else media?.removeListener(scheduleDiagramThemeRead);
  };
}
