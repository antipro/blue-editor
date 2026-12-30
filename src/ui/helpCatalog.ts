import type { IconName } from '../utils/icons';

type Group = 'write' | 'focus' | 'publish' | 'efficiency';
interface Shortcut {
  group: Group;
  label: string;
  scope: string;
  chords: readonly (readonly string[])[];
}

export const SHORTCUTS = {
  slash: { group: 'write', label: '斜杠插入块', scope: '正文空行', chords: [['/']] },
  heading: { group: 'write', label: '标题级别修改', scope: '富文本正文', chords: [['Mod', 'Alt', '1～6']] },
  source: { group: 'write', label: '源码视图', scope: '全局', chords: [['Mod', '/']] },
  split: { group: 'write', label: '左右分屏对照', scope: '全局', chords: [['Mod', '\\']] },
  find: { group: 'write', label: '页内查找替换', scope: '全局', chords: [['Mod', 'F']] },
  immersive: { group: 'focus', label: '沉浸模式', scope: '全局', chords: [['F11']] },
  outline: { group: 'focus', label: '大纲目录', scope: '全局', chords: [['Mod', 'J']] },
  zoom: { group: 'focus', label: '自由缩放字号', scope: '全局', chords: [['Mod', '滚轮']] },
  cnFix: { group: 'focus', label: '中文排版管家', scope: '富文本正文', chords: [['Mod', 'Shift', 'T']] },
  sidebar: { group: 'focus', label: '切换左栏', scope: '富文本正文外', chords: [['Mod', 'B']] },
  wechat: { group: 'publish', label: '发布 / 导出', scope: '全局', chords: [['Mod', 'Shift', 'C']] },
  print: { group: 'publish', label: '打印当前文档', scope: '全局', chords: [['Mod', 'P']] },
  copy: { group: 'publish', label: '复制 Markdown 源码', scope: '源码模式', chords: [['Mod', 'Alt', 'C']] },
  settings: { group: 'efficiency', label: '设置中心', scope: '全局', chords: [['Mod', ',']] },
  reset: { group: 'efficiency', label: 'CSS 急救重置', scope: '全局', chords: [['Mod', 'Alt', 'Shift', '0']] },
  newTab: { group: 'efficiency', label: '新建标签页', scope: '全局', chords: [['Mod', 'N']] },
  search: { group: 'efficiency', label: '搜索整个文件夹', scope: '全局', chords: [['Mod', 'Shift', 'F']] },
  command: { group: 'efficiency', label: '万能命令面板', scope: '全局', chords: [['Mod', 'K'], ['Mod', 'Shift', 'P']] },
  themes: { group: 'efficiency', label: '切换浅色和深色模式', scope: '全局', chords: [['Mod', 'Shift', 'D']] },
  bold: { group: 'write', label: '加粗', scope: '富文本正文', chords: [['Mod', 'B']] },
  strike: { group: 'write', label: '删除线', scope: '富文本正文', chords: [['Mod', 'Shift', 'S']] },
  saveAs: { group: 'efficiency', label: '另存为', scope: '正文外或源码模式', chords: [['Mod', 'Shift', 'S']] },
  code: { group: 'write', label: '代码块', scope: '富文本正文', chords: [['Mod', 'Alt', 'C']] },
  ordered: { group: 'write', label: '有序列表', scope: '富文本正文', chords: [['Mod', 'Shift', '7']] },
  bullet: { group: 'write', label: '无序列表', scope: '富文本正文', chords: [['Mod', 'Shift', '8']] },
  tasks: { group: 'write', label: '任务清单', scope: '富文本正文', chords: [['Mod', 'Shift', '9']] },
  block: { group: 'write', label: '引用块', scope: '富文本正文', chords: [['Mod', 'Shift', 'B']] },
  paragraph: { group: 'write', label: '转为正文段落', scope: '富文本正文', chords: [['Mod', 'Alt', '0']] },
  back: { group: 'write', label: '降低标题级别', scope: '标题开头', chords: [['Backspace']] },
  paste: { group: 'write', label: '粘贴', scope: '富文本正文', chords: [['Mod', 'V']] },
  pastePlain: { group: 'write', label: '粘贴为纯文本', scope: '富文本正文', chords: [['Mod', 'Shift', 'V']] },
  undo: { group: 'write', label: '撤销', scope: '编辑区', chords: [['Mod', 'Z']] },
  open: { group: 'efficiency', label: '打开文件', scope: '全局', chords: [['Mod', 'O']] },
  save: { group: 'efficiency', label: '保存', scope: '全局', chords: [['Mod', 'S']] },
  close: { group: 'efficiency', label: '关闭标签页', scope: '全局', chords: [['Mod', 'W']] },
  help: { group: 'efficiency', label: '使用帮助', scope: '全局', chords: [['F1']] },
  larger: { group: 'focus', label: '放大字号', scope: '全局', chords: [['Mod', '=']] },
  smaller: { group: 'focus', label: '缩小字号', scope: '全局', chords: [['Mod', '-']] },
  normal: { group: 'focus', label: '恢复默认字号', scope: '全局', chords: [['Mod', '0']] },
  rename: { group: 'efficiency', label: '重命名', scope: '文件树', chords: [['F2']] },
  deleteFile: { group: 'efficiency', label: '删除', scope: '文件树', chords: [['Delete']] },
  escape: { group: 'focus', label: '关闭目录', scope: '大纲目录', chords: [['Esc']] },
  enter: { group: 'focus', label: '跳转', scope: '大纲目录', chords: [['Enter']] },
  up: { group: 'focus', label: '上一项', scope: '大纲目录', chords: [['↑']] },
  down: { group: 'focus', label: '下一项', scope: '大纲目录', chords: [['↓']] },
} as const satisfies Record<string, Shortcut>;

