// 前端共享的轻量类型；ui 模块只依赖这里，不反向依赖 main.ts

export interface DocTab {
  id: string;
  title: string;
  path: string | null;
  content: string;
  dirty: boolean;
  eol: 'LF' | 'CRLF';
  scrollTop?: number;
  /** 外部文件已变更但本地有未保存改动时的冲突状态 */
  externalChange?: 'modified' | 'removed' | null;
  /** 磁盘上的原文件已消失；与横幅状态分离，忽略横幅后仍保留 */
  missingOnDisk?: boolean;
}

export type SettingsTab = 'appearance' | 'writing' | 'about' | 'ai';

