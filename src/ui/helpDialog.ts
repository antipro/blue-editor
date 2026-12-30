// F1 帮助速查：分组说明卡片、关键词过滤与一键直达

import { HELP_GROUPS as catalog, formatShortcut, type CatalogCard } from './helpCatalog';
import { iconSvg, type IconName } from '../utils/icons';
import { $ } from './dom';
import { copyProjectRecommendation, openProjectRepo } from './projectShare';
import type { SidebarPane, SidebarOptions } from './sidebarState';
import type { PublishTab } from './publishDialog';

export type HelpGroup = 'write' | 'focus' | 'publish' | 'efficiency';

export interface HelpDialogDeps {
  showToast: (message: string) => void;
  toggleSourceMode: () => void;
  toggleSplitPane: (force?: boolean) => void;
  toggleImmersive: () => void;
  togglePeek: () => void;
  openFindBar: () => void;
  setFocusMode: (on: boolean) => void;
  isFocusMode: () => boolean;
  setTypewriterMode: (on: boolean) => void;
  isTypewriterMode: () => boolean;
  stepEditorFontSize: (delta: number) => void;
  runCnTypography: () => void;
  toggleSidebar: (force?: boolean, persist?: boolean) => void;
  toggleEditorFullWidth: () => void;
  openPublishDialog: (tab: PublishTab) => void;
  openSettingsDialog: (tab?: 'appearance' | 'writing' | 'about') => Promise<void>;
  createTab: () => void;
  /** byUser 标记用户主动切页（包括不写入偏好的入口），后台恢复收尾不得再改回旧页签 */
  switchSidebarPane: (pane: SidebarPane, opts?: SidebarOptions & { byUser?: boolean }) => void;
  openCmdPalette: (query?: string) => void;
  openHistoryDialog: () => void;
  openUpdateDialog: (force?: boolean) => Promise<void>;
}

let deps: HelpDialogDeps | null = null;
let activeGroup: HelpGroup = 'write';

function d(): HelpDialogDeps {
  if (!deps) throw new Error('帮助弹窗尚未初始化');
  return deps;
}

export function initHelpDialog(next: HelpDialogDeps): void {
  deps = next;
}

function closeHelp(): void {
  $<HTMLDialogElement>('help-dialog').close();
}

interface HelpCard {
  icon: IconName;
  name: string;
  desc: string;
  kbd?: string;
  searchText: string;
  /** 一键直达动作 */
  try?: () => void;
  tryLabel?: string;
}

const actions: Partial<Record<typeof catalog[HelpGroup][number]['id'], () => void>> = {
  source: () => { d().toggleSourceMode(); },
  split: () => { d().toggleSplitPane(true); },
  find: () => { d().openFindBar(); },
  immersive: () => { d().toggleImmersive(); },
  outline: () => { d().togglePeek(); },
  focus: () => { d().setFocusMode(!d().isFocusMode()); },
  typewriter: () => { d().setTypewriterMode(!d().isTypewriterMode()); },
  zoom: () => { d().stepEditorFontSize(1); },
  cnFix: () => { d().runCnTypography(); },
  sidebar: () => { d().toggleSidebar(); },
  width: () => { d().toggleEditorFullWidth(); },
  wechat: () => { d().openPublishDialog('wechat'); },
  quote: () => { d().openPublishDialog('card'); },
  export: () => { d().openPublishDialog('export'); },
  epub: () => { d().openPublishDialog('export'); },
  settings: () => { void d().openSettingsDialog(); },
  css: () => { void d().openSettingsDialog('appearance'); },
  newTab: () => { d().createTab(); },
  search: () => { d().toggleSidebar(true, false); d().switchSidebarPane('search', { persist: false, autoFocus: true, byUser: true }); },
  command: () => { d().openCmdPalette(); },
  history: () => { d().openHistoryDialog(); },
  themes: () => { d().openCmdPalette('皮肤'); },
  update: () => { void d().openUpdateDialog(true); },
};

