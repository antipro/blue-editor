// 桥接层：统一封装 Tauri 2 Rust 命令与系统对话框；纯浏览器调试时自动降级为本地演示存储

import { version } from '../../package.json';
import { invoke, convertFileSrc } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import { getCurrentWebview } from '@tauri-apps/api/webview';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { open as openDialog, save as saveDialog } from '@tauri-apps/plugin-dialog';
import { openUrl, revealItemInDir } from '@tauri-apps/plugin-opener';
import type { SkinId, ThemeMode } from '../styles/skins';
import { fileUrlToLocalPath, resolveLocalPath } from '../ui/paths';

import type { LastSession } from '../ui/session';

import { checkedFile, LARGE_FILE_BYTES, outputBytes } from '../ui/largeFile';
export interface ReadFileResp {
  diskBytes?: number;
  path: string;
  name: string;
  content: string;
  encoding: string;
  hadErrors?: boolean;
  eol: 'LF' | 'CRLF';
  fingerprint?: string;
}

export type SaveMode = 'manual' | 'auto' | 'auto-close';
export interface WriteFileResp {
  fingerprint: string;
  diskBytes?: number;
  snapshotStatus: 'skipped' | 'saved' | 'unchanged' | 'throttled' | 'failed';
  snapshotError?: string | null;
}

export interface ExternalFileChangeEvent {
  /** 前端调用 watch_file 时传入的原始路径 */
  path: string;
  kind: 'modified' | 'removed';
  timestamp: number;
}

/** sync_watched_dirs 的返回：本次实际生效与暂时失败的目录显示路径 */
export interface WatchDirsResp {
  watched: string[];
  failed: string[];
}

/** workspace-dirs-changed 事件的载荷：当前有效订阅的根与目录，timestamp 只供记录 */
export interface WorkspaceDirsChangedEvent {
  root: string;
  dirs: string[];
  timestamp: number;
}

/** stat_file_fingerprint 的返回：四个键始终存在，tooLarge 时不读取正文 */
export interface FileFingerprintResp {
  exists: boolean;
  fingerprint: string | null;
  diskBytes: number;
  tooLarge: boolean;
}

export interface DirEntryItem {
  name: string;
  path: string;
}

export interface ListDirResp {
  path: string;
  dirs: DirEntryItem[];
  files: DirEntryItem[];
}

export interface SearchHit {
  path: string;
  name: string;
  relPath: string;
  line: number;
  snippet: string;
}

export interface HistorySnapMeta {
  ts: number;
  size: number;
}

export type DraftSummary = Omit<DraftRecord, 'content'> & {
  content?: string; contentBytes?: number; preview?: string; recoveryPath?: string;
};
export interface DraftRecord {
  id: string;
  path: string | null;
  content: string;
  savedAt: number;
  baseFingerprint?: string | null;
}

export interface CustomThemeMeta {
  id: string;
  name: string;
  path: string;
  size: number;
}

/** save_asset_for_upload 的返回：本地相对路径、实际类型、字节数与内容指纹；可选的本次上传凭据 */
export interface SavedAssetForUpload {
  relPath: string;
  mime: string;
  size: number;
  sha1: string;
  uploadTicket: string | null;
  skipReason: string | null;
}

/** upload_image_ticket 的返回：ok 为 true 时带图床外链；uncertain 表示请求已发出但结果无法确认 */
export interface ImageUploadResult {
  ok: boolean;
  url?: string | null;
  code?: string | null;
  message?: string | null;
  uncertain?: boolean | null;
}

export type ImageUploadProbeCode = 'alive' | 'invalid_port' | 'connection_refused' | 'timeout' | 'incompatible' | 'network_error';

/** test_image_upload_connection 的返回：只探测本机心跳，不验证图床账号 */
export interface ImageUploadProbeResult {
  ok: boolean;
  code: ImageUploadProbeCode;
  message: string;
}

/** read_verified_local_asset 的返回：校验本地副本指纹与大小一致时给出可复用的字节 */
export interface VerifiedLocalAsset {
  matched: boolean;
  mime?: string | null;
  base64?: string | null;
  reason?: string | null;
}

export const IMAGE_UPLOAD_DEFAULT_PORT = 36677;
export const IMAGE_UPLOAD_MIN_PORT = 1024;
export const IMAGE_UPLOAD_MAX_PORT = 65535;

/** 本机图床端口必须是 1024～65535 的整数 */
export function isValidImageUploadPort(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value)
    && value >= IMAGE_UPLOAD_MIN_PORT && value <= IMAGE_UPLOAD_MAX_PORT;
}

/** 读取设置或回显界面时把缺失、类型错误或越界的端口归一为默认 36677 */
export function normalizeImageUploadPort(value: unknown): number {
  return isValidImageUploadPort(value) ? value : IMAGE_UPLOAD_DEFAULT_PORT;
}

