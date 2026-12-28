import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { bindHelpDialogEvents, initHelpDialog, openHelpDialog, type HelpDialogDeps } from '../helpDialog';
import { HELP_GROUPS } from '../helpCatalog';

const page = new DOMParser().parseFromString(readFileSync('index.html', 'utf8'), 'text/html');

beforeEach(() => {
  document.body.replaceChildren(...page.body.cloneNode(true).childNodes);
  document.querySelectorAll('dialog').forEach((dialog) => {
    dialog.showModal = () => { dialog.open = true; };
    dialog.close = () => { dialog.open = false; dialog.dispatchEvent(new Event('close')); };
  });
  initHelpDialog({
    showToast: vi.fn(), toggleSourceMode: vi.fn(), toggleSplitPane: vi.fn(), toggleImmersive: vi.fn(), togglePeek: vi.fn(),
    openFindBar: vi.fn(), setFocusMode: vi.fn(), isFocusMode: () => false, setTypewriterMode: vi.fn(), isTypewriterMode: () => false,
    stepEditorFontSize: vi.fn(), runCnTypography: vi.fn(), toggleSidebar: vi.fn(), toggleEditorFullWidth: vi.fn(),
    openPublishDialog: vi.fn(), openSettingsDialog: async () => {}, createTab: vi.fn(), switchSidebarPane: vi.fn(),
    openCmdPalette: vi.fn(), openHistoryDialog: vi.fn(), openUpdateDialog: async () => {},
  } as unknown as HelpDialogDeps);
});

