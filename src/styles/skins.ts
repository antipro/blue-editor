/**
 * Blue Editor 皮肤元数据定义、旧版皮肤兼容迁移与查询工具
 */

export type SkinId = 'porcelain' | 'paper' | 'editorial' | 'midnight' | 'obsidian' | 'dusk';

export type ThemeMode = 'light' | 'dark' | 'system';

export interface SkinMeta {
  id: SkinId;
  name: string;
  enName: string;
  tone: 'light' | 'dark';
  desc: string;
  preview: {
    bg: string;
    panel: string;
    card: string;
    text: string;
    accent: string;
    border: string;
  };
}

export const DEFAULT_LIGHT_SKIN: SkinId = 'porcelain';

export const DEFAULT_DARK_SKIN: SkinId = 'midnight';

export const SKINS: SkinMeta[] = [
  {
    id: 'porcelain',
    name: '青瓷',
    enName: 'Porcelain',
    tone: 'light',
    desc: '青釉衬白，钴蓝点墨',
    preview: {
      bg: '#FCFEFF',
      panel: '#E1EEF2',
      card: '#FFFFFF',
      text: '#20354A',
      accent: '#1954BC',
      border: '#C9DBE3',
    },
  },
  {
    id: 'paper',
    name: '笺纸',
    enName: 'Cinnabar',
    tone: 'light',
    desc: '麦色素笺，朱砂题字',
    preview: {
      bg: '#FFF4DB',
      panel: '#EDDBBA',
      card: '#FFFAEC',
      text: '#443126',
      accent: '#9F3021',
      border: '#D8C3A1',
    },
  },
  {
    id: 'editorial',
    name: '刊物',
    enName: 'Gazette',
    tone: 'light',
    desc: '灰绿报纸，松墨刊头',
    preview: {
      bg: '#F5F6EC',
      panel: '#D8E2D6',
      card: '#FAFCF5',
      text: '#242F29',
      accent: '#005B40',
      border: '#C0CEBD',
    },
  },
  {
    id: 'midnight',
    name: '深靛',
    enName: 'Midnight',
    tone: 'dark',
    desc: '深海靛蓝，冰青微光',
    preview: {
      bg: '#182740',
      panel: '#0D172C',
      card: '#203150',
      text: '#D6E3F8',
      accent: '#7DCFFF',
      border: '#304562',
    },
  },
  {
    id: 'obsidian',
    name: '玄石',
    enName: 'Basalt',
    tone: 'dark',
    desc: '哑光炭黑，苔绿标记',
    preview: {
      bg: '#1C1E1B',
      panel: '#10110F',
      card: '#262823',
      text: '#E0E3D9',
      accent: '#B7D77D',
      border: '#373B33',
    },
  },
  {
    id: 'dusk',
    name: '松烟',
    enName: 'Pine Ink',
    tone: 'dark',
    desc: '茶褐暖墨，松脂琥珀',
    preview: {
      bg: '#201C18',
      panel: '#161311',
      card: '#2A241F',
      text: '#E5DCD0',
      accent: '#D4A36A',
      border: '#3B332B',
    },
  },
];

// 旧版 4 套皮肤到新版 6 套的映射表，确保升级后保留原有使用习惯
const LEGACY_SKIN_MAP: Record<string, SkinId> = {
  nordic: 'porcelain',
  zen: 'paper',
  graphite: 'obsidian',
  swiss: 'editorial',
};

const SKIN_SET = new Set<SkinId>(SKINS.map((s) => s.id));

/**
 * 将原始皮肤标识（含旧版名称或空值）规范化为当前支持的 SkinId
 */
export function migrateSkinId(raw?: string | null): SkinId {
  if (!raw) return DEFAULT_LIGHT_SKIN;
  const key = raw.trim().toLowerCase();
  if (Object.hasOwn(LEGACY_SKIN_MAP, key)) return LEGACY_SKIN_MAP[key];
  if (SKIN_SET.has(key as SkinId)) return key as SkinId;
  return DEFAULT_LIGHT_SKIN;
}

/**
 * 根据皮肤标识获取完整元数据，未知或旧版名称会自动迁移并兜底
 */
export function getSkinMeta(id?: string | null): SkinMeta {
  const skinId = migrateSkinId(id);
  return SKINS.find((s) => s.id === skinId) || SKINS[0];
}
