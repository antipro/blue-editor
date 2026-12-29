// 斜杠块命令菜单（/）：支持中文、英文、拼音快速检索与全键盘导航

import type { Editor } from '@tiptap/core';
import { inTableCell, insertMermaid } from './mermaidInsert';
import { inInlineCode } from './markdownPaste';
import { iconSvg, type IconName } from '../utils/icons';

interface SlashItem {
  id: string;
  icon: IconName;
  title: string;
  desc: string;
  kbd: string;
  keywords: string;
  run: (editor: Editor) => void;
}

const SLASH_ITEMS: SlashItem[] = [
  {
    id: 'h1',
    icon: 'h1',
    title: '一级标题',
    desc: '章节大标题',
    kbd: '#',
    keywords: 'h1 heading title 一级标题 biaoti',
    run: (ed) => ed.chain().focus().toggleHeading({ level: 1 }).run(),
  },
  {
    id: 'h2',
    icon: 'h2',
    title: '二级标题',
    desc: '主要小节标题',
    kbd: '##',
    keywords: 'h2 heading 二级标题 xiaojie',
    run: (ed) => ed.chain().focus().toggleHeading({ level: 2 }).run(),
  },
  {
    id: 'h3',
    icon: 'h3',
    title: '三级标题',
    desc: '细分子标题',
    kbd: '###',
    keywords: 'h3 heading 三级标题',
    run: (ed) => ed.chain().focus().toggleHeading({ level: 3 }).run(),
  },
  {
    id: 'h4',
    icon: 'h4',
    title: '四级标题',
    desc: '小节内分组标题',
    kbd: '####',
    keywords: 'h4 heading 四级标题 siji',
    run: (ed) => ed.chain().focus().toggleHeading({ level: 4 }).run(),
  },
  {
    id: 'h5',
    icon: 'h5',
    title: '五级标题',
    desc: '更细一级的分组标题',
    kbd: '#####',
    keywords: 'h5 heading 五级标题 wuji',
    run: (ed) => ed.chain().focus().toggleHeading({ level: 5 }).run(),
  },
  {
    id: 'h6',
    icon: 'h6',
    title: '六级标题',
    desc: '最细一级的小标题',
    kbd: '######',
    keywords: 'h6 heading 六级标题 liuji',
    run: (ed) => ed.chain().focus().toggleHeading({ level: 6 }).run(),
  },
  {
    id: 'code',
    icon: 'code',
    title: '代码块',
    desc: '带高亮与一键纯代码复制',
    kbd: '```',
    keywords: 'code block 代码块 daima',
    run: (ed) => ed.chain().focus().toggleCodeBlock().run(),
  },
  {
    id: 'mermaid',
    icon: 'code',
    title: 'Mermaid 流程图',
    desc: '改几行文字，就能画一张图',
    kbd: '```mermaid',
    keywords: 'mermaid flowchart graph 图表 流程图 liuchengtu',
    run: insertMermaid,
  },
  {
    id: 'table',
    icon: 'table',
    title: '表格',
    desc: '3×3 所见即所得表格',
    kbd: '| |',
    keywords: 'table 表格 biaoge',
    run: (ed) => ed.chain().focus().insertTable({ rows: 3, cols: 3, withHeaderRow: true }).run(),
  },
  {
    id: 'callout',
    icon: 'callout',
    title: '提示框 Callout',
    desc: '高亮要点/警告/技巧',
    kbd: '[!TIP]',
    keywords: 'callout tip note warning important caution 警示 提示框 tishi',
    run: (ed) =>
      ed
        .chain()
        .focus()
        .insertContent({ type: 'callout', attrs: { kind: 'tip' }, content: [{ type: 'paragraph' }] })
        .run(),
  },
  {
    id: 'task',
    icon: 'task',
    title: '任务清单',
    desc: '可勾选的待办列表',
    kbd: '- [ ]',
    keywords: 'task todo checklist 任务 daiban',
    run: (ed) => ed.chain().focus().toggleTaskList().run(),
  },
  {
    id: 'quote',
    icon: 'quote',
    title: '引用块',
    desc: '引言或摘录',
    kbd: '>',
    keywords: 'quote blockquote 引用 yinyong',
    run: (ed) => ed.chain().focus().toggleBlockquote().run(),
  },
  {
    id: 'math',
    icon: 'math',
    title: '数学公式块',
    desc: 'KaTeX 独立公式',
    kbd: '$$',
    keywords: 'math latex formula 公式 gongshi',
    run: (ed) =>
      ed
        .chain()
        .focus()
        .insertContent({
          type: inTableCell(ed.state.selection.$from) ? 'mathInline' : 'mathBlock',
          attrs: { latex: 'E = mc^2' },
        })
        .run(),
  },
  {
    id: 'hr',
    icon: 'hr',
    title: '分割线',
    desc: '水平分隔内容',
    kbd: '---',
    keywords: 'hr divider line 分割线 fengexian',
    run: (ed) => ed.chain().focus().setHorizontalRule().run(),
  },
];

