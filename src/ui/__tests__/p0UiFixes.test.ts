import { readFileSync } from 'node:fs';
import { Editor } from '@tiptap/core';
import StarterKit from '@tiptap/starter-kit';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as runtime from '../../services/bridge';
import { bridge, type ListDirResp } from '../../services/bridge';
import * as publish from '../../services/publish';
import { $ } from '../dom';
import { bindFindAndCmdEvents, initFindAndCmd, type FindCmdDeps } from '../findAndCmd';
import {
  deleteTreeItem, getWorkspaceFilesFlat, initFileTree, refreshFileTree, restoreWorkspaceDir, setWorkspaceDir,
  startInlineTreeRename, type FileTreeDeps,
} from '../fileTree';
import {
  bindPublishDialogEvents, handleExportDocx, handleExportHtml, handleExportPdf,
  initPublishDialog, openPublishDialog, recapturePublishSnapshot,
} from '../publishDialog';
import { normalizeSession } from '../session';
import type { DocTab } from '../types';

vi.mock('../skinEngine', () => ({}));

const page = new DOMParser().parseFromString(readFileSync('index.html', 'utf8'), 'text/html');
beforeEach(() => {
  document.body.replaceChildren(...page.body.cloneNode(true).childNodes);
  document.querySelectorAll('dialog').forEach(dialog => {
    dialog.showModal = () => { dialog.open = true; };
    dialog.close = () => { dialog.open = false; dialog.dispatchEvent(new Event('close')); };
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  document.body.replaceChildren();
});

function pending<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

function setupFind(term: string, editor?: Editor) {
  initFindAndCmd({
    isSourceMode: () => !editor,
    getEditorHost: () => ({ editor, showFindMatch: vi.fn() }),
    showToast: vi.fn(),
  } as unknown as FindCmdDeps);
  bindFindAndCmdEvents();
  $<HTMLInputElement>('find-input').value = term;
  $<HTMLInputElement>('replace-input').value = 'X';
  return $<HTMLTextAreaElement>('source-editor');
}

describe('H1 在原文中定位并核对整批命中', () => {
  it.each([
    ['İaB', 'a', 'İXB'], ['İaB🙂İAİa', 'a', 'İXB🙂İXİX'],
    ['İ[A.]+ [a.]+ a', '[a.]+', 'İX X a'], ['İaB', '', 'İaB'],
  ])('源码 %s 查找「%s」', (text, term, expected) => {
    const src = setupFind(term);
    src.value = text;
    const changed = vi.fn();
    src.addEventListener('input', changed);
    $('replace-all').click();
    expect(src.value).toBe(expected);
    expect(changed).toHaveBeenCalledTimes(term ? 1 : 0);
  });

  it('富文本分段、加粗和大小写混合时只提交一次，撤销能恢复全文', () => {
    const editor = new Editor({ extensions: [StarterKit], content: '<p>İaB</p><p><strong>İA</strong>🙂a</p>' });
    try {
      setupFind('a', editor);
      const before = editor.getHTML();
      const dispatch = vi.spyOn(editor.view, 'dispatch');
      $('replace-all').click();
      expect(dispatch).toHaveBeenCalledTimes(1);
      expect(editor.getHTML()).toBe('<p>İXB</p><p><strong>İX</strong>🙂X</p>');
      editor.commands.undo();
      expect(editor.getHTML()).toBe(before);
    } finally { editor.destroy(); }
  });

  it('源码有一处失效时不写入其余命中', () => {
    const src = setupFind('a');
    src.value = 'ba';
    vi.spyOn(src, 'value', 'get').mockReturnValueOnce('aa');
    const write = vi.spyOn(src, 'setRangeText');
    $('replace-all').click();
    expect(write).not.toHaveBeenCalled();
    expect(src.value).toBe('ba');
  });

  it('富文本有一处失效时不提交替换事务', () => {
    const editor = new Editor({ extensions: [StarterKit], content: '<p>aa</p>' });
    try {
      setupFind('a', editor);
      vi.spyOn(editor.state.doc, 'textBetween').mockReturnValueOnce('b');
      const dispatch = vi.spyOn(editor.view, 'dispatch');
      $('replace-all').click();
      expect(dispatch).not.toHaveBeenCalled();
      expect(editor.getText()).toBe('aa');
    } finally { editor.destroy(); }
  });
});

function entries(path: string, files: string[] = [], dirs: string[] = []): ListDirResp {
  const item = (name: string) => ({ name, path: `${path}/${name}` });
  return { path, files: files.map(item), dirs: dirs.map(item) };
}

function setupTree() {
  const tab: DocTab = { id: 'a', path: '/M/A.md', title: 'A.md', content: '未保存', dirty: true, eol: 'LF' };
  const resume = vi.fn();
  const deps = {
    getTabs: () => [tab], getActiveTab: () => tab, getActiveTabId: () => tab.id,
    onSessionChange: vi.fn(), renderTabBar: vi.fn(), refreshExternalBanner: vi.fn(), showToast: vi.fn(),
    showConfirmDialog: vi.fn<FileTreeDeps['showConfirmDialog']>().mockResolvedValue('primary'),
    pauseFileChanges: vi.fn<FileTreeDeps['pauseFileChanges']>().mockResolvedValue(resume),
    releaseWatch: vi.fn<FileTreeDeps['releaseWatch']>().mockResolvedValue(undefined), retainWatch: vi.fn(),
  };
  initFileTree(deps as unknown as FileTreeDeps);
  const list = vi.spyOn(bridge, 'listDir').mockImplementation(async path => entries(path, ['same.md']));
  const remove = vi.spyOn(bridge, 'deleteItem').mockResolvedValue(undefined);
  return { tab, list, remove, resume, ...deps };
}

function expectFiles(...paths: string[]) {
  expect([...$('file-tree').querySelectorAll<HTMLElement>('[data-kind="file"]')].map(li => li.dataset.path)).toEqual(paths);
  expect(getWorkspaceFilesFlat().map(file => file.path)).toEqual(paths);
}

it('H2 会话保留两个大小写不同的文件，重命名只影响小写文件', async () => {
  const { tab, list, pauseFileChanges, resume } = setupTree();
  const files = ['/M/A.md', '/M/a.md'];
  expect(normalizeSession({ files, activePath: files[1] })).toMatchObject({ files, activePath: files[1] });
  list.mockResolvedValueOnce(entries('/M', ['A.md', 'a.md'])).mockResolvedValueOnce(entries('/M', ['A.md', 'new.md']));
  const rename = vi.spyOn(bridge, 'renameItem').mockResolvedValue('/M/new.md');
  await setWorkspaceDir('/M');
  startInlineTreeRename('/M/a.md', 'file');
  const field = $('file-tree').querySelector<HTMLInputElement>('.tree-inline-input')!;
  expect(field.closest('li')?.dataset.path).toBe('/M/a.md');
  field.value = 'new.md';
  field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
  await vi.waitFor(() => expect(resume).toHaveBeenCalled());
  expect(rename).toHaveBeenCalledWith('/M/a.md', 'new.md');
  expect(pauseFileChanges).toHaveBeenCalledWith([]);
  expect(tab).toMatchObject({ path: '/M/A.md', title: 'A.md', dirty: true });
  expectFiles('/M/A.md', '/M/new.md');
});

describe('H3 工作区切换和删除', () => {
  it('旧目录迟到不能改动新目录的列表和命令面板', async () => {
    const { list } = setupTree();
    const old = pending<ListDirResp>();
    list.mockReturnValueOnce(old.promise);
    const first = setWorkspaceDir('/A');
    await setWorkspaceDir('/B');
    old.resolve(entries('/A', ['same.md']));
    await first;
    expectFiles('/B/same.md');
  });

  it('会话恢复不能中断用户刚选中的工作区刷新', async () => {
    const { list } = setupTree();
    const current = pending<ListDirResp>();
    list.mockReturnValueOnce(current.promise);
    const selected = setWorkspaceDir('/chosen');
    await restoreWorkspaceDir('/old');
    current.resolve(entries('/chosen', ['current.md']));
    await selected;
    expectFiles('/chosen/current.md');
  });

  it('同一路径的刷新逆序返回，旧数据不能写回目录缓存', async () => {
    const { list } = setupTree();
    const old = pending<ListDirResp>();
    list.mockReturnValueOnce(old.promise);
    const first = setWorkspaceDir('/A');
    await refreshFileTree();
    old.resolve(entries('/A', ['old.md']));
    await first;
    await refreshFileTree();
    expectFiles('/A/same.md');
  });

  it('子目录读取期间保留完整旧树，切换后立即清掉菜单和旧文件', async () => {
    const { list } = setupTree();
    const sub = pending<ListDirResp>();
    list.mockResolvedValueOnce(entries('/A', ['same.md'], ['sub'])).mockReturnValueOnce(sub.promise);
    await setWorkspaceDir('/A');
    $('file-tree').querySelector<HTMLElement>('[data-kind="dir"]')!.click();
    expect(list).toHaveBeenLastCalledWith('/A/sub');
    expectFiles('/A/same.md');
    $('file-tree').querySelector('[data-kind="file"]')!.dispatchEvent(new MouseEvent('contextmenu'));
    expect($('tree-context-menu').classList.contains('hidden')).toBe(false);
    const next = setWorkspaceDir('/B');
    expect($('tree-context-menu').classList.contains('hidden')).toBe(true);
    expectFiles();
    await next;
    sub.resolve(entries('/A/sub', ['stale.md']));
    await new Promise(done => setTimeout(done, 0));
    expectFiles('/B/same.md');
  });

  it('拒绝工作区自身、越界路径和大小写不同的目录，允许确认当前子文件', async () => {
    const { showConfirmDialog, remove } = setupTree();
    await setWorkspaceDir('/M');
    for (const path of ['/M', '/m/a.md', '/More/a.md', '/M/../A/a.md']) await deleteTreeItem(path, 'dir');
    expect(showConfirmDialog).not.toHaveBeenCalled();
    await deleteTreeItem('/M/sub/same.md', 'file');
    expect(showConfirmDialog.mock.calls[0][0].message).toContain('/M/sub/same.md');
    expect(remove).toHaveBeenCalledExactlyOnceWith('/M/sub/same.md');
  });

  it('确认框打开期间切换工作区，即使切回来也不能沿用旧确认', async () => {
    const { showConfirmDialog, remove } = setupTree();
    const confirm = pending<'primary'>();
    showConfirmDialog.mockReturnValueOnce(confirm.promise);
    await setWorkspaceDir('/M');
    const action = deleteTreeItem('/M/sub', 'dir');
    expect(showConfirmDialog.mock.calls[0][0].message).toContain('/M/sub');
    await setWorkspaceDir('/B');
    await setWorkspaceDir('/M');
    confirm.resolve('primary');
    await action;
    expect(remove).not.toHaveBeenCalled();
  });

  it('撤销监听期间切换工作区会取消删除并恢复监听', async () => {
    const { releaseWatch, retainWatch, resume, remove } = setupTree();
    const released = pending<void>();
    releaseWatch.mockReturnValueOnce(released.promise);
    await setWorkspaceDir('/M');
    const action = deleteTreeItem('/M/A.md', 'file');
    await vi.waitFor(() => expect(releaseWatch).toHaveBeenCalled());
    await setWorkspaceDir('/B');
    released.resolve();
    await action;
    expect(remove).not.toHaveBeenCalled();
    expect(retainWatch).toHaveBeenCalledWith('/M/A.md');
    expect(resume).toHaveBeenCalledOnce();
  });
});

function setupPublish(source = false) {
  const tab = { id: 'a', title: 'A.md', path: '/A/A.md', markdown: '## 原稿 A' };
  const dom = document.createElement('div');
  dom.innerHTML = '<h2>原稿 A</h2>';
  const changeTab = () => {
    Object.assign(tab, { id: 'b', title: 'B.md', path: '/B/B.md', markdown: '另一篇 B' });
    dom.textContent = tab.markdown;
  };
  vi.spyOn(runtime, 'isMac').mockReturnValue(false);
  vi.spyOn(runtime, 'isTauri').mockReturnValue(true);
  vi.spyOn(publish, 'renderQuoteCard').mockReturnValue({ truncated: false });
  const copy = vi.spyOn(publish, 'copyRichHtml').mockResolvedValue(true);
  const pick = vi.spyOn(bridge, 'pickSaveFile').mockImplementation(async name => name);
  const write = vi.spyOn(bridge, 'writeBinaryFile').mockResolvedValue(undefined);
  const getMarkdown = vi.fn(() => tab.markdown);
  initPublishDialog({
    getActiveTab: () => tab, getMarkdown, getEditorDom: () => dom, isSourceMode: () => source,
    getSelectionText: () => tab.markdown, getEditorText: () => tab.markdown, getEditorJson: () => ({}),
    getFallbackSkin: () => 'porcelain', showToast: vi.fn(),
  });
  bindPublishDialogEvents();
  openPublishDialog();
  return { tab, changeTab, copy, pick, write, getMarkdown };
}

describe('H4 发布操作与预览使用同一份稿件', () => {
  it('切到 B 后换主题和平台仍复制 A 的预览，不能对 B 整理排版', () => {
    const { changeTab, copy, getMarkdown } = setupPublish();
    changeTab();
    const format = vi.fn();
    $('btn-cn-fix').addEventListener('click', format);
    $('btn-cn-fix').click();
    expect(format).not.toHaveBeenCalled();
    for (const id of ['pub-theme', 'pub-platform']) $(id).dispatchEvent(new Event('change'));
    $('btn-pub-copy').click();
    expect($('pub-preview').textContent).toContain('原稿 A');
    expect(copy).toHaveBeenCalledWith($('pub-preview').innerHTML, expect.stringContaining('原稿 A'));
    expect(getMarkdown).toHaveBeenCalledOnce();
  });

  it('磁盘变化不影响复制，只有明确整理排版后才重新采集新版并用于复制和导出', async () => {
    const { tab, copy } = setupPublish();
    const docx = vi.spyOn(publish, 'exportDocxBytes').mockResolvedValue(new Uint8Array());
    tab.markdown = '整理后的版本';
    $('btn-pub-copy').click();
    expect(copy).toHaveBeenLastCalledWith($('pub-preview').innerHTML, expect.stringContaining('原稿 A'));
    // 普通切换平台沿用冻结快照，不会混入实时编辑区的新版
    $('pub-platform').dispatchEvent(new Event('change'));
    $('btn-pub-copy').click();
    expect($('pub-preview').textContent?.trim()).toBe('原稿 A');
    expect(copy).toHaveBeenLastCalledWith($('pub-preview').innerHTML, expect.stringContaining('原稿 A'));
    // 用户明确点击「整理排版」后才重新采集当前文档
    recapturePublishSnapshot();
    $('btn-pub-copy').click();
    expect(copy).toHaveBeenLastCalledWith($('pub-preview').innerHTML, $('pub-preview').textContent);
    expect($('pub-preview').textContent?.trim()).toBe('整理后的版本');
    await handleExportDocx();
    expect(docx).toHaveBeenCalledWith('整理后的版本', '/A/A.md', undefined, {
      stats: { reusedLocalCount: 0, missingImageCount: 0 },
    });
  });

  it('导出 Word、HTML 和 PDF 均锁定 A 的文件名、路径、正文和富文本节点', async () => {
    const { changeTab, pick, getMarkdown } = setupPublish();
    const docx = vi.spyOn(publish, 'exportDocxBytes').mockResolvedValue(new Uint8Array());
    const html = vi.spyOn(publish, 'buildStandaloneHtmlWithReport').mockResolvedValue({ html: '网页', missingLocalImages: 0 });
    const print = vi.spyOn(publish, 'buildPrintHtmlWithReport');
    const pdf = vi.spyOn(bridge, 'exportPdf').mockResolvedValue('A.pdf');
    vi.spyOn(bridge, 'onExportProgress').mockResolvedValue(vi.fn());
    changeTab();
    await handleExportDocx();
    await handleExportHtml();
    vi.useFakeTimers();
    const exported = handleExportPdf();
    await vi.runAllTimersAsync();
    await exported;
    expect(pick.mock.calls.map(call => call[0])).toEqual(['A.docx', 'A.html', 'A.pdf']);
    expect(docx).toHaveBeenCalledWith('## 原稿 A', '/A/A.md', undefined, {
      stats: { reusedLocalCount: 0, missingImageCount: 0 },
    });
    expect(html).toHaveBeenCalledWith('A.md', '## 原稿 A', '/A/A.md');
    expect(print).toHaveBeenCalledWith('A.md', '## 原稿 A', '/A/A.md', expect.objectContaining({ textContent: '原稿 A' }));
    expect(pdf).toHaveBeenCalledWith(expect.stringContaining('<h2>原稿 A</h2>'), 'A.pdf');
    expect(getMarkdown).toHaveBeenCalledOnce();
  });

  it('命令面板在弹窗关闭后导出当前稿，保存框打开期间的修改不混入', async () => {
    const { tab, changeTab, pick } = setupPublish();
    const html = vi.spyOn(publish, 'buildStandaloneHtmlWithReport').mockResolvedValue({ html: '网页', missingLocalImages: 0 });
    $<HTMLDialogElement>('publish-dialog').close();
    changeTab();
    const target = pending<string>();
    pick.mockReturnValueOnce(target.promise);
    const exporting = handleExportHtml();
    tab.markdown = '新内容';
    tab.path = '/new/B.md';
    target.resolve('saved.html');
    await exporting;
    expect(html).toHaveBeenCalledWith('B.md', '另一篇 B', '/B/B.md');
  });

  it('保存金句卡片直接编码当前画布并沿用 A 的标题', async () => {
    const { changeTab, write } = setupPublish();
    changeTab();
    const encode = vi.spyOn($<HTMLCanvasElement>('card-canvas'), 'toBlob').mockImplementation(done => {
      done({ arrayBuffer: async () => new Uint8Array([42]).buffer } as Blob);
    });
    $('btn-card-save').click();
    await vi.waitFor(() => expect(write).toHaveBeenCalledWith('A-金句卡片.png', new Uint8Array([42])));
    expect(encode).toHaveBeenCalledOnce();
    expect($<HTMLInputElement>('card-author').value).toBe('《A》');
  });

  it.each(['macOS', '浏览器'])('%s 源码模式打印快照，系统打印结束后移除临时正文', async platform => {
    const { changeTab } = setupPublish(true);
    vi.mocked(runtime.isMac).mockReturnValue(platform === 'macOS');
    vi.mocked(runtime.isTauri).mockReturnValue(platform !== '浏览器');
    changeTab();
    const print = vi.spyOn(window, 'print').mockImplementation(() => {});
    await handleExportPdf();
    expect(print).toHaveBeenCalledOnce();
    expect($('publish-print').querySelector('.doc')?.textContent).toContain('原稿 A');
    expect($('publish-print').querySelector('style')?.media).toBe('print');
    window.dispatchEvent(new Event('afterprint'));
    expect(document.getElementById('publish-print')).toBeNull();
  });
});
