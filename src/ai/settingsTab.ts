// 设置中心「AI 大模型」标签页：动态挂载进 #settings-dialog，保持 index.html 零改动

import { bridge, isMac } from '../services/bridge';
import { getCachedAiConfig, listAiModels, loadAiConfig, onAiConfigChange, saveAiConfig, testAiConnection } from './client';
import { AI_PROVIDER_PRESETS, type AiPublicConfig } from './types';

const AI_FORK_REPO_URL = 'https://github.com/antipro/blue-editor';

export interface AiSettingsTabOptions {
  showToast: (msg: string) => void;
  onSelectTab: () => void;
}

export interface AiSettingsTabHandle {
  refresh: () => void;
  destroy: () => void;
}

export function mountAiSettingsTab(opts: AiSettingsTabOptions): AiSettingsTabHandle {
  const tabsBar = document.querySelector<HTMLElement>('#settings-dialog .settings-tabs');
  const bodyEl = document.querySelector<HTMLElement>('#settings-dialog .settings-body');
  if (!tabsBar || !bodyEl) return { refresh: () => {}, destroy: () => {} };

  const tabBtn = document.createElement('button');
  tabBtn.type = 'button';
  tabBtn.className = 'settab';
  tabBtn.dataset.set = 'ai';
  tabBtn.setAttribute('role', 'tab');
  tabBtn.setAttribute('aria-selected', 'false');
  tabBtn.setAttribute('aria-controls', 'set-pane-ai');
  tabBtn.textContent = 'AI 大模型';

  // 插入到「更新与关于」之前，保持视觉顺序自然
  const aboutTab = tabsBar.querySelector('[data-set="about"]');
  if (aboutTab) tabsBar.insertBefore(tabBtn, aboutTab);
  else tabsBar.appendChild(tabBtn);

  const pane = document.createElement('section');
  pane.id = 'set-pane-ai';
  pane.className = 'set-pane hidden';
  pane.setAttribute('role', 'tabpanel');

  const modKey = isMac() ? '⌘' : 'Ctrl';
  pane.innerHTML = `
    <div id="ai-set-corrupt" class="ai-set-warn hidden" role="alert">
      检测到 AI 配置文件已损坏，已暂停覆盖写入以保护原文件。请检查或备份后重建应用数据目录下的 ai-config.json。
    </div>

    <label class="set-toggle">
      <input id="ai-set-enabled" type="checkbox">
      <span>
        <strong>启用 AI 写作助手</strong>
        <small>由桌面端直接连接你配置的接口，密钥仅保存在本机并脱敏展示</small>
      </span>
    </label>

    <div class="set-group">
      <h2>对话与选区改写模型</h2>
      <div class="ai-preset-row" role="group" aria-label="常用服务商快捷填入">
        ${AI_PROVIDER_PRESETS.map((p) => `<button type="button" class="mini-btn ai-preset-btn" data-ai-preset="${p.id}">${p.label}</button>`).join('')}
      </div>
      <div class="ai-form-grid">
        <label class="field">
          <span>接口地址</span>
          <input id="ai-set-base-url" type="url" placeholder="https://api.openai.com/v1" autocomplete="off">
        </label>
        <label class="field">
          <span>模型名称</span>
          <div class="ai-inline-field">
            <input id="ai-set-chat-model" type="text" list="ai-chat-models-list" placeholder="例如 deepseek-chat / gpt-4o-mini" autocomplete="off">
            <datalist id="ai-chat-models-list"></datalist>
            <button id="ai-btn-fetch-models" type="button" class="mini-btn">拉取列表</button>
          </div>
        </label>
        <label class="field">
          <span>API 密钥</span>
          <div class="ai-inline-field">
            <input id="ai-set-api-key" type="password" placeholder="本地 Ollama / LM Studio 可留空" autocomplete="off">
            <button id="ai-btn-clear-key" type="button" class="mini-btn hidden">清空密钥</button>
          </div>
          <small id="ai-set-key-hint" class="muted-tip"></small>
        </label>
      </div>
      <div class="ai-test-row">
        <button id="ai-btn-test-chat" type="button" class="secondary-btn">测试连接</button>
        <span id="ai-test-chat-status" class="muted-tip" role="status" aria-live="polite"></span>
      </div>
    </div>

    <div class="set-group">
      <h2>幽灵文本（Tab+→ 自动续写）</h2>
      <label class="set-toggle set-toggle-compact">
        <input id="ai-set-ghost-enabled" type="checkbox" checked>
        <span>
          <strong>开启停顿自动续写提示</strong>
          <small>光标位于行尾或段落末尾停顿后以半透明灰字预览，按 Tab+→ 采纳、按 Esc 或继续打字即打断</small>
        </span>
      </label>
      <div class="font-row ai-delay-row">
        <label for="ai-set-ghost-delay">停顿触发延迟</label>
        <input id="ai-set-ghost-delay" type="range" min="100" max="1500" step="50" value="250">
        <span id="ai-set-ghost-delay-val" class="font-val">250 ms</span>
      </div>
      <label class="set-toggle set-toggle-compact">
        <input id="ai-set-comp-separate" type="checkbox">
        <span>
          <strong>补全使用独立的轻量模型</strong>
          <small>可为续写单独指定低延迟的本地或小参数模型，减少等待时间</small>
        </span>
      </label>
      <div id="ai-set-comp-fields" class="ai-form-grid hidden">
        <label class="field">
          <span>补全接口地址（留空沿用主接口）</span>
          <input id="ai-set-comp-url" type="url" placeholder="例如 http://127.0.0.1:11434/v1" autocomplete="off">
        </label>
        <label class="field">
          <span>补全模型名称</span>
          <div class="ai-inline-field">
            <input id="ai-set-comp-model" type="text" list="ai-comp-models-list" placeholder="例如 qwen2.5:1.5b" autocomplete="off">
            <datalist id="ai-comp-models-list"></datalist>
            <button id="ai-btn-fetch-comp-models" type="button" class="mini-btn">拉取列表</button>
          </div>
        </label>
        <label class="field">
          <span>补全 API 密钥（独立地址时填写）</span>
          <div class="ai-inline-field">
            <input id="ai-set-comp-key" type="password" placeholder="留空表示不修改或无需密钥" autocomplete="off">
            <button id="ai-btn-clear-comp-key" type="button" class="mini-btn hidden">清空密钥</button>
          </div>
          <small id="ai-set-comp-key-hint" class="muted-tip"></small>
        </label>
        <div class="ai-test-row">
          <button id="ai-btn-test-comp" type="button" class="secondary-btn">测试补全模型</button>
          <span id="ai-test-comp-status" class="muted-tip" role="status" aria-live="polite"></span>
        </div>
      </div>
    </div>

    <div class="set-group">
      <h2>侧边栏对话与快捷键</h2>
      <label class="set-toggle set-toggle-compact">
        <input id="ai-set-show-reasoning" type="checkbox" checked>
        <span>
          <strong>在侧边栏展示模型思考过程</strong>
          <small>仅在侧边栏可折叠展示；幽灵文本和选区改写始终只输出纯净正文</small>
        </span>
      </label>
      <p class="muted-tip ai-shortcut-tip">
        常用快捷键：<kbd>Tab+→</kbd> 采纳续写 · <kbd>${modKey}+Shift+A</kbd> 选区改写 · <kbd>${modKey}+Shift+L</kbd> 打开对话侧栏
      </p>
    </div>

    <div class="ai-save-bar">
      <span id="ai-save-status" class="muted-tip" role="status" aria-live="polite">设置即时自动保存</span>
    </div>
  `;

  bodyEl.appendChild(pane);

  // 在「更新与关于」页保留原项目 Star/分享链接的同时，补充本分支（含 AI 功能）仓库地址说明
  const aboutPane = document.getElementById('set-pane-about');
  let forkNote: HTMLDivElement | null = null;
  if (aboutPane) {
    forkNote = document.createElement('div');
    forkNote.className = 'about-note';
    const strong = document.createElement('strong');
    strong.textContent = 'AI 增强分支与更新源';
    const p = document.createElement('p');
    p.textContent = `当前版本在原项目基础上内置了 AI 写作助手（幽灵文本补全、选区流式改写与右侧对话侧栏）。原项目 Star 与反馈仍指向原作者仓库，本分支更新与发行包来自：${AI_FORK_REPO_URL}`;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'mini-btn';
    btn.textContent = '打开 AI 分支仓库';
    btn.addEventListener('click', () => void bridge.openExternal(AI_FORK_REPO_URL));
    forkNote.append(strong, p, btn);
    aboutPane.appendChild(forkNote);
  }

  const $p = <T extends HTMLElement>(id: string) => pane.querySelector<T>(`#${id}`)!;
  const corruptBanner = $p<HTMLElement>('ai-set-corrupt');
  const enabledInput = $p<HTMLInputElement>('ai-set-enabled');
  const baseUrlInput = $p<HTMLInputElement>('ai-set-base-url');
  const chatModelInput = $p<HTMLInputElement>('ai-set-chat-model');
  const chatModelsList = $p<HTMLDataListElement>('ai-chat-models-list');
  const apiKeyInput = $p<HTMLInputElement>('ai-set-api-key');
  const clearKeyBtn = $p<HTMLButtonElement>('ai-btn-clear-key');
  const keyHintEl = $p<HTMLElement>('ai-set-key-hint');
  const fetchModelsBtn = $p<HTMLButtonElement>('ai-btn-fetch-models');
  const testChatBtn = $p<HTMLButtonElement>('ai-btn-test-chat');
  const testChatStatus = $p<HTMLElement>('ai-test-chat-status');

  const ghostEnabledInput = $p<HTMLInputElement>('ai-set-ghost-enabled');
  const ghostDelayInput = $p<HTMLInputElement>('ai-set-ghost-delay');
  const ghostDelayVal = $p<HTMLElement>('ai-set-ghost-delay-val');
  const compSeparateInput = $p<HTMLInputElement>('ai-set-comp-separate');
  const compFields = $p<HTMLElement>('ai-set-comp-fields');
  const compUrlInput = $p<HTMLInputElement>('ai-set-comp-url');
  const compModelInput = $p<HTMLInputElement>('ai-set-comp-model');
  const compModelsList = $p<HTMLDataListElement>('ai-comp-models-list');
  const compKeyInput = $p<HTMLInputElement>('ai-set-comp-key');
  const clearCompKeyBtn = $p<HTMLButtonElement>('ai-btn-clear-comp-key');
  const compKeyHintEl = $p<HTMLElement>('ai-set-comp-key-hint');
  const fetchCompModelsBtn = $p<HTMLButtonElement>('ai-btn-fetch-comp-models');
  const testCompBtn = $p<HTMLButtonElement>('ai-btn-test-comp');
  const testCompStatus = $p<HTMLElement>('ai-test-comp-status');

  const showReasoningInput = $p<HTMLInputElement>('ai-set-show-reasoning');
  const saveStatus = $p<HTMLElement>('ai-save-status');
  const settingsDlg = document.getElementById('settings-dialog') as HTMLDialogElement | null;

  let textSaveTimer: number | null = null;
  let dirty = false;
  let saveQueue: Promise<void> = Promise.resolve();

  const updateKeyHints = (cfg: AiPublicConfig) => {
    clearKeyBtn.classList.toggle('hidden', !cfg.hasApiKey);
    keyHintEl.textContent = cfg.hasApiKey ? `已保存密钥：${cfg.apiKeyHint}（留空则保持不变）` : '尚未保存密钥（本地模型可留空）';
    clearCompKeyBtn.classList.toggle('hidden', !cfg.completionHasApiKey);
    compKeyHintEl.textContent = cfg.completionHasApiKey
      ? `已保存独立密钥：${cfg.completionApiKeyHint}（留空则保持不变）`
      : '若补全地址留空，将沿用上方主密钥';
  };

  const populateForm = (cfg: AiPublicConfig) => {
    corruptBanner.classList.toggle('hidden', !cfg.corrupted);
    enabledInput.checked = cfg.enabled;
    baseUrlInput.value = cfg.baseUrl;
    chatModelInput.value = cfg.chatModel;
    apiKeyInput.value = '';
    ghostEnabledInput.checked = cfg.ghostEnabled;
    ghostDelayInput.value = String(cfg.ghostDelayMs);
    ghostDelayVal.textContent = `${cfg.ghostDelayMs} ms`;
    compSeparateInput.checked = cfg.completionSeparate;
    compFields.classList.toggle('hidden', !cfg.completionSeparate);
    compUrlInput.value = cfg.completionBaseUrl;
    compModelInput.value = cfg.completionModel;
    compKeyInput.value = '';
    showReasoningInput.checked = cfg.showReasoning;
    updateKeyHints(cfg);
    dirty = false;
  };

  const clearTextTimer = () => {
    if (textSaveTimer !== null) {
      window.clearTimeout(textSaveTimer);
      textSaveTimer = null;
    }
  };

  const persistNow = (extra: { clearApiKey?: boolean; clearCompletionApiKey?: boolean } = {}) => {
    clearTextTimer();
    if (getCachedAiConfig().corrupted) return;
    const rawKey = apiKeyInput.value.trim();
    const rawCompKey = compKeyInput.value.trim();
    const patch = {
      enabled: enabledInput.checked,
      baseUrl: baseUrlInput.value,
      apiKey: rawKey || undefined,
      clearApiKey: extra.clearApiKey,
      chatModel: chatModelInput.value,
      ghostEnabled: ghostEnabledInput.checked,
      ghostDelayMs: Number(ghostDelayInput.value),
      completionSeparate: compSeparateInput.checked,
      completionBaseUrl: compUrlInput.value,
      completionModel: compModelInput.value,
      completionApiKey: rawCompKey || undefined,
      clearCompletionApiKey: extra.clearCompletionApiKey,
      showReasoning: showReasoningInput.checked,
    };
    dirty = false;
    saveQueue = saveQueue.then(async () => {
      saveStatus.textContent = '正在保存…';
      try {
        const updated = await saveAiConfig(patch);
        if (rawKey && apiKeyInput.value.trim() === rawKey) apiKeyInput.value = '';
        if (rawCompKey && compKeyInput.value.trim() === rawCompKey) compKeyInput.value = '';
        corruptBanner.classList.toggle('hidden', !updated.corrupted);
        updateKeyHints(updated);
        saveStatus.textContent = '已自动保存';
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        saveStatus.textContent = `保存失败：${msg}`;
        opts.showToast(`保存 AI 设置失败：${msg}`);
      }
    });
  };

  const scheduleTextSave = () => {
    dirty = true;
    clearTextTimer();
    textSaveTimer = window.setTimeout(() => persistNow(), 450);
  };

  const fillDatalist = (dl: HTMLDataListElement, ids: string[]) => {
    dl.replaceChildren(
      ...ids.map((id) => {
        const opt = document.createElement('option');
        opt.value = id;
        return opt;
      })
    );
  };

  tabBtn.addEventListener('click', () => {
    opts.onSelectTab();
    populateForm(getCachedAiConfig());
    void loadAiConfig().then(populateForm);
  });

  pane.querySelectorAll<HTMLButtonElement>('[data-ai-preset]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const preset = AI_PROVIDER_PRESETS.find((p) => p.id === btn.dataset.aiPreset);
      if (!preset) return;
      baseUrlInput.value = preset.baseUrl;
      if (!chatModelInput.value.trim()) chatModelInput.value = preset.exampleModel;
      persistNow();
      saveStatus.textContent = `已填入并保存 ${preset.label} 预设`;
    });
  });

  for (const toggle of [enabledInput, ghostEnabledInput, showReasoningInput]) {
    toggle.addEventListener('change', () => persistNow());
  }

  for (const field of [baseUrlInput, chatModelInput, compUrlInput, compModelInput]) {
    field.addEventListener('input', scheduleTextSave);
    field.addEventListener('change', () => persistNow());
    field.addEventListener('blur', () => {
      if (dirty) persistNow();
    });
  }

  for (const keyField of [apiKeyInput, compKeyInput]) {
    keyField.addEventListener('input', () => { dirty = true; });
    keyField.addEventListener('change', () => persistNow());
    keyField.addEventListener('blur', () => {
      if (keyField.value.trim()) persistNow();
    });
  }

  ghostDelayInput.addEventListener('input', () => {
    ghostDelayVal.textContent = `${ghostDelayInput.value} ms`;
    scheduleTextSave();
  });
  ghostDelayInput.addEventListener('change', () => persistNow());

  compSeparateInput.addEventListener('change', () => {
    compFields.classList.toggle('hidden', !compSeparateInput.checked);
    persistNow();
  });

  clearKeyBtn.addEventListener('click', () => {
    apiKeyInput.value = '';
    persistNow({ clearApiKey: true });
    opts.showToast('已清除 API 密钥');
  });

  clearCompKeyBtn.addEventListener('click', () => {
    compKeyInput.value = '';
    persistNow({ clearCompletionApiKey: true });
    opts.showToast('已清除补全独立密钥');
  });

  fetchModelsBtn.addEventListener('click', async () => {
    testChatStatus.textContent = '正在拉取模型列表…';
    fetchModelsBtn.disabled = true;
    try {
      const ids = await listAiModels({
        baseUrlOverride: baseUrlInput.value,
        apiKeyOverride: apiKeyInput.value,
        useCompletionKey: false,
      });
      fillDatalist(chatModelsList, ids);
      if (ids.length && !chatModelInput.value.trim()) chatModelInput.value = ids[0];
      testChatStatus.textContent = ids.length ? `已获取 ${ids.length} 个模型，可在输入框下拉选择` : '接口未返回可用模型列表';
    } catch (err) {
      testChatStatus.textContent = `拉取失败：${err instanceof Error ? err.message : String(err)}`;
    } finally {
      fetchModelsBtn.disabled = false;
    }
  });

  fetchCompModelsBtn.addEventListener('click', async () => {
    testCompStatus.textContent = '正在拉取模型列表…';
    fetchCompModelsBtn.disabled = true;
    try {
      const ids = await listAiModels({
        baseUrlOverride: compUrlInput.value || baseUrlInput.value,
        apiKeyOverride: compKeyInput.value,
        useCompletionKey: true,
      });
      fillDatalist(compModelsList, ids);
      if (ids.length && !compModelInput.value.trim()) compModelInput.value = ids[0];
      testCompStatus.textContent = ids.length ? `已获取 ${ids.length} 个模型` : '接口未返回可用模型列表';
    } catch (err) {
      testCompStatus.textContent = `拉取失败：${err instanceof Error ? err.message : String(err)}`;
    } finally {
      fetchCompModelsBtn.disabled = false;
    }
  });

  testChatBtn.addEventListener('click', async () => {
    testChatStatus.textContent = '正在测试连接…';
    testChatBtn.disabled = true;
    try {
      const msg = await testAiConnection({
        target: 'chat',
        baseUrlOverride: baseUrlInput.value,
        modelOverride: chatModelInput.value,
        apiKeyOverride: apiKeyInput.value,
      });
      testChatStatus.textContent = msg;
    } catch (err) {
      testChatStatus.textContent = `测试失败：${err instanceof Error ? err.message : String(err)}`;
    } finally {
      testChatBtn.disabled = false;
    }
  });

  testCompBtn.addEventListener('click', async () => {
    testCompStatus.textContent = '正在测试补全模型…';
    testCompBtn.disabled = true;
    try {
      const msg = await testAiConnection({
        target: 'completion',
        baseUrlOverride: compUrlInput.value || baseUrlInput.value,
        modelOverride: compModelInput.value || chatModelInput.value,
        apiKeyOverride: compKeyInput.value,
      });
      testCompStatus.textContent = msg;
    } catch (err) {
      testCompStatus.textContent = `测试失败：${err instanceof Error ? err.message : String(err)}`;
    } finally {
      testCompBtn.disabled = false;
    }
  });

  const onDialogClose = () => {
    if (dirty || textSaveTimer !== null || apiKeyInput.value.trim() || compKeyInput.value.trim()) {
      persistNow();
    }
  };
  settingsDlg?.addEventListener('close', onDialogClose);

  const offConfig = onAiConfigChange((cfg) => {
    // 若用户当前未正在编辑 AI 页，保持数据最新
    if (pane.classList.contains('hidden')) {
      populateForm(cfg);
    }
  });

  populateForm(getCachedAiConfig());

  return {
    refresh() {
      populateForm(getCachedAiConfig());
      void loadAiConfig().then(populateForm);
    },
    destroy() {
      clearTextTimer();
      settingsDlg?.removeEventListener('close', onDialogClose);
      offConfig();
      tabBtn.remove();
      pane.remove();
      forkNote?.remove();
    },
  };
}
