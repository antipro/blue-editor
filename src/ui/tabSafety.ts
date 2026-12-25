import type { DocTab } from './types';
import { markdownToCleanHtml } from '../services/markdown';

export function sourceSelectionText(): string {
  const id = document.activeElement?.id === 'split-source' ? 'split-source' : 'source-editor';
  const field = document.getElementById(id) as HTMLTextAreaElement;
  return field.value.slice(field.selectionStart, field.selectionEnd);
}

export function sourcePlainText(markdown: string): string {
  const tpl = document.createElement('template');
  tpl.innerHTML = markdownToCleanHtml(markdown);
  tpl.content.querySelectorAll('br,p,h1,h2,h3,h4,h5,h6,li,pre,blockquote,div,tr').forEach(el => el.after('\n'));
  return (tpl.content.textContent ?? '').trim();
}

export function syncTabSnapshot(tabs: DocTab[], activeTabId: string, read: () => { content: string; scrollTop: number }): void {
  if (!activeTabId) return;
  const tab = tabs.find((t) => t.id === activeTabId);
  if (tab) Object.assign(tab, read());
}

export function matchesTerm(text: string, term: string, caseSensitive = false): boolean {
  return !!term && (caseSensitive ? text === term : text.toLowerCase() === term.toLowerCase());
}

// 富文本没有 Markdown 行号，按原文中距离目标行最近的命中序号定位。
export function hitIndexForLine(markdown: string, term: string, line: number): number {
  if (!term) return 0;
  const q = term.toLowerCase();
  let best = 0, distance = Infinity, index = 0;
  for (const [i, text] of markdown.toLowerCase().split('\n').entries()) {
    const delta = Math.abs(i + 1 - line);
    for (let pos = text.indexOf(q); pos >= 0; pos = text.indexOf(q, pos + q.length)) {
      if (delta < distance) {
        best = index;
        distance = delta;
      }
      index++;
    }
  }
  return best;
}

export function deferToDialog(e: KeyboardEvent): boolean {
  if (!document.querySelector('dialog[open]')) return false;
  if (!e.isComposing && e.keyCode !== 229 && (e.ctrlKey || e.metaKey) && e.altKey && e.shiftKey &&
      (e.code === 'Digit0' || e.key === '0') && document.querySelector('#settings-dialog[open]')) return false;
  if (e.key === 'F1' || ((e.ctrlKey || e.metaKey) && ['s', 'w', 'o', 'n', 'f', 'k', '/', '\\'].includes(e.key.toLowerCase()))) {
    e.preventDefault();
  } else if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'p') {
    // 弹窗打开时吞掉 Ctrl/⌘+P，避免 WebView 退回到打印空白页或源码页；Shift/Alt 组合不受影响
    e.preventDefault();
  }
  return true;
}
