// AI 模块统一入口：一次性装配设置页、幽灵文本、原地流式 Diff 与右侧对话侧栏，最大化降低对原仓库的侵入

import './ai.css';
import type { Editor } from '@tiptap/core';
import { deferToDialog } from '../ui/tabSafety';
import { mountAiChatPanel } from './chatPanel';
import { loadAiConfig } from './client';
import { attachGhostTextPlugin } from './ghostText';
import { attachInlineDiffPlugin } from './inlineDiff';
import { mountAiSettingsTab } from './settingsTab';

export interface InitAiOptions {
  editor: Editor;
  isSourceMode: () => boolean;
  isLargeFile: () => boolean;
  isComposing: () => boolean;
  getActiveSourceInput: () => HTMLTextAreaElement | null;
  openSettingsTab: () => void;
  showToast: (msg: string) => void;
}

export interface AiHandle {
  cancelAll: () => void;
  toggleChat: (force?: boolean) => void;
  openRewrite: () => void;
  destroy: () => void;
}

export function initAi(opts: InitAiOptions): AiHandle {
  let diffActive = () => false;

  const ghostCtrl = attachGhostTextPlugin({
    editor: opts.editor,
    isBlocked: () => opts.isSourceMode() || opts.isLargeFile() || opts.isComposing() || diffActive(),
    onToast: opts.showToast,
  });

  let refreshSettings = () => {};
  const openAiSettings = () => {
    opts.openSettingsTab();
    refreshSettings();
  };

  const diffCtrl = attachInlineDiffPlugin({
    editor: opts.editor,
    isBlocked: () => opts.isSourceMode() || opts.isLargeFile() || opts.isComposing(),
    onOpenSettings: openAiSettings,
    onToast: opts.showToast,
  });
  diffActive = diffCtrl.isActive;

  const chatCtrl = mountAiChatPanel({
    editor: opts.editor,
    isSourceMode: opts.isSourceMode,
    getActiveSourceInput: opts.getActiveSourceInput,
    openSettings: openAiSettings,
    showToast: opts.showToast,
  });

  const settingsTab = mountAiSettingsTab({
    showToast: opts.showToast,
    onSelectTab: opts.openSettingsTab,
  });
  refreshSettings = settingsTab.refresh;

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.isComposing || e.keyCode === 229 || opts.isComposing() || deferToDialog(e)) return;
    const mod = e.ctrlKey || e.metaKey;
    if (!mod || !e.shiftKey || e.altKey) return;
    const key = e.key.toLowerCase();
    if (key === 'a') {
      if (opts.isSourceMode() || opts.isLargeFile()) return;
      if (opts.editor.state.selection.empty) return;
      e.preventDefault();
      ghostCtrl.cancel();
      diffCtrl.openPrompt();
    } else if (key === 'l') {
      e.preventDefault();
      chatCtrl.toggle();
    }
  };
  window.addEventListener('keydown', onKeyDown);

  void loadAiConfig();

  return {
    cancelAll() {
      ghostCtrl.cancel();
      diffCtrl.cancel();
    },
    toggleChat: (force) => chatCtrl.toggle(force),
    openRewrite: () => {
      ghostCtrl.cancel();
      diffCtrl.openPrompt();
    },
    destroy() {
      window.removeEventListener('keydown', onKeyDown);
      ghostCtrl.destroy();
      diffCtrl.destroy();
      chatCtrl.destroy();
      settingsTab.destroy();
    },
  };
}
