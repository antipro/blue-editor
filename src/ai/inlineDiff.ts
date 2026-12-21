// 原地流式 Diff 预览插件（选区改写）：锁住锚点范围、流式红绿对比装饰、50ms/rAF 节流与原子 Accept/Reject/Retry

import type { Editor } from '@tiptap/core';
import DiffMatchPatch from 'diff-match-patch';
import { Plugin, PluginKey, TextSelection } from '@tiptap/pm/state';
import { Decoration, DecorationSet } from '@tiptap/pm/view';
import { isMac } from '../services/bridge';
import { iconSvg } from '../utils/icons';
import { applyMarkdownRangeUndoable, selectionToMarkdown } from './applyEdit';
import { cancelAiStream, isAiReady, nextRequestId, startAiStream } from './client';
import { buildTextOffsetMap, stripOuterCodeFence, stripThinkTags } from './context';
import { REWRITE_PRESETS } from './types';

export type DiffPhase = 'idle' | 'streaming' | 'ready';

export interface InlineDiffState {
  phase: DiffPhase;
  requestId: string | null;
  from: number;
  to: number;
  originalDisplayText: string;
  originalMarkdown: string;
  draftText: string;
  instruction: string;
}

const IDLE_STATE: InlineDiffState = {
  phase: 'idle',
  requestId: null,
  from: 0,
  to: 0,
  originalDisplayText: '',
  originalMarkdown: '',
  draftText: '',
  instruction: '',
};

export const inlineDiffKey = new PluginKey<InlineDiffState>('aiInlineDiff');

export interface InlineDiffOptions {
  editor: Editor;
  isBlocked: () => boolean;
  onOpenSettings: () => void;
  onToast: (msg: string) => void;
}

export interface InlineDiffController {
  isActive: () => boolean;
  openPrompt: () => void;
  cancel: () => void;
  destroy: () => void;
}

function buildDiffDecorations(stateDoc: Editor['state']['doc'], diffState: InlineDiffState): DecorationSet {
  if (diffState.phase === 'idle' || diffState.to <= diffState.from) return DecorationSet.empty;
  if (diffState.from < 0 || diffState.to > stateDoc.content.size) return DecorationSet.empty;

  const map = buildTextOffsetMap(stateDoc, diffState.from, diffState.to);
  const original = map.text;
  const draft = diffState.draftText;

  // 尚未收到任何正文时先用柔和底色标记锁定的改写范围
  if (!draft) {
    const spans = map.rangeToPmSpans(0, original.length);
    return DecorationSet.create(
      stateDoc,
      spans.map((s) => Decoration.inline(s.from, s.to, { class: 'ai-diff-pending' }))
    );
  }

  const dmp = new DiffMatchPatch();
  dmp.Diff_Timeout = 0.05;
  const diffs = dmp.diff_main(original, draft);
  dmp.diff_cleanupSemantic(diffs);

  const decos: Decoration[] = [];
  let offset = 0;

  for (const [op, chunk] of diffs) {
    if (!chunk) continue;
    if (op === 0) {
      offset += chunk.length;
    } else if (op === -1) {
      const spans = map.rangeToPmSpans(offset, offset + chunk.length);
      for (const s of spans) {
        decos.push(Decoration.inline(s.from, s.to, { class: 'ai-diff-del' }));
      }
      offset += chunk.length;
    } else if (op === 1) {
      const pos = map.offsetToPmPos(offset);
      decos.push(
        Decoration.widget(
          pos,
          () => {
            const span = document.createElement('span');
            span.className = 'ai-diff-add';
            span.contentEditable = 'false';
            span.textContent = chunk;
            return span;
          },
          { side: 1 }
        )
      );
    }
  }

  return decos.length ? DecorationSet.create(stateDoc, decos) : DecorationSet.empty;
}

