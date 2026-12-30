// 所见即所得表格悬浮条 + 选区快捷气泡条（支持内联链接编辑、叠加格式与生成金句卡片）

import type { Editor } from '@tiptap/core';
import { TextSelection } from '@tiptap/pm/state';
import { findTable, type FindNodeResult } from '@tiptap/pm/tables';
import { iconSvg, type IconName } from '../utils/icons';
import { isMac } from '../services/bridge';
import { plainLeafText } from './extensions';

export class TableToolbarController {
  private el: HTMLElement;
  private editor: Editor;
  private deleteBtn: HTMLButtonElement | null = null;
  private deleteTarget: FindNodeResult | null = null;
  private confirmTimer: number | undefined;

  constructor(barEl: HTMLElement, editor: Editor) {
    this.el = barEl;
    this.editor = editor;
    this.build();
  }

  private selectedTable(): FindNodeResult | null {
    // 删表命令按锚点找表，跨表选区不允许确认。
    const { $anchor, $head } = this.editor.state.selection;
    const table = findTable($anchor);
    return table && table.pos === findTable($head)?.pos ? table : null;
  }

  private matchesDeleteTarget(table: FindNodeResult | null): boolean {
    return !!table && this.deleteTarget?.node === table.node && this.deleteTarget.pos === table.pos;
  }

  private resetDeleteConfirm(): void {
    window.clearTimeout(this.confirmTimer);
    this.confirmTimer = undefined;
    this.deleteTarget = null;
    if (this.deleteBtn) {
      this.deleteBtn.classList.remove('confirming');
      this.deleteBtn.innerHTML = `${iconSvg('trash', 13)}<span>删表</span>`;
    }
  }

  private addActionButton(
    icon: IconName,
    label: string,
    title: string,
    run: () => void,
    danger = false
  ): HTMLButtonElement {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.title = title;
    if (danger) btn.className = 'danger';
    btn.innerHTML = `${iconSvg(icon, 13)}<span>${label}</span>`;
    btn.addEventListener('mousedown', (e) => {
      // 只响应鼠标左键（macOS 的 Control+点击按右键菜单处理），不拦截右键、中键的默认行为。
      if (e.button !== 0 || e.ctrlKey) return;
      e.preventDefault();
      this.resetDeleteConfirm();
      run();
    });
    this.el.appendChild(btn);
    return btn;
  }

  private addSeparator(): void {
    const sep = document.createElement('span');
    sep.className = 'bar-sep';
    sep.setAttribute('aria-hidden', 'true');
    this.el.appendChild(sep);
  }

  private build(): void {
    this.el.innerHTML = '';

    // 行列插入组
    this.addActionButton('rowAbove', '+上行', '在上方插入行', () =>
      this.editor.chain().focus().addRowBefore().run()
    );
    this.addActionButton('rowBelow', '+下行', '在下方插入行', () =>
      this.editor.chain().focus().addRowAfter().run()
    );
    this.addActionButton('colLeft', '+左列', '在左侧插入列', () =>
      this.editor.chain().focus().addColumnBefore().run()
    );
    this.addActionButton('colRight', '+右列', '在右侧插入列', () =>
      this.editor.chain().focus().addColumnAfter().run()
    );

    this.addSeparator();

    // 删除行列组（当前项目未引入 TextAlign 扩展，不展示无效对齐指令）
    this.addActionButton(
      'delRow',
      '删行',
      '删除当前行',
      () => this.editor.chain().focus().deleteRow().run(),
      true
    );
    this.addActionButton(
      'delCol',
      '删列',
      '删除当前列',
      () => this.editor.chain().focus().deleteColumn().run(),
      true
    );

    this.addSeparator();

    // 最右侧删表按钮：二次轻确认防误删
    const delTableBtn = document.createElement('button');
    delTableBtn.type = 'button';
    delTableBtn.className = 'danger';
    delTableBtn.title = '删除整个表格';
    delTableBtn.innerHTML = `${iconSvg('trash', 13)}<span>删表</span>`;
    delTableBtn.addEventListener('mousedown', (e) => {
      // 只响应鼠标左键，右键、中键和 Control+点击不改动删表确认状态。
      if (e.button !== 0 || e.ctrlKey) return;
      e.preventDefault();
      const target = this.selectedTable();
      if (!target) {
        this.hide();
        return;
      }
      if (!this.matchesDeleteTarget(target)) {
        this.deleteTarget = target;
        delTableBtn.classList.add('confirming');
        delTableBtn.innerHTML = `${iconSvg('trash', 13)}<span>确认删表？</span>`;
        window.clearTimeout(this.confirmTimer);
        this.confirmTimer = window.setTimeout(() => {
          this.resetDeleteConfirm();
        }, 2500);
        return;
      }
      this.resetDeleteConfirm();
      this.editor.chain().focus().deleteTable().run();
      this.hide();
    });
    this.deleteBtn = delTableBtn;
    this.el.appendChild(delTableBtn);
  }