/**
 * 核对已保存设置里的端口字段：字段缺省（undefined）时允许沿用默认端口 36677；
 * 字段存在但不是 1024～65535 的整数（含浮点、字符串、null、越界）时返回 null，表示配置无效。
 */
export function resolveStoredImageUploadPort(value: unknown): number | null {
  if (value === undefined) return IMAGE_UPLOAD_DEFAULT_PORT;
  return isValidImageUploadPort(value) ? value : null;
}

/** 校验用户在设置中心输入的端口文本，不合法返回 null */
export function parseImageUploadPortInput(raw: unknown): number | null {
  const text = String(raw ?? '').trim();
  if (!/^\d{4,5}$/.test(text)) return null;
  const port = Number(text);
  return isValidImageUploadPort(port) ? port : null;
}

export interface AppSettings {
  autoSave?: boolean;
  assetDirMode?: 'per-doc' | 'shared';
  assetDirName?: string;
  /** 是否自动把新插入的图片上传到本机 PicGo / PicList 图床，默认 false */
  imageUploadEnabled?: boolean;
  /** 本机 PicGo / PicList 服务端口，默认 36677，范围 1024～65535 */
  imageUploadPort?: number;
  showReadingTime?: boolean;
  softLineBreaks?: boolean;
  skin?: SkinId;
  /** 明暗模式：浅色 / 深色 / 跟随系统（默认跟随当前皮肤） */
  themeMode?: ThemeMode;
  /** 首选浅色皮肤（默认 porcelain） */
  lightSkin?: SkinId;
  /** 首选深色皮肤（默认 midnight） */
  darkSkin?: SkinId;
  sidebar?: boolean;
  focusMode?: boolean;
  typewriterMode?: boolean;
  splitSyncScroll?: boolean;
  splitRatio?: number;
  immersiveWing?: 'mist' | 'desk';
  /** 当前启用的 themes/*.css 主题 ID，空字符串表示仅用内置皮肤 */
  customThemeId?: string;
  /** 设置中心内联编写的附加自定义 CSS */
  customCss?: string;
  /** 是否在顶栏显示「发布 / 导出」按钮，默认 true */
  showPublishButton?: boolean;
  /** 编辑区正文字号（px，默认 15.5，支持 Ctrl+滚轮调节） */
  editorFontSize?: number;
  /** 正文默认行距（默认 1.82） */
  editorLineHeight?: number;
  /** 左侧目录 / 大纲栏宽度（px，默认 248，范围 180 ~ 520） */
  sidebarWidth?: number;
  sidebarPane?: 'files' | 'outline' | 'search';
  /** 大纲停靠位置：left 留在左侧栏（默认），right 停靠到正文右侧；缺字段按左侧处理 */
  outlineDock?: 'left' | 'right';
  /** 正文版心宽度（px，默认 780，范围 560 ~ 1600） */
  editorWidth?: number;
  editorMaxWidth?: number;
  /** 正文是否铺满可用宽度，默认 false */
  editorFullWidth?: boolean;
  /** 启动后是否自动静默检查在线更新，默认 true */
  autoCheckUpdate?: boolean;
  /** 用户选择跳过的版本号，启动时不再打扰 */
  skipUpdateVersion?: string;
  recentDir?: string;
  restoreSession?: boolean;
  /** 启动时默认进入沉浸模式，默认 false */
  launchImmersive?: boolean;
  /** 关闭最后一个标签页时直接退出应用（仅桌面端），默认 false */
  closeLastTabExits?: boolean;
  /** Windows 双击文件时的打开方式：tab 在现有窗口新标签页打开（默认），window 在新窗口打开 */
  windowsOpenMode?: 'tab' | 'window';
  lastSession?: LastSession | null;
}

let settingsLoadFailed = false;
export const wasSettingsLoadFailed = () => settingsLoadFailed;

const pendingSettings = new Set<Promise<void>>();

const LS_SETTINGS = 'blue-editor-v1-settings';
const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v);

// 缺少设置可正常新建；格式损坏时只用默认值运行，避免自动保存覆盖原文。
function readLocalSettings(): AppSettings | null {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(LS_SETTINGS) ?? '{}');
    return isPlainObject(value) ? value : null;
  } catch {
    return null;
  }
}

export const isTauri = (): boolean =>
  typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;

/** 纯浏览器演示模式下的主题存储（id → { name, css }） */
const LS_THEMES = 'blue-editor-v1-themes';
const MAX_THEME_CSS_BYTES = 512 * 1024;

function readLocalThemes(): Record<string, { name: string; css: string }> {
  try {
    const raw = JSON.parse(localStorage.getItem(LS_THEMES) || '{}');
    return raw && typeof raw === 'object' ? raw : {};
  } catch {
    return {};
  }
}

