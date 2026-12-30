// 本机图床（PicGo / PicList）自动上传：后台串行队列、外链二次校验与预加载、本次会话元数据表与导出快照冻结
// 只保存元数据，不保存图片字节，也不写入任何持久化存储；窗口关闭即全部失效

import {
  bridge,
  IMAGE_UPLOAD_DEFAULT_PORT,
  resolveStoredImageUploadPort,
  type AppSettings,
  type ImageUploadResult,
  type VerifiedLocalAsset,
} from '../services/bridge';
import { markdownToCleanHtml } from '../services/markdown';

export const IMAGE_UPLOAD_MAX_URL_LENGTH = 4096;
export const IMAGE_UPLOAD_PRELOAD_TIMEOUT_MS = 8_000;
export const IMAGE_UPLOAD_REGISTRY_LIMIT = 200;
const DEFER_RECHECK_MS = 40;
const CONTROL_CHARS = /[\x00-\x1f\x7f-\x9f\u200b-\u200f\u2028-\u202e\u2060\ufeff]/;
const WHITESPACE_CHARS = /\s/;
const INTERNAL_HOSTS = new Set(['asset.localhost', 'tauri.localhost', 'localhost']);

export interface ImageUploadConfig {
  enabled: boolean;
  port: number;
}

/**
 * 解析本机图床配置：
 * - 端口字段缺省（undefined）时允许沿用默认端口 36677；
 * - 端口字段存在但不合法（非整数、浮点、字符串、越界、null 等）时整体关闭，绝不回退默认端口开启；
 * - 设置读取失败或开关字段不是明确的 true 时保持关闭。
 */
export function resolveImageUploadConfig(
  settings: Pick<AppSettings, 'imageUploadEnabled' | 'imageUploadPort'> | null | undefined,
  settingsLoadFailed: boolean,
): ImageUploadConfig {
  const storedPort = resolveStoredImageUploadPort(settings?.imageUploadPort);
  const portValid = storedPort !== null;
  return {
    enabled: !settingsLoadFailed && portValid && settings?.imageUploadEnabled === true,
    port: storedPort ?? IMAGE_UPLOAD_DEFAULT_PORT,
  };
}

function isPrivateIpv4(host: string): boolean {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!match) return false;
  const a = Number(match[1]);
  const b = Number(match[2]);
  return a === 0 || a === 10 || a === 127
    || (a === 100 && b >= 64 && b <= 127)
    || (a === 169 && b === 254)
    || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && b === 168)
    || (a === 198 && (b === 18 || b === 19))
    || a >= 224;
}

function mappedIpv4Private(host: string, pattern: RegExp): boolean | null {
  const mapped = pattern.exec(host);
  if (!mapped) return null;
  const high = parseInt(mapped[1], 16);
  const low = parseInt(mapped[2], 16);
  return isPrivateIpv4(`${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`);
}

