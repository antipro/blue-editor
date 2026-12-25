import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { createBlueEditor } from '../../editor/createEditor';
import type { AppSettings, SearchHit } from '../../services/bridge';
import { $ } from '../dom';

const page = new DOMParser().parseFromString(readFileSync('index.html', 'utf8'), 'text/html');
const cleanup: (() => void)[] = [];
const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms);
function input(id: string, value: string) {
  const el = $<HTMLInputElement>(id);
  el.value = value;
  el.dispatchEvent(new Event('input'));
}
function pending<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

beforeEach(() => {
  document.body.replaceChildren(...page.body.cloneNode(true).childNodes);
  document.querySelectorAll('dialog').forEach(dlg => {
    dlg.showModal = () => { dlg.open = true; };
    dlg.close = () => { dlg.open = false; dlg.dispatchEvent(new Event('close')); };
  });
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  vi.stubGlobal('requestAnimationFrame', () => 0);
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
  for (const target of [window as EventTarget, document as EventTarget]) {
    const add = target.addEventListener.bind(target);
    vi.spyOn(target, 'addEventListener').mockImplementation((type, listener, options) => {
      cleanup.push(() => target.removeEventListener(type, listener, options));
      add(type, listener, options);
    });
  }
});

afterEach(() => {
  cleanup.splice(0).reverse().forEach(fn => fn());
  document.body.replaceChildren();
  document.body.className = '';
  delete document.documentElement.dataset.skin;
  document.querySelectorAll('#blue-custom-theme-style, #blue-custom-css-style').forEach(el => el.remove());
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.resetModules();
});

async function boot(settings: AppSettings = {}) {
  const media = Object.assign(new EventTarget(), { matches: false });
  vi.stubGlobal('matchMedia', () => media);
  const runtime = await import('../../services/bridge');
  const { bridge } = runtime;
  const prefs = { autoSave: false, autoCheckUpdate: false, ...settings };
  vi.spyOn(bridge, 'settingsGet').mockResolvedValue(prefs);
  const saveSettings = vi.spyOn(bridge, 'settingsSet').mockResolvedValue(undefined);
  vi.spyOn(bridge, 'consumeStartupFiles').mockResolvedValue([]);
  vi.spyOn(bridge, 'draftList').mockResolvedValue([]);
  const draft = vi.spyOn(bridge, 'draftSave').mockResolvedValue(undefined);
  const clear = vi.spyOn(bridge, 'draftClear').mockResolvedValue(undefined);
  vi.spyOn(bridge, 'themesList').mockResolvedValue(['a', 'b'].map(id => ({ id, name: id, path: id, size: 1 })));
  const readTheme = vi.spyOn(bridge, 'themesRead').mockImplementation(async id => `body{--theme:${id}}`);
  const win = window as unknown as { __blueV1?: { editor: ReturnType<typeof createBlueEditor> } };
  delete win.__blueV1;
  await import('../../main');
  await vi.waitFor(() => expect(win.__blueV1).toBeTruthy());
  const editor = win.__blueV1!.editor;
  editor.editor.view.setProps({ handleScrollToSelection: () => true });
  cleanup.push(() => editor.destroy());
  vi.useFakeTimers();
  return { runtime, bridge, media, prefs, saveSettings, draft, clear, readTheme };
}