function bindCard(card: CatalogCard): HelpCard {
  const action = actions[card.id as keyof typeof actions];
  const keys = card.shortcutIds?.map(id => formatShortcut(id)).join(' / ');
  const kbd = card.id === 'copy' ? `源码模式下 ${keys}` : keys;
  const text = `${card.name} ${card.desc} ${kbd || ''}`;
  return {
    ...card,
    searchText: [text, text.replaceAll('Ctrl/⌘', 'Ctrl'), text.replaceAll('Ctrl/⌘', '⌘').replaceAll('+Alt+', '+Option+')]
      .join(' ').toLowerCase(),
    kbd,
    try: action && (() => { closeHelp(); action(); }),
  };
}

const HELP_GROUPS = {
  write: catalog.write.map(bindCard), focus: catalog.focus.map(bindCard),
  publish: catalog.publish.map(bindCard), efficiency: catalog.efficiency.map(bindCard),
};

function renderHelpCards(): void {
  const filter = $<HTMLInputElement>('help-filter').value.trim().toLowerCase();
  let total = 0;
  (Object.keys(HELP_GROUPS) as HelpGroup[]).forEach((key) => {
    const pane = $(`help-pane-${key}`);
    pane.innerHTML = '';
    const grid = document.createElement('div');
    grid.className = 'help-grid';
    const cards = HELP_GROUPS[key].filter((c) =>
      !filter || c.searchText.includes(filter)
    );
    for (const card of cards) {
      total += 1;
      const el = document.createElement('div');
      el.className = 'help-card';
      const top = document.createElement('div');
      top.className = 'help-card-top';
      const iconEl = document.createElement('span');
      iconEl.className = 'help-card-icon';
      iconEl.innerHTML = iconSvg(card.icon, 15);
      const nameEl = document.createElement('span');
      nameEl.className = 'help-card-name';
      nameEl.textContent = card.name;
      top.append(iconEl, nameEl);
      const desc = document.createElement('p');
      desc.className = 'help-card-desc';
      desc.textContent = card.desc;
      const bottom = document.createElement('div');
      bottom.className = 'help-card-bottom';
      if (card.kbd) {
        const kbd = document.createElement('kbd');
        kbd.textContent = card.kbd;
        bottom.appendChild(kbd);
      }
      if (card.try) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'help-try';
        btn.textContent = card.tryLabel || '试一下';
        btn.addEventListener('click', card.try);
        bottom.appendChild(btn);
      }
      el.append(top, desc, bottom);
      grid.appendChild(el);
    }
    pane.appendChild(grid);
    pane.classList.toggle('hidden', filter ? cards.length === 0 : key !== activeGroup);
  });
  $('help-empty').classList.toggle('hidden', total > 0);
}

export function openHelpDialog(): void {
  const dlg = $<HTMLDialogElement>('help-dialog');
  $<HTMLInputElement>('help-filter').value = '';
  activeGroup = 'write';
  switchHelpTab('write');
  renderHelpCards();
  dlg.showModal();
  $<HTMLInputElement>('help-filter').focus();
}

export function switchHelpTab(name: HelpGroup): void {
  activeGroup = name;
  document.querySelectorAll('.htab').forEach((btn) => {
    const active = (btn as HTMLElement).dataset.help === name;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-selected', String(active));
  });
  renderHelpCards();
}

/** 绑定关键词过滤与分类标签（main 的 bindEvents 调用一次） */
export function bindHelpDialogEvents(): void {
  $('help-star').addEventListener('click', () => void openProjectRepo());
  $('help-share').addEventListener('click', () => void copyProjectRecommendation(d().showToast));
  $<HTMLInputElement>('help-filter').addEventListener('input', renderHelpCards);
  document.querySelectorAll<HTMLElement>('.htab').forEach((btn) => {
    btn.addEventListener('click', () => switchHelpTab(btn.dataset.help as HelpGroup));
  });
}
