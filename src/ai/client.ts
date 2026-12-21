// AI 客户端桥接层：通过 Tauri v2 Channel 接收定向流式事件，浏览器预览下安全降级

import { Channel, invoke } from '@tauri-apps/api/core';
import { isTauri } from '../services/bridge';
import {
  DEFAULT_AI_CONFIG,
  type AiConfigPatch,
  type AiPublicConfig,
  type AiTaskKind,
  type ChatMessage,
  type StreamEvent,
} from './types';

let cachedConfig: AiPublicConfig = { ...DEFAULT_AI_CONFIG };
const listeners = new Set<(cfg: AiPublicConfig) => void>();

function notify(cfg: AiPublicConfig): void {
  cachedConfig = cfg;
  for (const fn of listeners) fn(cfg);
}

export function getCachedAiConfig(): AiPublicConfig {
  return cachedConfig;
}

export function onAiConfigChange(fn: (cfg: AiPublicConfig) => void): () => void {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

export function isAiReady(cfg: AiPublicConfig = cachedConfig, kind: AiTaskKind = 'sidebar_chat'): boolean {
  if (!cfg.enabled) return false;
  if (kind === 'ghost_complete') {
    if (!cfg.ghostEnabled) return false;
    const model = (cfg.completionSeparate && cfg.completionModel.trim()) ? cfg.completionModel : cfg.chatModel;
    const baseUrl = (cfg.completionSeparate && cfg.completionBaseUrl.trim()) ? cfg.completionBaseUrl : cfg.baseUrl;
    return Boolean(baseUrl.trim() && model.trim());
  }
  return Boolean(cfg.baseUrl.trim() && cfg.chatModel.trim());
}

let reqSeq = 0;
export function nextRequestId(prefix: string): string {
  reqSeq += 1;
  return `${prefix}-${Date.now()}-${reqSeq}`;
}

const LS_KEY = 'blue-editor-v1-ai-preview-config';

function readPreviewConfig(): AiPublicConfig {
  try {
    const raw = JSON.parse(localStorage.getItem(LS_KEY) || '{}');
    if (raw && typeof raw === 'object') {
      return { ...DEFAULT_AI_CONFIG, ...raw, hasApiKey: false, apiKeyHint: '', completionHasApiKey: false, completionApiKeyHint: '', corrupted: false };
    }
  } catch { /* ignore */ }
  return { ...DEFAULT_AI_CONFIG };
}

export async function loadAiConfig(): Promise<AiPublicConfig> {
  if (!isTauri()) {
    const cfg = readPreviewConfig();
    notify(cfg);
    return cfg;
  }
  try {
    const cfg = await invoke<AiPublicConfig>('ai_config_get');
    notify({ ...DEFAULT_AI_CONFIG, ...cfg });
    return cachedConfig;
  } catch (err) {
    console.error('读取 AI 设置失败：', err);
    return cachedConfig;
  }
}

export async function saveAiConfig(patch: AiConfigPatch): Promise<AiPublicConfig> {
  if (!isTauri()) {
    const prev = readPreviewConfig();
    const next: AiPublicConfig = {
      ...prev,
      enabled: patch.enabled ?? prev.enabled,
      baseUrl: patch.baseUrl ?? prev.baseUrl,
      chatModel: patch.chatModel ?? prev.chatModel,
      completionSeparate: patch.completionSeparate ?? prev.completionSeparate,
      completionBaseUrl: patch.completionBaseUrl ?? prev.completionBaseUrl,
      completionModel: patch.completionModel ?? prev.completionModel,
      ghostEnabled: patch.ghostEnabled ?? prev.ghostEnabled,
      ghostDelayMs: patch.ghostDelayMs ?? prev.ghostDelayMs,
      showReasoning: patch.showReasoning ?? prev.showReasoning,
    };
    localStorage.setItem(LS_KEY, JSON.stringify(next));
    notify(next);
    return next;
  }
  const updated = await invoke<AiPublicConfig>('ai_config_set', { patch });
  notify({ ...DEFAULT_AI_CONFIG, ...updated });
  return cachedConfig;
}

export async function listAiModels(opts: {
  baseUrlOverride?: string;
  apiKeyOverride?: string;
  useCompletionKey?: boolean;
}): Promise<string[]> {
  if (!isTauri()) {
    throw new Error('拉取模型列表需要在桌面端运行');
  }
  return invoke<string[]>('ai_list_models', {
    baseUrlOverride: opts.baseUrlOverride?.trim() || null,
    apiKeyOverride: opts.apiKeyOverride?.trim() || null,
    useCompletionKey: opts.useCompletionKey ?? false,
  });
}

export async function testAiConnection(opts: {
  target: 'chat' | 'completion';
  baseUrlOverride?: string;
  modelOverride?: string;
  apiKeyOverride?: string;
}): Promise<string> {
  if (!isTauri()) {
    throw new Error('测试连接需要在桌面端运行');
  }
  return invoke<string>('ai_test_connection', {
    target: opts.target,
    baseUrlOverride: opts.baseUrlOverride?.trim() || null,
    modelOverride: opts.modelOverride?.trim() || null,
    apiKeyOverride: opts.apiKeyOverride?.trim() || null,
  });
}

export async function startAiStream(params: {
  requestId: string;
  taskKind: AiTaskKind;
  messages: ChatMessage[];
  onEvent: (ev: StreamEvent) => void;
}): Promise<void> {
  if (!isTauri()) {
    params.onEvent({ event: 'Error', data: 'AI 请求需要在 Blue Editor 桌面端运行' });
    return;
  }
  const channel = new Channel<StreamEvent>();
  channel.onmessage = (ev) => params.onEvent(ev);
  await invoke('ai_stream_start', {
    requestId: params.requestId,
    taskKind: params.taskKind,
    messages: params.messages,
    onEvent: channel,
  });
}

export async function cancelAiStream(requestId: string): Promise<void> {
  if (!isTauri() || !requestId) return;
  try {
    await invoke('ai_stream_cancel', { requestId });
  } catch {
    // 任务已结束或已取消时忽略
  }
}
