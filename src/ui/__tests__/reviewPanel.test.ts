import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Editor } from '@tiptap/core';
import StarterKit from '@tiptap/starter-kit';
import { createReviewDecorationsPlugin } from '../../editor/reviewDecorations';
import { createReviewAnnotation, createReviewStore } from '../../services/reviewStore';
import { initReviewPanel, type ReviewPanelDeps } from '../reviewPanel';

const source = '# 核对\n\n第一句。\n\n第二句。';
const docKey = '/doc/a.md';
let editor: Editor;
let panel: ReturnType<typeof initReviewPanel>;
const get = <T extends HTMLElement = HTMLElement>(selector: string) => document.querySelector<T>(selector)!;
function button(name: string) {
  return Array.from(document.querySelectorAll<HTMLButtonElement>('button')).find(b => b.textContent === name || b.getAttribute('aria-label') === name)!;
}
beforeEach(() => {
  // 模拟无布局测试环境缺少的原生弹窗接口，实际产品直接使用浏览器的焦点管理。
  Object.defineProperties(HTMLDialogElement.prototype, {
    showModal: { configurable: true, value(this: HTMLDialogElement) { this.open = true; } },
    close: { configurable: true, value(this: HTMLDialogElement) { this.open = false; } },
  });
});
afterEach(() => {
  panel?.destroy();
  editor?.destroy();
  document.body.replaceChildren();
  Reflect.deleteProperty(HTMLDialogElement.prototype, 'showModal');
  Reflect.deleteProperty(HTMLDialogElement.prototype, 'close');
  vi.restoreAllMocks();
});
function setup(extra: Partial<ReviewPanelDeps> = {}) {
  const values = new Map<string, string>();
  const storage = { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, raw: string) => { values.set(key, raw); } };
  const copyText = vi.fn(async (_value: string) => true);
  const panelHost = document.createElement('div'), bannerHost = document.createElement('div');
  const host = document.createElement('main');
  document.body.append(bannerHost, host, panelHost);
  editor = new Editor({ element: host, extensions: [StarterKit], content: '<h1>核对</h1><p>第一句。</p><p>第二句。</p>' });
  editor.registerPlugin(createReviewDecorationsPlugin());
  panel = initReviewPanel({ panelHost, bannerHost, getView: () => editor.view, storage, copyText, ...extra });
  panel.openDocument({ docKey, text: source, displayPath: 'docs/a.md' });
  panel.setReadOnly(true);
  return { storage, store: createReviewStore(storage), copyText };
}
function select() {
  const node = get('.ProseMirror p').firstChild!;
  const range = document.createRange();
  range.setStart(node, 0);
  range.setEnd(node, 3);
  window.getSelection()!.removeAllRanges();
  window.getSelection()!.addRange(range);
  node.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
}
function add() {
  select();
  button('写批注').click();
  button('补证据').click();
  get('textarea').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true }));
}