describe('M1 和 M5 导出 PDF', () => {
  it.each(['源码', '富文本', '分屏'])('macOS 在%s模式只打印预览快照，打印结束清理正文', async mode => {
    const { runtime } = await boot();
    const publish = await import('../publishDialog');
    vi.spyOn(runtime, 'isMac').mockReturnValue(true);
    vi.spyOn(await import('../../services/publish'), 'renderQuoteCard').mockReturnValue({ truncated: false });
    $('btn-source').click();
    input('source-editor', '## 最新正文');
    if (mode !== '源码') $('btn-source').click();
    if (mode === '分屏') {
      $('btn-split').click();
      input('split-source', '## 右栏新稿');
    }
    publish.openPublishDialog('export');
    input('source-editor', '另一个版本');
    const print = vi.spyOn(window, 'print').mockImplementation(() => {});
    await publish.handleExportPdf();
    expect(print).toHaveBeenCalledOnce();
    expect(document.body.classList.contains('printing-article')).toBe(true);
    expect($('publish-print').querySelector('.doc h2')?.textContent).toBe(mode === '分屏' ? '右栏新稿' : '最新正文');
    expect($('publish-print').querySelector('textarea')).toBeNull();
    window.dispatchEvent(new Event('afterprint'));
    expect($('publish-print')).toBeNull();
    expect(document.body.classList.contains('printing-article')).toBe(false);
  });

  it('打印抛错或未回报结束时也会清理，重复导出只保留一份', async () => {
    await boot();
    const { handleExportPdf } = await import('../publishDialog');
    const print = vi.spyOn(window, 'print').mockImplementation(() => {}).mockImplementationOnce(() => { throw new Error('打印失败'); });
    await handleExportPdf();
    expect($('toast').textContent).toBe('无法打印，请检查系统打印设置后重试');
    expect($('publish-print')).toBeNull();
    await handleExportPdf();
    await handleExportPdf();
    expect(print).toHaveBeenCalledTimes(3);
    expect(document.querySelectorAll('#publish-print')).toHaveLength(1);
    await tick(120_000);
    expect($('publish-print')).toBeNull();
    expect(document.body.classList.contains('printing-article')).toBe(false);
  });

  it.each(['订阅', '导出'])('Windows %s失败也关闭进度弹窗', async step => {
    const { bridge, runtime } = await boot();
    const { handleExportPdf } = await import('../publishDialog');
    vi.spyOn(runtime, 'isMac').mockReturnValue(false);
    vi.spyOn(runtime, 'isTauri').mockReturnValue(true);
    vi.spyOn(bridge, 'pickSaveFile').mockResolvedValue('test.pdf');
    const off = vi.fn();
    const subscribe = vi.spyOn(bridge, 'onExportProgress').mockResolvedValue(off);
    if (step === '订阅') subscribe.mockRejectedValueOnce(new Error(step));
    const pdf = vi.spyOn(bridge, 'exportPdf').mockRejectedValue(new Error(step));
    const job = handleExportPdf();
    await tick(50);
    await job;
    expect($<HTMLDialogElement>('progress-dialog').open).toBe(false);
    expect($('toast').textContent).toBe('PDF 文件未保存，请检查保存位置后重试');
    expect(pdf).toHaveBeenCalledTimes(step === '订阅' ? 0 : 1);
    expect(off).toHaveBeenCalledTimes(step === '订阅' ? 0 : 1);
  });
});

describe('M6 至 M10 设置与皮肤', () => {
  it.each(['ctrlKey', 'metaKey'])('设置中放行 %s 急救键，输入法和保存快捷键仍受保护', async mod => {
    const { prefs, saveSettings } = await boot({ customCss: 'body{color:red}' });
    $<HTMLDialogElement>('settings-dialog').showModal();
    const press = (args: KeyboardEventInit) => $('set-custom-css').dispatchEvent(new KeyboardEvent('keydown', {
      [mod]: true, bubbles: true, cancelable: true, ...args,
    }));
    const key = { key: ')', code: 'Digit0', altKey: true, shiftKey: true };
    press({ ...key, isComposing: true });
    expect(press({ key: 's' })).toBe(false);
    expect(prefs.customCss).toContain('red');
    input('set-custom-css', 'body{display:none}');
    expect(press(key)).toBe(false);
    await tick(300);
    expect(prefs.customCss).toBe('');
    expect($('blue-custom-css-style')).toBeNull();
    expect(saveSettings).toHaveBeenCalledWith({ customThemeId: '', customCss: '' });
  });

  it('浅色下选深色首选，再反向选择，两套偏好和下拉框始终一致', async () => {
    const { prefs, saveSettings } = await boot({ themeMode: 'light', skin: 'porcelain' });
    const skin = await import('../skinEngine');
    for (const [tone, id, before] of [['dark', 'dusk', 'porcelain'], ['light', 'paper', 'dusk']] as const) {
      const sel = $<HTMLSelectElement>(`set-${tone}-skin`);
      sel.value = id;
      sel.dispatchEvent(new Event('change'));
      expect(tone === 'light' ? skin.getLightSkin() : skin.getDarkSkin()).toBe(id);
      expect(prefs.skin).toBe(before);
      skin.setThemeMode(tone);
      expect(sel.value).toBe(id);
      expect(prefs.skin).toBe(id);
    }
    expect(saveSettings).toHaveBeenLastCalledWith(expect.objectContaining({ darkSkin: 'dusk', lightSkin: 'paper' }));
  });

  it('先绑定再加载系统模式，系统切暗保留外部主题', async () => {
    const { media, prefs, saveSettings } = await boot({ themeMode: 'system', customThemeId: 'a' });
    media.matches = true;
    media.dispatchEvent(Object.assign(new Event('change'), { matches: true }));
    expect(prefs).toMatchObject({ skin: 'midnight', customThemeId: 'a' });
    expect($('blue-custom-theme-style').textContent).toContain('--theme:a');
    expect(saveSettings).not.toHaveBeenCalledWith(expect.objectContaining({ customThemeId: '' }));
  });

  it.each(['离开', '关闭'])('悬停后立即%s调色盘，迟到的样式不会生效', async action => {
    const { readTheme, prefs } = await boot();
    const old = pending<string>();
    readTheme.mockReturnValueOnce(old.promise);
    $('btn-skin-popover').click();
    $('skin-popover-custom').querySelector('button')!.dispatchEvent(new MouseEvent('mouseenter'));
    expect(readTheme).toHaveBeenCalledWith('a');
    if (action === '离开') $('skin-popover-custom').dispatchEvent(new MouseEvent('mouseleave'));
    else $('btn-skin-popover').click();
    old.resolve('body{color:red}');
    await tick();
    expect($('blue-custom-theme-style')).toBeNull();
    expect(prefs.customThemeId).toBeFalsy();
  });

  it.each(['成功', '失败'])('先选的主题保存较慢，返回%s也不能改动新选择', async result => {
    const { saveSettings, prefs } = await boot();
    const skin = await import('../skinEngine');
    const saving = pending<void>();
    saveSettings.mockReturnValueOnce(saving.promise);
    const first = skin.activateCustomTheme('a');
    await tick();
    expect(prefs.customThemeId).toBe('a');
    await skin.activateCustomTheme('b');
    if (result === '成功') saving.resolve();
    else saving.reject(new Error('保存较慢'));
    expect(await first).toBe(false);
    expect(prefs.customThemeId).toBe('b');
    expect($<HTMLSelectElement>('set-theme-select').value).toBe('b');
    expect($('blue-custom-theme-style').textContent).toContain('--theme:b');
    expect(saveSettings).toHaveBeenLastCalledWith({ customThemeId: 'b' });
  });

  it.each(['重置', '清除', '内置', '新主题', '读取失败'])('正式启用期间又选了%s，旧结果无效', async action => {
    const { readTheme, saveSettings, prefs } = await boot();
    const skin = await import('../skinEngine');
    const old = pending<string>();
    readTheme.mockReturnValueOnce(old.promise);
    const first = skin.activateCustomTheme('a');
    if (action === '重置') skin.resetCustomAppearance();
    else if (action === '清除') skin.clearCustomTheme();
    else if (action === '内置') skin.applySkin('paper');
    else await skin.activateCustomTheme('b');
    saveSettings.mockClear();
    if (action === '读取失败') old.reject(new Error('旧读取失败'));
    else old.resolve('body{color:red}');
    expect(await first).toBe(false);
    const expected = action === '新主题' || action === '读取失败' ? 'b' : '';
    expect(prefs.customThemeId).toBe(expected);
    expect($<HTMLSelectElement>('set-theme-select').value).toBe(expected);
    expect($('blue-custom-theme-style')?.textContent).toBe(expected ? 'body{--theme:b}' : undefined);
    expect(saveSettings).not.toHaveBeenCalled();
    expect($('toast').textContent).not.toContain('旧读取失败');
  });
});

