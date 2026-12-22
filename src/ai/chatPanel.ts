// 右侧可折叠 AI 对话侧栏：独立多轮会话、@当前选中 / @全文大纲 上下文挂载、安全 Markdown 渲染与一键插入/替换

import MarkdownIt from 'markdown-it';
import type { Editor } from '@tiptap/core';
import { isMac } from '../services/bridge';
import { sanitizeSafeHtml } from '../services/htmlSanitizer';
import { iconSvg } from '../utils/icons';
import { applyMarkdownRangeUndoable, applyTextToSource, selectionToMarkdown } from './applyEdit';
import { cancelAiStream, getCachedAiConfig, isAiReady, nextRequestId, onAiConfigChange, saveAiConfig, startAiStream } from './client';
import { extractOutlineAndSection, extractSourceOutlineAndSection } from './context';
import type { ChatMessage } from './types';

interface UiMessage {
  id: number;
  role: 'user' | 'assistant';
  content: string;
  reasoning?: string;
  tags?: string[];
  error?: string;
  streaming?: boolean;
}

export interface ChatPanelOptions {
  editor: Editor;
  isSourceMode: () => boolean;
  getActiveSourceInput: () => HTMLTextAreaElement | null;
  openSettings: () => void;
  showToast: (msg: string) => void;
}

export interface ChatPanelController {
  toggle: (force?: boolean) => void;
  isOpen: () => boolean;
  cancel: () => void;
  destroy: () => void;
}

const mdRenderer = new MarkdownIt({
  html: false,
  breaks: true,
  linkify: true,
});

function renderSafeMarkdown(markdown: string): string {
  return sanitizeSafeHtml(mdRenderer.render(markdown));
}

const CHAT_WIDTH_KEY = 'blue-editor-v1-ai-chat-width';
const DEFAULT_CHAT_WIDTH = 336;

function clampChatWidth(px: number): number {
  const maxW = Math.max(280, Math.min(560, Math.floor(window.innerWidth * 0.45)));
  return Math.round(Math.max(268, Math.min(maxW, Number.isFinite(px) ? px : DEFAULT_CHAT_WIDTH)));
}

