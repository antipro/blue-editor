import type { PreviewAnchor } from '../services/markdown';
import { mountMermaid, renderMermaid, type DiagramFrame } from '../services/mermaid';
import { findMermaidBlocks } from '../services/mermaidDom';
import { applyDiagramScale, diagramScale } from '../services/mermaidZoom';
import { readDiagramTheme, subscribeDiagramTheme } from '../services/mermaidTheme';
import { iconSvg } from '../utils/icons';
import { closeDiagramViewerIfOwner, openDiagramViewer } from './diagramViewer';

export interface SplitDiagrams {
  start(): void;
  dispose(): void;
  take(source: string, themeKey: string): DiagramFrame | undefined;
}

export interface SplitDiagramOptions {
  tabId?: string;
  preview?: HTMLElement;
  /** 宿主核对当前标签、分屏方向和批次。 */
  isCurrent?: () => boolean;
}

type Entry = {
  box: HTMLElement;
  pre: HTMLPreElement;
  source: string;
  frame?: DiagramFrame;
  expand: HTMLButtonElement;
  left: number;
  near: boolean;
  visible: boolean;
  done: boolean;
  pending?: AbortController;
};

// 横滚位置属于本次出现的容器，同一张缓存图可以出现多次。
const owners = new WeakMap<SplitDiagrams, { tabId?: string; left: number }>();
// 按钮用 CSS 遮罩绘制图标，不在图表容器里额外塞入 <svg>，避免干扰图表节点统计与克隆。
// data:image/svg+xml 作为图片/遮罩加载时必须声明 xmlns，否则部分 WebView 不会渲染遮罩。
const expandIconSvg = iconSvg('expand', 14).replace('currentColor', 'black')
  .replace('<svg ', '<svg xmlns="http://www.w3.org/2000/svg" ');
const expandMask = `url("data:image/svg+xml,${encodeURIComponent(expandIconSvg)}")`;
function today() {
  const date = new Date();
  return `${date.toDateString()}/${date.getTimezoneOffset()}`;
}

// 分屏预览没有缩放控件，按容器宽度自动缩小宽图，避免横向滚动条。
function fitDiagram(entry: Entry) {
  if (!entry.frame) return;
  const svg = entry.box.querySelector('svg');
  if (!svg) return;
  applyDiagramScale(svg, entry.frame.width, entry.frame.height, diagramScale(entry.box, entry.frame.width, 'fit'));
}