describe('批注面板', () => {
  it('从真实选区复制原文、写批注并通过快捷键保存，编辑和删除同步保存', async () => {
    const { copyText, store } = setup();
    select();
    expect(get('.review-selection').hidden).toBe(false);
    button('复制原文').click();
    await vi.waitFor(() => expect(copyText).toHaveBeenCalledWith('第一句'));
    add();
    expect(store.load(docKey).annotations[0]).toMatchObject({ sectionTitle: '核对', comment: '补证据', quote: '第一句' });
    expect(get('.review-pin').textContent).toBe('①');
    button('编辑批注 1').click();
    button('再精简').click();
    button('保存批注').click();
    expect(get('.review-note p').textContent).toBe('补证据，再精简');
    expect(store.load(docKey).annotations[0].comment).toBe('补证据，再精简');
    button('删除批注 1').click();
    expect(store.load(docKey).annotations).toEqual([]);
    expect(button('复制 0 条修改意见给 AI').disabled).toBe(true);
    expect(document.querySelector('.review-pin')).toBeNull();
  });
  it('复制清单后保存基准，多轮外部保存不推进基准，逐处查看后标为已阅', async () => {
    const { copyText, store } = setup();
    add();
    button('复制 1 条修改意见给 AI').click();
    await vi.waitFor(() => expect(store.load(docKey).baselineMarkdown).toBe(source));
    expect(get('.review-preview pre').textContent).toContain('`docs/a.md`');
    expect(copyText).toHaveBeenCalledWith(get('.review-preview pre').textContent);
    button('再次复制').click();
    await vi.waitFor(() => expect(get('.review-copied').textContent).toContain('已复制'));
    expect(copyText).toHaveBeenCalledTimes(2);
    get<HTMLDialogElement>('.review-preview').close();
    panel.setReadOnly(false);
    const next = source.replace('第一', '开头').replace('第二', '末尾');
    panel.externalUpdate(source.replace('第一', '开头'));
    editor.commands.setContent('<h1>核对</h1><p>开头句。</p><p>末尾句。</p>');
    panel.externalUpdate(next);
    expect(store.load(docKey).baselineMarkdown).toBe(source);
    expect(get('.review-banner').hidden).toBe(false);
    expect(get('.review-banner').textContent).toContain('外部文件已更新 · 较上次审阅共 2 处变化');
    expect(get('.review-state').textContent).toContain('原文已更新');
    button('查看本轮差异').click();
    expect(get('.review-tally').textContent).toBe('1 / 2');
    expect(get('.review-insert.review-current').textContent).toBe('开头');
    button('下一处').click();
    expect(get('.review-tally').textContent).toBe('2 / 2');
    expect(get('.review-insert.review-current').textContent).toBe('末尾');
    button('上一处').click();
    expect(get('.review-tally').textContent).toBe('1 / 2');
    button('仅看终稿').click();
    expect(document.querySelector('.review-insert')).toBeNull();
    button('原文已更新 · 查看改动 →').click();
    expect(get('.review-insert.review-current').textContent).toBe('开头');
    button('标为已阅').click();
    expect(store.load(docKey).baselineMarkdown).toBe(next);
    expect(get('.review-banner').hidden).toBe(true);
    expect(document.querySelector('.review-delete')).toBeNull();
  });
  it('生成清单使用复制时恢复的工作区相对路径', () => {
    const { copyText } = setup();
    let path = 'a.md';
    panel.openDocument({ docKey, text: source, displayPath: () => path });
    add();
    path = '章节/a.md';
    panel.showPreview();
    expect(copyText).toHaveBeenCalledWith(expect.stringContaining('`章节/a.md`'));
  });
  it('H2 批注与清单共用判定，已阅并重开后绝不迁移到另一章', () => {
    const { store } = setup();
    const old = '# 甲\n\n开头原句。\n\n# 乙\n\n末尾原句。';
    const next = old.replace('开头原句', '开头新句');
    const annotations = [old.indexOf('原句'), old.lastIndexOf('原句')].map(i => createReviewAnnotation(old, i, i + 2, `标记${i}`));
    panel.setReadOnly(false);
    // 重新加载独立记录，模拟外部替换后重新挂载正文。
    editor.commands.setContent('<h1>甲</h1><p>开头新句。</p><h1>乙</h1><p>末尾原句。</p>');
    expect(store.save({ ...store.load(docKey), readOnly: true, annotations, baselineMarkdown: old, baselineAt: 1 })).toBe(true);
    const doc = { docKey, text: next, displayPath: 'docs/a.md' };
    panel.openDocument(doc);
    expect(get('.review-state').textContent).toContain('已更新');
    expect(get('.review-pin').textContent).toBe('②');
    expect(document.querySelectorAll('.review-pin')).toHaveLength(1);
    panel.showPreview();
    expect(get('.review-preview pre').textContent).toContain('原文摘录（位置已变化，请核对）');
    get<HTMLDialogElement>('.review-preview').close();
    button('标为已阅').click();
    expect(store.load(docKey).annotations.map(a => !!a.detached)).toEqual([true, false]);
    panel.openDocument(doc);
    expect(get('.review-state').textContent).toContain('原文位置已变化');
    expect(document.querySelectorAll('.review-pin')).toHaveLength(1);
    expect(get('.review-pin').textContent).toBe('②');
  });
  it.each([[false, false], [false, true], [true, false], [true, true]])(
    'H2 无基准改写乙章，已阅重开仍不挂到甲章（同名小结 %s，暂停对照 %s）', (nested, skipped) => {
    const heading = nested ? '### 小结\n\n' : '';
    const sub = nested ? '<h3>小结</h3>' : '';
    const content = (last: string) => `<h1>甲</h1>${sub}<p>原句。</p><h1>乙</h1>${sub}<p>${last}。</p>`;
    let text = `# 甲\n\n${heading}原句。\n\n# 乙\n\n${heading}原句。`;
    const jumpSource = vi.fn(() => true);
    const { store } = setup({ currentText: () => text, jumpSource });
    const open = () => panel.openDocument({ docKey, text, displayPath: 'a.md' });
    panel.setReadOnly(false);
    editor.commands.setContent(content('原句'));
    open();
    panel.setReadOnly(true);
    const start = text.lastIndexOf('原句');
    panel.showSelection({ start, end: start + 2, plain: '原句', box: new DOMRect() });
    button('写批注').click();
    button('补证据').click();
    button('保存批注').click();
    expect(store.load(docKey).annotations[0]).toMatchObject({
      sectionTitle: nested ? '小结' : '乙', sectionPath: nested ? '乙 > 小结' : '乙', suffix: '。',
    });
    expect(document.querySelectorAll('.review-pin')).toHaveLength(1);
    panel.setReadOnly(false);
    text = text.slice(0, start) + '新句。';
    editor.commands.setContent(content('新句'));
    panel.syncText();
    expect(store.load(docKey).baselineMarkdown).toBeNull();
    expect(get('.review-state').textContent).toContain('原文位置已变化');
    const saved = text;
    text += '\n\n' + (skipped ? '追加'.repeat(50_001) : '追加一段');
    panel.externalUpdate(text, docKey, saved);
    expect(store.load(docKey).baselineMarkdown).toBe(saved);
    expect(get('.review-banner').textContent).toContain(skipped ? '已暂停对照' : '外部文件已更新');
    expect(get('.review-state').textContent).toContain('原文位置已变化');
    button('标为已阅').click();
    expect(store.load(docKey).annotations[0].detached).toBe(true);
    expect(store.load(docKey).baselineMarkdown).toBe(text);
    open();
    get('.review-chapter').click();
    expect(jumpSource).not.toHaveBeenCalled();
    expect(get('.review-state').textContent).toContain('原文位置已变化');
    expect(document.querySelector('.review-pin')).toBeNull();
  });
  it('M3 存储写满仍能解锁，保留原批注和基准，切回本稿不会重新锁上', () => {
    const onToast = vi.fn();
    const { store, storage } = setup({ onToast });
    add();
    panel.externalUpdate(source + '新');
    const saved = store.load(docKey);
    vi.spyOn(storage, 'setItem').mockImplementation(() => { throw Error('满'); });
    panel.markRead();
    expect(onToast).toHaveBeenCalledWith(expect.stringContaining('保存失败'));
    expect(panel.getState()).toEqual(saved);
    expect(panel.setReadOnly(false)).toBe(true);
    expect(editor.view.editable).toBe(true);
    expect(onToast).toHaveBeenLastCalledWith('本次已恢复编辑，未能保存审阅偏好');
    expect(store.load(docKey)).toEqual(saved);
    panel.openDocument({ docKey, text: source, displayPath: 'a.md' });
    expect(editor.view.editable).toBe(true);
  });
  it('H3 后台只读标签没有批注也保留空正文基准，活动标签界面不变', () => {
    const { store } = setup();
    add();
    const active = panel.getState(), card = get('.review-note');
    expect(store.save({ ...store.load('other'), readOnly: true })).toBe(true);
    panel.externalUpdate('更新一', 'other', '', false);
    panel.externalUpdate('更新二', 'other', '更新一', false);
    expect(store.load('other').baselineMarkdown).toBe('');
    expect(panel.getState()).toEqual(active);
    expect(get('.review-note')).toBe(card);
    expect(get('.review-banner').hidden).toBe(true);
  });
  it('H4 等待剪贴板期间编辑、删除和新增批注，成功后只更新基准', async () => {
    let done!: () => void;
    const { store } = setup({ copyText: () => new Promise<void>(resolve => { done = resolve; }) });
    add();
    const another = () => {
      const start = source.indexOf('第二句');
      panel.showSelection({ start, end: start + 3, plain: '第二句', box: new DOMRect() });
      button('写批注').click();
      button('有风险').click();
      button('保存批注').click();
    };
    another();
    const deleted = panel.getState().annotations[1].id;
    button('复制 2 条修改意见给 AI').click();
    get<HTMLDialogElement>('.review-preview').close();
    button('编辑批注 1').click();
    button('再精简').click();
    button('保存批注').click();
    button('删除批注 2').click();
    another();
    const latest = store.load(docKey);
    expect(latest.baselineMarkdown).toBeNull();
    expect(latest.annotations.map(a => a.comment)).toEqual(['补证据，再精简', '有风险']);
    expect(latest.annotations.map(a => a.id)).not.toContain(deleted);
    done();
    await vi.waitFor(() => expect(store.load(docKey).baselineMarkdown).toBe(source));
    expect(store.load(docKey)).toEqual({ ...latest, baselineMarkdown: source, baselineAt: expect.any(Number) });
    expect(panel.getState()).toEqual(store.load(docKey));
  });
  it('H4 两次复制逆序返回时，旧请求不能覆盖后一次的基准', async () => {
    const pending: (() => void)[] = [];
    const { store } = setup({ copyText: () => new Promise<void>(resolve => pending.push(resolve)) });
    add();
    panel.showPreview();
    get<HTMLDialogElement>('.review-preview').close();
    panel.externalUpdate(source + '新稿');
    panel.showPreview();
    pending[1]();
    await vi.waitFor(() => expect(store.load(docKey).baselineMarkdown).toBe(source + '新稿'));
    const latest = store.load(docKey);
    pending[0]();
    await Promise.resolve();
    await Promise.resolve();
    expect(store.load(docKey)).toEqual(latest);
  });
  it('复制失败保留原基准，异步回调不能影响新标签', async () => {
    let done!: (ok: boolean) => void;
    const { store } = setup({ copyText: () => new Promise<boolean>(resolve => { done = resolve; }) });
    add();
    button('复制 1 条修改意见给 AI').click();
    done(false);
    await vi.waitFor(() => expect(get('.review-copied').textContent).toContain('失败'));
    expect(store.load(docKey).baselineMarkdown).toBeNull();
    button('再次复制').click();
    panel.openDocument({ docKey: 'other', text: '另一个文件', displayPath: 'b.md' });
    done(true);
    await Promise.resolve();
    await Promise.resolve();
    expect(panel.getState()).toMatchObject({ docKey: 'other', readOnly: false, baselineMarkdown: null, annotations: [] });
    expect(store.load('other').baselineMarkdown).toBeNull();
  });
  it('填写期间外部改写原句时保留已写意见，拒绝把旧偏移套在新原文上', () => {
    setup();
    select();
    button('写批注').click();
    button('有风险').click();
    panel.externalUpdate(source.replace('第一句', '已修改'));
    button('再精简').click();
    expect(button('保存批注').disabled).toBe(true);
    expect(get<HTMLTextAreaElement>('textarea').value).toBe('有风险，再精简');
    expect(get('.review-error').textContent).toContain('原文已变化');
    expect(panel.getState().annotations).toHaveLength(0);
  });
});

