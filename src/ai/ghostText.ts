// 幽灵文本（Tab+→ 补全）独立 ProseMirror 插件：非破坏性 Decoration 渲染、低延迟防抖、随时打断与单次原子采纳

import type { Editor } from '@tiptap/core';
import { isHistoryTransaction } from '@tiptap/pm/history';
import { Plugin, PluginKey } from '@tiptap/pm/state';
import { Decoration, DecorationSet } from '@tiptap/pm/view';
import { acceptGhostTextUndoable } from './applyEdit';
import { cancelAiStream, getCachedAiConfig, isAiReady, nextRequestId, startAiStream } from './client';
import { buildGhostUserPrompt, extractGhostContext, isAtCompletionPoint, stripOuterCodeFence, stripThinkTags } from './context';

export interface GhostPluginState {
  requestId: string | null;
  pos: number | null;
  text: string;
  streaming: boolean;
}

const EMPTY_STATE: GhostPluginState = {
  requestId: null,
  pos: null,
  text: '',
  streaming: false,
};

export const ghostTextKey = new PluginKey<GhostPluginState>('aiGhostText');

export interface GhostTextOptions {
  editor: Editor;
  isBlocked: () => boolean;
  onToast?: (msg: string) => void;
}

export interface GhostTextController {
  cancel: () => void;
  destroy: () => void;
}

function createGhostWidget(text: string, streaming: boolean): HTMLElement {
  const wrap = document.createElement('span');
  wrap.className = 'ai-ghost-text';
  wrap.contentEditable = 'false';
  wrap.setAttribute('aria-hidden', 'true');
  wrap.textContent = text;
  if (!streaming && text.trim()) {
    const hint = document.createElement('kbd');
    hint.className = 'ai-ghost-hint';
    hint.textContent = 'Tab+→';
    wrap.appendChild(hint);
  }
  return wrap;
}

function isFloatingOverlayOpen(): boolean {
  const slash = document.getElementById('slash-menu');
  const math = document.getElementById('math-popover');
  const rewrite = document.getElementById('ai-rewrite-pop');
  return Boolean(
    (slash && !slash.classList.contains('hidden')) ||
    (math && !math.classList.contains('hidden')) ||
    (rewrite && !rewrite.classList.contains('hidden'))
  );
}

