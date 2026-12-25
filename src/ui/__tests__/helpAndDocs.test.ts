import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { initHelpDialog, openHelpDialog, type HelpDialogDeps } from '../helpDialog';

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

describe('F1 帮助卡片快捷键与范围说明', () => {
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