export function prepareSplitDiagrams(
  fragment: DocumentFragment, anchors: PreviewAnchor[], previous: SplitDiagrams | null,
  options: SplitDiagramOptions = {}
): SplitDiagrams {
  const blocks = findMermaidBlocks(fragment);
  if (!blocks.length) return { start() {}, dispose() {}, take: () => undefined };
  let theme = readDiagramTheme();
  let day = today();
  let disposed = false;
  let started = false;
  let root = options.preview;
  let unsubscribe: (() => void) | undefined;
  let resize: ResizeObserver | undefined;
  let nearby: IntersectionObserver | undefined;
  let visible: IntersectionObserver | undefined;
  const entries = new Map<Element, Entry>();
  const owner = { tabId: options.tabId, left: 0 };
  const viewerOwner = Symbol('split-diagrams');
  const old = previous && owners.get(previous);
  const byPre = new Map<Element, HTMLElement>();
  for (const { pre, source } of blocks) {
    const box = document.createElement('div');
    box.className = 'blue-diagram';
    box.tabIndex = 0;
    box.setAttribute('role', 'region');
    box.setAttribute('aria-label', '图表预览');
    byPre.set(pre, box);
    const frame = old?.tabId === owner.tabId ? previous?.take(source, theme.key) : undefined;
    const expand = document.createElement('button');
    expand.type = 'button';
    expand.className = 'blue-diagram-expand';
    expand.style.setProperty('--expand-mask', expandMask);
    expand.setAttribute('aria-label', '查看大图');
    expand.title = '查看大图（可导出 SVG / PNG）';
    const entry: Entry = { box, pre, source, frame, expand, left: old?.left ?? 0, near: false, visible: false, done: !!frame };
    entries.set(box, entry);
    expand.onclick = e => {
      e.stopPropagation();
      if (!entry.frame || !current(box)) return;
      const bg = typeof theme.variables.background === 'string' ? theme.variables.background : undefined;
      openDiagramViewer({ frame: entry.frame, bgColor: bg, owner: viewerOwner });
    };
    box.addEventListener('blue-diagram-layout', () => fitDiagram(entry));
    if (frame) {
      mountMermaid(frame, box);
      box.append(expand);
      fitDiagram(entry);
    } else box.style.minHeight = '112px';
  }
  const firstBox = byPre.get(blocks[0].pre)!;
  for (const anchor of anchors) {
    const box = byPre.get(anchor.element);
    if (box) anchor.element = box;
  }
  for (const [pre, box] of byPre) pre.replaceWith(box);

  function current(box: Element) {
    return !disposed && box.isConnected && root?.contains(box) && (options.isCurrent?.() ?? true);
  }
  function layout(box: Element) {
    if (current(box)) box.dispatchEvent(new CustomEvent('blue-diagram-layout', { bubbles: true }));
  }
  function cancel(entry: Entry) {
    entry.pending?.abort();
    entry.pending = undefined;
  }
  let batch = 0;
  const retryable = new Set<Entry>();
  function fallback(entry: Entry, message: string) {
    const hint = document.createElement('small');
    hint.textContent = message;
    entry.box.replaceChildren(entry.pre, hint);
    return hint;
  }
  function complete(entry: Entry) {
    entry.done = true;
    entry.box.style.removeProperty('min-height');
    layout(entry.box);
  }
  async function draw(entry: Entry) {
    const { box, source } = entry;
    if (!current(box) || entry.done || entry.pending) return;
    const job = new AbortController();
    entry.pending = job;
    const key = theme.key;
    const valid = () => current(box) && entry.pending === job && !job.signal.aborted
      && key === theme.key && day === today() && entry.source === source;
    let failedStart = false;
    let message = '图表暂时打不开，请重试';
    try {
      const result = await renderMermaid(source, { theme, priority: entry.visible ? 'visible' : 'nearby', signal: job.signal });
      if (!valid()) return;
      if (result.ok === true) {
        const left = box.scrollLeft;
        mountMermaid(result.frame, box);
        entry.frame = result.frame;
        box.append(entry.expand);
        fitDiagram(entry);
        box.scrollLeft = left;
      } else if (result.reason === 'cancelled') return;
      else {
        failedStart = result.reason === 'timeout' || result.reason === 'unavailable';
        message = result.message || message;
      }
    } catch {
      if (!valid()) return;
    } finally {
      if (entry.pending === job) entry.pending = undefined;
    }
    if (!entry.frame) fallback(entry, message);
    complete(entry);
    return failedStart;
  }
  function observe(inView: boolean) {
    return new IntersectionObserver(changes => {
      for (const change of changes) {
        const entry = entries.get(change.target);
        if (!entry || !current(entry.box)) continue;
        if (inView) {
          if (!entry.visible && change.isIntersecting) cancel(entry);
          entry.visible = change.isIntersecting;
        } else entry.near = change.isIntersecting;
        if (entry.visible || entry.near) void draw(entry);
        else cancel(entry);
      }
    }, { root: root ?? null, rootMargin: inView ? '0px' : '600px 0px' });
  }
  async function schedule() {
    const id = ++batch;
    let failures = 0;
    retryable.clear();
    for (const entry of entries.values()) {
      if (disposed || id !== batch) return;
      if (!visible) {
        if (entry.done || !current(entry.box)) continue;
        entry.visible = true;
        if (failures >= 2) {
          retryable.add(entry);
          fallback(entry, '绘制已暂停，已保留源码');
          complete(entry);
          continue;
        }
        const failed = await draw(entry);
        if (disposed || id !== batch) return;
        failures = failed ? failures + 1 : 0;
        if (failed) retryable.add(entry);
        if (failures === 2) {
          const button = document.createElement('button');
          button.type = 'button';
          button.textContent = '重试';
          button.onclick = () => {
            if (id !== batch || !current(entry.box)) return;
            button.remove();
            for (const item of retryable) item.done = false;
            void schedule();
          };
          entry.box.append(button);
        }
      } else if (entry.visible || entry.near) void draw(entry);
    }
  }
  const controller: SplitDiagrams = {
    take(source, key) {
      if (disposed || day !== today() || key !== theme.key) return;
      for (const entry of entries.values()) {
        if (entry.source !== source || !entry.frame) continue;
        const frame = entry.frame;
        owner.left = entry.box.scrollLeft;
        entry.frame = undefined;
        return frame;
      }
    },
    start() {
      if (started || disposed) return;
      started = true;
      root ??= firstBox.closest<HTMLElement>('#split-preview') ?? document.body;
      if (typeof ResizeObserver !== 'undefined') resize = new ResizeObserver(changes => {
        for (const change of changes) layout(change.target);
      });
      if (typeof IntersectionObserver !== 'undefined') {
        visible = observe(true);
        nearby = observe(false);
      }
      for (const { box, frame, left } of entries.values()) {
        if (frame) box.scrollLeft = left;
        resize?.observe(box);
        visible?.observe(box);
        nearby?.observe(box);
      }
      unsubscribe = subscribeDiagramTheme(next => {
        if (disposed || (next.key === theme.key && day === today())) return;
        theme = next;
        day = today();
        for (const entry of entries.values()) {
          cancel(entry);
          entry.done = false;
          entry.frame = undefined;
        }
        void schedule();
      });
      void schedule();
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      closeDiagramViewerIfOwner(viewerOwner);
      unsubscribe?.();
      resize?.disconnect();
      visible?.disconnect();
      nearby?.disconnect();
      entries.forEach(cancel);
      for (const entry of entries.values()) {
        entry.expand.onclick = null;
        entry.expand.remove();
      }
      retryable.clear();
      entries.clear();
    },
  };
  owners.set(controller, owner);
  return controller;
}