  public update(): void {
    if (!this.editor.isActive('table')) {
      this.hide();
      return;
    }
    if (this.deleteTarget && !this.matchesDeleteTarget(this.selectedTable())) {
      this.resetDeleteConfirm();
    }
    const { from } = this.editor.state.selection;
    const domAt = this.editor.view.domAtPos(from);
    const node = domAt.node.nodeType === 1 ? (domAt.node as HTMLElement) : domAt.node.parentElement;
    const table = node?.closest('table');
    if (!table) {
      this.hide();
      return;
    }

    const rect = table.getBoundingClientRect();
    // 表格整体滚出可视区外时自动隐藏
    if (rect.bottom < 46 || rect.top > window.innerHeight - 10) {
      this.hide();
      return;
    }

    this.el.style.visibility = 'hidden';
    this.el.classList.remove('hidden');
    const barRect = this.el.getBoundingClientRect();
    const barW = barRect.width || 360;
    const barH = barRect.height || 36;

    // 表格顶部滚出编辑区上方时，操作条贴在安全顶边居中悬浮
    const rawTop = rect.top < 52 ? 50 : Math.max(50, rect.top - barH - 8);
    const top = Math.min(rawTop, Math.max(50, window.innerHeight - barH - 10));
    const left = Math.max(12, Math.min(rect.left + rect.width / 2 - barW / 2, window.innerWidth - barW - 12));

    this.el.style.top = `${Math.round(top)}px`;
    this.el.style.left = `${Math.round(left)}px`;
    this.el.style.visibility = '';
  }

  public hide(): void {
    this.resetDeleteConfirm();
    this.el.classList.add('hidden');
  }

  public destroy(): void {
    window.clearTimeout(this.confirmTimer);
    this.confirmTimer = undefined;
  }
}

type FormatKey = 'bold' | 'italic' | 'strike' | 'code' | 'link' | 'quote';

export class BubbleToolbarController {
  private el: HTMLElement;
  private editor: Editor;
  private mainRow: HTMLElement;
  private linkRow: HTMLElement;
  private linkInput: HTMLInputElement;
  private linkClearBtn: HTMLButtonElement;
  private linkOpenBtn: HTMLButtonElement;
  private formatButtons = new Map<FormatKey, HTMLButtonElement>();
  private linkEditing = false;
  private savedRange: { from: number; to: number } | null = null;
  private hadLinkOnOpen = false;
  private onDocMouseDown: (e: MouseEvent) => void;