function writeLocalThemes(map: Record<string, { name: string; css: string }>): void {
  localStorage.setItem(LS_THEMES, JSON.stringify(map));
}

function safeThemeId(raw: string): string {
  const id = raw.trim().replace(/\.css$/i, '').trim();
  if (!id || id === '.' || id === '..' || id.length > 64) throw new Error('主题名称不合法');
  if (/[\/\\:*?"<>|\u0000-\u001f]/.test(id)) throw new Error('主题名称包含非法字符');
  return id;
}

function localThemeMetas(): CustomThemeMeta[] {
  const map = readLocalThemes();
  return Object.entries(map)
    .map(([id, t]) => ({
      id,
      name: t.name || id,
      path: `themes/${id}.css`,
      size: new TextEncoder().encode(t.css).length,
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

const THEME_TEMPLATE = `/* Blue Editor 自定义 CSS 主题示例（适配新版变量并兼容旧变量）
   若做暗色主题，请加上 color-scheme: dark; ，界面滚动条与表单会自动切到暗色。 */
:root {
  color-scheme: light;
  --ui-bg: #fbfdff;
  --ui-panel: #f1f5fb;
  --ui-card: #ffffff;
  --ui-float: rgba(255, 255, 255, 0.88);
  --ui-border: rgba(25, 48, 94, 0.085);
  --ui-border2: rgba(25, 48, 94, 0.16);
  --ui-text: #131b2e;
  --ui-text2: #4a5670;
  --ui-accent: #1f7a5c;
  --ui-accent-soft: rgba(31, 122, 92, 0.10);
  --ui-code-bg: #f4f7fc;
  --font-ui: "Inter", "PingFang SC", "Microsoft YaHei", sans-serif;
  --font-body: var(--font-ui);
  --font-editor: var(--font-body);
  --editor-line-height: 1.85;
  --ui-radius: 8px;
}

.ProseMirror {
  line-height: var(--editor-line-height, 1.85);
  letter-spacing: 0.01em;
}
`;

/** 当前是否为 macOS（菜单快捷键、打印导出等交互需要区分平台） */
export const isMac = (): boolean =>
  typeof navigator !== 'undefined' && /mac/i.test(navigator.platform || navigator.userAgent);

/** 当前是否为 Windows（无边框窗口控制区与拖拽热区需要区分平台） */
export const isWindows = (): boolean =>
  typeof navigator !== 'undefined' &&
  !isMac() &&
  (/win/i.test(navigator.platform || '') || /windows/i.test(navigator.userAgent || ''));

export function toAssetUrl(localPath: string): string {
  if (!isTauri()) return localPath;
  try {
    return convertFileSrc(localPath);
  } catch {
    return localPath;
  }
}

export const fileUrlToPath = fileUrlToLocalPath;

export function resolveImageDisplaySrc(src: string, docPath: string | null): string {
  const path = resolveLocalPath(docPath, src);
  if (path) return toAssetUrl(path);
  return /^file:\/\//i.test(src) ? '' : src;
}

export function resolveLocalFilePath(src: string, docPath: string | null): string | null {
  return resolveLocalPath(docPath, src) || null;
}

export type DroppedPathKind = 'markdown' | 'directory' | 'image' | 'unsupported' | 'unavailable';
export type ClassifiedDroppedPath = { path: string; kind: DroppedPathKind };
export type NativeDragDropPayload = {
  type: 'enter' | 'over' | 'leave' | 'drop';
  paths?: string[];
};

export const bridge = {
  async classifyDroppedPaths(paths: string[]): Promise<ClassifiedDroppedPath[]> {
    if (!isTauri()) return [];
    return invoke('classify_dropped_paths', { paths });
  },

  async onNativeFileDrop(handler: (payload: NativeDragDropPayload) => void): Promise<() => void> {
    if (!isTauri()) return () => {};
    return getCurrentWebview().onDragDropEvent(({ payload }) => handler(payload));
  },

  async sessionIsOwner(): Promise<boolean> {
    return !isTauri() || invoke<boolean>('session_is_owner');
  },

  async sessionSave(session: LastSession): Promise<boolean> {
    if (isTauri()) return invoke<boolean>('session_save', { session });
    if (readLocalSettings()?.restoreSession !== true) return false;
    await bridge.settingsSet({ lastSession: session });
    return true;
  },

  async consumeStartupFiles(): Promise<string[]> {
    if (!isTauri()) return [];
    return invoke<string[]>('get_startup_files');
  },

  /** Windows 桌面：一次性取回原生层尚未交给前端的双击/命令行打开文件；其他环境返回空数组 */
  async windowsTakeOpenFiles(): Promise<string[]> {
    if (!isTauri() || !isWindows()) return [];
    return invoke<string[]>('windows_take_open_files');
  },

  /** Windows 桌面：告知原生层当前是否正在关窗；仍有待交接文件时返回 false 并保持可接收 */
  async windowsSetClosing(closing: boolean): Promise<boolean> {
    if (!isTauri() || !isWindows()) return true;
    return invoke<boolean>('windows_set_closing', { closing });
  },

  async pickOpenFile(): Promise<string | null> {
    if (!isTauri()) return null;
    const picked = await openDialog({
      multiple: false,
      filters: [{ name: 'Markdown', extensions: ['md', 'markdown', 'mdown', 'txt'] }],
    });
    return typeof picked === 'string' ? picked : null;
  },

  async pickFolder(): Promise<string | null> {
    if (!isTauri()) return null;
    const picked = await openDialog({ directory: true, multiple: false });
    return typeof picked === 'string' ? picked : null;
  },

  async pickSaveFile(defaultPath: string, filterName: string, extensions: string[]): Promise<string | null> {
    if (!isTauri()) return null;
    const picked = await saveDialog({
      defaultPath,
      filters: [{ name: filterName, extensions }],
    });
    return typeof picked === 'string' ? picked : null;
  },

  async readTextFile(path: string, smallOnly?: boolean): Promise<ReadFileResp> {
    return checkedFile(await invoke<ReadFileResp>('read_text_file', smallOnly ? { path, smallOnly } : { path }), smallOnly);
  },

  async writeTextFile(path: string, content: string, eol: 'LF' | 'CRLF' = 'LF', opts: {
    largeFileMode?: boolean; saveMode?: SaveMode; expectedFingerprint?: string | null; allowCreate?: boolean; createOnly?: boolean;
  } = {}): Promise<WriteFileResp> {
    if (!isTauri()) {
      const diskBytes = outputBytes(content, eol);
      const large = opts.largeFileMode || diskBytes >= LARGE_FILE_BYTES;
      if (large && opts.saveMode && opts.saveMode !== 'manual') throw new Error('[LARGE_FILE] 大文件请手动保存');
      return { fingerprint: '', diskBytes, snapshotStatus: large ? 'skipped' : 'unchanged' };
    }
    const { saveMode = 'manual', expectedFingerprint = null, allowCreate = false, createOnly = false } = opts;
    return invoke<WriteFileResp>('write_text_file', { path, content, eol, saveMode, expectedFingerprint, allowCreate, createOnly,
      ...(opts.largeFileMode ? { largeFileMode: true } : {}) });
  },

  /** 监听磁盘文件的外部变更；失败只影响提示，不影响正常编辑 */
  async watchFile(path: string): Promise<void> {
    if (!isTauri() || !path) return;
    try {
      await invoke('watch_file', { path });
    } catch {
      // 监听注册失败时静默跳过
    }
  },

  /** 取消监听磁盘文件（不存在时 Rust 侧也安全返回） */
  async unwatchFile(path: string): Promise<void> {
    if (!isTauri() || !path) return;
    try {
      await invoke('unwatch_file', { path });
    } catch {
      // 取消失败不影响后续编辑
    }
  },

  /** 订阅 file-external-changed 事件，返回取消函数 */
  async onExternalFileChanged(
    cb: (ev: ExternalFileChangeEvent) => void
  ): Promise<() => void> {
    if (!isTauri()) return () => {};
    return listen<ExternalFileChangeEvent>('file-external-changed', (ev) => cb(ev.payload));
  },

  /** 桌面端把完整的目录监听目标交给后端（只增删差集）；浏览器模式不调用 IPC，直接返回空集合 */
  async syncWatchedDirs(root: string | null, dirs: string[]): Promise<WatchDirsResp> {
    if (!isTauri()) return { watched: [], failed: [] };
    const resp = await invoke<WatchDirsResp>('sync_watched_dirs', { root, dirs });
    const watched = Array.isArray(resp?.watched) ? resp.watched.filter((p): p is string => typeof p === 'string') : [];
    const failed = Array.isArray(resp?.failed) ? resp.failed.filter((p): p is string => typeof p === 'string') : [];
    return { watched, failed };
  },

  /** 订阅目录结构变化事件；后端每批发一次，收件方仍需核对当前工作区和可见路径 */
  async onWorkspaceDirsChanged(
    cb: (ev: WorkspaceDirsChangedEvent) => void
  ): Promise<() => void> {
    if (!isTauri()) return () => {};
    return listen<WorkspaceDirsChangedEvent>('workspace-dirs-changed', (ev) => cb(ev.payload));
  },

  /**
   * 只读核对磁盘文件的存在性、原始字节指纹和大小，不读取正文、不碰草稿和历史。
   * 浏览器模式没有本机磁盘能力，返回 null；null、字段缺失或异常绝不能被当作删除。
   */
  async statFileFingerprint(path: string): Promise<FileFingerprintResp | null> {
    if (!isTauri()) return null;
    const resp = await invoke<FileFingerprintResp>('stat_file_fingerprint', { path });
    if (!resp || typeof resp !== 'object') return null;
    const { exists, fingerprint, diskBytes, tooLarge } = resp;
    if (typeof exists !== 'boolean' || typeof tooLarge !== 'boolean' || typeof diskBytes !== 'number') return null;
    if (!Number.isFinite(diskBytes) || diskBytes < 0) return null;
    if (fingerprint !== null && typeof fingerprint !== 'string') return null;
    if (fingerprint !== null && !/^[0-9a-f]{40}$/.test(fingerprint)) return null;
    // 文件缺失：绝不能带指纹或超限标记；文件存在：超限时不给指纹，未超限时指纹必填；两者不可同时成立
    if (!exists && (fingerprint !== null || tooLarge)) return null;
    if (exists && tooLarge && fingerprint !== null) return null;
    if (exists && !tooLarge && typeof fingerprint !== 'string') return null;
    return { exists, fingerprint, diskBytes, tooLarge };
  },

  async writeBinaryFile(path: string, bytes: Uint8Array): Promise<void> {
    if (!isTauri()) {
      const blob = new Blob([bytes as unknown as BlobPart]);
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = path.split(/[\\/]/).pop() || 'export';
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      return;
    }
    await invoke('write_binary_file', { path, bytes: Array.from(bytes) });
  },

  async listDir(dir: string): Promise<ListDirResp> {
    if (!isTauri()) return { path: dir, dirs: [], files: [] };
    return invoke<ListDirResp>('list_dir', { dir });
  },

  async createFile(dir: string, name: string): Promise<string> {
    return invoke<string>('create_file', { dir, name });
  },

  async createDir(dir: string, name: string): Promise<string> {
    return invoke<string>('create_dir', { dir, name });
  },

  async renameItem(from: string, newName: string): Promise<string> {
    return invoke<string>('rename_item', { from, newName });
  },

  async deleteItem(path: string): Promise<void> {
    return invoke('delete_item', { path });
  },

  async searchWorkspace(root: string, query: string, limit = 150): Promise<SearchHit[]> {
    if (!isTauri()) return [];
    return invoke<SearchHit[]>('search_workspace', { root, query, limit });
  },

  async saveAsset(docPath: string, fileName: string, bytes: Uint8Array, opts: Pick<AppSettings, 'assetDirMode' | 'assetDirName'> = {}): Promise<string> {
    const { assetDirMode = 'per-doc', assetDirName = 'assets' } = opts;
    return invoke<string>('save_asset', { docPath, fileName, bytes: Array.from(bytes), assetDirMode, assetDirName });
  },

  async readImageBase64(path: string): Promise<{ mime: string; base64: string }> {
    return invoke<{ mime: string; base64: string }>('read_image_base64', { path });
  },

  /** 保存图片并返回本地元数据；requestTicket 为 true 时后端会为这次写入的字节签发一次性上传凭据 */
  async saveAssetForUpload(
    docPath: string,
    fileName: string,
    bytes: Uint8Array,
    opts: Pick<AppSettings, 'assetDirMode' | 'assetDirName'> & { requestTicket?: boolean } = {},
  ): Promise<SavedAssetForUpload> {
    if (!isTauri()) throw new Error('当前环境不支持保存本地图片');
    const { assetDirMode = 'per-doc', assetDirName = 'assets', requestTicket = false } = opts;
    return invoke<SavedAssetForUpload>('save_asset_for_upload', {
      docPath, fileName, bytes: Array.from(bytes), assetDirMode, assetDirName, requestTicket,
    });
  },

  /** 使用一次性凭据把刚保存的图片交给本机图床；只接受 1024～65535 的端口 */
  async uploadImageTicket(ticket: string, expectedPort?: number): Promise<ImageUploadResult> {
    if (typeof ticket !== 'string' || !ticket) return { ok: false, code: 'invalid_ticket', message: '上传凭据无效' };
    if (expectedPort !== undefined && !isValidImageUploadPort(expectedPort)) {
      return { ok: false, code: 'invalid_port', message: '端口需为 1024 到 65535 之间的整数' };
    }
    if (!isTauri()) return { ok: false, code: 'unsupported', message: '当前环境不支持本机图床上传' };
    return invoke<ImageUploadResult>('upload_image_ticket', {
      ticket, ...(expectedPort !== undefined ? { expectedPort } : {}),
    });
  },

  /** 通知后端丢弃尚未使用的一次性上传凭据（关闭开关、改端口、删图或取消排队时调用） */
  async discardImageUploadTickets(tickets: string[]): Promise<void> {
    if (!isTauri()) return;
    const list = Array.isArray(tickets) ? tickets.filter(t => typeof t === 'string' && t) : [];
    if (!list.length) return;
    await invoke('discard_image_upload_ticket', { tickets: list });
  },

  /** 只向本机心跳接口发起测试，绝不触发上传；浏览器环境直接返回不可用 */
  async testImageUploadConnection(port: number): Promise<ImageUploadProbeResult> {
    if (!isValidImageUploadPort(port)) return { ok: false, code: 'invalid_port', message: '端口需为 1024 到 65535 之间的整数' };
    if (!isTauri()) return { ok: false, code: 'network_error', message: '浏览器预览无法连接本机图床，请在桌面应用中使用' };
    try {
      const res = await invoke<ImageUploadProbeResult>('test_image_upload_connection', { port });
      if (!res || typeof res !== 'object' || typeof res.ok !== 'boolean' || typeof res.code !== 'string') {
        return { ok: false, code: 'incompatible', message: '返回结果格式异常' };
      }
      return { ok: res.ok, code: res.code as ImageUploadProbeCode, message: typeof res.message === 'string' ? res.message : '' };
    } catch (e) {
      return { ok: false, code: 'network_error', message: e instanceof Error ? e.message : String(e) };
    }
  },

  /** 按本次上传记录校验本地副本的内容指纹后读取一次字节，供 Word / 长图当次导出复用 */
  async readVerifiedLocalAsset(params: {
    docPath: string; relPath: string; expectedSha1: string; expectedSize: number;
    assetDirMode?: string; assetDirName?: string;
  }): Promise<VerifiedLocalAsset> {
    if (!isTauri()) return { matched: false, reason: 'unsupported' };
    const res = await invoke<VerifiedLocalAsset>('read_verified_local_asset', params);
    if (!res || typeof res !== 'object' || typeof res.matched !== 'boolean') {
      return { matched: false, reason: 'invalid_response' };
    }
    return res;
  },

  async historyList(docPath: string): Promise<HistorySnapMeta[]> {
    if (!isTauri()) return [];
    return invoke<HistorySnapMeta[]>('history_list', { docPath });
  },

  async historyRead(docPath: string, ts: number): Promise<string> {
    return invoke<string>('history_read', { docPath, ts });
  },

  async historySnap(docPath: string, content: string, kind?: 'doc' | 'backup'): Promise<'saved' | 'unchanged'> {
    if (!isTauri()) return 'unchanged';
    return invoke<'saved' | 'unchanged'>('history_snap', { docPath, content, kind });
  },

  async historyClear(docPath: string): Promise<void> {
    if (!isTauri()) return;
    await invoke('history_clear', { docPath });
  },

  async draftSave(id: string, path: string | null, content: string, baseFingerprint: string | null = null): Promise<void> {
    if (!isTauri()) return;
    await invoke('draft_save', { id, path, content, baseFingerprint });
  },

  async draftClear(id: string): Promise<void> {
    if (!isTauri()) return;
    await invoke('draft_clear', { id });
  },

  async draftRead(id: string, savedAt: number): Promise<DraftRecord> {
    return invoke<DraftRecord>('draft_read', { id, savedAt });
  },
  async draftList(): Promise<DraftSummary[]> {
    if (!isTauri()) return [];
    return invoke<DraftSummary[]>('draft_list');
  },

  async settingsGet(): Promise<AppSettings> {
    try {
      const value = isTauri() ? await invoke<AppSettings>('settings_get') : readLocalSettings();
      if (!isPlainObject(value)) settingsLoadFailed = true;
      return isPlainObject(value) ? value : {};
    } catch (e) {
      // 配置文件损坏时回退默认设置，确保界面正常启动，同时保留损坏原文件不被覆盖
      settingsLoadFailed = true;
      console.error('读取设置失败，已回退默认设置：', e);
      return {};
    }
  },

  /** 运行期局部刷新专用：直接读取后端设置，失败只抛给调用方，绝不污染启动期 settingsLoadFailed 保护 */
  async settingsReadRaw(): Promise<AppSettings> {
    const value = isTauri() ? await invoke<AppSettings>('settings_get') : readLocalSettings();
    if (!isPlainObject(value)) throw new Error('设置格式异常');
    return value;
  },

  async settingsSet(patch: Partial<AppSettings>): Promise<void> {
    if (!isTauri()) {
      const cur = readLocalSettings();
      if (cur) localStorage.setItem(LS_SETTINGS, JSON.stringify({ ...cur, ...patch }));
      return;
    }
    const write = invoke<void>('settings_set', { patch });
    pendingSettings.add(write);
    try {
      await write;
    } finally {
      pendingSettings.delete(write);
    }
  },

  async flushSettings(): Promise<void> {
    await Promise.allSettled(pendingSettings);
  },

  /** 把实时采样到的顶栏底色 / 文字色同步到原生窗口；非 Tauri 环境静默跳过 */
  async syncWindowChrome(
    bg: [number, number, number],
    text: [number, number, number],
    isDark: boolean
  ): Promise<void> {
    if (!isTauri()) return;
    try {
      await invoke('sync_window_chrome', { bg, text, isDark });
    } catch {
      // 标题栏着色失败不影响编辑，吞掉非致命异常
    }
  },

  async themesList(): Promise<CustomThemeMeta[]> {
    if (!isTauri()) return localThemeMetas();
    return invoke<CustomThemeMeta[]>('themes_list');
  },

  async themesRead(id: string): Promise<string> {
    if (!isTauri()) {
      const theme = readLocalThemes()[safeThemeId(id)];
      if (!theme) throw new Error('主题文件不存在');
      return theme.css;
    }
    return invoke<string>('themes_read', { id });
  },

  /** 导入 .css 主题；用户取消选择时返回 null */
  async themesImport(): Promise<CustomThemeMeta | null> {
    if (!isTauri()) {
      const file = await new Promise<File | null>((resolve) => {
        const input = document.createElement('input');
        input.type = 'file';
        input.accept = '.css';
        input.addEventListener('change', () => resolve(input.files?.[0] || null), { once: true });
        input.addEventListener('cancel', () => resolve(null), { once: true });
        input.click();
      });
      if (!file) return null;
      if (file.size > MAX_THEME_CSS_BYTES) throw new Error('主题文件超过 512 KB 上限');
      const css = await file.text();
      const id = safeThemeId(file.name);
      const map = readLocalThemes();
      map[id] = { name: id, css };
      writeLocalThemes(map);
      return { id, name: id, path: `themes/${id}.css`, size: file.size };
    }
    const picked = await openDialog({
      multiple: false,
      filters: [{ name: 'CSS 主题', extensions: ['css'] }],
    });
    if (typeof picked !== 'string') return null;
    return invoke<CustomThemeMeta>('themes_import', { srcPath: picked });
  },

  async themesCreateTemplate(): Promise<CustomThemeMeta> {
    if (!isTauri()) {
      const id = 'custom-template';
      const map = readLocalThemes();
      if (!map[id]) {
        map[id] = { name: id, css: THEME_TEMPLATE };
        writeLocalThemes(map);
      }
      const css = map[id].css;
      return {
        id,
        name: id,
        path: `themes/${id}.css`,
        size: new TextEncoder().encode(css).length,
      };
    }
    return invoke<CustomThemeMeta>('themes_create_template');
  },

  async themesOpenDir(): Promise<string> {
    if (!isTauri()) return '浏览器演示模式：主题保存在 localStorage，无本地目录可打开';
    return invoke<string>('themes_open_dir');
  },

  /** 在系统文件管理器中选中显示本地文件或文件夹 */
  async revealItemInDir(path: string): Promise<void> {
    if (!isTauri() || !path) return;
    await revealItemInDir(path);
  },

  /** 最小化当前桌面窗口（纯浏览器环境安全跳过） */
  async windowMinimize(): Promise<void> {
    if (!isTauri()) return;
    try {
      await getCurrentWindow().minimize();
    } catch {
      // 忽略非窗口上下文异常
    }
  },

  /** 切换当前桌面窗口最大化 / 还原（纯浏览器环境安全跳过） */
  async windowToggleMaximize(): Promise<void> {
    if (!isTauri()) return;
    try {
      await getCurrentWindow().toggleMaximize();
    } catch {
      // 忽略非窗口上下文异常
    }
  },

  /** 查询当前桌面窗口是否处于最大化状态 */
  async windowIsMaximized(): Promise<boolean> {
    if (!isTauri()) return false;
    try {
      return await getCurrentWindow().isMaximized();
    } catch {
      return false;
    }
  },

  async onWindowCloseRequested(cb: (ev: { preventDefault: () => void }) => void | Promise<void>): Promise<UnlistenFn> {
    if (!isTauri()) return () => {};
    return getCurrentWindow().onCloseRequested(cb);
  },

  async windowDestroy(): Promise<void> {
    if (isTauri()) await getCurrentWindow().destroy();
  },

  /** 关闭当前桌面窗口（纯浏览器环境安全跳过） */
  async windowClose(): Promise<void> {
    if (!isTauri()) return;
    try {
      await getCurrentWindow().close();
    } catch {
      // 忽略非窗口上下文异常
    }
  },

  /** 监听桌面窗口尺寸变化（用于同步最大化/还原按钮状态） */
  async onWindowResized(cb: () => void): Promise<UnlistenFn> {
    if (!isTauri()) return () => {};
    try {
      return await getCurrentWindow().onResized(() => cb());
    } catch {
      return () => {};
    }
  },

  async openExternal(url: string): Promise<void> {
    if (!/^(https?:|mailto:)/i.test(url)) return;
    if (isTauri()) {
      await openUrl(url);
    } else {
      window.open(url, '_blank', 'noopener');
    }
  },

  async exportPdf(html: string, outputPath: string): Promise<string> {
    if (!isTauri()) {
      window.print();
      return outputPath;
    }
    return invoke<string>('export_pdf', { html, outputPath });
  },

  async onExportProgress(cb: (p: { percent: number; text: string }) => void): Promise<() => void> {
    if (!isTauri()) return () => {};
    return listen<{ percent: number; text: string }>('export:progress', (ev) => cb(ev.payload));
  },

  /** 监听 macOS Finder 双击传入的文件路径（热运行期直接开新标签） */
  async onOpenFiles(cb: (paths: string[]) => void): Promise<() => void> {
    if (!isTauri()) return () => {};
    return listen<string[]>('app:open-files', (ev) => cb(ev.payload));
  },

  /** 监听 macOS 原生菜单动作（menu:action，payload 为动作名；非 Tauri 环境返回空清理函数） */
  async onMenuAction(cb: (action: string) => void): Promise<() => void> {
    if (!isTauri()) return () => {};
    try {
      return await listen<string>('menu:action', (ev) => cb(ev.payload));
    } catch (err) {
      console.error('监听原生菜单动作失败：', err);
      return () => {};
    }
  },

  /** 桌面端读取原生版本，浏览器预览使用前端包版本。 */
  async getAppVersion(): Promise<string> {
    if (!isTauri()) return version;
    return invoke<string>('get_app_version');
  },

  /** Rust 原生核验 GitHub Releases 最新版本 */
  async checkGithubRelease() {
    return invoke<{
      currentVersion: string;
      latestVersion: string;
      hasUpdate: boolean;
      releaseName: string;
      releaseNotes: string;
      publishedAt: string;
      htmlUrl: string;
      downloadUrl: string | null;
      assetName: string | null;
      assetSize: number | null;
    }>('check_github_release');
  },

  /** 应用内下载并拉起安装包；进度通过 update:progress 事件上报 */
  async downloadAndLaunchInstaller(url: string, fileName: string): Promise<string> {
    return invoke<string>('download_and_launch_installer', { url, fileName });
  },

  /** 整篇导出长图仅支持 Tauri 桌面端（Windows / macOS）；纯浏览器网页端返回 false */
  supportsArticleImage(): boolean {
    return isTauri() && (isWindows() || isMac());
  },

  /** 当前是否运行在桌面应用内（Tauri）；纯浏览器网页模式返回 false */
  isDesktop(): boolean {
    return isTauri();
  },

  /** 当前是否运行在 Tauri 桌面容器内 */
  isTauri(): boolean {
    return isTauri();
  },

  /** 当前是否运行在 Windows 平台（普通浏览器与桌面端都会按平台返回） */
  isWindows(): boolean {
    return isWindows();
  },

  /** 离屏渲染整篇文档为 PNG，返回原始二进制字节 */
  async renderArticlePng(params: { jobId: string; width: 375 | 800; body: string; css: string }): Promise<Uint8Array> {
    const result = await invoke<ArrayBuffer | Uint8Array | ArrayBufferView | number[]>('render_article_png', {
      jobId: params.jobId,
      width: params.width,
      body: params.body,
      css: params.css,
    });
    if (result instanceof Uint8Array) return result;
    if (result instanceof ArrayBuffer) return new Uint8Array(result);
    if (result && typeof result === 'object' && Object.prototype.toString.call(result) === '[object ArrayBuffer]') {
      return new Uint8Array(result as unknown as ArrayBuffer);
    }
    if (ArrayBuffer.isView(result)) {
      return new Uint8Array(result.buffer, result.byteOffset, result.byteLength);
    }
    if (Array.isArray(result)) return Uint8Array.from(result);
    throw new Error('导出返回数据格式异常');
  },

  /** 取消正在进行的离屏长图任务；非桌面端静默返回 */
  async cancelArticlePng(jobId: string): Promise<void> {
    if (!isTauri()) return;
    await invoke('cancel_article_png', { jobId });
  },

  /** 通过 JSON 参数保存 PNG（path + 分块 Base64），不依赖 raw fetch 通道 */
  async saveArticlePng(path: string, bytes: Uint8Array): Promise<void> {
    await invoke('save_article_png', { path, pngBase64: uint8ToBase64(bytes) });
  },

};

/** 把字节数组每 32768 字节分块编码为标准 Base64，避免 String.fromCharCode 参数过多导致爆栈 */
function uint8ToBase64(bytes: Uint8Array): string {
  const chunkSize = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}
