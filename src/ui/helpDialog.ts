// F1 帮助速查：分组说明卡片、关键词过滤与一键直达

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
  switchSidebarPane: (pane: SidebarPane, opts?: SidebarOptions) => void;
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
  /** 一键直达动作 */
  try?: () => void;
  tryLabel?: string;
}

const HELP_GROUPS: Record<HelpGroup, HelpCard[]> = {
  write: [
    { icon: 'edit', name: '真·所见即所得', desc: '直接在页面上打字就是最终排版效果，大文档秒开、输入零卡顿，不用切来切去预览。' },
    { icon: 'plus', name: '斜杠插入块', desc: '空行敲 / 可插入标题、表格、代码块、公式、提示框等。快捷键：Ctrl/⌘+Shift+7 有序列表、Ctrl/⌘+Shift+8 无序列表、Ctrl/⌘+Shift+9 任务清单、Ctrl/⌘+Shift+B 引用块。', kbd: '/' },
    { icon: 'h3', name: '标题级别修改', desc: '敲 /h1～/h6 可设对应级别标题；改级别用 Ctrl/⌘+Alt+1～6，或在标题开头按 Backspace 逐级退回（H6 退到正文）；Ctrl/⌘+Alt+0 转为正文段落。', kbd: 'Ctrl/⌘+Alt+1～6' },
    { icon: 'bold', name: '选中文字快捷浮条', desc: '选中一段文字会浮出小工具条，一键加粗、斜体、删除线、行内代码、引用块、插链接或生成金句卡片。Ctrl/⌘+Shift+S 在正文里是删除线，在正文外或源码模式下才是另存为。' },
    { icon: 'table', name: '表格悬浮操作条', desc: '鼠标点进表格任意单元格，上方浮现操作条，可增删行列、删表格，编辑就像表格软件一样顺手。' },
    { icon: 'image', name: '图片粘贴与缩放', desc: '直接 Ctrl+V 粘贴截图会自动压缩存本地；点中图片拖动右下角手柄即可缩放宽度。' },
    { icon: 'code', name: '源码视图', desc: '在所见即所得和纯 Markdown 源码之间切换，改完切回来立刻渲染。', kbd: 'Ctrl+/', try: () => { closeHelp(); d().toggleSourceMode(); }, tryLabel: '试一下' },
    { icon: 'split', name: '左右分屏对照', desc: '一边写，一边看源码或预览。拖动中线调整左右宽度，双击恢复等宽。选中中线后也能按左右键调整、按回车复位。', kbd: 'Ctrl+\\', try: () => { closeHelp(); d().toggleSplitPane(true); }, tryLabel: '试一下' },
    { icon: 'search', name: '页内查找替换', desc: '在当前文档里查找关键词，逐个或全部替换为新词。', kbd: 'Ctrl+F', try: () => { closeHelp(); d().openFindBar(); }, tryLabel: '试一下' },
  ],
  focus: [
    { icon: 'layout', name: '沉浸模式', desc: '暂时收起侧栏，保留原来的行宽和分屏。宽屏单栏时，在「写作偏好」里选晨雾或书案。专注和打字机可单独开关。', kbd: 'F11', try: () => { closeHelp(); d().toggleImmersive(); } },
    { icon: 'file', name: '大纲目录', desc: '按 Ctrl+J（Mac 用 ⌘J）打开目录。用 ↑ ↓ 选章节或段落，按 Enter 跳转，按 Esc 关闭。', kbd: 'Ctrl+J', try: () => { closeHelp(); d().togglePeek(); } },
    { icon: 'focus', name: '专注模式', desc: '只高亮你正在写的那一段，其余内容柔化淡出，连续打字时顶底栏自动调暗，减少干扰。', try: () => { closeHelp(); d().setFocusMode(!d().isFocusMode()); }, tryLabel: '试一下' },
    { icon: 'typewriter', name: '打字机模式', desc: '打字时光标所在行始终保持在屏幕中央并轻度高亮，写长文不用低头盯着屏幕最底边。', try: () => { closeHelp(); d().setTypewriterMode(!d().isTypewriterMode()); }, tryLabel: '试一下' },
    { icon: 'typography', name: '自由缩放字号', desc: '按住 Ctrl/⌘ 滚轮，或按 Ctrl/⌘+= / Ctrl/⌘+- 调节正文字号，Ctrl/⌘+0 恢复默认 15.5。正文内可调 11～32 像素；设置中心字号滑块为 12～28 像素（步进 0.5）。', kbd: 'Ctrl+滚轮', try: () => { closeHelp(); d().stepEditorFontSize(1); }, tryLabel: '放大试试' },
    { icon: 'check', name: '中文排版管家', desc: '一键自动修正中英文空格与标点（如「中文English」→「中文 English」），支持 Ctrl+Z 整批撤回。', kbd: 'Ctrl+Shift+T', try: () => { closeHelp(); d().runCnTypography(); }, tryLabel: '试一下' },
    { icon: 'sidebar', name: '侧栏 / 大纲', desc: '左侧文件树浏览与管理本地笔记，大纲页按标题快速跳转到文档任意位置。', kbd: 'Ctrl+B', try: () => { closeHelp(); d().toggleSidebar(); }, tryLabel: '打开' },
    { icon: 'layout', name: '侧栏与写作偏好', desc: '拖动侧栏右缘调宽，双击复位。底栏「写作偏好」可调版心：紧凑 680、适中 780、宽敞 1080 像素，也能在 560～1600 像素之间自定义（步进 20）或铺满全宽。', try: () => { closeHelp(); d().toggleEditorFullWidth(); }, tryLabel: '试全宽' },
  ],
  publish: [
    { icon: 'publish', name: '一稿多发', desc: '同一篇文章一键复制成公众号（内联样式+外链脚注）、知乎、掘金的格式，到目标平台直接粘贴。', kbd: 'Ctrl+Shift+C', try: () => { closeHelp(); d().openPublishDialog('wechat'); }, tryLabel: '打开' },
    { icon: 'card', name: '金句分享卡片', desc: '选中一段金句一键生成 2× 高清分享图，6 套精品皮肤风格适配小红书 / 朋友圈。', try: () => { closeHelp(); d().openPublishDialog('card'); }, tryLabel: '打开' },
    { icon: 'file', name: '免依赖导出', desc: '不用装 Pandoc / WPS / Word，直接导出 Word (.docx)、无页眉页脚 A4 PDF (.pdf)、单文件 HTML；桌面版还能把整篇文档导出为桌面版或手机版高清长图，复制图片或保存 PNG 都很方便。', try: () => { closeHelp(); d().openPublishDialog('export'); }, tryLabel: '打开' },
    { icon: 'file', name: '打印当前文档', desc: '自动按当前排版样式与印刷配色打印，图表清晰，源码模式下也能直接使用。', kbd: 'Ctrl/⌘+P' },
    { icon: 'copy', name: '专业复制', desc: '代码块右上角可复制纯代码；复制选中文字为精确 Markdown，可在命令面板搜「复制选区为 Markdown」，或在源码模式下按 Ctrl/⌘+Alt+C。富文本正文里 Ctrl+Alt+C 已被代码块快捷键占用。', kbd: '源码模式下 Ctrl/⌘+Alt+C' },
  ],
  efficiency: [
    { icon: 'settings', name: '设置中心', desc: '一个地方管理皮肤、跟随系统深浅色、字号行距、自定义 CSS 主题与更新偏好，随时按 Ctrl+, 打开。', kbd: 'Ctrl+,', try: () => { closeHelp(); void d().openSettingsDialog(); }, tryLabel: '打开' },
    { icon: 'code', name: '自定义 CSS 主题', desc: '把 .css 放进本机 themes 目录，或直接在设置中心插入代码片段微调外观；写坏了可用命令面板一键重置。', try: () => { closeHelp(); void d().openSettingsDialog('appearance'); }, tryLabel: '去设置' },
    { icon: 'refresh', name: 'CSS 急救重置', desc: '自定义 CSS 写坏导致界面不可用时，按 Windows Ctrl+Alt+Shift+0 或 macOS ⌘⌥⇧0，无需进设置即可清空外部主题与内联 CSS。', kbd: 'Ctrl+Alt+Shift+0' },
    { icon: 'filePlus', name: '多标签页', desc: '顶部可以同时打开多篇文档，点标签切换，标签上的小圆点表示有未保存修改。', kbd: 'Ctrl+N', try: () => { closeHelp(); d().createTab(); }, tryLabel: '新建' },
    { icon: 'search', name: '搜索整个文件夹', desc: '输入关键词后按回车，点击结果就能跳到对应位置。', kbd: 'Ctrl+Shift+F', try: () => { closeHelp(); d().toggleSidebar(true, false); d().switchSidebarPane('search', { persist: false, autoFocus: true }); }, tryLabel: '试一下' },
    { icon: 'command', name: '万能命令面板', desc: '所有功能都在这一个框里：输入命令名、文件名或皮肤名（支持实时预览），回车即可执行。', kbd: 'Ctrl+K / Ctrl+Shift+P', try: () => { closeHelp(); d().openCmdPalette(); }, tryLabel: '打开' },
    { icon: 'history', name: '版本时光机', desc: '写作时定期留档，手动保存和关闭时保留最新版本。可以对比改动、一键恢复，也能按 Ctrl+Z 撤回。', try: () => { closeHelp(); d().openHistoryDialog(); }, tryLabel: '打开' },
    { icon: 'palette', name: '6 套精品皮肤切换', desc: '青瓷 / 笺纸 / 刊物 / 深靛 / 玄石 / 松烟，支持右下角调色盘悬停预览、一键明暗切换与跟随系统深浅色。', kbd: 'Ctrl+Shift+D', try: () => { closeHelp(); d().openCmdPalette('皮肤'); }, tryLabel: '切皮肤' },
    { icon: 'external', name: '在线更新 + 手动兜底', desc: '点击底部版本号或按 Ctrl+K 搜「检查更新」随时核验；自动更新失效时无缝切换至手动下载安装。', try: () => { closeHelp(); void d().openUpdateDialog(true); }, tryLabel: '检查更新' },
  ],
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
      !filter || `${c.name} ${c.desc} ${c.kbd || ''}`.toLowerCase().includes(filter)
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