export function attachInlineDiffPlugin(opts: InlineDiffOptions): InlineDiffController {
  const { editor } = opts;

  let activeRequestId: string | null = null;
  let rawDraft = '';
  let lastRenderAt = 0;
  let throttleTimer: number | null = null;
  let rafId = 0;
  let promptAnchor: { from: number; to: number } | null = null;

  // ---------- 浮动 UI 元素（挂在 #editor-stage，不修改 index.html） ----------
  const stage = document.getElementById('editor-stage') || document.body;

  const promptPop = document.createElement('div');
  promptPop.id = 'ai-rewrite-pop';
  promptPop.className = 'floating-menu ai-rewrite-pop hidden';
  promptPop.setAttribute('role', 'dialog');
  promptPop.setAttribute('aria-label', 'AI 选区改写');

  const presetRow = document.createElement('div');
  presetRow.className = 'ai-rewrite-presets';
  for (const preset of REWRITE_PRESETS) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'mini-btn';
    btn.textContent = preset.label;
    btn.addEventListener('mousedown', (e) => e.preventDefault());
    btn.addEventListener('click', () => {
      startRewriteWithAnchor(preset.instruction);
    });
    presetRow.appendChild(btn);
  }

  const inputRow = document.createElement('div');
  inputRow.className = 'ai-rewrite-input-row';
  const promptInput = document.createElement('input');
  promptInput.type = 'text';
  promptInput.placeholder = '输入自定义改写要求，回车开始…';
  promptInput.setAttribute('aria-label', '自定义改写要求');
  const runBtn = document.createElement('button');
  runBtn.type = 'button';
  runBtn.className = 'primary-btn ai-btn-sm';
  runBtn.textContent = '改写';
  inputRow.append(promptInput, runBtn);
  promptPop.append(presetRow, inputRow);
  stage.appendChild(promptPop);

  const diffBar = document.createElement('div');
  diffBar.id = 'ai-diff-bar';
  diffBar.className = 'floating-bar ai-diff-bar hidden';
  diffBar.setAttribute('role', 'toolbar');
  diffBar.setAttribute('aria-label', 'AI 改写预览操作');

  const statusLabel = document.createElement('span');
  statusLabel.className = 'ai-diff-status';
  const acceptBtn = document.createElement('button');
  acceptBtn.type = 'button';
  acceptBtn.className = 'ai-diff-accept';
  acceptBtn.innerHTML = `${iconSvg('check', 13)}<span>接受</span>`;
  const retryBtn = document.createElement('button');
  retryBtn.type = 'button';
  retryBtn.innerHTML = `${iconSvg('refresh', 13)}<span>重试</span>`;
  const rejectBtn = document.createElement('button');
  rejectBtn.type = 'button';
  rejectBtn.className = 'danger';
  rejectBtn.innerHTML = `${iconSvg('close', 13)}<span>放弃</span>`;
  diffBar.append(statusLabel, acceptBtn, retryBtn, rejectBtn);
  stage.appendChild(diffBar);

  // ---------- 非侵入式注入 #bubble-bar 的「AI 改写」按钮 ----------
  const bubbleMainRow = document.querySelector<HTMLElement>('#bubble-bar .bubble-main-row');
  let bubbleSep: HTMLSpanElement | null = null;
  let bubbleBtn: HTMLButtonElement | null = null;
  if (bubbleMainRow) {
    bubbleSep = document.createElement('span');
    bubbleSep.className = 'bar-sep';
    bubbleSep.setAttribute('aria-hidden', 'true');
    bubbleBtn = document.createElement('button');
    bubbleBtn.type = 'button';
    bubbleBtn.className = 'ai-bubble-btn';
    bubbleBtn.title = 'AI 选区改写（润色 / 扩写 / 翻译）';
    bubbleBtn.setAttribute('aria-label', 'AI 改写');
    bubbleBtn.innerHTML = `${iconSvg('edit', 13)}<span>AI 改写</span>`;
    bubbleBtn.addEventListener('mousedown', (e) => {
      e.preventDefault();
      e.stopPropagation();
      openPrompt();
    });
    bubbleMainRow.append(bubbleSep, bubbleBtn);
  }

  const clearTimers = () => {
    if (throttleTimer !== null) {
      window.clearTimeout(throttleTimer);
      throttleTimer = null;
    }
    if (rafId) {
      cancelAnimationFrame(rafId);
      rafId = 0;
    }
  };

  const setDiffState = (next: InlineDiffState) => {
    if (editor.isDestroyed) return;
    editor.view.dispatch(
      editor.state.tr.setMeta(inlineDiffKey, next).setMeta('addToHistory', false).setMeta('aiIgnoreGhost', true)
    );
  };

  const positionFloatingEl = (el: HTMLElement, from: number, to: number) => {
    if (editor.isDestroyed) return;
    const safeFrom = Math.max(0, Math.min(from, editor.state.doc.content.size));
    const safeTo = Math.max(safeFrom, Math.min(to, editor.state.doc.content.size));
    try {
      const start = editor.view.coordsAtPos(safeFrom);
      const end = editor.view.coordsAtPos(safeTo);
      const selTop = Math.min(start.top, end.top);
      const selBottom = Math.max(start.bottom, end.bottom);
      const midX = (start.left + end.left) / 2;

      el.style.visibility = 'hidden';
      el.classList.remove('hidden');
      const rect = el.getBoundingClientRect();
      const w = rect.width || 280;
      const h = rect.height || 40;
      const left = Math.max(12, Math.min(midX - w / 2, window.innerWidth - w - 12));
      const spaceAbove = selTop - 48;
      let top = spaceAbove >= h + 10 ? selTop - h - 8 : selBottom + 8;
      top = Math.max(48, Math.min(top, window.innerHeight - h - 12));
      el.style.left = `${Math.round(left)}px`;
      el.style.top = `${Math.round(top)}px`;
      el.style.visibility = '';
    } catch {
      el.classList.add('hidden');
    }
  };

  const syncDiffBar = (st: InlineDiffState) => {
    if (st.phase === 'idle') {
      diffBar.classList.add('hidden');
      return;
    }
    if (st.phase === 'streaming') {
      statusLabel.textContent = '生成中…';
      statusLabel.classList.add('is-streaming');
      acceptBtn.disabled = !st.draftText.trim();
      retryBtn.disabled = true;
      rejectBtn.innerHTML = `${iconSvg('close', 13)}<span>停止</span>`;
    } else {
      statusLabel.textContent = '预览改写';
      statusLabel.classList.remove('is-streaming');
      acceptBtn.disabled = !st.draftText.trim();
      retryBtn.disabled = false;
      rejectBtn.innerHTML = `${iconSvg('close', 13)}<span>放弃</span>`;
    }
    positionFloatingEl(diffBar, st.from, st.to);
  };

  const closePrompt = () => {
    promptAnchor = null;
    promptPop.classList.add('hidden');
    promptInput.value = '';
  };

  const cancel = () => {
    clearTimers();
    const prevId = activeRequestId;
    activeRequestId = null;
    rawDraft = '';
    if (prevId) void cancelAiStream(prevId);
    const cur = inlineDiffKey.getState(editor.state);
    if (cur && cur.phase !== 'idle') {
      setDiffState(IDLE_STATE);
    }
    diffBar.classList.add('hidden');
  };

  const flushDraft = (reqId: string, streaming: boolean) => {
    if (editor.isDestroyed || reqId !== activeRequestId) return;
    const cur = inlineDiffKey.getState(editor.state);
    if (!cur || cur.requestId !== reqId) return;
    const cleaned = stripOuterCodeFence(stripThinkTags(rawDraft), streaming);
    lastRenderAt = performance.now();
    const next: InlineDiffState = {
      ...cur,
      phase: streaming ? 'streaming' : 'ready',
      draftText: cleaned,
    };
    setDiffState(next);
    syncDiffBar(next);
  };

  const scheduleFlush = (reqId: string) => {
    const elapsed = performance.now() - lastRenderAt;
    const run = () => {
      rafId = 0;
      flushDraft(reqId, true);
    };
    if (elapsed >= 50) {
      if (!rafId) rafId = requestAnimationFrame(run);
    } else if (throttleTimer === null) {
      throttleTimer = window.setTimeout(() => {
        throttleTimer = null;
        if (!rafId) rafId = requestAnimationFrame(run);
      }, 50 - elapsed);
    }
  };

  const runRewrite = (from: number, to: number, originalDisplayText: string, originalMarkdown: string, instruction: string) => {
    if (!isAiReady(undefined, 'inline_rewrite')) {
      opts.onToast('请先在「设置中心 → AI 大模型」中启用并配置模型');
      opts.onOpenSettings();
      return;
    }
    cancel();
    const reqId = nextRequestId('rewrite');
    activeRequestId = reqId;
    rawDraft = '';

    const initial: InlineDiffState = {
      phase: 'streaming',
      requestId: reqId,
      from,
      to,
      originalDisplayText,
      originalMarkdown,
      draftText: '',
      instruction,
    };
    setDiffState(initial);
    syncDiffBar(initial);

    // 给模型提供少量前后文便于衔接语气，但要求只输出选中部分的改写结果
    const contextBefore = editor.state.doc.textBetween(Math.max(0, from - 240), from, '\n');
    const contextAfter = editor.state.doc.textBetween(to, Math.min(editor.state.doc.content.size, to + 160), '\n');
    const userPrompt = [
      `【改写要求】${instruction}`,
      contextBefore.trim() ? `【上文语境（不要输出）】\n${contextBefore}` : '',
      `【待改写原文】\n${originalMarkdown}`,
      contextAfter.trim() ? `【下文语境（不要输出）】\n${contextAfter}` : '',
      '请直接输出改写后的【待改写原文】正文：',
    ].filter(Boolean).join('\n\n');

    void startAiStream({
      requestId: reqId,
      taskKind: 'inline_rewrite',
      messages: [{ role: 'user', content: userPrompt }],
      onEvent(ev) {
        if (reqId !== activeRequestId || editor.isDestroyed) return;
        if (ev.event === 'Delta') {
          rawDraft += ev.data;
          scheduleFlush(reqId);
        } else if (ev.event === 'Done') {
          clearTimers();
          const finalText = stripOuterCodeFence(stripThinkTags(rawDraft), false).trim();
          const cur = inlineDiffKey.getState(editor.state);
          if (!cur || cur.requestId !== reqId) return;
          activeRequestId = null;
          if (!finalText) {
            setDiffState(IDLE_STATE);
            diffBar.classList.add('hidden');
            opts.onToast('模型未返回有效改写内容');
            return;
          }
          const next: InlineDiffState = { ...cur, phase: 'ready', draftText: finalText };
          setDiffState(next);
          syncDiffBar(next);
        } else if (ev.event === 'Error') {
          cancel();
          opts.onToast(`AI 改写失败：${ev.data}`);
        }
      },
    }).catch((err) => {
      if (reqId === activeRequestId) {
        cancel();
        opts.onToast(`AI 改写失败：${err instanceof Error ? err.message : String(err)}`);
      }
    });
  };

  const startRewriteWithAnchor = (instruction: string) => {
    const trimmed = instruction.trim();
    if (!trimmed) {
      promptInput.focus();
      return;
    }
    const anchor = promptAnchor;
    closePrompt();
    if (!anchor || editor.isDestroyed || opts.isBlocked()) return;
    const { from, to } = anchor;
    if (to <= from || to > editor.state.doc.content.size) return;
    const originalDisplayText = buildTextOffsetMap(editor.state.doc, from, to).text;
    const originalMarkdown = selectionToMarkdown(editor, from, to);
    if (!originalDisplayText.trim() && !originalMarkdown.trim()) {
      opts.onToast('请先选中需要改写的文字');
      return;
    }
    runRewrite(from, to, originalDisplayText, originalMarkdown, trimmed);
  };

  const openPrompt = () => {
    if (editor.isDestroyed || !editor.isEditable) return;
    if (opts.isBlocked()) {
      opts.onToast('大文件或源码模式下暂不支持原地改写对比，可使用右侧 AI 对话');
      return;
    }
    const { selection } = editor.state;
    if (selection.empty || !(selection instanceof TextSelection)) {
      opts.onToast('请先选中一段文字再触发 AI 改写');
      return;
    }
    if (!isAiReady(undefined, 'inline_rewrite')) {
      opts.onToast('请先在「设置中心 → AI 大模型」中启用并配置模型');
      opts.onOpenSettings();
      return;
    }
    document.getElementById('bubble-bar')?.classList.add('hidden');
    promptAnchor = { from: selection.from, to: selection.to };
    promptInput.value = '';
    positionFloatingEl(promptPop, selection.from, selection.to);
    promptInput.focus();
  };

  // ---------- 按钮与键盘事件 ----------
  runBtn.addEventListener('mousedown', (e) => e.preventDefault());
  runBtn.addEventListener('click', () => startRewriteWithAnchor(promptInput.value));
  promptInput.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === 'Enter') {
      e.preventDefault();
      startRewriteWithAnchor(promptInput.value);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      closePrompt();
      editor.view.focus();
    }
  });

  acceptBtn.addEventListener('mousedown', (e) => e.preventDefault());
  acceptBtn.addEventListener('click', () => {
    const st = inlineDiffKey.getState(editor.state);
    if (!st || st.phase === 'idle' || !st.draftText.trim()) return;
    const { from, to, draftText } = st;
    cancel();
    applyMarkdownRangeUndoable(editor, draftText, from, to, { focus: true });
    opts.onToast(`已接受改写（按 ${isMac() ? '⌘Z' : 'Ctrl+Z'} 可一键还原）`);
  });

  retryBtn.addEventListener('mousedown', (e) => e.preventDefault());
  retryBtn.addEventListener('click', () => {
    const st = inlineDiffKey.getState(editor.state);
    if (!st || st.phase === 'idle') return;
    runRewrite(st.from, st.to, st.originalDisplayText, st.originalMarkdown, st.instruction);
  });

  rejectBtn.addEventListener('mousedown', (e) => e.preventDefault());
  rejectBtn.addEventListener('click', () => {
    cancel();
    editor.view.focus();
  });

  // ProseMirror 插件：维护锁定的 from/to 与红绿对比 Decoration
  let rangeInvalidated = false;
  const plugin = new Plugin<InlineDiffState>({
    key: inlineDiffKey,
    state: {
      init: () => IDLE_STATE,
      apply(tr, prev) {
        const meta = tr.getMeta(inlineDiffKey) as InlineDiffState | undefined;
        if (meta) return meta;
        if (prev.phase === 'idle' || !tr.docChanged) return prev;
        // 映射选区；若用户在预览期间直接改动了锁定区间，安全放弃预览绝不误覆写
        const mappedFrom = tr.mapping.map(prev.from, 1);
        const mappedTo = tr.mapping.map(prev.to, -1);
        if (mappedTo <= mappedFrom || mappedTo > tr.doc.content.size) {
          rangeInvalidated = true;
          return IDLE_STATE;
        }
        const currentText = buildTextOffsetMap(tr.doc, mappedFrom, mappedTo).text;
        if (currentText !== prev.originalDisplayText) {
          rangeInvalidated = true;
          return IDLE_STATE;
        }
        return { ...prev, from: mappedFrom, to: mappedTo };
      },
    },
    props: {
      decorations(state) {
        const st = inlineDiffKey.getState(state);
        if (!st || st.phase === 'idle') return DecorationSet.empty;
        return buildDiffDecorations(state.doc, st);
      },
    },
    view() {
      return {
        update(view) {
          if (rangeInvalidated) {
            rangeInvalidated = false;
            clearTimers();
            const prevId = activeRequestId;
            activeRequestId = null;
            rawDraft = '';
            if (prevId) void cancelAiStream(prevId);
            diffBar.classList.add('hidden');
            opts.onToast('原选区已变更，已自动结束改写预览');
            return;
          }
          const st = inlineDiffKey.getState(view.state);
          if (st && st.phase !== 'idle') {
            positionFloatingEl(diffBar, st.from, st.to);
          }
        },
      };
    },
  });

  editor.registerPlugin(plugin);

  const onDocMouseDown = (e: MouseEvent) => {
    const target = e.target;
    if (!(target instanceof Node)) return;
    if (!promptPop.classList.contains('hidden') && !promptPop.contains(target) && target !== bubbleBtn) {
      closePrompt();
    }
  };

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === 'Escape') {
      if (!promptPop.classList.contains('hidden')) {
        e.preventDefault();
        closePrompt();
        editor.view.focus();
      } else {
        const st = inlineDiffKey.getState(editor.state);
        if (st && st.phase !== 'idle') {
          e.preventDefault();
          cancel();
          editor.view.focus();
        }
      }
    }
  };

  const scrollEl = document.getElementById('wysiwyg-scroll');
  const onScrollOrResize = () => {
    const st = inlineDiffKey.getState(editor.state);
    if (st && st.phase !== 'idle') positionFloatingEl(diffBar, st.from, st.to);
    if (!promptPop.classList.contains('hidden') && promptAnchor) {
      positionFloatingEl(promptPop, promptAnchor.from, promptAnchor.to);
    }
  };

  document.addEventListener('mousedown', onDocMouseDown);
  window.addEventListener('keydown', onKeyDown);
  scrollEl?.addEventListener('scroll', onScrollOrResize, { passive: true });
  window.addEventListener('resize', onScrollOrResize);

  return {
    isActive: () => {
      const st = inlineDiffKey.getState(editor.state);
      return Boolean((st && st.phase !== 'idle') || !promptPop.classList.contains('hidden'));
    },
    openPrompt,
    cancel() {
      closePrompt();
      cancel();
    },
    destroy() {
      closePrompt();
      cancel();
      document.removeEventListener('mousedown', onDocMouseDown);
      window.removeEventListener('keydown', onKeyDown);
      scrollEl?.removeEventListener('scroll', onScrollOrResize);
      window.removeEventListener('resize', onScrollOrResize);
      promptPop.remove();
      diffBar.remove();
      bubbleSep?.remove();
      bubbleBtn?.remove();
      editor.unregisterPlugin(inlineDiffKey);
    },
  };
}