afterEach(() => {
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

it('后续计划说明多标签独立撤销和光标保留的取舍', () => {
  const roadmap = readFileSync('ROADMAP.md', 'utf8');
  const planned = roadmap.split('## 后续按反馈热度评估')[1].split('\n## ')[0];
  expect(planned).toContain('多标签切换保留各标签的独立撤销历史与光标位置');
  expect(planned).toMatch(/共用一个编辑器.*滚动位置.*撤销记录会清空.*内存.*外部文件刷新/);
});

describe('F1 帮助卡片快捷键与范围说明', () => {
  it('四组共 34 卡、23 个入口，搜 EPUB 后先关闭帮助再打开一次文档导出', () => {
    const dialog = document.querySelector<HTMLDialogElement>('#help-dialog')!;
    const openPublishDialog = vi.fn(() => expect(dialog.open).toBe(false));
    initHelpDialog({ openPublishDialog } as unknown as HelpDialogDeps);
    bindHelpDialogEvents();
    openHelpDialog();
    expect(Object.values(HELP_GROUPS).map(group => group.length)).toEqual([10, 8, 7, 9]);
    expect(dialog.querySelectorAll('.help-card')).toHaveLength(34);
    expect(dialog.textContent).toContain('AI 稿件审阅与批注');
    expect(dialog.querySelectorAll('.help-try')).toHaveLength(23);
    const filter = dialog.querySelector<HTMLInputElement>('#help-filter')!;
    filter.value = '多页图文';
    filter.dispatchEvent(new Event('input'));
    expect(dialog.querySelector('#help-pane-publish .help-card-name')?.textContent).toBe('多页 3:4 图文卡片');
    filter.value = 'EPUB';
    filter.dispatchEvent(new Event('input'));
    expect(dialog.querySelectorAll('.help-card')).toHaveLength(1);
    dialog.querySelector<HTMLButtonElement>('#help-pane-publish .help-try')!.click();
    expect(openPublishDialog).toHaveBeenCalledExactlyOnceWith('export');
  });

  it.each([
    ['Ctrl+F', '页内查找替换'], ['Ctrl+N', '多标签页'], ['Ctrl+\\', '左右分屏对照'],
    ['Ctrl+Shift+F', '搜索整个文件夹'], ['Ctrl+K', '万能命令面板'],
    ['⌘+F', '页内查找替换'], ['⌘+Option+0', '标题级别修改'],
  ])('按 %s 搜到 %s，卡片保留双平台写法', (word, name) => {
    bindHelpDialogEvents();
    openHelpDialog();
    const input = document.querySelector<HTMLInputElement>('#help-filter')!;
    input.value = word;
    input.dispatchEvent(new Event('input'));
    const card = [...document.querySelectorAll('.help-card')].find(el => el.querySelector('.help-card-name')?.textContent === name);
    expect(card?.querySelector('kbd')?.textContent).toContain('Ctrl/⌘+');
  });

  it('写作与编辑页补齐引用块、列表、正文段落与删除线/另存为说明', () => {
    openHelpDialog();
    const text = document.getElementById('help-pane-write')?.textContent || '';
    expect(text).toContain('引用块');
    expect(text).toContain('Ctrl/⌘+Shift+B 引用块');
    expect(text).toContain('Ctrl/⌘+Shift+7 有序列表');
    expect(text).toContain('Ctrl/⌘+Shift+8 无序列表');
    expect(text).toContain('Ctrl/⌘+Shift+9 任务清单');
    expect(text).toContain('Ctrl/⌘+Alt+0 转为正文段落');
    expect(text).toContain('Ctrl/⌘+Shift+S 在正文里是删除线，在正文外或源码模式下才是另存为');
    document.querySelector<HTMLDialogElement>('#help-dialog')!.close();
  });

  it('专注与排版页写明正文可调 11～32 像素、设置中心 12～28 像素与版心宽度选项', () => {
    openHelpDialog();
    const text = document.getElementById('help-pane-focus')?.textContent || '';
    expect(text).toContain('11～32 像素');
    expect(text).toContain('12～28 像素');
    expect(text).toContain('紧凑 680');
    expect(text).toContain('适中 780');
    expect(text).toContain('宽敞 1080');
    expect(text).toContain('560～1600');
    document.querySelector<HTMLDialogElement>('#help-dialog')!.close();
  });

  it('发布与导出页说明 Ctrl+Alt+C 在富文本正文里被代码块快捷键占用、源码模式下生效', () => {
    openHelpDialog();
    const text = document.getElementById('help-pane-publish')?.textContent || '';
    expect(text).toContain('源码模式下按 Ctrl/⌘+Alt+C');
    expect(text).toContain('Ctrl+Alt+C 已被代码块快捷键占用');
    document.querySelector<HTMLDialogElement>('#help-dialog')!.close();
  });

  it('专注与排版页写明大纲停靠、收回、正文外 Ctrl/⌘+B、沉浸收起两侧栏与 Ctrl+J 临时目录', () => {
    openHelpDialog();
    const pane = document.getElementById('help-pane-focus')!;
    const text = pane.textContent || '';
    expect(text).toContain('在大纲页点「停靠右侧」，可以一边看文件一边看章节。点「收回左侧」移回来。富文本正文外按 Ctrl/⌘+B 只切换左栏。');
    expect(text).toContain('暂时收起两侧栏，保留行宽和分屏');
    expect(text).toContain('按 Ctrl+J（Mac 用 ⌘J）打开目录');
    const sidebarCard = [...pane.querySelectorAll('.help-card')].find(card => card.textContent?.includes('侧栏 / 大纲'))!;
    expect(sidebarCard.querySelector('.help-try')?.textContent).toBe('切换左栏');
    document.querySelector<HTMLDialogElement>('#help-dialog')!.close();
  });

  it('F1 搜索试用会临时展开左栏并切到搜索页，同时标记 byUser 防止后台恢复抢回焦点', () => {
    const toggleSidebar = vi.fn();
    const switchSidebarPane = vi.fn();
    initHelpDialog({
      showToast: vi.fn(), toggleSourceMode: vi.fn(), toggleSplitPane: vi.fn(), toggleImmersive: vi.fn(), togglePeek: vi.fn(),
      openFindBar: vi.fn(), setFocusMode: vi.fn(), isFocusMode: () => false, setTypewriterMode: vi.fn(), isTypewriterMode: () => false,
      stepEditorFontSize: vi.fn(), runCnTypography: vi.fn(), toggleSidebar, toggleEditorFullWidth: vi.fn(),
      openPublishDialog: vi.fn(), openSettingsDialog: async () => {}, createTab: vi.fn(), switchSidebarPane,
      openCmdPalette: vi.fn(), openHistoryDialog: vi.fn(), openUpdateDialog: async () => {},
    } as unknown as HelpDialogDeps);
    openHelpDialog();
    const card = [...document.querySelectorAll('#help-pane-efficiency .help-card')]
      .find(el => el.textContent?.includes('搜索整个文件夹'))!;
    card.querySelector<HTMLButtonElement>('.help-try')!.click();
    expect(toggleSidebar).toHaveBeenCalledWith(true, false);
    expect(switchSidebarPane).toHaveBeenCalledWith('search', { persist: false, autoFocus: true, byUser: true });
  });
});

describe('F1 帮助弹窗尺寸样式', () => {
  it('默认约 700px 并带视口上限保护，标题栏与关闭按钮固定、仅说明区滚动', () => {
    const css = readFileSync('src/styles/app.css', 'utf8');
    expect(css).toMatch(/#help-dialog\s*\{\s*max-height:\s*none;\s*\}/);
    expect(css).toMatch(/\.help-box\s*\{\s*height:\s*min\(700px,\s*calc\(100vh - 32px\)\);\s*max-height:\s*min\(700px,\s*calc\(100vh - 32px\)\);\s*\}/);
    expect(css).toMatch(/\.modal-box\s*\{[^}]*display:\s*flex;[^}]*flex-direction:\s*column;[^}]*overflow:\s*hidden;/);
    expect(css).toMatch(/\.help-body\s*\{[^}]*overflow-y:\s*auto;[^}]*min-height:\s*0;[^}]*flex:\s*1;/);
  });
});