export function mountAiChatPanel(opts: ChatPanelOptions): ChatPanelController {
  const workspace = document.getElementById('workspace');
  const topbarRight = document.querySelector('#topbar .topbar-right');
  if (!workspace) {
    return { toggle: () => {}, isOpen: () => false, cancel: () => {}, destroy: () => {} };
  }

  let open = false;
  let msgSeq = 0;
  let messages: UiMessage[] = [];
  let activeRequestId: string | null = null;
  let activeAssistantId: number | null = null;
  const reasoningOpenState = new Map<number, boolean>();
  let renderRafId = 0;
  let attachSelection = false;
  let attachOutline = false;
  let mentionOpen = false;
  let savedWidth = DEFAULT_CHAT_WIDTH;
  try {
    const raw = Number(localStorage.getItem(CHAT_WIDTH_KEY));
    if (Number.isFinite(raw) && raw >= 260) savedWidth = clampChatWidth(raw);
  } catch { /* ignore */ }

  // ---------- 顶栏入口按钮（动态挂载，不改 index.html） ----------
  const modLabel = isMac() ? '⌘⇧L' : 'Ctrl+Shift+L';
  const topBtn = document.createElement('button');
  topBtn.id = 'btn-ai-chat';
  topBtn.type = 'button';
  topBtn.className = 'icon-btn ai-topbar-btn';
  topBtn.title = `AI 对话侧栏 (${modLabel})`;
  topBtn.setAttribute('aria-label', 'AI 对话侧栏');
  topBtn.setAttribute('aria-pressed', 'false');
  topBtn.innerHTML = `<svg class="ui-ico" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="M12 3l1.9 5.3L19 10.2l-5.1 1.9L12 17.4l-1.9-5.3L5 10.2l5.1-1.9L12 3z"/><path d="M19 16l.8 2.2L22 19l-2.2.8L19 22l-.8-2.2L16 19l2.2-.8L19 16z"/></svg>`;
  if (topbarRight) {
    const anchor = document.getElementById('btn-settings') || document.getElementById('win-controls');
    if (anchor && anchor.parentElement === topbarRight) {
      topbarRight.insertBefore(topBtn, anchor);
    } else {
      topbarRight.appendChild(topBtn);
    }
  }

  // ---------- 侧栏拖拽把手与面板 DOM ----------
  const resizer = document.createElement('div');
  resizer.id = 'ai-sidebar-resizer';
  resizer.className = 'sidebar-resizer ai-sidebar-resizer hidden';
  resizer.setAttribute('role', 'separator');
  resizer.setAttribute('aria-orientation', 'vertical');
  resizer.setAttribute('aria-label', '拖动调整 AI 对话侧栏宽度');
  resizer.title = '拖动调整 AI 对话栏宽度 · 双击重置默认';

  const panel = document.createElement('aside');
  panel.id = 'ai-sidebar';
  panel.className = 'ai-sidebar hidden';
  panel.setAttribute('aria-label', 'AI 写作助手对话');
  panel.style.setProperty('--ai-chat-width', `${savedWidth}px`);

  const header = document.createElement('div');
  header.className = 'ai-chat-head';
  const titleWrap = document.createElement('div');
  titleWrap.className = 'ai-chat-title';
  titleWrap.textContent = 'AI 助手';
  const modelBadge = document.createElement('span');
  modelBadge.className = 'ai-model-badge';
  titleWrap.appendChild(modelBadge);

  const headActions = document.createElement('div');
  headActions.className = 'ai-chat-head-actions';
  const clearBtn = document.createElement('button');
  clearBtn.type = 'button';
  clearBtn.className = 'icon-btn';
  clearBtn.title = '清空对话';
  clearBtn.setAttribute('aria-label', '清空对话');
  clearBtn.innerHTML = iconSvg('trash', 14);
  const settingsBtn = document.createElement('button');
  settingsBtn.type = 'button';
  settingsBtn.className = 'icon-btn';
  settingsBtn.title = 'AI 模型设置';
  settingsBtn.setAttribute('aria-label', 'AI 模型设置');
  settingsBtn.innerHTML = iconSvg('settings', 14);
  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'icon-btn';
  closeBtn.title = '收起 AI 侧栏';
  closeBtn.setAttribute('aria-label', '收起 AI 侧栏');
  closeBtn.innerHTML = iconSvg('close', 14);
  headActions.append(clearBtn, settingsBtn, closeBtn);
  header.append(titleWrap, headActions);

  const listEl = document.createElement('div');
  listEl.className = 'ai-chat-messages';
  listEl.setAttribute('role', 'log');
  listEl.setAttribute('aria-live', 'polite');

  const composer = document.createElement('div');
  composer.className = 'ai-chat-composer';

  const mentionMenu = document.createElement('div');
  mentionMenu.className = 'ai-mention-menu hidden';
  mentionMenu.setAttribute('role', 'listbox');
  mentionMenu.setAttribute('aria-label', '引用文档上下文');

  const chipRow = document.createElement('div');
  chipRow.className = 'ai-context-chips';
  const chipSel = document.createElement('button');
  chipSel.type = 'button';
  chipSel.className = 'mini-btn ai-ctx-chip';
  chipSel.textContent = '@当前选中';
  const chipOutline = document.createElement('button');
  chipOutline.type = 'button';
  chipOutline.className = 'mini-btn ai-ctx-chip';
  chipOutline.textContent = '@全文大纲';
  chipRow.append(chipSel, chipOutline);

  const input = document.createElement('textarea');
  input.className = 'ai-chat-input';
  input.rows = 3;
  input.placeholder = '输入问题，或输入 @ 引用选区 / 大纲（Enter 发送，Shift+Enter 换行）';
  input.setAttribute('aria-label', '向 AI 提问');

  const sendRow = document.createElement('div');
  sendRow.className = 'ai-chat-send-row';
  const hint = document.createElement('span');
  hint.className = 'muted-tip ai-chat-hint';
  hint.textContent = 'Enter 发送 · ⇧Enter 换行';
  const sendBtn = document.createElement('button');
  sendBtn.type = 'button';
  sendBtn.className = 'primary-btn ai-btn-sm';
  sendBtn.textContent = '发送';
  sendRow.append(hint, sendBtn);

  composer.append(mentionMenu, chipRow, input, sendRow);
  panel.append(header, listEl, composer);
  workspace.append(resizer, panel);

  // ---------- 辅助函数 ----------
  const hasActiveSelection = (): boolean => {
    const src = opts.getActiveSourceInput();
    if (src) return src.selectionEnd > src.selectionStart;
    return !opts.editor.state.selection.empty;
  };

  const readSelectionContext = (): string => {
    const src = opts.getActiveSourceInput();
    if (src) return src.value.slice(src.selectionStart, src.selectionEnd).trim();
    const { from, to, empty } = opts.editor.state.selection;
    if (empty) return '';
    return selectionToMarkdown(opts.editor, from, to).trim();
  };

  const readOutlineContext = () => {
    const src = opts.getActiveSourceInput();
    if (src) return extractSourceOutlineAndSection(src.value, src.selectionStart);
    return extractOutlineAndSection(opts.editor.state.doc, opts.editor.state.selection.from);
  };

  const syncChips = () => {
    chipSel.classList.toggle('active', attachSelection);
    chipSel.setAttribute('aria-pressed', String(attachSelection));
    chipOutline.classList.toggle('active', attachOutline);
    chipOutline.setAttribute('aria-pressed', String(attachOutline));
  };

  const syncHeaderStatus = () => {
    const cfg = getCachedAiConfig();
    if (isAiReady(cfg, 'sidebar_chat')) {
      modelBadge.textContent = cfg.chatModel.trim();
      modelBadge.classList.remove('is-off');
    } else {
      modelBadge.textContent = '未配置';
      modelBadge.classList.add('is-off');
    }
  };

  const syncSendButton = () => {
    if (activeRequestId) {
      sendBtn.textContent = '停止';
      sendBtn.className = 'secondary-btn ai-btn-sm';
    } else {
      sendBtn.textContent = '发送';
      sendBtn.className = 'primary-btn ai-btn-sm';
    }
  };

  const insertIntoDocument = (text: string, mode: 'insert' | 'replace') => {
    const content = text.replace(/\r\n/g, '\n');
    if (!content.trim()) return;
    const src = opts.getActiveSourceInput();
    if (src) {
      if (mode === 'replace' && src.selectionEnd <= src.selectionStart) {
        opts.showToast('请先在编辑器中选中要替换的文字');
        return;
      }
      applyTextToSource(src, content, mode);
      opts.showToast(mode === 'replace' ? '已替换当前选区' : '已插入到光标处');
      return;
    }
    const { selection } = opts.editor.state;
    if (mode === 'replace' && selection.empty) {
      opts.showToast('请先在编辑器中选中要替换的文字');
      return;
    }
    const from = mode === 'replace' ? selection.from : selection.to;
    const to = selection.to;
    applyMarkdownRangeUndoable(opts.editor, content, from, to, { focus: true });
    const undoHint = isMac() ? '⌘Z' : 'Ctrl+Z';
    opts.showToast(mode === 'replace' ? `已替换当前选区（可 ${undoHint} 还原）` : `已插入到光标处（可 ${undoHint} 还原）`);
  };

  const makeActionBar = (getText: () => string, compact = false): HTMLElement => {
    const bar = document.createElement('div');
    bar.className = compact ? 'ai-msg-actions is-code' : 'ai-msg-actions';

    const insertBtn = document.createElement('button');
    insertBtn.type = 'button';
    insertBtn.className = 'mini-btn';
    insertBtn.textContent = '插入到光标处';
    insertBtn.addEventListener('mousedown', (e) => e.preventDefault());
    insertBtn.addEventListener('click', () => insertIntoDocument(getText(), 'insert'));

    const replaceBtn = document.createElement('button');
    replaceBtn.type = 'button';
    replaceBtn.className = 'mini-btn';
    replaceBtn.textContent = '替换当前选区';
    replaceBtn.addEventListener('mousedown', (e) => e.preventDefault());
    replaceBtn.addEventListener('click', () => insertIntoDocument(getText(), 'replace'));

    const copyBtn = document.createElement('button');
    copyBtn.type = 'button';
    copyBtn.className = 'mini-btn';
    copyBtn.textContent = '复制';
    copyBtn.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(getText());
        opts.showToast('已复制到剪贴板');
      } catch {
        opts.showToast('复制失败');
      }
    });

    bar.append(insertBtn, replaceBtn, copyBtn);
    return bar;
  };

  const renderMessages = (forceScroll = false) => {
    const nearBottom = listEl.scrollHeight - listEl.scrollTop - listEl.clientHeight < 64;
    listEl.replaceChildren();

    if (!messages.length) {
      const empty = document.createElement('div');
      empty.className = 'ai-chat-empty';
      const cfg = getCachedAiConfig();
      const cfgReady = isAiReady(cfg, 'sidebar_chat');
      const hasModelButDisabled = !cfg.enabled && Boolean(cfg.baseUrl.trim() && cfg.chatModel.trim());
      const p = document.createElement('p');
      p.textContent = cfgReady
        ? '在这里直接提问，或用 @当前选中 / @全文大纲 挂载文档上下文。'
        : hasModelButDisabled
          ? `已配置模型「${cfg.chatModel.trim()}」，但尚未开启 AI 助手开关。`
          : '尚未接入大模型。完成配置后即可使用侧边栏对话、选区改写与幽灵文本补全。';
      empty.appendChild(p);
      if (hasModelButDisabled) {
        const enableBtn = document.createElement('button');
        enableBtn.type = 'button';
        enableBtn.className = 'primary-btn ai-btn-sm';
        enableBtn.textContent = '立即启用 AI 助手';
        enableBtn.addEventListener('click', () => {
          enableBtn.disabled = true;
          void saveAiConfig({ enabled: true })
            .then(() => opts.showToast('已启用 AI 助手'))
            .catch((err) => {
              enableBtn.disabled = false;
              opts.showToast(`启用失败：${err instanceof Error ? err.message : String(err)}`);
            });
        });
        empty.appendChild(enableBtn);
      } else if (!cfgReady) {
        const goBtn = document.createElement('button');
        goBtn.type = 'button';
        goBtn.className = 'primary-btn ai-btn-sm';
        goBtn.textContent = '去配置 AI 大模型';
        goBtn.addEventListener('click', () => opts.openSettings());
        empty.appendChild(goBtn);
      }
      listEl.appendChild(empty);
      return;
    }

    for (const msg of messages) {
      const item = document.createElement('div');
      item.className = `ai-msg is-${msg.role}`;

      if (msg.role === 'user') {
        if (msg.tags?.length) {
          const tags = document.createElement('div');
          tags.className = 'ai-msg-tags';
          for (const t of msg.tags) {
            const span = document.createElement('span');
            span.className = 'ai-msg-tag';
            span.textContent = t;
            tags.appendChild(span);
          }
          item.appendChild(tags);
        }
        const bubble = document.createElement('div');
        bubble.className = 'ai-msg-body';
        bubble.textContent = msg.content;
        item.appendChild(bubble);
      } else {
        if (msg.reasoning && getCachedAiConfig().showReasoning) {
          const details = document.createElement('details');
          details.className = 'ai-reasoning';
          const summary = document.createElement('summary');
          summary.textContent = msg.streaming && !msg.content ? '思考中…' : '查看思考过程';
          const body = document.createElement('div');
          body.className = 'ai-reasoning-body';
          body.textContent = msg.reasoning;
          details.append(summary, body);
          if (reasoningOpenState.has(msg.id)) {
            details.open = Boolean(reasoningOpenState.get(msg.id));
          } else if (msg.streaming && !msg.content) {
            details.open = true;
          }
          details.addEventListener('toggle', () => {
            reasoningOpenState.set(msg.id, details.open);
          });
          item.appendChild(details);
        }

        if (msg.error) {
          const errEl = document.createElement('div');
          errEl.className = 'ai-msg-error';
          errEl.textContent = msg.error;
          item.appendChild(errEl);
        } else {
          const mdEl = document.createElement('div');
          mdEl.className = 'ai-msg-md';
          if (msg.content) {
            mdEl.innerHTML = renderSafeMarkdown(msg.content);
            // 为每个 fenced 代码块底部挂载快捷插入/替换/复制按钮
            mdEl.querySelectorAll('pre').forEach((pre) => {
              const codeText = (pre.querySelector('code')?.textContent ?? pre.textContent ?? '').replace(/\n$/, '');
              const wrap = document.createElement('div');
              wrap.className = 'ai-code-wrap';
              pre.replaceWith(wrap);
              wrap.append(pre, makeActionBar(() => codeText, true));
            });
          } else if (msg.streaming) {
            mdEl.innerHTML = '<span class="ai-typing">正在生成…</span>';
          }
          item.appendChild(mdEl);
          if (msg.content && !msg.streaming) {
            item.appendChild(makeActionBar(() => msg.content));
          }
        }
      }
      listEl.appendChild(item);
    }

    if (forceScroll || nearBottom) {
      listEl.scrollTop = listEl.scrollHeight;
    }
  };

  const scheduleRender = () => {
    if (renderRafId) return;
    renderRafId = requestAnimationFrame(() => {
      renderRafId = 0;
      renderMessages(false);
    });
  };

  const closeMention = () => {
    mentionOpen = false;
    mentionMenu.classList.add('hidden');
  };

  const openMentionMenu = () => {
    mentionMenu.replaceChildren();
    const selLen = readSelectionContext().length;
    const outlineInfo = readOutlineContext();
    const items = [
      {
        label: '@当前选中',
        desc: selLen ? `已选 ${selLen} 字` : '当前无选区',
        pick: () => {
          if (!hasActiveSelection()) {
            opts.showToast('编辑器中尚未选中文字');
          } else {
            attachSelection = true;
            syncChips();
          }
        },
      },
      {
        label: '@全文大纲',
        desc: outlineInfo.headingCount ? `${outlineInfo.headingCount} 个标题 + 当前章节` : '当前文档无标题，将附带当前段落',
        pick: () => {
          attachOutline = true;
          syncChips();
        },
      },
    ];
    for (const it of items) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'ai-mention-item';
      const strong = document.createElement('strong');
      strong.textContent = it.label;
      const small = document.createElement('small');
      small.textContent = it.desc;
      btn.append(strong, small);
      btn.addEventListener('mousedown', (e) => e.preventDefault());
      btn.addEventListener('click', () => {
        // 移除末尾刚输入触发菜单的 @
        const cursor = input.selectionStart;
        const before = input.value.slice(0, cursor);
        if (before.endsWith('@')) {
          input.value = before.slice(0, -1) + input.value.slice(cursor);
          input.setSelectionRange(cursor - 1, cursor - 1);
        }
        it.pick();
        closeMention();
        input.focus();
      });
      mentionMenu.appendChild(btn);
    }
    mentionOpen = true;
    mentionMenu.classList.remove('hidden');
  };

  const cancel = () => {
    if (renderRafId) {
      cancelAnimationFrame(renderRafId);
      renderRafId = 0;
    }
    const prevId = activeRequestId;
    activeRequestId = null;
    if (prevId) void cancelAiStream(prevId);
    if (activeAssistantId !== null) {
      const target = messages.find((m) => m.id === activeAssistantId);
      if (target) target.streaming = false;
      activeAssistantId = null;
    }
    syncSendButton();
    renderMessages(false);
  };

  const sendMessage = () => {
    if (activeRequestId) {
      cancel();
      return;
    }
    const question = input.value.trim();
    if (!question) return;
    if (!isAiReady(getCachedAiConfig(), 'sidebar_chat')) {
      opts.showToast('请先在「设置中心 → AI 大模型」中启用并配置模型');
      opts.openSettings();
      return;
    }

    const tags: string[] = [];
    const contextParts: string[] = [];
    if (attachSelection) {
      const selText = readSelectionContext();
      if (selText) {
        tags.push('@当前选中');
        contextParts.push(`【当前选中内容】\n${selText}`);
      } else {
        opts.showToast('当前没有选中文字，已忽略 @当前选中');
      }
    }
    if (attachOutline) {
      const info = readOutlineContext();
      if (info.outline || info.sectionBody) {
        tags.push('@全文大纲');
        const parts: string[] = [];
        if (info.outline) parts.push(`【全文大纲】\n${info.outline}`);
        if (info.sectionBody) {
          parts.push(`【当前章节${info.sectionTitle ? `：${info.sectionTitle}` : ''}】\n${info.sectionBody}`);
        }
        contextParts.push(parts.join('\n\n'));
      }
    }

    const userApiContent = contextParts.length
      ? `${contextParts.join('\n\n')}\n\n【用户问题】\n${question}`
      : question;

    // 保留最近 16 轮历史对话，控制 Token 且隔离正文编辑区状态
    const history: ChatMessage[] = messages
      .filter((m) => !m.error && m.content.trim())
      .slice(-16)
      .map((m) => ({ role: m.role, content: m.content }));
    history.push({ role: 'user', content: userApiContent });

    messages.push({ id: ++msgSeq, role: 'user', content: question, tags });
    const assistantMsg: UiMessage = {
      id: ++msgSeq,
      role: 'assistant',
      content: '',
      reasoning: '',
      streaming: true,
    };
    messages.push(assistantMsg);

    const reqId = nextRequestId('chat');
    activeRequestId = reqId;
    activeAssistantId = assistantMsg.id;

    input.value = '';
    attachSelection = false;
    attachOutline = false;
    syncChips();
    closeMention();
    syncSendButton();
    renderMessages(true);

    void startAiStream({
      requestId: reqId,
      taskKind: 'sidebar_chat',
      messages: history,
      onEvent(ev) {
        if (reqId !== activeRequestId) return;
        const target = messages.find((m) => m.id === assistantMsg.id);
        if (!target) return;
        if (ev.event === 'Delta') {
          target.content += ev.data;
          scheduleRender();
        } else if (ev.event === 'Reasoning') {
          target.reasoning = (target.reasoning || '') + ev.data;
          scheduleRender();
        } else if (ev.event === 'Done') {
          if (renderRafId) {
            cancelAnimationFrame(renderRafId);
            renderRafId = 0;
          }
          target.streaming = false;
          activeRequestId = null;
          activeAssistantId = null;
          syncSendButton();
          renderMessages(false);
        } else if (ev.event === 'Error') {
          if (renderRafId) {
            cancelAnimationFrame(renderRafId);
            renderRafId = 0;
          }
          target.streaming = false;
          target.error = ev.data;
          activeRequestId = null;
          activeAssistantId = null;
          syncSendButton();
          renderMessages(false);
        }
      },
    }).catch((err) => {
      if (reqId === activeRequestId) {
        assistantMsg.streaming = false;
        assistantMsg.error = err instanceof Error ? err.message : String(err);
        activeRequestId = null;
        activeAssistantId = null;
        syncSendButton();
        renderMessages(false);
      }
    });
  };

  const toggle = (force?: boolean) => {
    open = force !== undefined ? force : !open;
    panel.classList.toggle('hidden', !open);
    resizer.classList.toggle('hidden', !open);
    topBtn.classList.toggle('active', open);
    topBtn.setAttribute('aria-pressed', String(open));
    if (open) {
      syncHeaderStatus();
      renderMessages(false);
      input.focus();
    } else {
      closeMention();
    }
  };

  // ---------- 拖拽调宽 ----------
  let dragging = false;
  let dragStartX = 0;
  let dragStartW = savedWidth;
  const onPointerMove = (e: PointerEvent) => {
    if (!dragging) return;
    const nextW = clampChatWidth(dragStartW + (dragStartX - e.clientX));
    savedWidth = nextW;
    panel.style.setProperty('--ai-chat-width', `${nextW}px`);
  };
  const onPointerUp = () => {
    if (!dragging) return;
    dragging = false;
    resizer.classList.remove('dragging');
    document.body.style.cursor = '';
    try { localStorage.setItem(CHAT_WIDTH_KEY, String(savedWidth)); } catch { /* ignore */ }
    window.removeEventListener('pointermove', onPointerMove);
    window.removeEventListener('pointerup', onPointerUp);
  };
  resizer.addEventListener('pointerdown', (e) => {
    dragging = true;
    dragStartX = e.clientX;
    dragStartW = panel.getBoundingClientRect().width || savedWidth;
    resizer.classList.add('dragging');
    document.body.style.cursor = 'col-resize';
    window.addEventListener('pointermove', onPointerMove);
    window.addEventListener('pointerup', onPointerUp);
  });
  resizer.addEventListener('dblclick', () => {
    savedWidth = DEFAULT_CHAT_WIDTH;
    panel.style.setProperty('--ai-chat-width', `${savedWidth}px`);
    try { localStorage.setItem(CHAT_WIDTH_KEY, String(savedWidth)); } catch { /* ignore */ }
  });

  // ---------- 事件绑定 ----------
  topBtn.addEventListener('click', () => toggle());
  closeBtn.addEventListener('click', () => toggle(false));
  settingsBtn.addEventListener('click', () => opts.openSettings());
  clearBtn.addEventListener('click', () => {
    cancel();
    messages = [];
    reasoningOpenState.clear();
    renderMessages(false);
  });
  chipSel.addEventListener('mousedown', (e) => e.preventDefault());
  chipSel.addEventListener('click', () => {
    if (!attachSelection && !hasActiveSelection()) {
      opts.showToast('当前没有选中文字');
      return;
    }
    attachSelection = !attachSelection;
    syncChips();
  });
  chipOutline.addEventListener('mousedown', (e) => e.preventDefault());
  chipOutline.addEventListener('click', () => {
    attachOutline = !attachOutline;
    syncChips();
  });
  sendBtn.addEventListener('click', sendMessage);
  input.addEventListener('input', () => {
    const before = input.value.slice(0, input.selectionStart);
    if (/(?:^|\s)@$/.test(before)) {
      openMentionMenu();
    } else if (mentionOpen) {
      closeMention();
    }
  });
  input.addEventListener('keydown', (e) => {
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === 'Escape') {
      if (mentionOpen) {
        e.preventDefault();
        closeMention();
      } else if (activeRequestId) {
        e.preventDefault();
        cancel();
      }
      return;
    }
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      sendMessage();
    }
  });

  const offConfig = onAiConfigChange(() => {
    syncHeaderStatus();
    if (open && !messages.length) renderMessages(false);
  });

  syncHeaderStatus();
  syncChips();

  return {
    toggle,
    isOpen: () => open,
    cancel,
    destroy() {
      cancel();
      offConfig();
      topBtn.remove();
      resizer.remove();
      panel.remove();
    },
  };
}