type ShortcutId = keyof typeof SHORTCUTS;
export function formatShortcut(id: ShortcutId, platform: 'windows' | 'mac' | 'both' = 'both'): string {
  const mod = platform === 'mac' ? '⌘' : platform === 'windows' ? 'Ctrl' : 'Ctrl/⌘';
  return SHORTCUTS[id].chords.map(keys => keys.map(key =>
    key === 'Mod' ? mod : key === 'Alt' && platform === 'mac' ? 'Option' : key
  ).join('+')).join(' / ');
}

export interface CatalogCard {
  id: string;
  icon: IconName;
  name: string;
  desc: string;
  shortcutIds?: readonly ShortcutId[];
  tryLabel?: string;
}

export const HELP_GROUPS = {
  write: [
    { id: 'wysiwyg', icon: 'edit', name: '真·所见即所得', desc: '直接在页面上打字就是最终排版效果，大文档秒开、输入零卡顿，不用切来切去预览。' },
    { id: 'slash', icon: 'plus', name: '斜杠插入块', desc: `空行敲 / 可插入标题、表格、代码块、公式、提示框等。快捷键：${formatShortcut('ordered')} 有序列表、${formatShortcut('bullet')} 无序列表、${formatShortcut('tasks')} 任务清单、${formatShortcut('block')} 引用块。`, shortcutIds: ['slash'] },
    { id: 'heading', icon: 'h3', name: '标题级别修改', desc: `敲 /h1～/h6 可设对应级别标题；改级别用 ${formatShortcut('heading')}，或在标题开头按 Backspace 逐级退回（H6 退到正文）；${formatShortcut('paragraph')} 转为正文段落。`, shortcutIds: ['heading'] },
    { id: 'selection', icon: 'bold', name: '选中文字快捷浮条', desc: `选中一段文字会浮出小工具条，一键加粗、斜体、删除线、行内代码、引用块、插链接或生成金句卡片。${formatShortcut('strike')} 在正文里是删除线，在正文外或源码模式下才是另存为。` },
    { id: 'table', icon: 'table', name: '表格悬浮操作条', desc: '鼠标点进表格任意单元格，上方浮现操作条，可增删行列、删表格，编辑就像表格软件一样顺手。' },
    { id: 'paste', icon: 'image', name: '图片粘贴与缩放', desc: `直接 ${formatShortcut('paste', 'windows')} 粘贴截图会自动压缩存本地；点中图片拖动右下角手柄即可缩放宽度。` },
    { id: 'source', icon: 'code', name: '源码视图', desc: '在所见即所得和纯 Markdown 源码之间切换，改完切回来立刻渲染。', shortcutIds: ['source'], tryLabel: '试一下' },
    { id: 'split', icon: 'split', name: '左右分屏对照', desc: '一边写，一边看源码或预览。拖动中线调整左右宽度，双击恢复等宽。选中中线后也能按左右键调整、按回车复位。', shortcutIds: ['split'], tryLabel: '试一下' },
    { id: 'review', icon: 'edit', name: 'AI 稿件审阅与批注', desc: '点顶栏小锁进入只读审阅，在排版正文中选中文字写批注。在大纲旁切到「批注」，复制修改意见给 AI。外部改稿后可逐处对照，核对完点「标为已阅」。批注只保存在本机，不写入原稿。' },
    { id: 'find', icon: 'search', name: '页内查找替换', desc: '在当前文档里查找关键词，逐个或全部替换为新词。', shortcutIds: ['find'], tryLabel: '试一下' },
  ],
  focus: [
    { id: 'immersive', icon: 'layout', name: '沉浸模式', desc: '暂时收起两侧栏，保留行宽和分屏。宽屏单栏时，在「写作偏好」里选晨雾或书案。专注和打字机可单独开关。', shortcutIds: ['immersive'] },
    { id: 'outline', icon: 'file', name: '大纲目录', desc: `按 ${formatShortcut('outline', 'windows')}（Mac 用 ⌘J）打开目录。用 ↑ ↓ 选章节或段落，按 Enter 跳转，按 Esc 关闭。`, shortcutIds: ['outline'] },
    { id: 'focus', icon: 'focus', name: '专注模式', desc: '只高亮你正在写的那一段，其余内容柔化淡出，连续打字时顶底栏自动调暗，减少干扰。', tryLabel: '试一下' },
    { id: 'typewriter', icon: 'typewriter', name: '打字机模式', desc: '打字时光标所在行始终保持在屏幕中央并轻度高亮，写长文不用低头盯着屏幕最底边。', tryLabel: '试一下' },
    { id: 'zoom', icon: 'typography', name: '自由缩放字号', desc: `按住 Ctrl/⌘ 滚轮，或按 ${formatShortcut('larger')} / ${formatShortcut('smaller')} 调节正文字号，${formatShortcut('normal')} 恢复默认 15.5。正文内可调 11～32 像素；设置中心字号滑块为 12～28 像素（步进 0.5）。`, shortcutIds: ['zoom'], tryLabel: '放大试试' },
    { id: 'cnFix', icon: 'check', name: '中文排版管家', desc: `一键自动修正中英文空格与标点（如「中文English」→「中文 English」），支持 ${formatShortcut('undo', 'windows')} 整批撤回。`, shortcutIds: ['cnFix'], tryLabel: '试一下' },
    { id: 'sidebar', icon: 'sidebar', name: '侧栏 / 大纲', desc: `左侧文件树浏览与管理本地笔记，大纲页按标题快速跳转到文档任意位置。在大纲页点「停靠右侧」，可以一边看文件一边看章节。点「收回左侧」移回来。富文本正文外按 ${formatShortcut('sidebar')} 只切换左栏。`, shortcutIds: ['sidebar'], tryLabel: '切换左栏' },
    { id: 'width', icon: 'layout', name: '侧栏与写作偏好', desc: '拖动侧栏右缘调宽，双击复位。底栏「写作偏好」可调版心：紧凑 680、适中 780、宽敞 1080 像素，也能在 560～1600 像素之间自定义（步进 20）或铺满全宽。', tryLabel: '试全宽' },
  ],
  publish: [
    { id: 'wechat', icon: 'publish', name: '一稿多发', desc: '同一篇文章一键复制成公众号（内联样式+外链脚注）、知乎、掘金的格式，到目标平台直接粘贴。', shortcutIds: ['wechat'], tryLabel: '打开' },
    { id: 'quote', icon: 'card', name: '金句分享卡片', desc: '选中一段金句一键生成 2× 高清分享图，6 套精品皮肤风格适配小红书 / 朋友圈。', tryLabel: '打开' },
    { id: 'multiCard', icon: 'card', name: '多页 3:4 图文卡片', desc: '在「发布 / 导出」的「金句卡」里选「多页图文」，或在命令面板搜「多页图文卡片」。支持自动分页、按二级标题或分隔线分页，可逐页复制和保存，桌面版还能批量导出 PNG。' },
    { id: 'export', icon: 'file', name: '免依赖导出', desc: '不用装 Pandoc / WPS / Word，直接导出 Word (.docx)、无页眉页脚 A4 PDF (.pdf)、单文件 HTML；桌面版还能把整篇文档导出为桌面版或手机版高清长图，复制图片或保存 PNG 都很方便。', tryLabel: '打开' },
    { id: 'epub', icon: 'file', name: '导出 EPUB 电子书', desc: '按标题生成目录，保存后可以离线阅读。', tryLabel: '打开文档导出' },
    { id: 'print', icon: 'file', name: '打印当前文档', desc: '自动按当前排版样式与印刷配色打印，图表清晰，源码模式下也能直接使用。', shortcutIds: ['print'] },
    { id: 'copy', icon: 'copy', name: '专业复制', desc: `代码块右上角可复制纯代码；复制选中文字为精确 Markdown，可在命令面板搜「复制选区为 Markdown」，或在源码模式下按 ${formatShortcut('copy')}。富文本正文里 ${formatShortcut('copy', 'windows')} 已被代码块快捷键占用。`, shortcutIds: ['copy'] },
  ],
  efficiency: [
    { id: 'settings', icon: 'settings', name: '设置中心', desc: `一个地方管理皮肤、跟随系统深浅色、字号行距、自定义 CSS 主题与更新偏好，随时按 ${formatShortcut('settings', 'windows')} 打开。`, shortcutIds: ['settings'], tryLabel: '打开' },
    { id: 'css', icon: 'code', name: '自定义 CSS 主题', desc: '把 .css 放进本机 themes 目录，或直接在设置中心插入代码片段微调外观；写坏了可用命令面板一键重置。', tryLabel: '去设置' },
    { id: 'reset', icon: 'refresh', name: 'CSS 急救重置', desc: `自定义 CSS 写坏导致界面不可用时，按 Windows ${formatShortcut('reset', 'windows')} 或 macOS ⌘⌥⇧0，无需进设置即可清空外部主题与内联 CSS。`, shortcutIds: ['reset'] },
    { id: 'newTab', icon: 'filePlus', name: '多标签页', desc: '顶部可以同时打开多篇文档，点标签切换，标签上的小圆点表示有未保存修改。', shortcutIds: ['newTab'], tryLabel: '新建' },
    { id: 'search', icon: 'search', name: '搜索整个文件夹', desc: '输入关键词后按回车，点击结果就能跳到对应位置。', shortcutIds: ['search'], tryLabel: '试一下' },
    { id: 'command', icon: 'command', name: '万能命令面板', desc: '所有功能都在这一个框里：输入命令名、文件名或皮肤名（支持实时预览），回车即可执行。', shortcutIds: ['command'], tryLabel: '打开' },
    { id: 'history', icon: 'history', name: '版本时光机', desc: `写作时定期留档，手动保存和关闭时保留最新版本。可以对比改动、一键恢复，也能按 ${formatShortcut('undo', 'windows')} 撤回。`, tryLabel: '打开' },
    { id: 'themes', icon: 'palette', name: '6 套精品皮肤切换', desc: '青瓷 / 笺纸 / 刊物 / 深靛 / 玄石 / 松烟，支持右下角调色盘悬停预览、一键明暗切换与跟随系统深浅色。', shortcutIds: ['themes'], tryLabel: '切皮肤' },
    { id: 'update', icon: 'external', name: '在线更新 + 手动兜底', desc: `点击底部版本号或按 ${formatShortcut('command', 'windows')} 搜「检查更新」随时核验；自动更新失效时无缝切换至手动下载安装。`, tryLabel: '检查更新' },
  ],
} as const satisfies Record<Group, readonly CatalogCard[]>;
