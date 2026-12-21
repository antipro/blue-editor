// AI 功能共享类型、默认配置与常用服务商快捷预设

export type AiTaskKind = 'ghost_complete' | 'inline_rewrite' | 'sidebar_chat';

export type StreamEvent =
  | { event: 'Delta'; data: string }
  | { event: 'Reasoning'; data: string }
  | { event: 'Done' }
  | { event: 'Error'; data: string };

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface AiPublicConfig {
  enabled: boolean;
  baseUrl: string;
  hasApiKey: boolean;
  apiKeyHint: string;
  chatModel: string;
  completionSeparate: boolean;
  completionBaseUrl: string;
  completionHasApiKey: boolean;
  completionApiKeyHint: string;
  completionModel: string;
  ghostEnabled: boolean;
  ghostDelayMs: number;
  showReasoning: boolean;
  corrupted: boolean;
}

export interface AiConfigPatch {
  enabled?: boolean;
  baseUrl?: string;
  apiKey?: string;
  clearApiKey?: boolean;
  chatModel?: string;
  completionSeparate?: boolean;
  completionBaseUrl?: string;
  completionApiKey?: string;
  clearCompletionApiKey?: boolean;
  completionModel?: string;
  ghostEnabled?: boolean;
  ghostDelayMs?: number;
  showReasoning?: boolean;
}

export interface AiProviderPreset {
  id: string;
  label: string;
  baseUrl: string;
  exampleModel: string;
  needsKey: boolean;
}

export const DEFAULT_AI_CONFIG: AiPublicConfig = {
  enabled: false,
  baseUrl: 'https://api.openai.com/v1',
  hasApiKey: false,
  apiKeyHint: '',
  chatModel: '',
  completionSeparate: false,
  completionBaseUrl: '',
  completionHasApiKey: false,
  completionApiKeyHint: '',
  completionModel: '',
  ghostEnabled: true,
  ghostDelayMs: 650,
  showReasoning: true,
  corrupted: false,
};

export const AI_PROVIDER_PRESETS: AiProviderPreset[] = [
  { id: 'deepseek', label: 'DeepSeek', baseUrl: 'https://api.deepseek.com/v1', exampleModel: 'deepseek-chat', needsKey: true },
  { id: 'openai', label: 'OpenAI', baseUrl: 'https://api.openai.com/v1', exampleModel: 'gpt-4o-mini', needsKey: true },
  { id: 'siliconflow', label: '硅基流动', baseUrl: 'https://api.siliconflow.cn/v1', exampleModel: 'Qwen/Qwen2.5-7B-Instruct', needsKey: true },
  { id: 'ollama', label: 'Ollama 本地', baseUrl: 'http://127.0.0.1:11434/v1', exampleModel: 'qwen2.5:7b', needsKey: false },
  { id: 'lmstudio', label: 'LM Studio', baseUrl: 'http://127.0.0.1:1234/v1', exampleModel: 'local-model', needsKey: false },
];

export const REWRITE_PRESETS: Array<{ label: string; instruction: string }> = [
  { label: '润色', instruction: '润色这段文字，让表达更流畅自然、专业得体，保留原意。' },
  { label: '扩写', instruction: '在保持原意和语境的基础上适度扩写，补充细节与论证。' },
  { label: '精简', instruction: '精简这段文字，删除冗余表达，保留核心信息。' },
  { label: '译为英文', instruction: '将这段文字准确地翻译为自然地道的英文。' },
  { label: '译为中文', instruction: '将这段文字准确地翻译为自然地道的简体中文。' },
  { label: '修正语法', instruction: '修正拼写、标点与语病，尽量保留原有句式和用词。' },
];