it('M12 未命名标签连续输入每十秒写一次，其他标签仍按停笔时间保存，关闭后不再写', async () => {
  const { draft, clear } = await boot();
  $('btn-source').click();
  $('btn-new-tab').click();
  input('source-editor', '前一篇');
  await tick(500);
  $('btn-new-tab').click();
  for (let i = 1; i <= 20; i++) {
    input('source-editor', `连续输入${i}`);
    await tick(1000);
    expect(draft).toHaveBeenCalledTimes(1 + Math.floor(i / 10));
  }
  expect(draft.mock.calls.map(call => call[2])).toEqual(['前一篇', '连续输入10', '连续输入20']);
  const id = draft.mock.calls[1][0];
  expect(id).not.toBe(draft.mock.calls[0][0]);
  expect(draft.mock.calls[1][1]).toBeNull();
  input('source-editor', '停笔');
  await tick(1499);
  expect(draft).toHaveBeenCalledTimes(3);
  await tick(1);
  expect(draft.mock.calls[3][2]).toBe('停笔');
  input('source-editor', '放弃');
  window.dispatchEvent(new KeyboardEvent('keydown', { key: 'w', ctrlKey: true }));
  await tick();
  $('confirm-btn-secondary').click();
  await tick(11_000);
  expect(clear).toHaveBeenCalledWith(id);
  expect(draft).toHaveBeenCalledTimes(4);
});