  constructor(
    barEl: HTMLElement,
    editor: Editor,
    callbacks: { onCard: (text: string) => void; onOpenLink?: (href: string) => void }
  ) {
    this.el = barEl;
    this.editor = editor;
    this.el.innerHTML = '';

    // 主工具条容器（保持按钮引用，点击格式按钮可连点叠加并实时高亮）
    this.mainRow = document.createElement('div');
    this.mainRow.className = 'bubble-main-row';
    this.mainRow.style.display = 'contents';

    // 提示文案里的修饰键跟随平台：macOS 用 ⌘，其余平台用 Ctrl。
    const modKey = isMac() ? '⌘' : 'Ctrl';
    const formatItems: Array<{
      key: Exclude<FormatKey, 'link'>;
      icon: IconName;
      title: string;
      run: () => void;
    }> = [
      { key: 'bold', icon: 'bold', title: `加粗 (${modKey}+B)`, run: () => this.editor.chain().focus().toggleBold().run() },
      { key: 'italic', icon: 'italic', title: `斜体 (${modKey}+I)`, run: () => this.editor.chain().focus().toggleItalic().run() },
      { key: 'strike', icon: 'strike', title: '删除线', run: () => this.editor.chain().focus().toggleStrike().run() },
      { key: 'code', icon: 'code', title: '行内代码', run: () => this.editor.chain().focus().toggleCode().run() },
      { key: 'quote', icon: 'quote', title: `引用块 (${modKey}+Shift+B)`, run: () => this.toggleQuote() },
    ];

    for (const item of formatItems) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.title = item.title;
      btn.setAttribute('aria-label', item.title);
      btn.innerHTML = iconSvg(item.icon, 14);
      btn.addEventListener('mousedown', (e) => {
        // 只响应鼠标左键，右键按下不改动正文格式。
        if (e.button !== 0) return;
        e.preventDefault();
        item.run();
        this.syncActiveStates();
      });
      this.formatButtons.set(item.key, btn);
      this.mainRow.appendChild(btn);
    }

    const sep = document.createElement('span');
    sep.className = 'bar-sep';
    sep.setAttribute('aria-hidden', 'true');
    this.mainRow.appendChild(sep);

    const linkBtn = document.createElement('button');
    linkBtn.type = 'button';
    linkBtn.title = '插入或编辑链接';
    linkBtn.setAttribute('aria-label', '插入或编辑链接');
    linkBtn.innerHTML = iconSvg('link', 14);
    linkBtn.addEventListener('mousedown', (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      this.enterLinkMode();
    });
    this.formatButtons.set('link', linkBtn);
    this.mainRow.appendChild(linkBtn);

    // 选区落在链接上时出现的克制小按钮，用 click 打开，方便不熟悉快捷键的用户。
    const linkOpenBtn = document.createElement('button');
    linkOpenBtn.type = 'button';
    linkOpenBtn.title = '打开链接';
    linkOpenBtn.setAttribute('aria-label', '打开链接');
    linkOpenBtn.className = 'hidden';
    linkOpenBtn.innerHTML = `${iconSvg('external', 13)}<span>打开</span>`;
    linkOpenBtn.addEventListener('mousedown', (e) => {
      if (e.button === 0) e.preventDefault();
    });
    linkOpenBtn.addEventListener('click', () => {
      const href = String(this.editor.getAttributes('link').href || '');
      if (!href) return;
      this.hide();
      callbacks.onOpenLink?.(href);
    });
    this.linkOpenBtn = linkOpenBtn;
    this.mainRow.appendChild(linkOpenBtn);

    const cardBtn = document.createElement('button');
    cardBtn.type = 'button';
    cardBtn.title = '用选中文字生成分享卡片';
    cardBtn.innerHTML = `${iconSvg('card', 14)}<span>金句卡</span>`;
    cardBtn.addEventListener('mousedown', (e) => {
      // 只保住编辑器焦点和选区；弹窗放到松手后的 click 再打开，避免随后的松手被当成点了遮罩。
      if (e.button === 0) e.preventDefault();
    });
    cardBtn.addEventListener('click', () => {
      const { selection, doc } = this.editor.state;
      if (selection.empty || !(selection instanceof TextSelection)) {
        this.hide();
        return;
      }
      const selected = doc.textBetween(selection.from, selection.to, '\n', plainLeafText);
      if (!selected.trim()) {
        this.hide();
        return;
      }
      this.hide();
      callbacks.onCard(selected);
    });
    this.mainRow.appendChild(cardBtn);