export function attachGhostTextPlugin(opts: GhostTextOptions): GhostTextController {
  const { editor } = opts;
  let debounceTimer: number | null = null;
  let activeRequestId: string | null = null;
  let rawDraft = '';
  let rafId = 0;

  const clearTimer = () => {
    if (debounceTimer !== null) {
      window.clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    if (rafId) {
      cancelAnimationFrame(rafId);
      rafId = 0;
    }
  };

  const setPluginState = (next: GhostPluginState) => {
    if (editor.isDestroyed) return;
    editor.view.dispatch(
      editor.state.tr.setMeta(ghostTextKey, next).setMeta('addToHistory', false).setMeta('aiIgnoreGhost', true)
    );
  };

  const cancel = () => {
    clearTimer();
    const prevId = activeRequestId;
    activeRequestId = null;
    rawDraft = '';
    if (prevId) {
      void cancelAiStream(prevId);
    }
    const cur = ghostTextKey.getState(editor.state);
    if (cur && (cur.requestId || cur.text || cur.pos !== null)) {
      setPluginState(EMPTY_STATE);
    }
  };

  const flushDraft = (reqId: string, pos: number, streaming: boolean) => {
    if (editor.isDestroyed || reqId !== activeRequestId) return;
    const cleaned = stripOuterCodeFence(stripThinkTags(rawDraft), streaming).replace(/^\n+/, '');
    if (!cleaned && !streaming) {
      activeRequestId = null;
      rawDraft = '';
      setPluginState(EMPTY_STATE);
      return;
    }
    setPluginState({ requestId: reqId, pos, text: cleaned, streaming });
  };

  const trigger = () => {
    debounceTimer = null;
    if (editor.isDestroyed || !editor.isEditable || !editor.view.hasFocus() || editor.view.composing) return;
    if (opts.isBlocked() || isFloatingOverlayOpen() || !isAiReady(getCachedAiConfig(), 'ghost_complete')) return;

    const { doc, selection } = editor.state;
    if (!isAtCompletionPoint(doc, selection.from, selection.to)) return;

    const ctx = extractGhostContext(doc, selection.from);
    if (!ctx.prefix.trim()) return;

    const pos = selection.from;
    const reqId = nextRequestId('ghost');
    activeRequestId = reqId;
    rawDraft = '';

    void startAiStream({
      requestId: reqId,
      taskKind: 'ghost_complete',
      messages: [{ role: 'user', content: buildGhostUserPrompt(ctx) }],
      onEvent(ev) {
        if (reqId !== activeRequestId || editor.isDestroyed) return;
        const curSel = editor.state.selection;
        if (curSel.from !== pos || curSel.to !== pos || opts.isBlocked()) {
          cancel();
          return;
        }
        if (ev.event === 'Delta') {
          const isFirstChunk = rawDraft.length === 0;
          rawDraft += ev.data;
          if (isFirstChunk) {
            flushDraft(reqId, pos, true);
          } else if (!rafId) {
            rafId = requestAnimationFrame(() => {
              rafId = 0;
              flushDraft(reqId, pos, true);
            });
          }
        } else if (ev.event === 'Done') {
          if (rafId) {
            cancelAnimationFrame(rafId);
            rafId = 0;
          }
          flushDraft(reqId, pos, false);
          if (reqId === activeRequestId) {
            activeRequestId = null;
          }
        } else if (ev.event === 'Error') {
          // 幽灵文本主打零打扰：不弹窗轰炸，但保留控制台警告方便排查
          console.warn('[AI GhostText]', ev.data);
          cancel();
        }
      },
    }).catch((err) => {
      console.warn('[AI GhostText]', err);
      if (reqId === activeRequestId) cancel();
    });
  };

  const scheduleTrigger = () => {
    clearTimer();
    const cfg = getCachedAiConfig();
    if (!isAiReady(cfg, 'ghost_complete') || opts.isBlocked() || isFloatingOverlayOpen()) return;
    if (editor.isDestroyed || !editor.isEditable || !editor.view.hasFocus() || editor.view.composing) return;
    const { doc, selection } = editor.state;
    if (!isAtCompletionPoint(doc, selection.from, selection.to)) return;
    debounceTimer = window.setTimeout(trigger, Math.max(100, Math.min(2500, cfg.ghostDelayMs || 250)));
  };

  const plugin = new Plugin<GhostPluginState>({
    key: ghostTextKey,
    state: {
      init: () => EMPTY_STATE,
      apply(tr, prev) {
        const meta = tr.getMeta(ghostTextKey) as GhostPluginState | undefined;
        if (meta) return meta;
        // 任何真实文档变更或光标移动都会立刻清空幽灵装饰
        if (tr.docChanged || tr.selectionSet) return EMPTY_STATE;
        return prev;
      },
    },
    props: {
      decorations(state) {
        const st = ghostTextKey.getState(state);
        if (!st || !st.text || st.pos === null) return DecorationSet.empty;
        if (st.pos < 0 || st.pos > state.doc.content.size) return DecorationSet.empty;
        const widget = Decoration.widget(
          st.pos,
          () => createGhostWidget(st.text, st.streaming),
          { side: 1, key: `ghost-${st.requestId || 'x'}-${st.streaming ? 1 : 0}` }
        );
        return DecorationSet.create(state.doc, [widget]);
      },
    },
    view() {
      return {
        update(view, prevState) {
          const docChanged = !view.state.doc.eq(prevState.doc);
          const selChanged = !view.state.selection.eq(prevState.selection);
          if (!docChanged && !selChanged) return;
          if (activeRequestId) {
            const prevId = activeRequestId;
            activeRequestId = null;
            rawDraft = '';
            void cancelAiStream(prevId);
          }
          if (docChanged) {
            scheduleTrigger();
          } else {
            clearTimer();
          }
        },
      };
    },
  });

  // 使用 state.apply 记录当前事务是否为程序性变更（撤销/载入/采纳自身），避免 sticky 标记吞掉下一次正常输入
  const guardKey = new PluginKey<boolean>('aiGhostGuard');
  const guardPlugin = new Plugin<boolean>({
    key: guardKey,
    state: {
      init: () => false,
      apply(tr) {
        if (!tr.docChanged) return false;
        return Boolean(tr.getMeta('aiIgnoreGhost') || tr.getMeta('preventUpdate') || isHistoryTransaction(tr));
      },
    },
  });

  const wrappedSchedule = (view: Editor['view']) => {
    if (guardKey.getState(view.state)) {
      clearTimer();
      return;
    }
    scheduleTrigger();
  };
  const finalPlugin = new Plugin<GhostPluginState>({
    key: ghostTextKey,
    state: plugin.spec.state!,
    props: plugin.spec.props!,
    view() {
      return {
        update(view, prevState) {
          const docChanged = !view.state.doc.eq(prevState.doc);
          const selChanged = !view.state.selection.eq(prevState.selection);
          if (!docChanged && !selChanged) return;
          if (activeRequestId) {
            const prevId = activeRequestId;
            activeRequestId = null;
            rawDraft = '';
            void cancelAiStream(prevId);
          }
          if (docChanged) {
            wrappedSchedule(view);
          } else {
            clearTimer();
          }
        },
      };
    },
  });

  editor.registerPlugin(guardPlugin);
  editor.registerPlugin(finalPlugin);

  // 捕获阶段处理 Tab+→ 采纳与 Esc 丢弃，避免裸按 Tab 抢占列表缩进等原生用途
  let tabHeld = false;
  const resetTabHeld = () => {
    tabHeld = false;
  };

  const onKeyDown = (event: KeyboardEvent) => {
    const target = event.target as Node | null;
    if (!editor.view.hasFocus() && !(target && editor.view.dom.contains(target))) {
      return;
    }
    if (isFloatingOverlayOpen()) {
      resetTabHeld();
      return;
    }
    const st = ghostTextKey.getState(editor.state);
    const hasGhost = Boolean(st && st.text && st.pos !== null);
    const isTabKey = event.key === 'Tab' || event.code === 'Tab';
    const isRightKey = event.key === 'ArrowRight' || event.code === 'ArrowRight';
    const plainMods = !event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey;

    // 优先处理 Tab+→：Windows WebView2 在中文输入法上屏后可能残留 keyCode===229，
    // 只要不是真实组词中（isComposing / view.composing），就必须先拦截 Tab 避免焦点切走
    if (hasGhost && plainMods && !event.isComposing && !editor.view.composing && !editor.isActive('codeBlock')) {
      if (isTabKey) {
        tabHeld = true;
        event.preventDefault();
        event.stopPropagation();
        return;
      }
      if (tabHeld && isRightKey) {
        resetTabHeld();
        event.preventDefault();
        event.stopPropagation();
        const accepted = st!.text;
        const pos = st!.pos!;
        cancel();
        acceptGhostTextUndoable(editor, accepted, pos);
        return;
      }
    }

    if (event.isComposing || editor.view.composing || event.keyCode === 229) {
      resetTabHeld();
      cancel();
      return;
    }

    if (event.key === 'Escape' && (hasGhost || activeRequestId || debounceTimer !== null)) {
      resetTabHeld();
      event.preventDefault();
      event.stopPropagation();
      cancel();
      return;
    }

    // 任意普通按键或导航键立即打断当前请求与预览
    if (
      plainMods &&
      (event.key.length === 1 || ['Backspace', 'Delete', 'Enter', 'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End', 'PageUp', 'PageDown'].includes(event.key))
    ) {
      resetTabHeld();
      if (hasGhost || activeRequestId) {
        cancel();
      }
    }
  };

  const onKeyUp = (event: KeyboardEvent) => {
    if (event.key === 'Tab' || event.code === 'Tab') {
      resetTabHeld();
    }
  };

  const onBlur = () => {
    clearImeTimer();
    resetTabHeld();
    cancel();
  };
  let imeResumeTimer: number | null = null;
  const clearImeTimer = () => {
    if (imeResumeTimer !== null) {
      window.clearTimeout(imeResumeTimer);
      imeResumeTimer = null;
    }
  };

  const onCompositionStart = () => {
    clearImeTimer();
    resetTabHeld();
    cancel();
  };

  // 中文/日文/韩文输入法上屏时 docChanged 常早于 compositionend 清标，因此在组词结束后补调度一次
  const onCompositionEnd = () => {
    clearImeTimer();
    imeResumeTimer = window.setTimeout(() => {
      imeResumeTimer = null;
      if (editor.isDestroyed || editor.view.composing || opts.isBlocked()) return;
      scheduleTrigger();
    }, 10);
  };

  window.addEventListener('keydown', onKeyDown, true);
  window.addEventListener('keyup', onKeyUp, true);
  editor.view.dom.addEventListener('blur', onBlur);
  editor.view.dom.addEventListener('compositionstart', onCompositionStart, true);
  editor.view.dom.addEventListener('compositionend', onCompositionEnd, true);

  return {
    cancel() {
      clearImeTimer();
      cancel();
    },
    destroy() {
      clearImeTimer();
      resetTabHeld();
      cancel();
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('keyup', onKeyUp, true);
      editor.view.dom.removeEventListener('blur', onBlur);
      editor.view.dom.removeEventListener('compositionstart', onCompositionStart, true);
      editor.view.dom.removeEventListener('compositionend', onCompositionEnd, true);
      editor.unregisterPlugin(ghostTextKey);
      editor.unregisterPlugin(guardKey);
    },
  };
}
