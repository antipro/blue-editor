import type { EditorView } from '@tiptap/pm/view';
import {
  computeReviewDiff, createReviewAnnotation, createReviewStore, evaluateAnnotationsAgainstDiff,
  formatReviewFeedback, isLargeReviewText, reviewDocKey, type AnnotationLocation,
  type DocumentReviewState, type ReviewAnnotation, type ReviewDiff, type ReviewEvaluation, type ReviewStorageAdapter,
} from '../services/reviewStore';
import { reviewNumber, reviewSelection, scrollToReviewHunk, setReviewDecorationState } from '../editor/reviewDecorations';
import '../styles/review.css';

export interface ReviewPanelDeps {
  panelHost: HTMLElement;
  bannerHost: HTMLElement;
  overlayHost?: HTMLElement;
  onCount?: (size: number) => void;
  /** 操作前同步本地编辑，避免用载入时的旧稿建立对照。 */
  currentText?: () => string | null;
  jumpSource?: (start: number, end: number) => boolean;
  getView: () => EditorView | null;
  storage?: ReviewStorageAdapter;
  copyText?: (text: string) => Promise<void | boolean>;
  onToast?: (message: string) => void;
  onReadOnlyChange?: (locked: boolean) => void;
  onOpenPanel?: () => void;
  onClosePanel?: () => void;
}

export interface ReviewDocument {
  /** 未保存的新稿应使用每个标签独立的临时键。 */
  docKey: string;
  displayPath: string | (() => string);
  external?: boolean;
  text: string;
}

type Picked = { start: number; end: number; plain: string; box: DOMRect };
let instance = 0;

function element<K extends keyof HTMLElementTagNameMap>(tag: K, className: string, text?: string) {
  const el = document.createElement(tag);
  el.className = className;
  if (text !== undefined) el.textContent = text;
  return el;
}

const icons = {
  edit: 'M14 5l5 5M4 15 16 3q1.5-1.5 3 0l2 2q1.5 1.5 0 3L9 20l-6 1Z',
  trash: 'M3 6h18M9 6V3h6v3M5 6l1 15h12l1-15M10 10v7m4-7v7', close: 'M6 6l12 12M6 18 18 6',
  copy: 'M10 9h9q2 0 2 2v9q0 2-2 2h-9q-2 0-2-2v-9q0-2 2-2Zm5-4V4q0-2-2-2H5Q3 2 3 4v9q0 2 2 2',
  note: 'M6 4h12a3 3 0 0 1 3 3v8a3 3 0 0 1-3 3H9l-6 4V7a3 3 0 0 1 3-3ZM8 9h8m-8 4h5',
  check: 'm4 12 5 5L20 6', diff: 'M4 6h16m-4-4 4 4-4 4M20 18H4m4 4-4-4 4-4',
  shield: 'M12 2 4 5v6q0 7 8 11 8-4 8-11V5ZM8.5 12l2.5 2.5 5-5',
};
function icon(name: keyof typeof icons) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS(svg.namespaceURI, 'path');
  path.setAttribute('d', icons[name]);
  svg.append(path);
  return svg;
}
function button(label: string, action: () => void, cls = '', symbol?: keyof typeof icons) {
  const el = element('button', cls, label);
  el.type = 'button';
  if (symbol) el.prepend(icon(symbol));
  el.addEventListener('click', action);
  return el;
}
function iconButton(label: string, symbol: keyof typeof icons, action: () => void) {
  const el = button('', action, 'review-icon', symbol);
  el.title = label;
  el.setAttribute('aria-label', label);
  return el;
}
function floatAt(el: HTMLElement, box: DOMRect) {
  const { width, height } = el.getBoundingClientRect();
  const top = box.top - height - 10;
  el.style.top = `${Math.max(8, Math.min(innerHeight - height - 8, top < 8 ? box.bottom + 10 : top))}px`;
  el.style.left = `${Math.max(8, Math.min(innerWidth - width - 8, box.left + (box.width - width) / 2))}px`;
}
function dialog(name: string, title: HTMLElement, onRequestClose?: () => void) {
  const el = element('dialog', `review-ui review-${name}`);
  title.id = `review-title-${++instance}`;
  el.setAttribute('aria-labelledby', title.id);
  el.setAttribute('closedby', 'any');
  const row = element('div', 'review-row');
  row.append(title, iconButton('关闭', 'close', () => (onRequestClose ? onRequestClose() : el.close())));
  el.append(row);
  if (!('closedBy' in HTMLDialogElement.prototype)) {
    let down = false;
    function outside(e: PointerEvent) {
      const r = el.getBoundingClientRect();
      return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
    }
    // 旧 WebView 没有 closedby 属性：只有允许随手关闭（any）且是左键主按键按下才认这次外点。
    const canDismiss = (e: PointerEvent) =>
      el.open && e.button === 0 && el.getAttribute('closedby') === 'any';
    el.addEventListener('pointerdown', e => { down = canDismiss(e) && outside(e); });
    el.addEventListener('pointerup', e => {
      if (down && canDismiss(e) && outside(e)) el.close();
      down = false;
    });
  }
  return el;
}