    // 内联链接输入行（彻底替代 window.prompt）
    this.linkRow = document.createElement('div');
    this.linkRow.className = 'bubble-link-row hidden';

    this.linkInput = document.createElement('input');
    this.linkInput.type = 'url';
    this.linkInput.placeholder = 'https://...';
    this.linkInput.setAttribute('aria-label', '链接地址');

    const okBtn = document.createElement('button');
    okBtn.type = 'button';
    okBtn.className = 'active';
    okBtn.title = '应用链接 (Enter)';
    okBtn.innerHTML = `${iconSvg('check', 13)}<span>确定</span>`;

    this.linkClearBtn = document.createElement('button');
    this.linkClearBtn.type = 'button';
    this.linkClearBtn.className = 'danger hidden';
    this.linkClearBtn.title = '清除链接';
    this.linkClearBtn.textContent = '清除链接';

    const cancelBtn = document.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.title = '取消 (Esc)';
    cancelBtn.textContent = '取消';

    this.linkRow.append(this.linkInput, okBtn, this.linkClearBtn, cancelBtn);
    this.el.append(this.mainRow, this.linkRow);

    okBtn.addEventListener('mousedown', (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      this.applyLink();
    });
    this.linkClearBtn.addEventListener('mousedown', (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      this.removeLink();
    });
    cancelBtn.addEventListener('mousedown', (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      this.exitLinkMode(true);
    });

    this.linkRow.addEventListener('keydown', (e) => {
      if (!this.linkEditing) return;
      e.stopPropagation();
      if (e.key === 'Escape') {
        e.preventDefault();
        this.exitLinkMode(true);
      } else if (e.key === 'Enter' && e.target === this.linkInput) {
        e.preventDefault();
        this.applyLink();
      }
    });