describe('写批注弹窗未保存保护', () => {
  function selectFirstParagraph() {
    // 保存批注后段落开头会插入编号，不能再假设段落首个子节点是纯文本。
    const walker = document.createTreeWalker(get('.ProseMirror'), NodeFilter.SHOW_TEXT);
    let node: Text | null = null;
    while (walker.nextNode()) {
      if (walker.currentNode.textContent?.includes('第一句')) {
        node = walker.currentNode as Text;
        break;
      }
    }
    expect(node).not.toBeNull();
    const range = document.createRange();
    range.setStart(node!, 0);
    range.setEnd(node!, 3);
    window.getSelection()!.removeAllRanges();
    window.getSelection()!.addRange(range);
    node!.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
  }
  function openComposer() {
    selectFirstParagraph();
    button('写批注').click();
    return get<HTMLDialogElement>('.review-composer');
  }
  function draftArea() {
    return get<HTMLTextAreaElement>('.review-composer textarea');
  }
  function typeDraft(value: string) {
    const draft = draftArea();
    draft.value = value;
    draft.dispatchEvent(new Event('input', { bubbles: true }));
  }
  function cancelButton() {
    return document.querySelector<HTMLButtonElement>('.review-composer .review-bottom button')!;
  }
  function outsideClick(dlg: HTMLDialogElement, init: PointerEventInit = {}) {
    const base = { bubbles: true, cancelable: true, isPrimary: true, button: 0, pointerId: 1, clientX: 100, clientY: 100 };
    dlg.dispatchEvent(new PointerEvent('pointerdown', { ...base, ...init }));
    dlg.dispatchEvent(new PointerEvent('pointerup', { ...base, ...init }));
  }

  it('新建批注没写字时点外部、点取消、按 Esc 都直接关闭，只打空格也不算写了内容', () => {
    setup();
    let dlg = openComposer();
    expect(dlg.open).toBe(true);
    expect(dlg.getAttribute('closedby')).toBe('any');
    outsideClick(dlg);
    expect(dlg.open).toBe(false);

    dlg = openComposer();
    cancelButton().click();
    expect(dlg.open).toBe(false);

    dlg = openComposer();
    dlg.dispatchEvent(new Event('cancel', { cancelable: true }));
    expect(dlg.open).toBe(false);

    dlg = openComposer();
    typeDraft('   ');
    expect(dlg.getAttribute('closedby')).toBe('any');
    outsideClick(dlg);
    expect(dlg.open).toBe(false);
  });

  it('旧内核兜底外点关闭只认左键', () => {
    setup();
    const dlg = openComposer();
    expect(dlg.getAttribute('closedby')).toBe('any');
    outsideClick(dlg, { button: 2 });
    expect(dlg.open).toBe(true);
    outsideClick(dlg, { button: 1 });
    expect(dlg.open).toBe(true);
    outsideClick(dlg);
    expect(dlg.open).toBe(false);
  });

  it('写了内容后点外部不关闭、不丢文字', () => {
    setup();
    const dlg = openComposer();
    typeDraft('写了一半');
    expect(dlg.getAttribute('closedby')).toBe('closerequest');
    outsideClick(dlg);
    expect(dlg.open).toBe(true);
    expect(draftArea().value).toBe('写了一半');
    outsideClick(dlg, { button: 2 });
    expect(dlg.open).toBe(true);
    expect(draftArea().value).toBe('写了一半');
  });

  it('有未保存内容时点取消要确认两次，继续输入会撤掉确认提示', () => {
    setup();
    const dlg = openComposer();
    typeDraft('第一版');
    cancelButton().click();
    expect(dlg.open).toBe(true);
    expect(draftArea().value).toBe('第一版');
    expect(cancelButton().textContent).toBe('放弃批注？');
    expect(get('.review-composer .review-error').textContent).toContain('未保存');

    typeDraft('第一版补充');
    expect(cancelButton().textContent).toBe('取消');
    expect(get('.review-composer .review-error').textContent).toBe('');

    cancelButton().click();
    expect(dlg.open).toBe(true);
    cancelButton().click();
    expect(dlg.open).toBe(false);
  });

  it('有未保存内容时按 Esc 首次提示不关闭，再按一次才放弃关闭', () => {
    setup();
    const dlg = openComposer();
    typeDraft('第二版');
    const esc = () => {
      const event = new Event('cancel', { cancelable: true });
      dlg.dispatchEvent(event);
      return event;
    };
    expect(esc().defaultPrevented).toBe(true);
    expect(dlg.open).toBe(true);
    expect(draftArea().value).toBe('第二版');
    expect(cancelButton().textContent).toBe('放弃批注？');
    expect(esc().defaultPrevented).toBe(true);
    expect(dlg.open).toBe(false);
  });

  it('有未保存内容时点关闭按钮同样先提示再关闭', () => {
    setup();
    const dlg = openComposer();
    typeDraft('内容');
    const close = dlg.querySelector<HTMLButtonElement>('button[aria-label="关闭"]')!;
    close.click();
    expect(dlg.open).toBe(true);
    expect(draftArea().value).toBe('内容');
    expect(cancelButton().textContent).toBe('放弃批注？');
    close.click();
    expect(dlg.open).toBe(false);
  });

  it('点快捷标签算未保存内容，点外面不关，取消需二次确认', () => {
    setup();
    const dlg = openComposer();
    expect(dlg.getAttribute('closedby')).toBe('any');
    button('补证据').click();
    expect(draftArea().value).toBe('补证据');
    expect(dlg.getAttribute('closedby')).toBe('closerequest');
    outsideClick(dlg);
    expect(dlg.open).toBe(true);
    cancelButton().click();
    expect(dlg.open).toBe(true);
    expect(draftArea().value).toBe('补证据');
    cancelButton().click();
    expect(dlg.open).toBe(false);
  });

  it('编辑已有批注未改动直接关闭，改回原文又可以直接关闭', () => {
    setup();
    add();
    button('编辑批注 1').click();
    const dlg = get<HTMLDialogElement>('.review-composer');
    expect(dlg.open).toBe(true);
    expect(draftArea().value).toBe('补证据');
    expect(dlg.getAttribute('closedby')).toBe('any');
    cancelButton().click();
    expect(dlg.open).toBe(false);

    button('编辑批注 1').click();
    expect(dlg.open).toBe(true);
    typeDraft('补证据，再精简');
    expect(dlg.getAttribute('closedby')).toBe('closerequest');
    typeDraft('补证据');
    expect(dlg.getAttribute('closedby')).toBe('any');
    cancelButton().click();
    expect(dlg.open).toBe(false);

    button('编辑批注 1').click();
    typeDraft('补证据，再精简');
    outsideClick(dlg);
    expect(dlg.open).toBe(true);
    expect(draftArea().value).toBe('补证据，再精简');
    cancelButton().click();
    expect(dlg.open).toBe(true);
    cancelButton().click();
    expect(dlg.open).toBe(false);
  });

  it('保存批注、切换文档和挂起审阅都能直接关闭弹窗，不被未保存保护拦住', () => {
    const { store } = setup();
    let dlg = openComposer();
    typeDraft('写完保存');
    expect(dlg.getAttribute('closedby')).toBe('closerequest');
    button('保存批注').click();
    expect(dlg.open).toBe(false);
    expect(store.load(docKey).annotations[0]).toMatchObject({ comment: '写完保存' });

    dlg = openComposer();
    typeDraft('切文档前写了一半');
    expect(dlg.getAttribute('closedby')).toBe('closerequest');
    panel.openDocument({ docKey: 'other', text: '另一篇', displayPath: 'b.md' });
    expect(dlg.open).toBe(false);

    panel.openDocument({ docKey, text: source, displayPath: 'docs/a.md' });
    dlg = openComposer();
    typeDraft('挂起前写了一半');
    expect(dlg.getAttribute('closedby')).toBe('closerequest');
    panel.suspend();
    expect(dlg.open).toBe(false);
  });

  it('复制预览弹窗仍保持 closedby=any，不受批注保护影响', () => {
    setup();
    add();
    panel.showPreview();
    const preview = get<HTMLDialogElement>('.review-preview');
    expect(preview.getAttribute('closedby')).toBe('any');
    outsideClick(preview);
    expect(preview.open).toBe(false);
  });
});