describe('使用手册与 README 快捷键说明一致', () => {
  const guide = readFileSync('docs/USER_GUIDE.md', 'utf8');
  const readme = readFileSync('README.md', 'utf8');
  const readmeEn = readFileSync('README.en.md', 'utf8');

  it('USER_GUIDE 补齐引用块、列表、正文段落、删除线/另存为、Ctrl+Alt+C 与字号版心范围', () => {
    for (const token of [
      'Ctrl+Shift+B', 'Ctrl+Shift+7', 'Ctrl+Shift+8', 'Ctrl+Shift+9', 'Ctrl+Alt+0', 'Ctrl+Shift+S',
      '另存为', '有序列表', '无序列表', '任务清单', '12～28', '11～32', '560～1600', '680', '780', '1080', '代码块快捷键占用',
    ]) {
      expect(guide, token).toContain(token);
    }
  });

  it('USER_GUIDE 说明大纲停靠右侧、收回左侧、命令面板、自动避让、标题高亮、单文件与正文外 Ctrl/⌘+B', () => {
    for (const token of [
      '停靠右侧', '收回左侧', '命令面板', '大纲停靠到右侧', '大纲收回左侧', '短暂高亮', '分屏', '沉浸', '自动回到右侧',
      '单独打开文件时不会加载父目录。大纲能停在右边时，左边仍可看文件或搜索。大纲在左边且当前是文件页时，会临时切到大纲。原来收起的左栏不会自动展开。',
      'Ctrl/⌘+B', '只切换左栏', '2 MB',
    ]) {
      expect(guide, token).toContain(token);
    }
    // 右停靠靠大纲页按钮与命令面板切换，不写成设置中心选项；用户指南版本跟随 package.json，升级版本时自然同步
    const pkg = JSON.parse(readFileSync('package.json', 'utf8')) as { version: string };
    expect(pkg.version).toMatch(/^\d+\.\d+\.\d+$/);
    expect(guide).toContain(`适用于 Blue Editor v${pkg.version}`);
    const settingsParagraph = guide.slice(guide.indexOf('## 6.'), guide.indexOf('## 7.'));
    expect(settingsParagraph).not.toContain('停靠');
  });

  it('中英文 README 的审稿和图文卡片链接与手册目录一致', () => {
    for (const [title, en, anchor] of [
      ['AI 稿件审阅与批注', 'Review and annotate AI drafts', 'ai-稿件审阅与批注'],
      ['多页 3:4 图文卡片', 'Multi-page 3:4 cards', '多页-34-图文卡片'],
    ]) {
      expect(guide).toContain(`[${title}](#${anchor})`);
      for (const [doc, heading] of [[readme, title], [readmeEn, en]]) {
        expect(doc).toContain(`[${heading}](docs/USER_GUIDE.md#${anchor})`);
        expect(doc.split(/\r?\n/)).toContain(`### ${heading}`);
      }
    }
  });

  it('README 中文快捷键表补齐所需条目与范围', () => {
    for (const token of [
      'Ctrl+Shift+B', 'Ctrl+Shift+7', 'Ctrl+Shift+8', 'Ctrl+Shift+9', 'Ctrl+Alt+0', 'Ctrl+Shift+S',
      '有序列表 / 无序列表 / 任务清单', '另存为', '11～32px', '12～28px', '680px', '780px', '1080px', '560～1600px',
    ]) {
      expect(readme, token).toContain(token);
    }
  });

  it('README English 快捷键表同步同等条目与范围', () => {
    for (const token of [
      'Ctrl+Shift+B', 'Ctrl+Shift+7', 'Ctrl+Shift+8', 'Ctrl+Shift+9', 'Ctrl+Alt+0', 'Ctrl+Shift+S',
      'ordered list / bullet list / task list', 'Save As', '11 to 32 px', '12 to 28 px',
      'Compact 680 px', 'Medium 780 px', 'Wide 1080 px', '560 to 1600 px',
    ]) {
      expect(readmeEn, token).toContain(token);
    }
  });
});