    // 在链接编辑态下点击气泡外部时自动收起
    this.onDocMouseDown = (e: MouseEvent) => {
      if (!this.linkEditing) return;
      const target = e.target as Node | null;
      if (target && this.el.contains(target)) return;
      this.hide();
    };
    document.addEventListener('mousedown', this.onDocMouseDown);

  }

  /** 切换当前选区所在段落的引用块；仅富文本可编辑状态生效，沿用 mousedown 防失焦与可撤销事务 */
  private toggleQuote(): void {
    if (this.editor.isDestroyed || !this.editor.isEditable) return;
    this.editor.chain().focus().toggleBlockquote().run();
  }

  private syncActiveStates(): void {
    const keys: FormatKey[] = ['bold', 'italic', 'strike', 'code', 'link', 'quote'];
    for (const k of keys) {
      const btn = this.formatButtons.get(k);
      if (!btn) continue;
      // 引用块是块级节点 blockquote，其余为行内标记
      const active = k === 'quote' ? this.editor.isActive('blockquote') : this.editor.isActive(k);
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-pressed', String(active));
    }
    this.linkOpenBtn?.classList.toggle('hidden', !this.editor.isActive('link'));
  }

  private enterLinkMode(): void {
    const { from, to } = this.editor.state.selection;
    this.savedRange = { from, to };
    this.hadLinkOnOpen = this.editor.isActive('link');
    const prevHref = String(this.editor.getAttributes('link').href || '');

    this.linkEditing = true;
    this.linkInput.value = prevHref;
    this.linkClearBtn.classList.toggle('hidden', !this.hadLinkOnOpen);
    this.mainRow.classList.add('hidden');
    this.linkRow.classList.remove('hidden');

    this.positionAt(from, to);
    this.linkInput.focus();
    if (prevHref) {
      this.linkInput.select();
    }
  }

  private exitLinkMode(refocusEditor: boolean): void {
    const range = this.savedRange;
    this.linkEditing = false;
    this.linkRow.classList.add('hidden');
    this.mainRow.classList.remove('hidden');

    if (refocusEditor) {
      if (range) {
        this.editor.chain().focus().setTextSelection(range).run();
      } else {
        this.editor.commands.focus();
      }
      this.update();
    }
  }

  private normalizeUrl(raw: string): string {
    // 先看首段，避免把目录中的文件名当成域名。
    const host = raw.split(/[/?#]/, 1)[0];
    if (/\.(?:md|markdown|mdown|txt|html?|pdf|docx?)$/i.test(host)) return raw;
    const domain = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}(?::\d{1,5})?$/i;
    return domain.test(host) ? `https://${raw}` : raw;
  }

  private applyLink(): void {
    const raw = this.linkInput.value.trim();
    const range = this.savedRange;
    if (!raw) {
      if (this.hadLinkOnOpen) {
        this.removeLink();
      } else {
        this.exitLinkMode(true);
      }
      return;
    }

    const href = this.normalizeUrl(raw);
    const chain = this.editor.chain();
    if (range) {
      chain.setTextSelection(range);
    }
    if (!chain.setLink({ href }).run()) {
      this.linkInput.setCustomValidity('无法应用链接，请检查地址');
      this.linkInput.reportValidity();
      this.linkInput.setCustomValidity('');
      return;
    }
    this.exitLinkMode(true);
  }

  private removeLink(): void {
    const range = this.savedRange;
    const chain = this.editor.chain().focus();
    if (range) {
      chain.setTextSelection(range);
    }
    chain.extendMarkRange('link').unsetLink().run();
    this.exitLinkMode(true);
  }

  private positionAt(from: number, to: number): void {
    const { view } = this.editor;
    const start = view.coordsAtPos(from);
    const end = view.coordsAtPos(to);

    let selTop = Math.min(start.top, end.top);
    let selBottom = Math.max(start.bottom, end.bottom);
    let midX = (start.left + end.left) / 2;

    const domSel = window.getSelection();
    if (domSel && domSel.rangeCount > 0) {
      const rRect = domSel.getRangeAt(0).getBoundingClientRect();
      if (rRect.width > 0 || rRect.height > 0) {
        selTop = rRect.top;
        selBottom = rRect.bottom;
        midX = rRect.left + rRect.width / 2;
      }
    }

    this.el.style.visibility = 'hidden';
    this.el.classList.remove('hidden');
    const barRect = this.el.getBoundingClientRect();
    const barW = barRect.width || 240;
    const barH = barRect.height || 36;

    const left = Math.max(12, Math.min(midX - barW / 2, window.innerWidth - barW - 12));
    // 选区上方扣除顶栏 40px 后的可用空间不足 48px 时智能翻转到下方
    const spaceAbove = selTop - 40;
    let top = spaceAbove < 48 ? selBottom + 8 : selTop - barH - 8;
    if (top + barH > window.innerHeight - 12) {
      top = Math.max(46, selTop - barH - 8);
    }
    top = Math.max(46, Math.min(top, window.innerHeight - barH - 12));

    this.el.style.top = `${Math.round(top)}px`;
    this.el.style.left = `${Math.round(left)}px`;
    this.el.style.visibility = '';
  }

  public update(): void {
    if (this.linkEditing) return;
    const { state } = this.editor;
    const { from, to, empty } = state.selection;
    if (
      empty ||
      !(state.selection instanceof TextSelection) ||
      this.editor.isActive('codeBlock') ||
      this.editor.isActive('table')
    ) {
      this.hide();
      return;
    }
    this.syncActiveStates();
    this.positionAt(from, to);
  }

  public hide(): void {
    this.linkEditing = false;
    this.savedRange = null;
    this.linkRow.classList.add('hidden');
    this.mainRow.classList.remove('hidden');
    this.linkOpenBtn?.classList.add('hidden');
    this.el.classList.add('hidden');
  }

  public destroy(): void {
    document.removeEventListener('mousedown', this.onDocMouseDown);
  }
}
