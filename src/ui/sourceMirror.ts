// 同一份正文和排版可共用一次折行布局，纵向内边距由各自的文本框补上。
const properties = ['font', 'font-family', 'font-size', 'font-weight', 'font-style', 'font-stretch',
  'font-variant', 'font-feature-settings', 'font-kerning', 'line-height', 'letter-spacing', 'word-spacing',
  'tab-size', 'word-break', 'overflow-wrap', 'text-indent', 'text-transform', 'direction', 'line-break'];

let version = 0;
const versions = new WeakMap<HTMLTextAreaElement, number>();
export function markSourceChanged(src: HTMLTextAreaElement) { versions.set(src, ++version); }
function layout(value: string, width: number, styles: string[], wrap: string) {
  const div = document.createElement('div');
  div.setAttribute('aria-hidden', 'true');
  div.style.cssText = `position:fixed;left:-100000px;top:0;visibility:hidden;pointer-events:none;box-sizing:content-box;width:${width}px;padding:0;border:0;margin:0;white-space:pre-wrap;`;
  if (wrap === 'off') div.style.whiteSpace = 'pre';
  properties.forEach((name, i) => div.style.setProperty(name, styles[i]));
  // 尊重 textarea 计算样式里已带出的 overflow-wrap（避免覆盖自定义主题显式设置的 normal）；
  // 只有取值缺失且处于自动换行模式时，才补 break-word 兜底
  if (wrap !== 'off' && !styles[properties.indexOf('overflow-wrap')]) div.style.setProperty('overflow-wrap', 'break-word');
  // 仅在末尾空行补一个换行，让最后一行也有可测量的字符。
  const text = document.createTextNode(!value || value.endsWith('\n') ? value + '\n' : value);
  div.append(text);
  document.body.append(div);
  const range = document.createRange();
  const starts = [0];
  for (let i = value.indexOf('\n'); i >= 0; i = value.indexOf('\n', i + 1)) starts.push(i + 1);
  function top(offset: number) {
    // 末尾位置没有下一个字符可测，量最后一个字符所在行（光标停在末行）
    const pos = Math.max(0, Math.min(text.length - 1, offset));
    range.setStart(text, pos);
    range.setEnd(text, pos + 1);
    const rects = range.getClientRects?.();
    if (rects && rects.length) {
      // 旧版 WebKit 在行首字符上会把上一行末尾的空矩形一并返回，合并矩形会取到上一行；
      // 同一字符的矩形按行从上到下排列，取最后一个有效矩形才是字符实际所在的视觉行
      for (let i = rects.length - 1; i >= 0; i--) {
        const rect = rects[i];
        if (rect.height > 0 && Number.isFinite(rect.top)) return rect.top;
      }
    }
    return range.getBoundingClientRect?.().top ?? 0;
  }
  // 单视觉行高度：优先用计算后的 line-height；取不到数值（如 line-height: normal）时
  // 在同样式的单行元素上量一次高度兜底，保证始终是正的单行高度
  function rowHeight() {
    const declared = parseFloat(styles[properties.indexOf('line-height')]);
    if (Number.isFinite(declared) && declared > 0) return declared;
    const probe = document.createElement('div');
    probe.style.cssText = div.style.cssText;
    probe.style.whiteSpace = wrap === 'off' ? 'pre' : 'pre-wrap';
    probe.style.width = 'auto';
    probe.textContent = 'M';
    document.body.append(probe);
    const measured = probe.getBoundingClientRect?.().height ?? 0;
    probe.remove();
    if (Number.isFinite(measured) && measured > 0) return measured;
    const fontSize = parseFloat(styles[properties.indexOf('font-size')]);
    return Number.isFinite(fontSize) && fontSize > 0 ? fontSize : 16;
  }
  const origin = top(0);
  const cache = new Map<number, number>();
  function at(offset: number) {
    const pos = Math.max(0, Math.min(value.length, offset));
    if (!cache.has(pos)) cache.set(pos, top(pos) - origin);
    return cache.get(pos)!;
  }
  return { div, value, starts, at, lineHeight: rowHeight(), version: undefined as number | undefined };
}

const layouts = new Map<string, ReturnType<typeof layout>>();
export function clearMirrors() {
  for (const item of layouts.values()) item.div.remove();
  layouts.clear();
}

export function sourceMirror(src: HTMLTextAreaElement) {
  const css = getComputedStyle(src);
  const width = src.clientWidth - parseFloat(css.paddingLeft) - parseFloat(css.paddingRight);
  const padding = parseFloat(css.paddingTop);
  const styles = properties.map(name => css.getPropertyValue(name));
  const key = JSON.stringify([width, src.wrap, ...styles]);
  const stamp = versions.get(src);
  let item = layouts.get(key);
  const value = stamp && stamp === item?.version ? item.value : src.value;
  if (!item || !item.div.isConnected || item.value !== value) {
    item?.div.remove();
    layouts.delete(key);
    if (layouts.size >= 2) {
      const [old, entry] = layouts.entries().next().value!;
      entry.div.remove();
      layouts.delete(old);
    }
    item = layout(value, width, styles, src.wrap);
  }
  item.version = stamp;
  layouts.delete(key);
  layouts.set(key, item);
  return {
    offset: (pos: number) => padding + item.at(pos),
    line: (line: number) => padding + item.at(item.starts[line] ?? value.length),
    length: item.starts.length,
    lineHeight: item.lineHeight,
  };
}