function isPrivateIpv6(urlHostname: string): boolean {
  if (!urlHostname.startsWith('[')) return false;
  const host = urlHostname.slice(1, -1).toLowerCase();
  if (!host.includes(':')) return false;
  if (host === '::' || host === '::1') return true;
  // URL 会把 ::ffff:127.0.0.1 这类 IPv4 映射地址归一成十六进制形式
  const mapped = mappedIpv4Private(host, /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (mapped !== null) return mapped;
  const translated = mappedIpv4Private(host, /^::ffff:0:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (translated !== null) return translated;
  const first = parseInt(host.split(':')[0] || '0', 16);
  if (!Number.isFinite(first)) return true;
  return (first & 0xfe00) === 0xfc00 || (first & 0xffc0) === 0xfe80 || (first & 0xff00) === 0xff00;
}

/**
 * 校验图床返回的外链地址：只接受绝对 http(s) 地址，拒绝凭证、反斜杠、任意空白、控制字符、
 * 应用内部地址，以及回环 / 私网 / 链路本地 / IPv4 映射 IPv6 地址。返回原样字符串以保留签名查询串。
 */
export function validateUploadedImageUrl(raw: string): string | null {
  if (typeof raw !== 'string') return null;
  if (!raw) return null;
  // 先严格核对原始字符串：必须以 http:// 或 https:// 开头，且协议后紧跟主机名
  if (!/^https?:\/\/[^/?#\\\s]/i.test(raw)) return null;
  if (WHITESPACE_CHARS.test(raw) || CONTROL_CHARS.test(raw) || raw.includes('\\')) return null;
  if (new TextEncoder().encode(raw).length > IMAGE_UPLOAD_MAX_URL_LENGTH) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  if (url.username || url.password) return null;
  if (!url.hostname) return null;
  const host = url.hostname.toLowerCase().replace(/\.$/, '');
  if (!host) return null;
  if (INTERNAL_HOSTS.has(host) || host.endsWith('.localhost') || host.endsWith('.local')) return null;
  if (isPrivateIpv4(host) || isPrivateIpv6(url.hostname.toLowerCase())) return null;
  return raw;
}

/** 用普通 Image 预加载校验外链能正常显示（不要求跨域，绝不用 Canvas 测显示） */
export function preloadUploadedImage(url: string, timeoutMs = IMAGE_UPLOAD_PRELOAD_TIMEOUT_MS): Promise<boolean> {
  return new Promise((resolve) => {
    if (typeof Image === 'undefined') {
      resolve(false);
      return;
    }
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const img = new Image();
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      img.onload = null;
      img.onerror = null;
      resolve(ok);
    };
    timer = setTimeout(() => finish(false), Math.max(1, timeoutMs));
    img.onload = () => finish(Number(img.naturalWidth) > 0 && Number(img.naturalHeight) > 0);
    img.onerror = () => finish(false);
    try {
      img.src = url;
    } catch {
      finish(false);
    }
  });
}

// ---------- 本次会话元数据表（每窗口最多 200 条，不存字节，不持久化） ----------

export interface UploadedImageRecord {
  /** 标记只在当前窗口的本次会话内有效 */
  windowScoped: true;
  tabId: string;
  docPath: string;
  loadGen: number;
  /** 对应图片节点的任务编号，用于在节点被删除或改地址时精确作废 */
  nodeToken: string;
  url: string;
  relPath: string;
  sha1: string;
  size: number;
  assetDirMode?: 'per-doc' | 'shared';
  assetDirName?: string;
}

interface RegistryEntry {
  docPath: string;
  url: string;
  /** 该 (文档, 地址) 首次观察到的内容指纹；即使主记录被删也保留，用于识别之后的同址异图 */
  sha1: string;
  ambiguous: boolean;
  order: number;
  records: { order: number; record: UploadedImageRecord }[];
}

const scopeKey = (docPath: string, url: string) => `${docPath}\n${url}`;

/**
 * 本次会话的元数据与指纹观察表（每窗口统一 200 条上限，不存字节，不持久化）：
 * - 每条主记录占一项，没有主记录的地址按一条指纹观察计；
 * - 主记录被删除（如节点被删或改地址）后仍保留指纹观察条目，用来识别后续同址异图；
 * - 容量淘汰旧条目后，发生过淘汰的文档按保守策略禁用本地副本复用，表与文档标记都不会无限增长；
 * - 淘汰带主记录的条目时同步通知编辑器插件释放已完成的锚点。
 */
export class ImageUploadRegistry {
  private entries = new Map<string, RegistryEntry>();
  private overflowedDocs = new Set<string>();
  private windowOverflowed = false;
  private sequence = 0;
  private releaseAnchors: ((tokens: string[]) => void) | null = null;

  get size(): number {
    let count = 0;
    for (const entry of this.entries.values()) count += entry.records.length;
    return count;
  }

  snapshot(): readonly UploadedImageRecord[] {
    const out: UploadedImageRecord[] = [];
    for (const entry of this.entries.values()) out.push(...entry.records.map(item => item.record));
    return out;
  }

  /** 注册已完成锚点的释放回调（容量淘汰记录时调用）；返回解绑函数 */
  setAnchorReleaser(fn: ((tokens: string[]) => void) | null): () => void {
    this.releaseAnchors = fn;
    return () => { if (this.releaseAnchors === fn) this.releaseAnchors = null; };
  }

  isAmbiguous(docPath: string, url: string): boolean {
    if (this.windowOverflowed || this.overflowedDocs.has(docPath)) return true;
    return this.entries.get(scopeKey(docPath, url))?.ambiguous === true;
  }

  add(record: UploadedImageRecord): 'added' | 'ambiguous' {
    const key = scopeKey(record.docPath, record.url);
    const order = ++this.sequence;
    const entry: RegistryEntry = this.entries.get(key) ?? {
      docPath: record.docPath, url: record.url, sha1: record.sha1,
      ambiguous: false, records: [], order,
    };
    entry.order = order;
    this.entries.set(key, entry);
    if (entry.ambiguous || entry.sha1 !== record.sha1) {
      entry.ambiguous = true;
      const tokens = entry.records.map(item => item.record.nodeToken);
      entry.records = [];
      this.release([...tokens, record.nodeToken]);
      return 'ambiguous';
    }
    entry.records = entry.records.filter(item => item.record.nodeToken !== record.nodeToken);
    entry.records.push({ order, record: { ...record, windowScoped: true } });
    this.enforceLimit();
    return 'added';
  }

  private release(tokens: string[]): void {
    try { this.releaseAnchors?.(tokens); } catch { /* 编辑器已销毁时仍完成清理 */ }
  }

  private enforceLimit(): void {
    // 每次新增最多多出一条。各地址的记录按加入顺序排列，只需比较队首。
    let count = 0;
    let oldest: RegistryEntry | undefined;
    let first = Infinity;
    for (const entry of this.entries.values()) {
      count += entry.records.length || 1;
      const order = entry.records[0]?.order ?? entry.order;
      if (order < first) {
        oldest = entry;
        first = order;
      }
    }
    if (!oldest || count <= IMAGE_UPLOAD_REGISTRY_LIMIT) return;
    const evicted = oldest.records.shift();
    this.markOverflowed(oldest.docPath);
    if (!oldest.records.length) this.entries.delete(scopeKey(oldest.docPath, oldest.url));
    if (evicted) this.release([evicted.record.nodeToken]);
  }

  private markOverflowed(docPath: string): void {
    if (this.overflowedDocs.has(docPath)) return;
    if (this.overflowedDocs.size >= IMAGE_UPLOAD_REGISTRY_LIMIT) {
      this.windowOverflowed = true;
      return;
    }
    this.overflowedDocs.add(docPath);
  }

  removeByTab(tabId: string): void {
    for (const entry of this.entries.values()) {
      entry.records = entry.records.filter(item => item.record.tabId !== tabId);
    }
  }

  removeByDoc(docPath: string): void {
    for (const [key, entry] of [...this.entries]) {
      if (entry.docPath === docPath) this.entries.delete(key);
    }
    this.overflowedDocs.delete(docPath);
  }

  /** 只删除主记录；该 (文档, 地址) 的指纹观察条目继续保留，用于识别之后的同址异图 */
  removeByNode(nodeToken: string): void {
    for (const entry of this.entries.values()) {
      entry.records = entry.records.filter(item => item.record.nodeToken !== nodeToken);
    }
  }

  clear(): void {
    this.entries.clear();
    this.overflowedDocs.clear();
    this.windowOverflowed = false;
    this.sequence = 0;
  }

  /** 只返回当前标签、当前文档路径、当前加载代数内且未歧义的记录 */
  recordsFor(scope: { tabId: string; docPath: string; loadGen: number }): UploadedImageRecord[] {
    if (!scope.tabId || !scope.docPath) return [];
    if (this.windowOverflowed || this.overflowedDocs.has(scope.docPath)) return [];
    const out: UploadedImageRecord[] = [];
    for (const entry of this.entries.values()) {
      if (entry.docPath !== scope.docPath || entry.ambiguous) continue;
      for (const { record: item } of entry.records) {
        if (item.tabId === scope.tabId && item.loadGen === scope.loadGen) out.push(item);
      }
    }
    return out;
  }
}

/** 整个窗口共用一份元数据表 */
export const imageUploadRegistry = new ImageUploadRegistry();

// ---------- 导出快照：随当次导出正文冻结只读候选记录 ----------

export interface LocalAssetCandidate {
  url: string;
  relPath: string;
  sha1: string;
  size: number;
  assetDirMode?: 'per-doc' | 'shared';
  assetDirName?: string;
  docPath: string;
}

/** 一次具体导出或长图渲染期间临时使用的字节缓存；结束后必须调用 dispose 立即释放 */
export interface LocalAssetResolver {
  resolve(url: string): Promise<VerifiedLocalAsset | null>;
  dispose(): void;
}

export interface LocalAssetSnapshot {
  /** 本次导出正文中出现、且能唯一对应到本地副本的图床地址 */
  readonly urls: readonly string[];
  readonly candidates: ReadonlyMap<string, LocalAssetCandidate>;
  has(url: string): boolean;
  /** 单次校验本地副本（不跨导出缓存）；未命中或校验失败返回 null，由调用方退回原外链逻辑 */
  resolve(url: string): Promise<VerifiedLocalAsset | null>;
  /** 为一次具体的 Word 导出或长图渲染创建临时缓存；生成结束或取消时调用 dispose 释放 */
  createResolver?(): LocalAssetResolver;
}

export const EMPTY_LOCAL_ASSET_SNAPSHOT: LocalAssetSnapshot = Object.freeze({
  urls: Object.freeze([]) as readonly string[],
  candidates: new Map<string, LocalAssetCandidate>(),
  has: () => false,
  resolve: async () => null,
  createResolver: () => ({ resolve: async () => null, dispose: () => {} }),
});

/** 统计一段 Markdown 正文里每张图片地址出现的次数（与导出一致，用同一渲染管线解析） */
export function countMarkdownImageSources(markdown: string): Map<string, number> {
  const counts = new Map<string, number>();
  if (!markdown || typeof document === 'undefined') return counts;
  // 用惰性模板统计候选，避免仅为判断候选数就触发图片网络请求
  const host = document.createElement('template');
  host.innerHTML = markdownToCleanHtml(markdown, { renderMath: false, softLineBreaks: false });
  host.content.querySelectorAll('img[src]').forEach(img => {
    const src = img.getAttribute('src') || '';
    if (!src) return;
    counts.set(src, (counts.get(src) ?? 0) + 1);
  });
  return counts;
}

export interface FreezeLocalAssetsOptions {
  tabId: string;
  docPath: string | null;
  loadGen: number;
  markdown: string;
  registry?: ImageUploadRegistry;
  readVerified?: (params: {
    docPath: string; relPath: string; expectedSha1: string; expectedSize: number;
    assetDirMode?: string; assetDirName?: string;
  }) => Promise<VerifiedLocalAsset>;
}

/**
 * 冻结当次导出的只读本地副本候选表：
 * - 只认当前标签、当前文档路径、当前加载代数内的记录；
 * - 正文里同一地址出现多次（无法唯一对应原节点）时跳过该地址；
 * - 同一地址存在多条记录时同样跳过；
 * - 返回的快照只保存元数据；字节校验结果不会跨导出保留，具体导出/渲染通过 createResolver 建立当次临时缓存并在结束后释放。
 */
export function freezeLocalAssetSnapshot(opts: FreezeLocalAssetsOptions): LocalAssetSnapshot {
  const registry = opts.registry ?? imageUploadRegistry;
  if (!opts.tabId || !opts.docPath || opts.loadGen < 0 || !opts.markdown) return EMPTY_LOCAL_ASSET_SNAPSHOT;
  const scoped = registry.recordsFor({ tabId: opts.tabId, docPath: opts.docPath, loadGen: opts.loadGen });
  if (!scoped.length) return EMPTY_LOCAL_ASSET_SNAPSHOT;
  const counts = countMarkdownImageSources(opts.markdown);
  if (!counts.size) return EMPTY_LOCAL_ASSET_SNAPSHOT;
  const grouped = new Map<string, UploadedImageRecord[]>();
  for (const record of scoped) {
    if (counts.get(record.url) !== 1) continue;
    const list = grouped.get(record.url);
    if (list) list.push(record);
    else grouped.set(record.url, [record]);
  }
  const candidates = new Map<string, LocalAssetCandidate>();
  for (const [url, list] of grouped) {
    if (list.length !== 1) continue;
    const record = list[0];
    candidates.set(url, {
      url,
      relPath: record.relPath,
      sha1: record.sha1,
      size: record.size,
      assetDirMode: record.assetDirMode,
      assetDirName: record.assetDirName,
      docPath: record.docPath,
    });
  }
  if (!candidates.size) return EMPTY_LOCAL_ASSET_SNAPSHOT;
  const urls = [...candidates.keys()];
  const readVerified = opts.readVerified ?? ((params) => bridge.readVerifiedLocalAsset(params));
  const verify = (url: string): Promise<VerifiedLocalAsset | null> => {
    const candidate = candidates.get(url);
    if (!candidate) return Promise.resolve(null);
    return Promise.resolve()
      .then(() => readVerified({
        docPath: candidate.docPath,
        relPath: candidate.relPath,
        expectedSha1: candidate.sha1,
        expectedSize: candidate.size,
        assetDirMode: candidate.assetDirMode,
        assetDirName: candidate.assetDirName,
      }))
      .then((res): VerifiedLocalAsset | null =>
        (res && res.matched === true && typeof res.base64 === 'string' && res.base64.length > 0 && typeof res.mime === 'string' && res.mime
          ? res
          : null))
      .catch(() => null);
  };
  return {
    urls,
    candidates,
    has: (url: string) => candidates.has(url),
    resolve: verify,
    createResolver(): LocalAssetResolver {
      // 字节只在本次导出或长图渲染期间临时缓存，结束或取消后立即清空；下次导出重新向后端校验指纹
      const cache = new Map<string, Promise<VerifiedLocalAsset | null>>();
      return {
        resolve(url: string) {
          let pending = cache.get(url);
          if (!pending) {
            pending = verify(url);
            cache.set(url, pending);
          }
          return pending;
        },
        dispose() { cache.clear(); },
      };
    },
  };
}

// ---------- 后台串行上传队列 ----------

export interface ImageUploadEnqueueItem {
  token: string;
  tabId: string;
  docPath: string;
  loadGen: number;
  /** 写入正文的本地相对地址（已按路径段编码） */
  src: string;
  /** 后端返回的原始相对路径，供导出时验指纹读取 */
  relPath: string;
  sha1: string;
  size: number;
  mime: string;
  ticket: string;
  assetDirMode?: 'per-doc' | 'shared';
  assetDirName?: string;
  /** 插图批次开始时的配置操作编号与端口；缺省时按入队时的当前配置处理 */
  configEpoch?: number;
  port?: number;
}

export interface ImageUploadControllerOptions {
  getSettings(): ImageUploadConfig;
  getActiveTabId(): string;
  getDocPath(tabId: string): string | null;
  getLoadGen(): number;
  /** 回填前完整复核：仍为富文本、标签与路径未变、源码侧无未同步编辑、无外部冲突、未在关闭 */
  canApplyToTab(tabId: string, docPath: string, loadGen: number): boolean;
  /** 左侧富文本正在同步右栏等短暂阻塞：暂时延后回填，稍后自动复核（不当作作废） */
  isApplyDeferred?(tabId: string, docPath: string, loadGen: number): boolean;
  isComposing(): boolean;
  applySrc(token: string, expectedSrc: string, url: string): 'ok' | 'stale' | 'deferred';
  getAnchor(token: string): 'pending' | 'done' | null;
  dropAnchor(tokens: string[]): void;
  showToast(msg: string): void;
  discardTickets?(tickets: string[]): void;
  uploadTicket?(ticket: string, port: number): Promise<ImageUploadResult>;
  validateUrl?(raw: string): string | null;
  preloadImage?(url: string): Promise<boolean>;
  registry?: ImageUploadRegistry;
  deferIntervalMs?: number;
}

interface UploadTask extends ImageUploadEnqueueItem {
  port: number;
  configEpoch: number;
  submitted: boolean;
  cancelled: boolean;
  pendingUrl?: string;
}

interface BatchStats {
  uploaded: number;
  keptLocal: number;
  uncertain: boolean;
  authRequired: number;
}

export interface PendingUploadSummary {
  total: number;
  byTab: Record<string, number>;
}

export class ImageUploadController {
  private readonly opts: ImageUploadControllerOptions;
  private readonly registry: ImageUploadRegistry;
  private readonly tasks = new Map<string, UploadTask>();
  private queue: UploadTask[] = [];
  private deferred = new Set<UploadTask>();
  private draining = false;
  private disposed = false;
  private stats: BatchStats = { uploaded: 0, keptLocal: 0, uncertain: false, authRequired: 0 };
  /** 配置操作编号：改端口、关上传等任何配置变化都会递增，使旧批次与旧任务立即失效 */
  private configEpoch = 0;
  /** 端口保存进行中：暂停接收与发送新上传请求 */
  private configPending = false;
  private readonly releaseAnchorReleaser: () => void;
  private deferTimer: ReturnType<typeof setTimeout> | undefined;
  private endTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly onDocCompositionEnd = () => {
    if (!this.deferred.size) return;
    if (this.endTimer !== undefined) clearTimeout(this.endTimer);
    // 等浏览器把 view.composing 与正文输入结算完再复核
    this.endTimer = setTimeout(() => {
      this.endTimer = undefined;
      this.flushDeferred();
    }, 0);
  };

  constructor(opts: ImageUploadControllerOptions) {
    this.opts = opts;
    this.registry = opts.registry ?? imageUploadRegistry;
    // 元数据表因容量淘汰记录时，同步通知编辑器插件释放已完成的锚点
    this.releaseAnchorReleaser = this.registry.setAnchorReleaser((tokens) => {
      if (this.disposed) return;
      try { this.opts.dropAnchor(tokens); } catch { /* 编辑器已销毁时忽略 */ }
    });
    if (typeof document !== 'undefined') {
      document.addEventListener('compositionend', this.onDocCompositionEnd, true);
    }
  }

  getConfigEpoch(): number {
    return this.configEpoch;
  }

  isConfigPending(): boolean {
    return this.configPending;
  }

  /**
   * 用户开始修改端口（写入后端之前）或点击关闭上传时立刻调用：
   * 递增配置编号、作废并取消全部在途与排队任务、丢弃未提交凭据；端口保存期间暂停新请求。
   */
  beginConfigChange(kind: 'port' | 'disable'): void {
    this.configEpoch += 1;
    this.configPending = kind === 'port';
    this.cancelAll();
  }

  /** 端口保存结束（无论成功或失败）后恢复接收新请求 */
  endConfigChange(): void {
    this.configPending = false;
  }

  getPendingSummary(): PendingUploadSummary {
    const byTab: Record<string, number> = {};
    let total = 0;
    for (const task of this.tasks.values()) {
      if (task.cancelled) continue;
      total += 1;
      byTab[task.tabId] = (byTab[task.tabId] ?? 0) + 1;
    }
    return { total, byTab };
  }

  getPendingCount(tabId?: string): number {
    const summary = this.getPendingSummary();
    return tabId ? summary.byTab[tabId] ?? 0 : summary.total;
  }

  private notifyPending(): void {
    notifyControllerPending(this);
  }

  private discard(tickets: string[]): void {
    const list = tickets.filter(Boolean);
    if (!list.length) return;
    if (this.opts.discardTickets) {
      try { this.opts.discardTickets(list); } catch { /* 丢弃凭据失败不影响本地图片 */ }
    } else {
      void bridge.discardImageUploadTickets(list).catch(() => {});
    }
  }

  /** 插图成功后提交待上传任务；配置已关闭、端口不合法、端口保存中或批次编号过期时立即丢弃凭据并撤销节点追踪 */
  enqueue(items: ImageUploadEnqueueItem[]): void {
    if (this.disposed || !items.length) return;
    const config = this.opts.getSettings();
    const rejectedTokens: string[] = [];
    const rejectedTickets: string[] = [];
    const added: UploadTask[] = [];
    for (const item of items) {
      const ticket = typeof item.ticket === 'string' ? item.ticket : '';
      if (item.token && this.tasks.has(item.token)) continue;
      const itemEpoch = item.configEpoch ?? this.configEpoch;
      const itemPort = item.port ?? config.port;
      const allowed = Boolean(item.token) && !!ticket && config.enabled && !this.configPending
        && itemEpoch === this.configEpoch && itemPort === config.port;
      if (!allowed) {
        if (item.token) rejectedTokens.push(item.token);
        if (ticket) rejectedTickets.push(ticket);
        continue;
      }
      const task: UploadTask = {
        ...item, ticket, port: itemPort, configEpoch: itemEpoch, submitted: false, cancelled: false,
      };
      this.tasks.set(task.token, task);
      added.push(task);
    }
    if (rejectedTokens.length) this.opts.dropAnchor(rejectedTokens);
    if (rejectedTickets.length) this.discard(rejectedTickets);
    if (!added.length) return;
    this.queue.push(...added);
    this.notifyPending();
    void this.drain();
  }

  /** 设置变化：关闭时作废全部任务，改端口时作废旧端口下尚未完成的任务 */
  onSettingsChanged(): void {
    const config = this.opts.getSettings();
    if (!config.enabled) {
      this.cancelAll();
      return;
    }
    const stale = [...this.tasks.values()].filter(task => !task.cancelled && task.port !== config.port);
    if (stale.length) this.cancelTasks(stale);
  }

  /** 标签被关闭、重载、切源码、改名或另存时调用：作废该标签全部任务与元数据记录 */
  invalidateTab(tabId: string): void {
    const targets = [...this.tasks.values()].filter(task => task.tabId === tabId);
    if (targets.length) this.cancelTasks(targets);
    this.registry.removeByTab(tabId);
  }

  /** 关闭窗口或退出时作废全部在途与排队任务 */
  cancelAll(): void {
    const targets = [...this.tasks.values()];
    if (targets.length) this.cancelTasks(targets);
    else this.clearDeferTimer();
  }

  /** 编辑器插件报告节点被删除、替换、剪切、撤销或改了地址 */
  onAnchorLost(lost: Array<{ token: string; phase: 'pending' | 'done' }>): void {
    const cancel: UploadTask[] = [];
    for (const { token, phase } of lost) {
      if (phase === 'done') {
        this.registry.removeByNode(token);
        continue;
      }
      const task = this.tasks.get(token);
      if (task) cancel.push(task);
    }
    if (cancel.length) this.cancelTasks(cancel);
  }

  private cancelTasks(tasks: UploadTask[]): void {
    const tickets: string[] = [];
    const tokens: string[] = [];
    for (const task of tasks) {
      if (task.cancelled) continue;
      task.cancelled = true;
      task.pendingUrl = undefined;
      this.deferred.delete(task);
      if (this.tasks.get(task.token) === task) this.tasks.delete(task.token);
      if (!task.submitted && task.ticket) tickets.push(task.ticket);
      tokens.push(task.token);
    }
    if (this.queue.length) this.queue = this.queue.filter(task => !task.cancelled);
    if (!this.deferred.size) this.clearDeferTimer();
    if (tokens.length) this.opts.dropAnchor(tokens);
    if (tickets.length) this.discard(tickets);
    this.notifyPending();
    this.maybeFlushSummary();
  }

  private clearDeferTimer(): void {
    if (this.deferTimer !== undefined) {
      clearTimeout(this.deferTimer);
      this.deferTimer = undefined;
    }
    if (this.endTimer !== undefined) {
      clearTimeout(this.endTimer);
      this.endTimer = undefined;
    }
  }

  private validateUrl(raw: string): string | null {
    const validator = this.opts.validateUrl ?? validateUploadedImageUrl;
    try {
      const url = validator(raw);
      return typeof url === 'string' && url ? url : null;
    } catch {
      return null;
    }
  }

  private preload(url: string): Promise<boolean> {
    const run = this.opts.preloadImage ?? preloadUploadedImage;
    try {
      return Promise.resolve(run(url)).then(ok => ok === true, () => false);
    } catch {
      return Promise.resolve(false);
    }
  }

  /** 发送前与回填前都要满足的基础条件：配置编号、端口、标签、文档路径、加载代数与节点锚点 */
  private stillEligible(task: UploadTask): boolean {
    if (this.disposed || task.cancelled) return false;
    if (this.configPending || task.configEpoch !== this.configEpoch) return false;
    const config = this.opts.getSettings();
    if (!config.enabled || config.port !== task.port) return false;
    if (this.opts.getActiveTabId() !== task.tabId) return false;
    if (this.opts.getDocPath(task.tabId) !== task.docPath) return false;
    if (this.opts.getLoadGen() !== task.loadGen) return false;
    return this.opts.getAnchor(task.token) === 'pending';
  }

  private async drain(): Promise<void> {
    if (this.draining || this.disposed) return;
    this.draining = true;
    try {
      while (!this.disposed) {
        const task = this.queue.shift();
        if (!task) break;
        if (task.cancelled) continue;
        if (!this.stillEligible(task)) {
          this.cancelTasks([task]);
          continue;
        }
        // 真正发出请求前再复核：当前没有外部冲突、右侧源码无未同步编辑、标签未在关闭中
        if (!this.opts.canApplyToTab(task.tabId, task.docPath, task.loadGen)) {
          this.stats.keptLocal += 1;
          this.cancelTasks([task]);
          continue;
        }
        task.submitted = true;
        let result: ImageUploadResult;
        try {
          const upload = this.opts.uploadTicket ?? ((ticket: string, port: number) => bridge.uploadImageTicket(ticket, port));
          result = await upload(task.ticket, task.port);
        } catch (err) {
          result = { ok: false, code: 'exception', message: err instanceof Error ? err.message : String(err) };
        }
        if (task.cancelled || this.disposed) {
          // 已作废的任务不再回填，但请求若已发出且结果不确定，仍提醒用户查看相册
          if (result && result.uncertain === true) this.stats.uncertain = true;
          continue;
        }
        await this.handleResult(task, result);
      }
    } finally {
      this.draining = false;
      this.maybeFlushSummary();
      this.notifyPending();
    }
  }

  private async handleResult(task: UploadTask, rawResult: ImageUploadResult): Promise<void> {
    const result = rawResult && typeof rawResult === 'object' ? rawResult : { ok: false, code: 'bad_response' };
    if (result.ok !== true) {
      this.stats.keptLocal += 1;
      if (result.uncertain === true) this.stats.uncertain = true;
      // 图床服务要求身份验证时单独给出简短提示，不展示内部错误码或地址
      if (result.code === 'auth_required') this.stats.authRequired += 1;
      this.finishTask(task, false);
      return;
    }
    const url = this.validateUrl(typeof result.url === 'string' ? result.url : '');
    if (!url) {
      this.stats.keptLocal += 1;
      this.finishTask(task, false);
      return;
    }
    if (!this.stillEligible(task)) {
      this.cancelTasks([task]);
      return;
    }
    const visible = await this.preload(url);
    if (task.cancelled || this.disposed) return;
    if (!visible) {
      this.stats.keptLocal += 1;
      this.finishTask(task, false);
      return;
    }
    this.tryApply(task, url);
  }

  private tryApply(task: UploadTask, url: string): void {
    if (task.cancelled || this.disposed) return;
    if (!this.stillEligible(task)) {
      this.cancelTasks([task]);
      return;
    }
    if (this.opts.isComposing()) {
      this.defer(task, url);
      return;
    }
    // 左侧富文本正在同步右栏：不当作作废，稍后自动复核再回填
    if (this.opts.isApplyDeferred?.(task.tabId, task.docPath, task.loadGen)) {
      this.defer(task, url);
      return;
    }
    if (!this.opts.canApplyToTab(task.tabId, task.docPath, task.loadGen)) {
      this.stats.keptLocal += 1;
      this.finishTask(task, false);
      return;
    }
    const applied = this.opts.applySrc(task.token, task.src, url);
    if (applied === 'deferred') {
      this.defer(task, url);
      return;
    }
    if (applied !== 'ok') {
      // 节点已不在或地址已变：不插错、不提示
      this.cancelTasks([task]);
      return;
    }
    this.registry.add({
      windowScoped: true,
      tabId: task.tabId,
      docPath: task.docPath,
      loadGen: task.loadGen,
      nodeToken: task.token,
      url,
      relPath: task.relPath,
      sha1: task.sha1,
      size: task.size,
      assetDirMode: task.assetDirMode,
      assetDirName: task.assetDirName,
    });
    this.stats.uploaded += 1;
    this.finishTask(task, true);
  }

  private defer(task: UploadTask, url: string): void {
    task.pendingUrl = url;
    this.deferred.add(task);
    this.scheduleDeferredCheck();
  }

  private scheduleDeferredCheck(): void {
    if (this.deferTimer !== undefined || this.disposed) return;
    const interval = this.opts.deferIntervalMs ?? DEFER_RECHECK_MS;
    this.deferTimer = setTimeout(() => {
      this.deferTimer = undefined;
      this.flushDeferred();
    }, Math.max(1, interval));
  }

  /** 输入法组词结束后复核被延后的回填 */
  flushDeferred(): void {
    if (this.disposed || !this.deferred.size) return;
    for (const task of [...this.deferred]) {
      if (task.cancelled || !task.pendingUrl) {
        this.deferred.delete(task);
        continue;
      }
      if (this.opts.isComposing()) continue;
      const url = task.pendingUrl;
      task.pendingUrl = undefined;
      this.deferred.delete(task);
      this.tryApply(task, url);
    }
    if (this.deferred.size) this.scheduleDeferredCheck();
    else if (this.deferTimer !== undefined) {
      clearTimeout(this.deferTimer);
      this.deferTimer = undefined;
    }
    this.maybeFlushSummary();
    this.notifyPending();
  }

  private finishTask(task: UploadTask, uploaded: boolean): void {
    task.pendingUrl = undefined;
    this.deferred.delete(task);
    if (this.tasks.get(task.token) === task) this.tasks.delete(task.token);
    if (!uploaded) this.opts.dropAnchor([task.token]);
    if (!this.deferred.size) {
      if (this.deferTimer !== undefined) {
        clearTimeout(this.deferTimer);
        this.deferTimer = undefined;
      }
    }
    this.notifyPending();
    this.maybeFlushSummary();
  }

  private maybeFlushSummary(): void {
    // 队列或延后回填中的任务还没结束时先不汇总，避免同一批上传被拆成多条提示
    if (this.draining || this.queue.length || this.deferred.size) return;
    this.flushSummary();
  }

  private flushSummary(): void {
    const { uploaded, keptLocal, uncertain, authRequired } = this.stats;
    if (!uploaded && !keptLocal && !uncertain && !authRequired) return;
    this.stats = { uploaded: 0, keptLocal: 0, uncertain: false, authRequired: 0 };
    let message: string;
    if (uploaded > 0 && keptLocal > 0) message = `已上传 ${uploaded} 张，${keptLocal} 张保留在本地`;
    else if (uploaded > 0) message = `已上传 ${uploaded} 张图片`;
    else if (keptLocal > 0) message = `有 ${keptLocal} 张图片未能上传，已保留本地图片`;
    else message = '';
    if (authRequired > 0) {
      const note = '图床服务要求身份验证，请先在 PicGo 或 PicList 中完成密钥配置';
      message = message ? `${message}；${note}` : note;
    }
    if (uncertain) {
      const note = '图床可能已收到未确认的图片，请先查看相册';
      message = message ? `${message}；${note}` : note;
    }
    if (message) this.opts.showToast(message);
  }

  dispose(): void {
    if (this.disposed) return;
    this.cancelAll();
    this.disposed = true;
    this.releaseAnchorReleaser();
    this.clearDeferTimer();
    if (typeof document !== 'undefined') {
      document.removeEventListener('compositionend', this.onDocCompositionEnd, true);
    }
  }
}

export function createImageUploadController(opts: ImageUploadControllerOptions): ImageUploadController {
  return new ImageUploadController(opts);
}

// ---------- 当前窗口的控制器登记与待上传数量订阅（供发布弹窗显示轻提示） ----------

let activeController: ImageUploadController | null = null;
const pendingListeners = new Set<(summary: PendingUploadSummary) => void>();

export function setActiveImageUploadController(controller: ImageUploadController | null): void {
  activeController = controller;
  emitPendingChange();
}

function emitPendingChange(): void {
  const summary: PendingUploadSummary = activeController?.getPendingSummary() ?? { total: 0, byTab: {} };
  for (const listener of [...pendingListeners]) {
    try { listener(summary); } catch { /* 忽略监听异常 */ }
  }
}

function notifyControllerPending(controller: ImageUploadController): void {
  if (controller === activeController) emitPendingChange();
}

/** 当前还有多少张图片正在上传（可按标签过滤） */
export function getPendingImageUploads(tabId?: string): number {
  if (!activeController) return 0;
  const summary = activeController.getPendingSummary();
  return tabId ? summary.byTab[tabId] ?? 0 : summary.total;
}

export function subscribeImageUploadPending(listener: (summary: PendingUploadSummary) => void): () => void {
  pendingListeners.add(listener);
  return () => { pendingListeners.delete(listener); };
}