function escapeHtml(raw: string): string {
  return raw.replace(/[<>&"]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;' }[c] || c));
}

export class SlashMenuController {
  private el: HTMLElement;
  private editor: Editor;
  private active = false;
  private range: { from: number; to: number } | null = null;
  private filtered: SlashItem[] = SLASH_ITEMS;
  private selected = 0;
  private renderedKey = '';

  constructor(menuEl: HTMLElement, editor: Editor) {
    this.el = menuEl;
    this.editor = editor;
  }

  public isOpen(): boolean {
    return this.active;
  }

  public close(): void {
    this.active = false;
    this.range = null;
    this.selected = 0;
    this.renderedKey = '';
    this.el.classList.add('hidden');
  }

  public update(): void {
    const { state, view } = this.editor;
    const { selection } = state;
    if (!selection.empty) {
      this.close();
      return;
    }
    const $pos = selection.$from;
    if ($pos.parent.type.name !== 'paragraph' || inInlineCode(state)) {
      this.close();
      return;
    }
    const textBefore = $pos.parent.textBetween(0, $pos.parentOffset, undefined, '\ufffc');
    const match = textBefore.match(/(?:^|\s)\/([^\s/]{0,20})$/);
    if (!match) {
      this.close();
      return;
    }
    const query = match[1].toLowerCase();
    const slashLen = match[1].length + 1;
    const from = selection.from - slashLen;
    const to = selection.from;

    const list = query
      ? SLASH_ITEMS.filter(
          (i) => i.title.toLowerCase().includes(query) || i.keywords.toLowerCase().includes(query)
        )
      : SLASH_ITEMS;

    if (!list.length) {
      this.close();
      return;
    }

    const nextKey = list.map((i) => i.id).join(',');
    this.active = true;
    this.range = { from, to };
    this.filtered = list;
    this.selected = Math.min(this.selected, list.length - 1);

    if (nextKey !== this.renderedKey) {
      this.renderedKey = nextKey;
      this.render();
    } else {
      this.updateSelection(false);
    }

    // 先在隐藏态下测量菜单实际尺寸，再进行水平与上下翻转定位
    this.el.style.visibility = 'hidden';
    this.el.classList.remove('hidden');
    const menuRect = this.el.getBoundingClientRect();
    const menuW = menuRect.width || 274;
    const menuH = menuRect.height || 300;

    const coords = view.coordsAtPos(selection.from);
    const left = Math.max(10, Math.min(coords.left, window.innerWidth - menuW - 12));
    const spaceBelow = window.innerHeight - coords.bottom - 10;
    const spaceAbove = coords.top - 46;
    let top = coords.bottom + 6;
    if (spaceBelow < menuH && spaceAbove >= Math.min(menuH, spaceBelow + 20)) {
      top = coords.top - menuH - 6;
    }
    top = Math.max(46, Math.min(top, window.innerHeight - menuH - 10));

    this.el.style.left = `${Math.round(left)}px`;
    this.el.style.top = `${Math.round(top)}px`;
    this.el.style.visibility = '';
  }

  public handleKeyDown(event: KeyboardEvent): boolean {
    if (!this.active) return false;
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      this.selected = (this.selected + 1) % this.filtered.length;
      this.updateSelection(true);
      return true;
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault();
      this.selected = (this.selected - 1 + this.filtered.length) % this.filtered.length;
      this.updateSelection(true);
      return true;
    }
    if (event.key === 'Enter' || event.key === 'Tab') {
      event.preventDefault();
      this.apply(this.filtered[this.selected]);
      return true;
    }
    if (event.key === 'Escape') {
      event.preventDefault();
      this.close();
      return true;
    }
    return false;
  }

  private apply(item?: SlashItem): void {
    if (!item || !this.range) return;
    const { from, to } = this.range;
    this.close();
    if (item.id === 'mermaid') {
      insertMermaid(this.editor, { from, to });
      return;
    }
    this.editor.chain().focus().deleteRange({ from, to }).run();
    item.run(this.editor);
  }

  /** 仅切换高亮类名并滚动到可视区，不重建菜单 DOM */
  private updateSelection(scrollIntoView: boolean): void {
    const items = this.el.querySelectorAll<HTMLElement>('.slash-item');
    items.forEach((row, idx) => {
      const isSel = idx === this.selected;
      row.classList.toggle('sel', isSel);
      row.setAttribute('aria-selected', String(isSel));
    });
    if (scrollIntoView) {
      items[this.selected]?.scrollIntoView({ block: 'nearest' });
    }
  }

  private render(): void {
    this.el.innerHTML = '';
    this.filtered.forEach((item, idx) => {
      const row = document.createElement('div');
      row.className = `slash-item${idx === this.selected ? ' sel' : ''}`;
      row.setAttribute('role', 'option');
      row.setAttribute('aria-selected', String(idx === this.selected));
      row.innerHTML = `
        <span class="slash-icon">${iconSvg(item.icon, 15)}</span>
        <span class="slash-meta">
          <div class="slash-title">${escapeHtml(item.title)}</div>
          <div class="slash-desc">${escapeHtml(item.desc)}</div>
        </span>
        <span class="slash-kbd">${escapeHtml(item.kbd)}</span>`;
      row.addEventListener('mouseenter', () => {
        if (this.selected !== idx) {
          this.selected = idx;
          this.updateSelection(false);
        }
      });
      row.addEventListener('mousedown', (e) => {
        e.preventDefault();
        this.apply(item);
      });
      this.el.appendChild(row);
    });
  }
}