it('M2 和 M12 首次保存与另存为只重读目标目录，保存后停止草稿计时', async () => {
  const { bridge, draft, clear } = await boot();
  const tree = await import('../fileTree');
  const root = '/notes', sub = '/notes/sub';
  const files: string[] = [];
  const list = vi.spyOn(bridge, 'listDir').mockImplementation(async path => ({
    path, dirs: path === root ? [{ name: 'sub', path: sub }] : [],
    files: files.filter(file => file.slice(0, file.lastIndexOf('/')) === path).map(file => ({ path: file, name: file.split('/').pop()! })),
  }));
  await tree.setWorkspaceDir(root);
  $('file-tree').querySelector<HTMLElement>('[data-kind="dir"]')!.click();
  await tick();
  list.mockClear();
  vi.spyOn(bridge, 'pickSaveFile').mockResolvedValueOnce('/notes/a.md').mockResolvedValueOnce('/notes/sub/b.md');
  vi.spyOn(bridge, 'readTextFile').mockRejectedValue('[MISSING] 文件不存在');
  vi.spyOn(bridge, 'writeTextFile').mockImplementation(async path => {
    files.push(path);
    return { fingerprint: 'saved', snapshotStatus: 'saved' };
  });
  $('btn-source').click();
  $('btn-new-tab').click();
  for (const shiftKey of [false, true]) {
    input('source-editor', shiftKey ? '另存' : '首次');
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 's', ctrlKey: true, shiftKey }));
    await tick();
    expect($('file-tree').textContent).toContain(shiftKey ? 'b.md' : 'a.md');
  }
  expect(list.mock.calls).toEqual([[root], [sub]]);
  expect(tree.getWorkspaceFilesFlat().map(file => file.path).sort()).toEqual(files);
  await tick(11_000);
  expect(clear).toHaveBeenCalled();
  expect(draft).not.toHaveBeenCalled();
});

it.each(['旧成功', '旧失败', '清空', '切换目录'])('M3 %s不会留下过期命中或覆盖计数', async action => {
  const { bridge } = await boot();
  const tree = await import('../fileTree');
  vi.spyOn(bridge, 'listDir').mockImplementation(async path => ({ path, dirs: [], files: [] }));
  await tree.setWorkspaceDir('/A');
  const hit = (name: string) => ({ name, path: `/A/${name}`, relPath: name, snippet: name, line: 1 });
  const old = pending<SearchHit[]>();
  vi.spyOn(bridge, 'searchWorkspace').mockReturnValueOnce(old.promise).mockResolvedValue([hit('two.md')]);
  input('ws-search-input', 'one');
  const first = tree.runWorkspaceSearch();
  $<HTMLInputElement>('ws-search-input').value = 'two';
  await tree.runWorkspaceSearch();
  expect($('ws-search-results').textContent).toContain('two.md');
  const reset = action === '清空' || action === '切换目录';
  if (action === '清空') input('ws-search-input', '');
  if (action === '切换目录') await tree.setWorkspaceDir('/B');
  if (action === '旧失败') old.reject(new Error('旧搜索失败'));
  else old.resolve([hit('one.md')]);
  await first;
  expect($('ws-search-results').childElementCount).toBe(reset ? 0 : 1);
  expect($('ws-search-results').textContent).not.toContain('one.md');
  expect($('ws-search-meta').textContent).toContain(reset ? '输入关键词' : '命中 1 处');
  expect($<HTMLInputElement>('ws-search-input').value).toBe(reset ? '' : 'two');
});

it('分屏查看大图遮罩的 SVG 数据地址带 xmlns，且不在分屏 DOM 中额外插入 svg', async () => {
  const { renderSplitPreview } = await import('../../services/markdown');
  const renderer = await import('../../services/mermaid');
  const themes = await import('../../services/mermaidTheme');
  const { prepareSplitDiagrams } = await import('../splitDiagrams');
  vi.spyOn(themes, 'readDiagramTheme').mockReturnValue({ key: '浅色', variables: {} });
  vi.spyOn(themes, 'subscribeDiagramTheme').mockReturnValue(() => {});
  vi.spyOn(renderer, 'renderMermaid').mockResolvedValue({
    ok: true,
    frame: {
      svg: '<svg xmlns="http://www.w3.org/2000/svg"><text>分屏图</text></svg>',
      width: 20, height: 10, diagramType: 'flowchart',
    },
  });
  const host = document.body.appendChild(document.createElement('div'));
  const { fragment, anchors } = renderSplitPreview('```mermaid\nflowchart LR\nA-->B\n```');
  const controller = prepareSplitDiagrams(fragment, anchors, null, { tabId: 'A', preview: host });
  host.replaceChildren(fragment);
  controller.start();
  try {
    await vi.waitFor(() => expect(host.querySelector('.blue-diagram-expand')).toBeTruthy());
    const expand = host.querySelector<HTMLElement>('.blue-diagram-expand')!;
    const mask = expand.style.getPropertyValue('--expand-mask');
    expect(mask).toContain('data:image/svg+xml');
    expect(decodeURIComponent(mask)).toContain('xmlns="http://www.w3.org/2000/svg"');
    expect(expand.querySelector('svg')).toBeNull();
    expect(host.querySelectorAll('svg')).toHaveLength(1);
  } finally {
    controller.dispose();
    host.remove();
  }
});