/** 切换文档调用 openDocument。外部重载在编辑器完成换稿后调用 externalUpdate，普通重建调用 refresh。 */
export function initReviewPanel(deps: ReviewPanelDeps) {
  const store = createReviewStore(deps.storage);
  const events = new AbortController();
  const { signal } = events;
  let state = store.load(''), text = '', epoch = 0;
  let displayPath: ReviewDocument['displayPath'] = '';
  let diff: ReviewDiff = { changeCount: 0, hunks: [] }, evaluations: ReviewEvaluation[] = [];
  const locations = new Map<string, AnnotationLocation>();
  const unlocked = new Set<string>();
  let external = false;
  let comparing = false, index = 0, active: string | undefined;
  let picked: Picked | null = null, editing: ReviewAnnotation | undefined;
  let initialDraft = '';
  let confirmDiscard = false;
  let suspended = false;
  let large = false, previewSource = '', copyId = 0;

  const panel = element('aside', 'review-ui review-panel');
  panel.setAttribute('aria-label', '批注');
  const head = element('div', 'review-row review-head');
  const count = element('span', 'review-count');
  const heading = element('h2', '', '批注 ');
  heading.prepend(icon('note'));
  heading.append(count);
  head.append(heading);
  if (deps.onClosePanel) head.append(iconButton('收起批注栏', 'close', deps.onClosePanel));
  const list = element('ol', 'review-feed');
  const foot = element('div', 'review-footer');
  const hint = element('small', '', '批注单独保存，不写入原稿');
  hint.prepend(icon('shield'));
  const copyAll = button('', showPreview, 'review-primary');
  const status = element('div', 'review-message');
  status.setAttribute('role', 'status');
  foot.append(status, hint, copyAll);
  if (!deps.onCount) panel.append(head);
  panel.append(list, foot);
  deps.panelHost.append(panel);

  const banner = element('div', 'review-ui review-banner');
  const message = element('span', 'review-message');
  message.setAttribute('role', 'status');
  const nav = element('div', 'review-row');
  const tally = element('span', 'review-tally');
  tally.setAttribute('aria-live', 'polite');
  nav.append(button('上一处', () => showChange(index - 1)), tally, button('下一处', () => showChange(index + 1)));
  const compare = button('查看本轮差异', () => {
    if (!comparing) showChange(index);
    else { comparing = false; draw(); renderBanner(); }
  }, 'review-accent');
  banner.append(icon('diff'), message, nav, compare, button('标为已阅', markRead, '', 'check'));
  deps.bannerHost.prepend(banner);

  const toolbar = element('div', 'review-ui review-selection');
  toolbar.hidden = true;
  toolbar.addEventListener('mousedown', e => e.preventDefault());
  toolbar.append(button('写批注', () => { if (picked) compose(picked.box); }, 'review-accent', 'note'),
    element('span', 'review-separator'), button('复制原文', copySelection, '', 'copy'));
  const title = element('h1', '');
  const composer = dialog('composer', title, requestCloseComposer);
  const snippet = element('div', 'review-extract');
  const draft = element('textarea', '');
  draft.setAttribute('aria-labelledby', title.id);
  draft.rows = 3;
  draft.autofocus = true;
  draft.placeholder = '这段文字需要怎么改？';
  const quick = element('div', 'review-row review-quick');
  const save = button('保存批注', saveNote, 'review-primary');
  const error = element('div', 'review-error');
  error.setAttribute('role', 'alert');
  for (const label of ['补证据', '再精简', '有风险']) quick.append(button(label, () => {
    draft.value += (draft.value ? '，' : '') + label;
    save.disabled = !editing && !picked;
    resetDiscardPrompt();
    syncComposerGuard();
    draft.focus();
  }));
  draft.addEventListener('input', () => {
    save.disabled = !draft.value.trim() || (!editing && !picked);
    resetDiscardPrompt();
    syncComposerGuard();
  });
  draft.addEventListener('keydown', e => {
    if (e.isComposing || e.keyCode === 229 || e.key !== 'Enter' || !(e.ctrlKey || e.metaKey)) return;
    e.preventDefault();
    save.click();
  });
  const actions = element('div', 'review-row review-bottom');
  const cancelBtn = button('取消', requestCloseComposer);
  actions.append(element('small', '', /Mac/.test(navigator.platform) ? '⌘ + Enter 保存' : 'Ctrl + Enter 保存'),
    cancelBtn, save);
  composer.append(snippet, draft, quick, error, actions);
  composer.addEventListener('cancel', e => {
    // Esc 统一走内部确认：没有改动直接关闭，有没保存的内容时先提示，再按一次才放弃。
    e.preventDefault();
    requestCloseComposer();
  });
  composer.addEventListener('close', () => {
    confirmDiscard = false;
    cancelBtn.textContent = '取消';
    composer.setAttribute('closedby', 'any');
  });
  const preview = dialog('preview', element('h1', '', '给 AI 的修改意见'));
  const copied = element('div', 'review-copied');
  copied.setAttribute('role', 'status');
  const prompt = element('pre', '');
  prompt.tabIndex = 0;
  const again = button('再次复制', copyFeedback, 'review-primary', 'copy');
  preview.append(copied, prompt, again);
  (deps.overlayHost ?? document.body).append(toolbar, composer, preview);

  function notify(msg: string) {
    if (deps.onToast) deps.onToast(msg);
    else status.textContent = msg;
  }
  const discardPrompt = '还有未保存的批注内容，再点一次取消将放弃，或点保存批注。';
  function isDraftDirty() {
    return editing ? draft.value !== initialDraft : draft.value.trim().length > 0;
  }
  function syncComposerGuard() {
    // 没有改动时允许随手点外面关掉；写了内容后必须明确点保存、取消或再按一次 Esc。
    composer.setAttribute('closedby', isDraftDirty() ? 'closerequest' : 'any');
  }
  function resetDiscardPrompt() {
    if (!confirmDiscard) return;
    confirmDiscard = false;
    cancelBtn.textContent = '取消';
    if (error.textContent === discardPrompt) error.textContent = '';
  }
  function forceCloseComposer() {
    resetDiscardPrompt();
    confirmDiscard = false;
    cancelBtn.textContent = '取消';
    if (composer.open) composer.close();
  }
  function requestCloseComposer() {
    if (!composer.open) return;
    if (!isDraftDirty() || confirmDiscard) {
      forceCloseComposer();
      return;
    }
    confirmDiscard = true;
    cancelBtn.textContent = '放弃批注？';
    error.textContent = discardPrompt;
  }
  function persist(next: DocumentReviewState) {
    if (!store.save(next)) {
      const msg = '保存失败，请检查本机可用空间或缩短批注。';
      if (composer.open) error.textContent = msg;
      else notify(msg);
      return false;
    }
    unlocked.delete(next.docKey);
    state = next;
    status.textContent = '';
    return true;
  }
  function draw() {
    const view = deps.getView();
    if (!view || view.isDestroyed || suspended) return;
    setReviewDecorationState(view, {
      readOnly: state.readOnly, text, activeAnnotationId: active,
      annotations: state.readOnly && !large ? state.annotations : [],
      locations,
      hunks: comparing ? diff.hunks : [], activeHunkId: diff.hunks[index]?.id,
      onSelectAnnotation: id => selectAnnotation(id, true),
    });
  }
  function renderBanner() {
    banner.hidden = !diff.changeCount && !diff.skippedReason;
    message.textContent = diff.skippedReason ? '这次改动较多，已暂停对照。'
      : external ? `外部文件已更新 · 较上次审阅共 ${diff.changeCount} 处变化`
      : `较上次审阅有变化 · 共 ${diff.changeCount} 处`;
    nav.hidden = !comparing;
    tally.textContent = `${index + 1} / ${diff.changeCount}`;
    compare.hidden = !diff.changeCount;
    compare.textContent = comparing ? '仅看终稿' : '查看本轮差异';
  }
  function renderNotes() {
    const size = state.annotations.length;
    count.textContent = `· ${size}`;
    deps.onCount?.(size);
    copyAll.disabled = !size || large;
    copyAll.replaceChildren(icon('copy'), `复制 ${size} 条修改意见给 AI`);
    list.replaceChildren();
    if (!size || large) list.append(element('li', 'review-empty', large ? '稿件过大，已暂停批注和对照。'
      : state.readOnly ? '还没有批注。\n拖选正文，写下第一条修改意见。' : '切换到只读审阅后，拖选正文即可写批注。'));
    if (large) return;
    state.annotations.forEach((ann, i) => {
      const card = element('li', 'review-note');
      card.dataset.noteId = ann.id;
      const row = element('div', 'review-row');
      const chapter = button('', () => selectAnnotation(ann.id), 'review-chapter');
      chapter.append(element('b', '', reviewNumber(i)), element('span', '', ann.sectionTitle || '正文'));
      const tools = element('div', 'review-actions');
      const edit = iconButton(`编辑批注 ${i + 1}`, 'edit', () => compose(edit.getBoundingClientRect(), ann));
      tools.append(edit, iconButton(`删除批注 ${i + 1}`, 'trash', () => {
        if (!persist({ ...state, annotations: state.annotations.filter(a => a.id !== ann.id) })) return;
        if (active === ann.id) active = undefined;
        render();
        notify('已删除批注');
      }));
      row.append(chapter, tools);
      card.append(row, element('div', 'review-extract', ann.quote), element('p', '', ann.comment));
      const result = evaluations[i];
      if (result?.status === 'updated') {
        card.append(button('原文已更新 · 查看改动 →', () => showChange(diff.hunks.findIndex(h => h.id === result.hunkId)), 'review-state', 'check'));
      } else if (result?.status === 'changed' || diff.changeCount) {
        card.append(element('span', 'review-state', result?.status === 'changed' ? '原文位置已变化 · 待核对' : '待核对'));
      }
      card.addEventListener('click', e => { if (!(e.target as Element).closest('button')) selectAnnotation(ann.id); });
      list.append(card);
    });
    highlight();
  }
  function highlight(scroll = false) {
    for (const card of list.querySelectorAll<HTMLElement>('.review-note')) {
      const selected = card.dataset.noteId === active;
      card.classList.toggle('review-current', selected);
      if (selected && scroll) card.scrollIntoView?.({ block: 'nearest' });
    }
  }
  function render() {
    if (suspended) return;
    locations.clear();
    evaluations = large ? [] : evaluateAnnotationsAgainstDiff(state.annotations, state.baselineMarkdown ?? text, text, diff, locations);
    renderNotes();
    renderBanner();
    draw();
  }
  function resetComparison() {
    large = isLargeReviewText(text);
    comparing = false;
    index = 0;
    active = undefined;
    diff = state.baselineMarkdown === null || large ? { changeCount: 0, hunks: [] } : computeReviewDiff(state.baselineMarkdown, text);
    render();
  }
  function syncText() {
    if (suspended) return false;
    if (!deps.currentText) return true;
    const latest = deps.currentText();
    if (latest === null) return false;
    if (latest !== text) {
      external = false;
      text = latest;
      resetComparison();
    }
    return true;
  }
  function setReadOnly(value: boolean) {
    if (suspended) return false;
    if (state.readOnly === value) return true;
    if (!syncText()) return false;
    if (value) {
      if (!persist({ ...state, readOnly: true })) return false;
    } else {
      state = { ...state, readOnly: false };
      if (!store.save(state)) {
        unlocked.add(state.docKey);
        notify('本次已恢复编辑，未能保存审阅偏好');
      }
    }
    toolbar.hidden = true;
    if (!value) comparing = false;
    deps.onReadOnlyChange?.(value);
    render();
    return true;
  }
  function selectAnnotation(id: string, fromText = false) {
    if (!state.annotations.some(a => a.id === id) || !setReadOnly(true)) return;
    active = id;
    if (fromText) deps.onOpenPanel?.();
    highlight(fromText);
    draw();
    if (!fromText) {
      const location = locations.get(id);
      if (location?.status === 'found' && deps.jumpSource?.(location.start, location.end)) return;
      const notes = deps.getView()?.dom.querySelectorAll<HTMLElement>('[data-review-note]');
      const target = Array.from(notes ?? []).find(el => el.dataset.reviewNote === id);
      if (target) target.scrollIntoView?.({ block: 'center' });
      else notify(location?.status === 'found' ? '无法在排版正文中定位这条批注，请切到源码查看。' : '原文位置已变化，请核对摘录。');
    }
  }
  function showChange(pos: number) {
    if (!setReadOnly(true) || !diff.changeCount) return;
    index = (pos + diff.changeCount) % diff.changeCount;
    const id = diff.hunks[index].id;
    comparing = true;
    active = evaluations.find(e => e.status === 'updated' && e.hunkId === id)?.id;
    highlight(true);
    renderBanner();
    draw();
    const hunk = diff.hunks[index];
    if (deps.jumpSource?.(hunk.currentStart, hunk.currentEnd)) return;
    const view = deps.getView();
    if (view && !scrollToReviewHunk(view, id)) notify('无法在排版正文中定位这处改动，请切到源码查看。');
  }
  function annotationsForBaseline() {
    return state.annotations.map((ann, i) => evaluations[i]?.status === 'pending' ? ann : { ...ann, detached: true });
  }
  function markRead() {
    if (!syncText() || large || !persist({ ...state, annotations: annotationsForBaseline(), baselineMarkdown: text, baselineAt: Date.now() })) return;
    copyId++;
    resetComparison();
    notify('已标为已阅，下次将从这份终稿开始对照。');
  }

  function compose(box: DOMRect, note?: ReviewAnnotation) {
    toolbar.hidden = true;
    editing = note;
    initialDraft = note?.comment ?? '';
    confirmDiscard = false;
    cancelBtn.textContent = '取消';
    title.textContent = note ? '编辑批注' : '写批注';
    snippet.textContent = note?.quote ?? picked!.plain;
    draft.value = initialDraft;
    error.textContent = '';
    save.disabled = !draft.value.trim();
    syncComposerGuard();
    composer.showModal();
    floatAt(composer, box);
    draft.focus();
    draft.setSelectionRange(draft.value.length, draft.value.length);
  }
  function saveNote() {
    const comment = draft.value.trim();
    if (!comment || !composer.open || (!editing && !picked)) return;
    resetDiscardPrompt();
    const note = editing ? { ...editing, comment, updatedAt: Date.now() }
      : createReviewAnnotation(text, picked!.start, picked!.end, comment);
    const annotations = editing ? state.annotations.map(a => a.id === note.id ? note : a) : [...state.annotations, note];
    if (!persist({ ...state, annotations })) return;
    forceCloseComposer();
    window.getSelection()?.removeAllRanges();
    active = note.id;
    render();
    deps.onOpenPanel?.();
    highlight(true);
  }
  async function copy(value: string) {
    try {
      if (deps.copyText) return await deps.copyText(value) !== false;
      await navigator.clipboard.writeText(value);
      return true;
    } catch { return false; }
  }
  async function copySelection() {
    if (!picked) return;
    toolbar.hidden = true;
    const gen = epoch;
    const ok = await copy(picked.plain);
    if (gen === epoch) notify(ok ? '已复制原文' : '复制失败，请使用系统复制快捷键。');
  }
  function showPreview() {
    if (!syncText()) return;
    if (large || !state.annotations.length) return notify(large ? '稿件过大，已暂停批注和对照。' : '这篇稿件还没有批注。');
    previewSource = text;
    const path = typeof displayPath === 'function' ? displayPath() : displayPath;
    prompt.textContent = formatReviewFeedback({ displayPath: path, annotations: state.annotations, text, locations });
    preview.showModal();
    prompt.scrollTop = 0;
    void copyFeedback();
  }
  async function copyFeedback() {
    const gen = epoch, id = ++copyId, docKey = state.docKey, snapshot = previewSource;
    copied.textContent = '正在复制…';
    const ok = await copy(prompt.textContent!);
    if (gen !== epoch || id !== copyId || docKey !== state.docKey) return;
    if (!ok) {
      copied.textContent = '复制失败，请手动复制下方的修改意见。';
      if (preview.open) window.getSelection()?.selectAllChildren(prompt);
      return;
    }
    // 只更新复制时的正文基准，保留等待期间对批注的所有改动。
    if (!persist({ ...state, baselineMarkdown: snapshot, baselineAt: Date.now() })) {
      copied.textContent = '意见已复制，但未能保存这次审阅进度。';
      return;
    }
    copied.textContent = '已复制，可直接粘贴给 Claude Code 或 Codex。';
    resetComparison();
  }

  function showSelection(selection: Picked | null) {
    if (suspended || composer.open || preview.open) return;
    const valid = selection && Number.isInteger(selection.start) && Number.isInteger(selection.end);
    picked = state.readOnly && !large && valid && selection.plain.trim() && selection.start >= 0 && selection.end <= text.length
      && selection.end > selection.start && text.slice(selection.start, selection.end).trim() ? selection : null;
    toolbar.hidden = !picked;
    if (picked) floatAt(toolbar, picked.box);
  }
  function readSelection() {
    const view = deps.getView(), sel = window.getSelection();
    if (suspended || !state.readOnly || large || !view || view.isDestroyed || !sel?.rangeCount || sel.isCollapsed
      || !view.dom.contains(sel.anchorNode) || !view.dom.contains(sel.focusNode)) return null;
    const range = sel.getRangeAt(0);
    const result = reviewSelection(view, text, view.posAtDOM(range.startContainer, range.startOffset), view.posAtDOM(range.endContainer, range.endOffset));
    if (!result && !sel.isCollapsed && sel.toString().trim()) notify('无法在原稿中定位这段文字，请缩小选区后重试。');
    return result && { ...result, box: range.getClientRects?.()[0] ?? range.getBoundingClientRect?.() ?? view.dom.getBoundingClientRect() };
  }
  function hide() { toolbar.hidden = true; }
  document.addEventListener('pointerdown', e => { if (!toolbar.contains(e.target as Node)) hide(); }, { signal });
  document.addEventListener('mouseup', e => {
    if (!toolbar.contains(e.target as Node)) showSelection(readSelection());
  }, { signal });
  document.addEventListener('keyup', e => { if (e.key === 'Shift') showSelection(readSelection()); }, { signal });
  document.addEventListener('keydown', e => {
    if (e.key === 'Escape') hide();
    if ((e.ctrlKey || e.metaKey) && e.altKey && e.key.toLowerCase() === 'm' && !composer.open && !preview.open) {
      showSelection(readSelection());
      if (picked) { e.preventDefault(); compose(picked.box); }
    }
  }, { signal });
  document.addEventListener('scroll', hide, { capture: true, signal });
  window.addEventListener('resize', () => {
    hide();
    if (composer.open) floatAt(composer, new DOMRect(innerWidth / 2, innerHeight / 2));
  }, { signal });

  function clearTransient() {
    epoch++;
    hide();
    if (preview.open) preview.close();
    if (composer.open) forceCloseComposer();
    confirmDiscard = false;
    cancelBtn.textContent = '取消';
    picked = null;
    editing = undefined;
    prompt.textContent = previewSource = draft.value = snippet.textContent = status.textContent = '';
  }
  resetComparison();
  return {
    openDocument(doc: ReviewDocument) {
      clearTransient();
      suspended = false;
      panel.hidden = false;
      list.scrollTop = 0;
      state = store.load(doc.docKey);
      if (unlocked.has(state.docKey)) state.readOnly = false;
      external = !!doc.external;
      text = doc.text;
      displayPath = doc.displayPath;
      deps.onReadOnlyChange?.(state.readOnly);
      resetComparison();
    },
    // 让出一帧或等待关页确认时，旧稿仍归原标签，保持原有写保护。
    suspend() {
      if (suspended) return;
      suspended = true;
      clearTransient();
      panel.hidden = banner.hidden = true;
      list.replaceChildren();
      deps.onCount?.(0);
      const view = deps.getView();
      if (view && !view.isDestroyed) setReviewDecorationState(view, { readOnly: state.readOnly });
    },
    get suspended() { return suspended; },
    get needsSync() { return !suspended && (!!state.annotations.length || state.baselineMarkdown !== null); },
    syncText, showPreview,
    externalUpdate(current: string, docKey = state.docKey, before?: string, active = true, locked = false) {
      if (signal.aborted) return;
      const mounted = active && !suspended && reviewDocKey(docKey) === state.docKey;
      if (!mounted && before === undefined) return;
      before ??= text;
      const record = mounted ? state : store.load(docKey);
      // 只在确认换稿成功后记下目标标签的首份原稿，后台换稿不触碰当前面板。
      if ((locked || record.readOnly || record.annotations.length) && record.baselineMarkdown === null
        && before !== current && !isLargeReviewText(before)) {
        const next = { ...record, baselineMarkdown: before, baselineAt: Date.now() };
        if (mounted) persist(next);
        else if (!store.save(next)) deps.onToast?.('未能保存后台文档的审阅进度，请检查本机可用空间。');
      }
      if (!mounted) return;
      hide();
      // 外部换稿时保留正在填写的意见和原句，不能用旧偏移摘取新稿。
      if (composer.open && !editing && picked && text !== current) {
        const old = createReviewAnnotation(text, picked.start, picked.end, '待填写');
        const draftLocations = new Map<string, AnnotationLocation>();
        evaluateAnnotationsAgainstDiff([old], text, current, undefined, draftLocations);
        const loc = draftLocations.get(old.id);
        if (loc?.status === 'found') picked = { ...picked, start: loc.start, end: loc.end };
        else {
          picked = null;
          resetDiscardPrompt();
          error.textContent = '选中的原文已变化，请先复制批注内容，再重新选择原文。';
          save.disabled = true;
        }
      }
      if (before !== current) external = true;
      text = current;
      resetComparison();
    },
    getState: () => structuredClone(state),
    refresh: draw, setReadOnly, showSelection, selectAnnotation, markRead,
    destroy() {
      clearTransient();
      events.abort();
      const view = deps.getView();
      if (view && !view.isDestroyed) setReviewDecorationState(view, { readOnly: false });
      for (const el of [toolbar, composer, preview, panel, banner]) el.remove();
    },
  };
}
