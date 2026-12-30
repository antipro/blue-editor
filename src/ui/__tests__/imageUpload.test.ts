import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createBlueEditor } from '../../editor/createEditor';
import * as platformBridge from '../../services/bridge';
import { bridge, type ImageUploadResult, type SavedAssetForUpload, type VerifiedLocalAsset } from '../../services/bridge';
import { resolveStoredImageUploadPort } from '../../services/bridge';
import * as imageUpload from '../imageUpload';
import * as publish from '../../services/publish';
import {
  bindPublishDialogEvents, handleExportDocx, handleExportEpub, handleExportHtml, handleExportPdf, initPublishDialog, invalidatePublish,
  openPublishDialog, recapturePublishSnapshot, refreshPublishLineBreaks,
} from '../publishDialog';
import { $ } from '../dom';
import {
  EMPTY_LOCAL_ASSET_SNAPSHOT, createImageUploadController, freezeLocalAssetSnapshot, imageUploadRegistry, ImageUploadRegistry,
  preloadUploadedImage, resolveImageUploadConfig, setActiveImageUploadController, validateUploadedImageUrl,
  type ImageUploadController, type ImageUploadControllerOptions, type LocalAssetSnapshot, type UploadedImageRecord,
} from '../imageUpload';

// EPUB 引擎改用可控桩，与 Word 共用同一组冻结候选与统计断言
const epubExport = vi.fn();
vi.mock('../../services/epub', () => ({ exportEpubBytes: (...args: unknown[]) => epubExport(...args) }));

const hosts: Array<ReturnType<typeof createBlueEditor>> = [];
const controllers: ImageUploadController[] = [];

afterEach(() => {
  controllers.splice(0).forEach(ctrl => ctrl.dispose());
  hosts.splice(0).forEach(host => host.destroy());
  setActiveImageUploadController(null);
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const PNG_BYTES = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
const WEBP_BYTES = Uint8Array.from(atob('UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA'), c => c.charCodeAt(0));
const WEBP_BASE64 = 'UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

async function settle(times = 12) {
  for (let i = 0; i < times; i++) await Promise.resolve();
}

function makeFile(name: string, type: string, bytes: Uint8Array = PNG_BYTES) {
  return { name, type, arrayBuffer: async () => bytes.slice().buffer } as unknown as File;
}

function record(overrides: Partial<UploadedImageRecord> = {}): UploadedImageRecord {
  return {
    windowScoped: true,
    tabId: 'tab-1',
    docPath: '/docs/a.md',
    loadGen: 3,
    nodeToken: 'token-1',
    url: 'https://cdn.example.com/a.png',
    relPath: 'a.assets/a.png',
    sha1: 'a'.repeat(40),
    size: 1234,
    assetDirMode: 'per-doc',
    assetDirName: 'assets',
    ...overrides,
  };
}

function fakeSnapshot(map: Record<string, VerifiedLocalAsset | null>): LocalAssetSnapshot & { resolve: ReturnType<typeof vi.fn> } {
  return {
    urls: Object.keys(map),
    candidates: new Map(),
    has: (url: string) => Object.prototype.hasOwnProperty.call(map, url),
    resolve: vi.fn(async (url: string) => map[url] ?? null),
  };
}

describe('配置归一与端口校验', () => {
  it('配置损坏、字段类型不对或读取失败时保持关闭；端口字段缺省才允许默认端口，存在但不合法一律整体关闭', () => {
    expect(resolveImageUploadConfig({ imageUploadEnabled: true, imageUploadPort: 36678 }, false)).toEqual({ enabled: true, port: 36678 });
    // 字段缺省（undefined）允许沿用默认 36677
    expect(resolveImageUploadConfig({ imageUploadEnabled: true }, false)).toEqual({ enabled: true, port: 36677 });
    expect(resolveImageUploadConfig({ imageUploadEnabled: true, imageUploadPort: undefined }, false)).toEqual({ enabled: true, port: 36677 });
    expect(resolveImageUploadConfig({ imageUploadEnabled: 'true' as unknown as boolean, imageUploadPort: 'abc' as unknown as number }, false)).toEqual({ enabled: false, port: 36677 });
    expect(resolveImageUploadConfig({ imageUploadEnabled: true, imageUploadPort: 80 }, true)).toEqual({ enabled: false, port: 36677 });
    expect(resolveImageUploadConfig(null, false)).toEqual({ enabled: false, port: 36677 });
    expect(resolveImageUploadConfig({ imageUploadEnabled: true, imageUploadPort: 1024 }, false)).toEqual({ enabled: true, port: 1024 });
    expect(resolveImageUploadConfig({ imageUploadEnabled: true, imageUploadPort: 65535 }, false)).toEqual({ enabled: true, port: 65535 });
    // 字段存在但不是 1024～65535 整数（浮点、字符串、越界、null、NaN）：绝不回退默认端口开启
    for (const bad of [36677.5, 70000, 80, 1023, 0, -1, '36677', 'bad', null, NaN, Infinity, true, {}]) {
      expect(resolveImageUploadConfig({ imageUploadEnabled: true, imageUploadPort: bad as unknown as number }, false))
        .toEqual({ enabled: false, port: 36677 });
    }
    expect(resolveStoredImageUploadPort(undefined)).toBe(36677);
    expect(resolveStoredImageUploadPort(36678)).toBe(36678);
    for (const bad of [36677.5, 70000, '36677', null, NaN]) {
      expect(resolveStoredImageUploadPort(bad)).toBeNull();
    }
  });
});

describe('图床外链二次校验', () => {
  it('只接受绝对 http(s) 地址并原样保留签名查询串', () => {
    const signed = 'https://cdn.example.com/img/a%20b.png?x-oss-signature=AbC%2F1&Expires=123&x=2';
    expect(validateUploadedImageUrl(signed)).toBe(signed);
    expect(validateUploadedImageUrl('http://cdn.example.com/a.png')).toBe('http://cdn.example.com/a.png');
    expect(validateUploadedImageUrl('https://sub.cdn.example.com:8443/a.webp#frag')).toBe('https://sub.cdn.example.com:8443/a.webp#frag');
  });

  it.each([
    '',
    '  https://cdn.example.com/a.png',
    'https://cdn.example.com/a.png ',
    'cdn.example.com/a.png',
    '//cdn.example.com/a.png',
    '/assets/a.png',
    'javascript:alert(1)',
    'data:image/png;base64,AAAA',
    'blob:https://cdn.example.com/1',
    'file:///C:/a.png',
    'ftp://cdn.example.com/a.png',
    'https://user:pass@cdn.example.com/a.png',
    'https://cdn.example.com\\evil.png',
    'https://cdn.example.com/a\n.png',
    'https://cdn.example.com/\u0000a.png',
    'https://asset.localhost/a.png',
    'https://tauri.localhost/a.png',
    'http://localhost:36677/a.png',
    'https://foo.localhost/a.png',
    'https://app.local/a.png',
    'https://' + 'a'.repeat(4096) + '.com/a.png',
    'http://127.0.0.1/a.png',
    'http://127.1.2.3:8080/a.png',
    'http://10.0.0.8/a.png',
    'http://172.16.5.4/a.png',
    'http://172.31.255.1/a.png',
    'http://192.168.1.20/a.png',
    'http://169.254.169.254/latest/meta-data',
    'http://100.64.0.1/a.png',
    'http://0.0.0.0/a.png',
    'http://[::1]/a.png',
    'http://[::ffff:127.0.0.1]/a.png',
    'http://[::ffff:192.168.1.1]/a.png',
    'http://[fe80::1]/a.png',
    'http://[fc00::1]/a.png',
    // 缺斜杠、路径含空白、超长中文（按 UTF-8 字节计）与零宽字符一律拒绝
    'https:cdn.example.invalid/p.png',
    'http:cdn.example.invalid/p.png',
    'http:///cdn.example.invalid/p.png',
    'https://cdn.example.com/a b.png',
    'https://cdn.example.com/图 片.png',
    'https://cdn.example.com/a\u200bb.png',
    'https://cdn.example.com/' + '图'.repeat(1400) + '.png',
    'http://localhost./a.png',
    'http://2130706433/a.png',
    'http://127.1/a.png',
  ])('拒绝不合规地址 %s', (raw) => {
    expect(validateUploadedImageUrl(raw)).toBeNull();
  });

  it('按 UTF-8 字节长度限制 4096 字节，中文地址未超限时可用；不再提供放行私网的开关', () => {
    const prefix = 'https://cdn.example.com/';
    const exact = prefix + 'a'.repeat(4096 - prefix.length - 4) + '.png';
    expect(new TextEncoder().encode(exact).length).toBe(4096);
    expect(validateUploadedImageUrl(exact)).toBe(exact);
    expect(validateUploadedImageUrl(exact + 'a')).toBeNull();
    const zh = prefix + '图'.repeat(100) + '.png';
    expect(validateUploadedImageUrl(zh)).toBe(zh);
    // 生产校验只有单个参数，回环与内部主机名一律拒绝
    expect(validateUploadedImageUrl.length).toBe(1);
    expect(validateUploadedImageUrl('http://127.0.0.1:48731/red.png')).toBeNull();
    expect(validateUploadedImageUrl('https://asset.localhost/a.png')).toBeNull();
    expect(validateUploadedImageUrl('https://tauri.localhost/a.png')).toBeNull();
  });
});

describe('普通 Image 预加载校验', () => {
  it('加载成功且有尺寸返回 true，加载失败或零尺寸返回 false', async () => {
    class Loaded {
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      naturalWidth = 10;
      naturalHeight = 8;
      set src(_v: string) { queueMicrotask(() => this.onload?.()); }
    }
    vi.stubGlobal('Image', Loaded);
    await expect(preloadUploadedImage('https://cdn.example.com/a.png')).resolves.toBe(true);

    class Zero {
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      naturalWidth = 0;
      naturalHeight = 0;
      set src(_v: string) { queueMicrotask(() => this.onload?.()); }
    }
    vi.stubGlobal('Image', Zero);
    await expect(preloadUploadedImage('https://cdn.example.com/a.png')).resolves.toBe(false);

    class Broken {
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      set src(_v: string) { queueMicrotask(() => this.onerror?.()); }
    }
    vi.stubGlobal('Image', Broken);
    await expect(preloadUploadedImage('https://cdn.example.com/a.png')).resolves.toBe(false);
  });

  it('超时返回 false', async () => {
    vi.useFakeTimers();
    class Never {
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      set src(_v: string) { /* 永不返回 */ }
    }
    vi.stubGlobal('Image', Never);
    const pending = preloadUploadedImage('https://cdn.example.com/slow.png', 500);
    await vi.advanceTimersByTimeAsync(499);
    let done = false;
    void pending.then(() => { done = true; });
    await Promise.resolve();
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await expect(pending).resolves.toBe(false);
  });
});

describe('本次会话元数据表', () => {
  it('文档溢出标记满后，本窗口不能再复用首篇冲突文档或新文档的副本', () => {
    const registry = new ImageUploadRegistry();
    const first = record();
    registry.add(first);
    registry.removeByNode(first.nodeToken);
    const conflict = record({ sha1: 'b'.repeat(40) });
    expect(registry.add(conflict)).toBe('ambiguous');
    for (let i = 0; i < 405; i++) {
      const next = record({ docPath: `/docs/${i}.md`, nodeToken: `t${i}` });
      registry.add(next);
      registry.removeByNode(next.nodeToken);
    }
    for (const docPath of [first.docPath, '/docs/new.md']) {
      registry.add({ ...conflict, docPath });
      expect(registry.isAmbiguous(docPath, first.url)).toBe(true);
      expect(freezeLocalAssetSnapshot({ registry, docPath, tabId: first.tabId, loadGen: first.loadGen,
        markdown: `![图](${first.url})` }).candidates.size).toBe(0);
    }
  });

  it('每窗口最多保留 200 条，超出时淘汰最早的记录', () => {
    const registry = new ImageUploadRegistry();
    for (let i = 0; i < 205; i++) {
      expect(registry.add(record({ nodeToken: `t-${i}`, url: `https://cdn.example.com/${i}.png` }))).toBe('added');
    }
    expect(registry.size).toBe(200);
    const urls = registry.snapshot().map(item => item.url);
    expect(urls[0]).toBe('https://cdn.example.com/5.png');
    expect(urls[urls.length - 1]).toBe('https://cdn.example.com/204.png');
  });

  it('同文档同地址出现不同内容时立即标记歧义并禁用该地址复用', () => {
    const registry = new ImageUploadRegistry();
    expect(registry.add(record({ nodeToken: 'a', sha1: '1'.repeat(40) }))).toBe('added');
    expect(registry.add(record({ nodeToken: 'b', url: 'https://cdn.example.com/b.png', sha1: '2'.repeat(40) }))).toBe('added');
    expect(registry.add(record({ nodeToken: 'c', sha1: '3'.repeat(40) }))).toBe('ambiguous');
    expect(registry.isAmbiguous('/docs/a.md', 'https://cdn.example.com/a.png')).toBe(true);
    expect(registry.recordsFor({ tabId: 'tab-1', docPath: '/docs/a.md', loadGen: 3 }).map(item => item.url))
      .toEqual(['https://cdn.example.com/b.png']);
    // 同地址同内容再次登记仍被禁用，不允许后者覆盖前者
    expect(registry.add(record({ nodeToken: 'd', sha1: '1'.repeat(40) }))).toBe('ambiguous');
    expect(registry.size).toBe(1);
  });

  it('按标签、文档路径、加载代数隔离，并支持按标签/文档/节点作废', () => {
    const registry = new ImageUploadRegistry();
    registry.add(record({ nodeToken: 'n1', tabId: 'tab-1', loadGen: 3 }));
    registry.add(record({ nodeToken: 'n2', tabId: 'tab-2', url: 'https://cdn.example.com/2.png' }));
    registry.add(record({ nodeToken: 'n3', tabId: 'tab-1', loadGen: 4, url: 'https://cdn.example.com/3.png' }));
    expect(registry.recordsFor({ tabId: 'tab-1', docPath: '/docs/a.md', loadGen: 3 }).map(r => r.nodeToken)).toEqual(['n1']);
    expect(registry.recordsFor({ tabId: 'tab-2', docPath: '/docs/a.md', loadGen: 3 }).map(r => r.nodeToken)).toEqual(['n2']);
    expect(registry.recordsFor({ tabId: 'tab-1', docPath: '/docs/other.md', loadGen: 3 })).toEqual([]);
    registry.removeByNode('n1');
    expect(registry.size).toBe(2);
    registry.removeByTab('tab-1');
    expect(registry.snapshot().map(r => r.nodeToken)).toEqual(['n2']);
    registry.removeByDoc('/docs/a.md');
    expect(registry.size).toBe(0);
  });

  it('H9 删除主记录后仍保留同址指纹观察，后续同址异图立即标为歧义且不再产生候选', () => {
    const registry = new ImageUploadRegistry();
    const url = 'https://cdn.example.com/same.png';
    expect(registry.add(record({ url, nodeToken: 'n1', sha1: '1'.repeat(40) }))).toBe('added');
    registry.removeByNode('n1');
    expect(registry.size).toBe(0);
    // 主记录已删，但指纹观察条目仍在：同址不同内容必须识别为歧义
    expect(registry.add(record({ url, nodeToken: 'n2', sha1: '2'.repeat(40) }))).toBe('ambiguous');
    expect(registry.isAmbiguous('/docs/a.md', url)).toBe(true);
    expect(registry.size).toBe(0);
    expect(freezeLocalAssetSnapshot({ registry, tabId: 'tab-1', docPath: '/docs/a.md', loadGen: 3, markdown: `![图](${url})` }).urls).toEqual([]);
    // 同指纹再登记也不会恢复复用
    expect(registry.add(record({ url, nodeToken: 'n3', sha1: '1'.repeat(40) }))).toBe('ambiguous');
    expect(freezeLocalAssetSnapshot({ registry, tabId: 'tab-1', docPath: '/docs/a.md', loadGen: 3, markdown: `![图](${url})` }).urls).toEqual([]);
  });

  it('H9/M3 记录与冲突观察共用 200 条上限，淘汰后对应文档保守禁用并通知释放已完成锚点', () => {
    const registry = new ImageUploadRegistry();
    registry.setAnchorReleaser(() => {});
    for (let i = 0; i < 201; i++) {
      const url = `https://cdn.example.com/same-${i}.png`;
      expect(registry.add(record({ nodeToken: `a-${i}`, url, sha1: '1'.repeat(40) }))).toBe('added');
      expect(registry.add(record({ nodeToken: `b-${i}`, url, sha1: '2'.repeat(40) }))).toBe('ambiguous');
    }
    expect(registry.size).toBe(0);
    // 201 个各有两个指纹的地址仍只占 200 条统一容量，不会无限增长
    expect((registry as unknown as { entries: Map<string, unknown> }).entries.size).toBe(200);
    expect((registry as unknown as { overflowedDocs: Set<string> }).overflowedDocs.size).toBeLessThanOrEqual(200);
    expect(registry.isAmbiguous('/docs/a.md', 'https://cdn.example.com/same-200.png')).toBe(true);
    expect(freezeLocalAssetSnapshot({
      registry, tabId: 'tab-1', docPath: '/docs/a.md', loadGen: 3, markdown: '![图](https://cdn.example.com/same-200.png)',
    }).urls).toEqual([]);

    const registry2 = new ImageUploadRegistry();
    const released: string[] = [];
    registry2.setAnchorReleaser(tokens => released.push(...tokens));
    for (let i = 0; i < 200; i++) {
      registry2.add(record({
        nodeToken: `node-${i}`, url: `https://cdn.example.com/${i}.png`,
        docPath: `/docs/${i % 2 === 0 ? 'even' : 'odd'}.md`, sha1: String(i).padStart(40, 'a'),
      }));
    }
    expect(released).toEqual([]);
    registry2.add(record({ nodeToken: 'node-new', url: 'https://cdn.example.com/new.png', docPath: '/docs/new.md', sha1: 'f'.repeat(40) }));
    expect(released).toEqual(['node-0']);
    expect(registry2.snapshot().some(item => item.nodeToken === 'node-0')).toBe(false);
    expect(registry2.size).toBe(200);
    // 被淘汰过的文档保守禁用，其他未受影响的文档仍可复用
    expect(registry2.recordsFor({ tabId: 'tab-1', docPath: '/docs/even.md', loadGen: 3 })).toEqual([]);
    expect(registry2.recordsFor({ tabId: 'tab-1', docPath: '/docs/new.md', loadGen: 3 }).map(item => item.nodeToken)).toEqual(['node-new']);
  });
});

describe('导出快照冻结', () => {
  const url = 'https://cdn.example.com/a.png';

  it('正文只出现一次且记录唯一时命中；快照不跨调用缓存，当次解析器内缓存并在释放后重新校验', async () => {
    const registry = new ImageUploadRegistry();
    registry.add(record({ url }));
    const verified: VerifiedLocalAsset = { matched: true, mime: 'image/png', base64: PNG_BASE64 };
    const readVerified = vi.fn(async () => verified);
    const snap = freezeLocalAssetSnapshot({
      registry, tabId: 'tab-1', docPath: '/docs/a.md', loadGen: 3,
      markdown: `# 标题\n\n![图](${url})`, readVerified,
    });
    expect(snap.has(url)).toBe(true);
    expect(snap.urls).toEqual([url]);
    expect(snap.candidates.get(url)).toMatchObject({ relPath: 'a.assets/a.png', sha1: 'a'.repeat(40), size: 1234, docPath: '/docs/a.md' });
    // 快照本身只保存元数据，单次 resolve 不跨调用缓存
    await expect(snap.resolve(url)).resolves.toEqual(verified);
    await expect(snap.resolve(url)).resolves.toEqual(verified);
    expect(readVerified).toHaveBeenCalledTimes(2);
    expect(readVerified).toHaveBeenCalledWith({
      docPath: '/docs/a.md', relPath: 'a.assets/a.png', expectedSha1: 'a'.repeat(40), expectedSize: 1234,
      assetDirMode: 'per-doc', assetDirName: 'assets',
    });
    // 一次具体导出/渲染创建的临时解析器只在本次生成内复用校验结果，释放后立即清空缓存
    const resolver = snap.createResolver!();
    await expect(resolver.resolve(url)).resolves.toEqual(verified);
    await expect(resolver.resolve(url)).resolves.toEqual(verified);
    expect(readVerified).toHaveBeenCalledTimes(3);
    resolver.dispose();
    await expect(resolver.resolve(url)).resolves.toEqual(verified);
    expect(readVerified).toHaveBeenCalledTimes(4);
  });

  it('正文里同一地址出现多次时无法唯一对应原节点，整条跳过', () => {
    const registry = new ImageUploadRegistry();
    registry.add(record({ url }));
    const snap = freezeLocalAssetSnapshot({
      registry, tabId: 'tab-1', docPath: '/docs/a.md', loadGen: 3,
      markdown: `![一](${url})\n\n![二](${url})`,
    });
    expect(snap).toBe(EMPTY_LOCAL_ASSET_SNAPSHOT);
    expect(snap.has(url)).toBe(false);
  });

  it('同一地址存在多条记录、加载代数不符或地址已歧义时全部跳过', () => {
    const registry = new ImageUploadRegistry();
    registry.add(record({ url, nodeToken: 'n1' }));
    registry.add(record({ url, nodeToken: 'n2' }));
    expect(freezeLocalAssetSnapshot({ registry, tabId: 'tab-1', docPath: '/docs/a.md', loadGen: 3, markdown: `![图](${url})` }).urls).toEqual([]);

    const registry2 = new ImageUploadRegistry();
    registry2.add(record({ url }));
    expect(freezeLocalAssetSnapshot({ registry: registry2, tabId: 'tab-1', docPath: '/docs/a.md', loadGen: 4, markdown: `![图](${url})` }).urls).toEqual([]);
    expect(freezeLocalAssetSnapshot({ registry: registry2, tabId: 'tab-2', docPath: '/docs/a.md', loadGen: 3, markdown: `![图](${url})` }).urls).toEqual([]);
    expect(freezeLocalAssetSnapshot({ registry: registry2, tabId: 'tab-1', docPath: null, loadGen: 3, markdown: `![图](${url})` }).urls).toEqual([]);

    registry2.add(record({ url, nodeToken: 'conflict', sha1: 'b'.repeat(40) }));
    expect(freezeLocalAssetSnapshot({ registry: registry2, tabId: 'tab-1', docPath: '/docs/a.md', loadGen: 3, markdown: `![图](${url})` }).urls).toEqual([]);
  });

  it('校验失败、返回不匹配或抛错时 resolve 返回 null，冻结后改稿或清空记录不影响快照', async () => {
    const registry = new ImageUploadRegistry();
    registry.add(record({ url }));
    const snap = freezeLocalAssetSnapshot({
      registry, tabId: 'tab-1', docPath: '/docs/a.md', loadGen: 3, markdown: `![图](${url})`,
      readVerified: async () => ({ matched: false, reason: 'sha1_mismatch' }),
    });
    await expect(snap.resolve(url)).resolves.toBeNull();
    await expect(snap.resolve('https://cdn.example.com/other.png')).resolves.toBeNull();

    const snapThrow = freezeLocalAssetSnapshot({
      registry, tabId: 'tab-1', docPath: '/docs/a.md', loadGen: 3, markdown: `![图](${url})`,
      readVerified: async () => { throw new Error('磁盘读取失败'); },
    });
    await expect(snapThrow.resolve(url)).resolves.toBeNull();

    // 冻结后清空元数据表、正文改成别的地址，快照仍按冻结时的候选记录解析
    const readVerified = vi.fn(async () => ({ matched: true, mime: 'image/png', base64: PNG_BASE64 }));
    const frozen = freezeLocalAssetSnapshot({
      registry, tabId: 'tab-1', docPath: '/docs/a.md', loadGen: 3, markdown: `![图](${url})`, readVerified,
    });
    registry.clear();
    await expect(frozen.resolve(url)).resolves.toMatchObject({ matched: true, base64: PNG_BASE64 });
    expect(readVerified).toHaveBeenCalledTimes(1);
    expect(frozen.has(url)).toBe(true);
  });
});

// ---------- 上传队列控制器 ----------

function setupController(overrides: Partial<ImageUploadControllerOptions> = {}) {
  const settings = { enabled: true, port: 36677 };
  const anchors = new Map<string, 'pending' | 'done'>();
  const applied: Array<{ token: string; expectedSrc: string; url: string }> = [];
  const dropped: string[] = [];
  const discarded: string[] = [];
  const toasts: string[] = [];
  const registry = new ImageUploadRegistry();
  const uploads: Array<{ ticket: string; port: number; deferred: ReturnType<typeof deferred<ImageUploadResult>> }> = [];
  const host = {
    getSettings: vi.fn(() => ({ ...settings })),
    getActiveTabId: vi.fn(() => 'tab-1'),
    getDocPath: vi.fn((): string | null => '/docs/a.md'),
    getLoadGen: vi.fn(() => 1),
    canApplyToTab: vi.fn(() => true),
    isComposing: vi.fn(() => false),
    applySrc: vi.fn((token: string, expectedSrc: string, url: string) => {
      if (!anchors.has(token)) return 'stale' as const;
      anchors.set(token, 'done');
      applied.push({ token, expectedSrc, url });
      return 'ok' as const;
    }),
    getAnchor: vi.fn((token: string) => anchors.get(token) ?? null),
    dropAnchor: vi.fn((tokens: string[]) => { for (const token of tokens) { anchors.delete(token); dropped.push(token); } }),
    showToast: vi.fn((msg: string) => { toasts.push(msg); }),
    discardTickets: vi.fn((tickets: string[]) => { discarded.push(...tickets); }),
    uploadTicket: vi.fn((ticket: string, port: number) => {
      const d = deferred<ImageUploadResult>();
      uploads.push({ ticket, port, deferred: d });
      return d.promise;
    }),
    validateUrl: (raw: string) => validateUploadedImageUrl(raw),
    preloadImage: vi.fn(async () => true),
    registry,
    ...overrides,
  };
  const ctrl = createImageUploadController(host);
  controllers.push(ctrl);
  const addAnchor = (token: string) => { anchors.set(token, 'pending'); };
  const item = (token: string, extra: Record<string, unknown> = {}) => ({
    token, tabId: 'tab-1', docPath: '/docs/a.md', loadGen: 1, src: `a.assets/${token}.png`,
    relPath: `a.assets/${token}.png`, sha1: 'a'.repeat(40), size: 100, mime: 'image/png', ticket: `ticket-${token}`, ...extra,
  });
  return { ctrl, host, settings, anchors, applied, dropped, discarded, toasts, registry, uploads, addAnchor, item };
}

describe('后台串行上传队列', () => {
  it('按序逐张串行上传，全部成功后登记元数据并汇总提示', async () => {
    const { ctrl, host, anchors, applied, registry, uploads, toasts, addAnchor, item } = setupController();
    addAnchor('a');
    addAnchor('b');
    ctrl.enqueue([item('a'), item('b')]);
    expect(ctrl.getPendingSummary()).toEqual({ total: 2, byTab: { 'tab-1': 2 } });
    expect(uploads.map(u => u.ticket)).toEqual(['ticket-a']);
    expect(uploads[0].port).toBe(36677);

    uploads[0].deferred.resolve({ ok: true, url: 'https://cdn.example.com/a.png' });
    await settle();
    expect(uploads.map(u => u.ticket)).toEqual(['ticket-a', 'ticket-b']);
    expect(applied).toEqual([{ token: 'a', expectedSrc: 'a.assets/a.png', url: 'https://cdn.example.com/a.png' }]);
    expect(anchors.get('a')).toBe('done');
    expect(registry.recordsFor({ tabId: 'tab-1', docPath: '/docs/a.md', loadGen: 1 })).toHaveLength(1);
    expect(registry.snapshot()[0]).toMatchObject({
      windowScoped: true, tabId: 'tab-1', docPath: '/docs/a.md', loadGen: 1, nodeToken: 'a',
      url: 'https://cdn.example.com/a.png', relPath: 'a.assets/a.png', sha1: 'a'.repeat(40), size: 100,
    });
    expect(toasts).toEqual([]);

    uploads[1].deferred.resolve({ ok: true, url: 'https://cdn.example.com/b.png' });
    await settle();
    expect(applied).toHaveLength(2);
    expect(toasts).toEqual(['已上传 2 张图片']);
    expect(ctrl.getPendingCount()).toBe(0);
    expect(host.preloadImage).toHaveBeenCalledWith('https://cdn.example.com/b.png');
  });

  it('失败、非法地址、预加载失败都保留本地并准确汇总，uncertain 附带相册提示', async () => {
    const { ctrl, applied, registry, uploads, toasts, addAnchor, item } = setupController();
    for (const token of ['a', 'b', 'c', 'd']) addAnchor(token);
    ctrl.enqueue([item('a'), item('b'), item('c'), item('d')]);
    uploads[0].deferred.resolve({ ok: true, url: 'https://cdn.example.com/a.png' });
    await settle();
    uploads[1].deferred.resolve({ ok: true, url: 'javascript:alert(1)' });
    await settle();
    uploads[2].deferred.resolve({ ok: false, code: 'http_error', message: '500' });
    await settle();
    uploads[3].deferred.resolve({ ok: false, code: 'timeout', uncertain: true });
    await settle();
    expect(applied.map(a => a.token)).toEqual(['a']);
    expect(registry.size).toBe(1);
    expect(toasts).toEqual(['已上传 1 张，3 张保留在本地；图床可能已收到未确认的图片，请先查看相册']);
  });

  it('预加载校验失败时不替换地址', async () => {
    const preloadImage = vi.fn(async () => false);
    const { ctrl, applied, uploads, toasts, addAnchor, item } = setupController({ preloadImage });
    addAnchor('a');
    ctrl.enqueue([item('a')]);
    uploads[0].deferred.resolve({ ok: true, url: 'https://cdn.example.com/a.png' });
    await settle();
    expect(preloadImage).toHaveBeenCalledWith('https://cdn.example.com/a.png');
    expect(applied).toEqual([]);
    expect(toasts).toEqual(['有 1 张图片未能上传，已保留本地图片']);
  });

  it('输入法组词期间延后复核，组词结束后再回填', async () => {
    vi.useFakeTimers();
    let composing = true;
    const { ctrl, applied, uploads, anchors, addAnchor, item } = setupController({ isComposing: () => composing });
    addAnchor('a');
    ctrl.enqueue([item('a')]);
    uploads[0].deferred.resolve({ ok: true, url: 'https://cdn.example.com/a.png' });
    await vi.advanceTimersByTimeAsync(100);
    expect(applied).toEqual([]);
    expect(anchors.get('a')).toBe('pending');
    composing = false;
    await vi.advanceTimersByTimeAsync(50);
    expect(applied).toHaveLength(1);
    expect(anchors.get('a')).toBe('done');
  });

  it('发出前复核不通过时保留本地、不提交请求并提示', async () => {
    const { ctrl, host, applied, discarded, uploads, toasts, addAnchor, item } = setupController();
    vi.mocked(host.canApplyToTab).mockReturnValue(false);
    addAnchor('a');
    ctrl.enqueue([item('a')]);
    await settle();
    expect(uploads).toEqual([]);
    expect(discarded).toEqual(['ticket-a']);
    expect(applied).toEqual([]);
    expect(toasts).toEqual(['有 1 张图片未能上传，已保留本地图片']);
  });

  it('已提交后回填前复核不通过时保留本地并提示，不调用 applySrc', async () => {
    const { ctrl, host, applied, uploads, toasts, addAnchor, item } = setupController();
    addAnchor('a');
    ctrl.enqueue([item('a')]);
    expect(uploads).toHaveLength(1);
    vi.mocked(host.canApplyToTab).mockReturnValue(false);
    uploads[0].deferred.resolve({ ok: true, url: 'https://cdn.example.com/a.png' });
    await settle();
    expect(applied).toEqual([]);
    expect(toasts).toEqual(['有 1 张图片未能上传，已保留本地图片']);
  });

  it('关闭开关立刻作废在途与排队任务并通知后端丢弃未使用的凭据', async () => {
    const { ctrl, host, settings, anchors, applied, dropped, discarded, uploads, toasts, addAnchor, item } = setupController();
    addAnchor('a');
    addAnchor('b');
    ctrl.enqueue([item('a'), item('b')]);
    expect(uploads).toHaveLength(1);
    settings.enabled = false;
    ctrl.onSettingsChanged();
    expect(anchors.size).toBe(0);
    expect(dropped).toEqual(expect.arrayContaining(['a', 'b']));
    expect(discarded).toEqual(['ticket-b']);
    uploads[0].deferred.resolve({ ok: true, url: 'https://cdn.example.com/a.png' });
    await settle();
    expect(applied).toEqual([]);
    expect(ctrl.getPendingCount()).toBe(0);
    expect(toasts).toEqual([]);
    // 已关闭后新任务直接拒绝并丢弃凭据
    addAnchor('c');
    ctrl.enqueue([item('c')]);
    expect(uploads).toHaveLength(1);
    expect(discarded).toContain('ticket-c');
  });

  it('修改端口作废旧端口下未完成的任务并丢弃排队凭据', async () => {
    const { ctrl, host, settings, anchors, applied, discarded, uploads, addAnchor, item } = setupController();
    addAnchor('a');
    addAnchor('b');
    ctrl.enqueue([item('a'), item('b')]);
    settings.port = 36678;
    ctrl.onSettingsChanged();
    expect(discarded).toEqual(['ticket-b']);
    expect(anchors.has('a')).toBe(false);
    expect(anchors.has('b')).toBe(false);
    uploads[0].deferred.resolve({ ok: true, url: 'https://cdn.example.com/a.png' });
    await settle();
    expect(applied).toEqual([]);
    // 新端口下的新任务正常上传
    vi.mocked(host.getSettings).mockReturnValue({ enabled: true, port: 36678 });
    addAnchor('c');
    ctrl.enqueue([item('c')]);
    expect(uploads[uploads.length - 1]).toMatchObject({ ticket: 'ticket-c', port: 36678 });
  });

  it('节点被删除或改地址时取消任务，已回填记录随节点失效一并作废', async () => {
    const { ctrl, anchors, applied, dropped, discarded, registry, uploads, addAnchor, item } = setupController();
    addAnchor('a');
    addAnchor('b');
    ctrl.enqueue([item('a'), item('b')]);
    // 删掉排队中的 b
    ctrl.onAnchorLost([{ token: 'b', phase: 'pending' }]);
    expect(dropped).toContain('b');
    expect(discarded).toEqual(['ticket-b']);
    // 删除在途的 a
    ctrl.onAnchorLost([{ token: 'a', phase: 'pending' }]);
    uploads[0].deferred.resolve({ ok: true, url: 'https://cdn.example.com/a.png' });
    await settle();
    expect(applied).toEqual([]);
    expect(anchors.size).toBe(0);

    // 已回填的节点再被删除/改地址：只作废元数据记录
    addAnchor('c');
    ctrl.enqueue([item('c')]);
    uploads[1].deferred.resolve({ ok: true, url: 'https://cdn.example.com/c.png' });
    await settle();
    expect(registry.size).toBe(1);
    ctrl.onAnchorLost([{ token: 'c', phase: 'done' }]);
    expect(registry.size).toBe(0);
  });

  it('切换标签、路径、加载代数变化时不会把迟到结果写进新文档', async () => {
    for (const mutate of [
      (host: ReturnType<typeof setupController>['host']) => vi.mocked(host.getActiveTabId).mockReturnValue('tab-2'),
      (host: ReturnType<typeof setupController>['host']) => vi.mocked(host.getDocPath).mockReturnValue('/docs/b.md'),
      (host: ReturnType<typeof setupController>['host']) => vi.mocked(host.getLoadGen).mockReturnValue(2),
    ]) {
      const { ctrl, host, anchors, applied, uploads, toasts, addAnchor, item } = setupController();
      addAnchor('a');
      ctrl.enqueue([item('a')]);
      mutate(host);
      uploads[0].deferred.resolve({ ok: true, url: 'https://cdn.example.com/a.png' });
      await settle();
      expect(applied).toEqual([]);
      expect(anchors.size).toBe(0);
      expect(toasts).toEqual([]);
    }
  });

  it('applySrc 返回 stale 时不登记元数据也不提示；invalidateTab 作废该标签全部任务与记录', async () => {
    const { ctrl, host, applied, registry, uploads, toasts, addAnchor, item } = setupController();
    addAnchor('a');
    ctrl.enqueue([item('a')]);
    vi.mocked(host.applySrc).mockReturnValueOnce('stale');
    uploads[0].deferred.resolve({ ok: true, url: 'https://cdn.example.com/a.png' });
    await settle();
    expect(applied).toEqual([]);
    expect(registry.size).toBe(0);
    expect(toasts).toEqual([]);

    addAnchor('b');
    ctrl.enqueue([item('b')]);
    uploads[1].deferred.resolve({ ok: true, url: 'https://cdn.example.com/b.png' });
    await settle();
    expect(registry.size).toBe(1);
    ctrl.invalidateTab('tab-1');
    expect(registry.size).toBe(0);
  });

  it('在途请求返回不确定结果时，即使任务已取消也提醒查看相册', async () => {
    const { ctrl, settings, uploads, toasts, addAnchor, item } = setupController();
    addAnchor('a');
    ctrl.enqueue([item('a')]);
    settings.enabled = false;
    ctrl.onSettingsChanged();
    uploads[0].deferred.resolve({ ok: false, code: 'timeout', uncertain: true });
    await settle();
    expect(toasts).toEqual(['图床可能已收到未确认的图片，请先查看相册']);
  });

  it('H4 改端口开始时递增配置编号并暂停新请求：在途/排队作废，保存期间入队一律丢弃', async () => {
    const { ctrl, settings, anchors, applied, discarded, uploads, addAnchor, item } = setupController();
    addAnchor('a');
    addAnchor('b');
    ctrl.enqueue([item('a'), item('b')]);
    expect(uploads).toHaveLength(1);
    const epochBefore = ctrl.getConfigEpoch();
    // 用户开始改端口（后端设置尚未保存成功）
    ctrl.beginConfigChange('port');
    expect(ctrl.getConfigEpoch()).toBe(epochBefore + 1);
    expect(ctrl.isConfigPending()).toBe(true);
    expect(discarded).toEqual(['ticket-b']);
    expect(anchors.size).toBe(0);
    expect(ctrl.getPendingCount()).toBe(0);
    // 端口保存中：新任务暂停入队并丢弃凭据
    addAnchor('c');
    ctrl.enqueue([item('c')]);
    expect(uploads).toHaveLength(1);
    expect(discarded).toContain('ticket-c');
    // 旧的在途请求迟到返回不改稿
    uploads[0].deferred.resolve({ ok: true, url: 'https://cdn.example.com/a.png' });
    await settle();
    expect(applied).toEqual([]);
    // 端口保存成功：结束保存中，新编号与新端口正常上传
    settings.port = 36678;
    ctrl.onSettingsChanged();
    ctrl.endConfigChange();
    addAnchor('d');
    ctrl.enqueue([item('d', { configEpoch: ctrl.getConfigEpoch(), port: 36678 })]);
    expect(uploads[uploads.length - 1]).toMatchObject({ ticket: 'ticket-d', port: 36678 });
    // 旧编号的任务仍被拒绝
    addAnchor('e');
    ctrl.enqueue([item('e', { configEpoch: epochBefore, port: 36678 })]);
    expect(discarded).toContain('ticket-e');
  });

  it('H4 外部冲突出现后，排队中的后续图片不再发出请求并全部保留本地', async () => {
    const { ctrl, host, anchors, applied, discarded, uploads, toasts, addAnchor, item } = setupController();
    addAnchor('a');
    addAnchor('b');
    ctrl.enqueue([item('a'), item('b')]);
    expect(uploads).toHaveLength(1);
    vi.mocked(host.canApplyToTab).mockReturnValue(false);
    uploads[0].deferred.resolve({ ok: true, url: 'https://cdn.example.com/a.png' });
    await settle();
    expect(uploads).toHaveLength(1);
    expect(discarded).toEqual(['ticket-b']);
    expect(applied).toEqual([]);
    expect(anchors.size).toBe(0);
    expect(toasts).toEqual(['有 2 张图片未能上传，已保留本地图片']);
  });

  it('M1 左侧富文本同步右栏期间短暂延后回填，条件恢复后自动复核并成功回填', async () => {
    vi.useFakeTimers();
    let deferredNow = true;
    const { ctrl, applied, uploads, anchors, addAnchor, item } = setupController({ isApplyDeferred: () => deferredNow });
    addAnchor('a');
    ctrl.enqueue([item('a')]);
    uploads[0].deferred.resolve({ ok: true, url: 'https://cdn.example.com/a.png' });
    await vi.advanceTimersByTimeAsync(100);
    expect(applied).toEqual([]);
    expect(anchors.get('a')).toBe('pending');
    expect(ctrl.getPendingCount()).toBe(1);
    deferredNow = false;
    await vi.advanceTimersByTimeAsync(60);
    expect(applied).toHaveLength(1);
    expect(anchors.get('a')).toBe('done');
    expect(ctrl.getPendingCount()).toBe(0);
  });

  it('M2 未注入校验器时使用生产严格校验：回环地址与缺斜杠地址保留本地', async () => {
    const { ctrl, applied, uploads, toasts, addAnchor, item } = setupController({ validateUrl: undefined });
    addAnchor('a');
    ctrl.enqueue([item('a')]);
    uploads[0].deferred.resolve({ ok: true, url: 'http://127.0.0.1:48731/a.png' });
    await settle();
    addAnchor('b');
    ctrl.enqueue([item('b')]);
    uploads[1].deferred.resolve({ ok: true, url: 'https:cdn.example.com/b.png' });
    await settle();
    expect(applied).toEqual([]);
    expect(toasts).toEqual(['有 1 张图片未能上传，已保留本地图片', '有 1 张图片未能上传，已保留本地图片']);
  });

  it('M6 图床要求身份验证（auth_required）时给出简短中文提示，不暴露内部错误码', async () => {
    const { ctrl, applied, uploads, toasts, addAnchor, item } = setupController();
    addAnchor('a');
    ctrl.enqueue([item('a')]);
    uploads[0].deferred.resolve({ ok: false, code: 'auth_required', message: '本机图床服务要求身份验证，请先在客户端完成密钥配置' });
    await settle();
    expect(applied).toEqual([]);
    expect(toasts).toEqual(['有 1 张图片未能上传，已保留本地图片；图床服务要求身份验证，请先在 PicGo 或 PicList 中完成密钥配置']);
    expect(toasts[0]).not.toContain('auth_required');
  });
});

// ---------- 编辑器 + 上传队列联动 ----------

function setupEditor(opts: {
  docPath?: string | null;
  enabled?: boolean;
  port?: number;
  canInsertImage?: () => boolean;
  canUploadImage?: () => boolean;
  preload?: (url: string) => Promise<boolean>;
} = {}) {
  let docPath: string | null = opts.docPath === undefined ? '/docs/a.md' : opts.docPath;
  let tabId = 'tab-1';
  let enabled = opts.enabled !== false;
  let port = opts.port ?? 36677;
  let composing = false;
  let canApply = true;
  const registry = new ImageUploadRegistry();
  const toasts: string[] = [];
  const discarded: string[] = [];
  const uploads: Array<{ ticket: string; port: number; deferred: ReturnType<typeof deferred<ImageUploadResult>> }> = [];
  const div = () => document.createElement('div');
  let ctrl!: ImageUploadController;
  let host!: ReturnType<typeof createBlueEditor>;
  host = createBlueEditor({
    element: div(), scrollContainer: div(), slashMenuEl: div(), tableBarEl: div(), bubbleBarEl: div(),
    getDocPath: () => docPath,
    getTabId: () => tabId,
    getAssetOptions: () => ({ assetDirMode: 'per-doc', assetDirName: 'assets' }),
    getImageUploadConfig: () => ({ enabled, port, epoch: ctrl?.getConfigEpoch() ?? 0, pending: ctrl?.isConfigPending() ?? false }),
    canInsertImage: opts.canInsertImage,
    canUploadImage: () => (opts.canUploadImage ? opts.canUploadImage() : true),
    onImagesReadyForUpload: (items) => { ctrl.enqueue(items); },
    onUploadAnchorsLost: (lost) => { ctrl.onAnchorLost(lost); },
    isTypewriter: () => false, isFocusMode: () => false,
    onToast: (msg) => { toasts.push(msg); },
    onChange: vi.fn(), onSelectionChange: vi.fn(), onOpenCard: vi.fn(), onOpenLink: vi.fn(),
  });
  hosts.push(host);
  ctrl = createImageUploadController({
    registry,
    getSettings: () => ({ enabled, port }),
    getActiveTabId: () => tabId,
    getDocPath: () => docPath,
    getLoadGen: () => host.getDocumentGeneration(),
    canApplyToTab: () => canApply && !composing,
    isComposing: () => composing,
    applySrc: (token, expectedSrc, url) => host.applyImageUploadSrc(token, expectedSrc, url),
    getAnchor: (token) => host.getImageUploadAnchor(token),
    dropAnchor: (tokens) => host.dropImageUploadAnchors(tokens),
    showToast: (msg) => { toasts.push(msg); },
    discardTickets: (tickets) => { discarded.push(...tickets); },
    uploadTicket: (ticket, p) => {
      const d = deferred<ImageUploadResult>();
      uploads.push({ ticket, port: p, deferred: d });
      return d.promise;
    },
    validateUrl: (raw) => validateUploadedImageUrl(raw),
    preloadImage: opts.preload ?? (async () => true),
  });
  controllers.push(ctrl);
  const view = host.editor.view;
  const pasteFiles = (files: File[]) => {
    const event = { clipboardData: { files }, preventDefault: vi.fn() } as unknown as ClipboardEvent;
    return view.props.handlePaste!.call(view, view, event, undefined!);
  };
  const dropFiles = (files: File[], extra: Record<string, unknown> = {}) => {
    const event = {
      dataTransfer: { files, ...extra }, clientX: 0, clientY: 0, preventDefault: vi.fn(),
    } as unknown as DragEvent;
    return view.props.handleDrop!.call(view, view, event, undefined!, undefined as never, false);
  };
  const pasteRich = (files: File[], html: string, uri = '') => {
    const event = {
      clipboardData: { files, getData: (type: string) => type === 'text/html' ? html : type === 'text/uri-list' ? uri : '' },
      preventDefault: vi.fn(),
    } as unknown as ClipboardEvent;
    return view.props.handlePaste!.call(view, view, event, undefined!);
  };
  const imageNodes = () => {
    const out: Array<{ pos: number; src: string; width: string | null; alt: string }> = [];
    host.editor.state.doc.descendants((node, pos) => {
      if (node.type.name === 'image') out.push({ pos, src: String(node.attrs.src || ''), width: node.attrs.width ?? null, alt: String(node.attrs.alt || '') });
    });
    return out;
  };
  return {
    host, ctrl, registry, toasts, discarded, uploads, view, pasteFiles, dropFiles, pasteRich, imageNodes,
    setDocPath: (p: string | null) => { docPath = p; },
    setTabId: (id: string) => { tabId = id; },
    setEnabled: (on: boolean) => { enabled = on; },
    setPort: (p: number) => { port = p; },
    setComposing: (on: boolean) => { composing = on; },
    setCanApply: (on: boolean) => { canApply = on; },
  };
}

function savedAsset(name: string, ticket: string | null = `ticket-${name}`, sha1 = 'a'.repeat(40)): SavedAssetForUpload {
  return { relPath: `a.assets/${name}`, mime: 'image/png', size: 100, sha1, uploadTicket: ticket, skipReason: null };
}

describe('插图入口与上传资格', () => {
  it('关闭自动上传、未命名文档、源码侧、HTML 粘贴、内部拖拽、打开旧稿和历史恢复都不发上传请求', async () => {
    const saveAsset = vi.spyOn(bridge, 'saveAsset').mockResolvedValue('a.assets/a.png');
    const saveForUpload = vi.spyOn(bridge, 'saveAssetForUpload');
    const uploadTicket = vi.spyOn(bridge, 'uploadImageTicket');

    // 关闭开关：仍走旧保存命令
    const off = setupEditor({ enabled: false });
    off.pasteFiles([makeFile('a.png', 'image/png')]);
    expect(await off.host.waitForImages()).toBe(true);
    expect(saveAsset).toHaveBeenCalledTimes(1);
    expect(saveForUpload).not.toHaveBeenCalled();
    expect(off.uploads).toHaveLength(0);
    expect(off.imageNodes()[0].src).toBe('a.assets/a.png');

    // 未命名文档：内嵌 data URL，不上传
    const untitled = setupEditor({ docPath: null, enabled: true });
    untitled.pasteFiles([makeFile('a.png', 'image/png')]);
    expect(await untitled.host.waitForImages()).toBe(true);
    expect(untitled.imageNodes()[0].src.startsWith('data:image/png;base64,')).toBe(true);
    expect(untitled.uploads).toHaveLength(0);
    expect(saveForUpload).not.toHaveBeenCalled();

    // 源码侧 / 不可插入
    const blocked = setupEditor({ enabled: true, canInsertImage: () => false });
    blocked.pasteFiles([makeFile('a.png', 'image/png')]);
    expect(await blocked.host.waitForImages()).toBe(true);
    expect(blocked.imageNodes()).toHaveLength(0);
    expect(saveForUpload).not.toHaveBeenCalled();

    // HTML 粘贴：没有图片文件，不触发插图上传
    const htmlPaste = setupEditor({ enabled: true });
    const htmlEvent = {
      clipboardData: { files: [], getData: (type: string) => (type === 'text/html' ? '<img src="https://example.com/x.png">' : '') },
      preventDefault: vi.fn(),
    } as unknown as ClipboardEvent;
    expect(htmlPaste.view.props.handlePaste!.call(htmlPaste.view, htmlPaste.view, htmlEvent, undefined!)).toBe(false);

    // 编辑器内部拖拽已有图片：dataTransfer.files 为空
    const internalDrop = setupEditor({ enabled: true });
    const dropEvent = { dataTransfer: { files: [] }, clientX: 0, clientY: 0, preventDefault: vi.fn() } as unknown as DragEvent;
    expect(internalDrop.view.props.handleDrop!.call(internalDrop.view, internalDrop.view, dropEvent, undefined!)).toBe(false);

    // 打开旧稿 / 历史恢复：只渲染已有图片，不上传
    const loaded = setupEditor({ enabled: true });
    loaded.host.setMarkdown('![旧图](a.assets/old.png)');
    loaded.host.replaceMarkdownUndoable('![旧图](a.assets/old2.png)');
    await settle();
    expect(loaded.uploads).toHaveLength(0);
    expect(saveForUpload).not.toHaveBeenCalled();
    expect(uploadTicket).not.toHaveBeenCalled();
  });

  it('H5 同时带 HTML 标签的粘贴不自动上传，纯图片文件粘贴与纯外部图片文件拖入照常上传', async () => {
    const saveForUpload = vi.spyOn(bridge, 'saveAssetForUpload').mockImplementation(async (_d, name) => savedAsset(name, `ticket-${name}`));

    // 混合粘贴：text/html 含 <img> 且带两张 PNG File → 不触发本机图床上传
    const mixed = setupEditor({ enabled: true });
    expect(mixed.pasteRich([makeFile('1.png', 'image/png'), makeFile('2.png', 'image/png')], '<img src="https://example.com/x.png">配图文字')).toBe(false);
    await settle();
    expect(saveForUpload).not.toHaveBeenCalled();
    expect(mixed.uploads).toHaveLength(0);
    expect(mixed.imageNodes()).toHaveLength(0);

    // 带普通 HTML 标签的富文本混合粘贴同样不上传
    expect(mixed.pasteRich([makeFile('3.png', 'image/png')], '<p><b>网页图文</b></p>')).toBe(false);
    expect(mixed.pasteRich([makeFile('4.png', 'image/png')], '&lt;图文&gt;')).toBe(false);
    expect(mixed.pasteRich([makeFile('5.png', 'image/png')], '', 'https://example.com/5.png')).toBe(false);
    await settle();
    expect(saveForUpload).not.toHaveBeenCalled();
    expect(mixed.uploads).toHaveLength(0);

    // 纯截图/文件粘贴：text/html 为空 → 照常本地保存并进入上传队列
    const pure = setupEditor({ enabled: true });
    expect(pure.pasteRich([makeFile('shot.png', 'image/png')], '')).toBe(true);
    expect(await pure.host.waitForImages()).toBe(true);
    expect(pure.imageNodes().map(n => n.src)).toEqual(['a.assets/shot.png']);
    expect(pure.uploads.map(u => u.ticket)).toEqual(['ticket-shot.png']);

    // DOM 拖入：纯外部新图片 File（无 uri-list、无 HTML 图片）照常上传
    const dropped = setupEditor({ enabled: true });
    vi.spyOn(dropped.view, 'posAtCoords').mockReturnValue({ pos: 1, inside: -1, affinity: 0 });
    expect(dropped.dropFiles([makeFile('drop.png', 'image/png')])).toBe(true);
    expect(await dropped.host.waitForImages()).toBe(true);
    expect(dropped.imageNodes().map(n => n.src)).toEqual(['a.assets/drop.png']);
    expect(dropped.uploads.map(u => u.ticket)).toEqual(['ticket-drop.png']);
  });

  it('H5 编辑器内部拖动、text/uri-list 与带 HTML 图片的拖放都不自动上传', async () => {
    const saveForUpload = vi.spyOn(bridge, 'saveAssetForUpload');
    const host = setupEditor({ enabled: true });
    vi.spyOn(host.view, 'posAtCoords').mockReturnValue({ pos: 1, inside: -1, affinity: 0 });
    // 编辑器内部拖动已有内容
    (host.view as unknown as { dragging: unknown }).dragging = { move: true };
    expect(host.dropFiles([makeFile('a.png', 'image/png')])).toBe(false);
    (host.view as unknown as { dragging: unknown }).dragging = null;
    // 链接 / URI 列表拖放
    expect(host.dropFiles([makeFile('b.png', 'image/png')], {
      getData: (type: string) => (type === 'text/uri-list' ? 'https://example.com/b.png' : ''),
    })).toBe(false);
    expect(host.dropFiles([makeFile('d.png', 'image/png')], {
      getData: (type: string) => type === 'text/html' ? '<p>来自网页</p>' : '',
    })).toBe(false);
    // 带 HTML 图片标签的拖放
    expect(host.dropFiles([makeFile('c.png', 'image/png')], {
      getData: (type: string) => (type === 'text/html' ? '<img src="https://example.com/c.png">' : ''),
    })).toBe(false);
    await settle();
    expect(saveForUpload).not.toHaveBeenCalled();
    expect(host.uploads).toHaveLength(0);
  });

  it('批量多图单张本地写入失败不影响其余成功项按原顺序插入，并明确告知未插入项', async () => {
    vi.spyOn(bridge, 'saveAssetForUpload')
      .mockResolvedValueOnce(savedAsset('1.png', 't1'))
      .mockRejectedValueOnce(new Error('磁盘已满'))
      .mockResolvedValueOnce(savedAsset('3.png', 't3'));
    const { pasteFiles, host, imageNodes, toasts, uploads } = setupEditor({ enabled: true });
    pasteFiles([makeFile('一.png', 'image/png'), makeFile('二.png', 'image/png'), makeFile('三.png', 'image/png')]);
    expect(await host.waitForImages()).toBe(true);
    expect(imageNodes().map(n => n.src)).toEqual(['a.assets/1.png', 'a.assets/3.png']);
    expect(host.getMarkdown()).toContain('![一.png](a.assets/1.png)');
    expect(host.getMarkdown()).toContain('![三.png](a.assets/3.png)');
    expect(host.getMarkdown()).not.toContain('二.png');
    expect(uploads.map(u => u.ticket)).toEqual(['t1']);
    expect(toasts.some(msg => msg.includes('1 张未能保存到本地') && msg.includes('二.png'))).toBe(true);
    expect(toasts.some(msg => msg.includes('已回退'))).toBe(false);
  });

  it('全部图片本地写入失败时不插入并提示失败原因', async () => {
    vi.spyOn(bridge, 'saveAssetForUpload').mockRejectedValueOnce(new Error('只读目录'));
    const { pasteFiles, host, imageNodes, toasts, uploads } = setupEditor({ enabled: true });
    pasteFiles([makeFile('甲.png', 'image/png')]);
    expect(await host.waitForImages()).toBe(false);
    expect(imageNodes()).toHaveLength(0);
    expect(uploads).toHaveLength(0);
    expect(toasts.some(msg => msg.includes('甲.png') && msg.includes('只读目录'))).toBe(true);
  });

  it('WebP 编码退回 PNG 时按实际文件头命名，确实输出 WebP 时才用 .webp', async () => {
    const bigRaw = new Uint8Array(200 * 1024);
    bigRaw.set(PNG_BYTES, 0);
    vi.stubGlobal('createImageBitmap', vi.fn(async () => ({ width: 2400, height: 1600, close: vi.fn() })));
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ drawImage: vi.fn() } as unknown as CanvasRenderingContext2D);
    const saveForUpload = vi.spyOn(bridge, 'saveAssetForUpload');

    // 编码器实际返回 PNG 字节
    const pngBlob = new Blob([PNG_BYTES.slice()], { type: 'image/png' });
    vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation(cb => cb(pngBlob));
    saveForUpload.mockResolvedValueOnce({ relPath: 'a.assets/大图.png', mime: 'image/png', size: PNG_BYTES.length, sha1: 'a'.repeat(40), uploadTicket: null, skipReason: 'limit' });
    const pngHost = setupEditor({ enabled: true });
    pngHost.pasteFiles([makeFile('大图.png', 'image/png', bigRaw)]);
    expect(await pngHost.host.waitForImages()).toBe(true);
    const [docPath, fileName, bytes] = saveForUpload.mock.calls[0];
    expect(docPath).toBe('/docs/a.md');
    expect(fileName).toBe('大图.png');
    expect(Array.from(bytes.slice(0, 8))).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    expect(pngHost.imageNodes()[0].src).toBe('a.assets/%E5%A4%A7%E5%9B%BE.png');
    expect(pngHost.host.getMarkdown()).not.toContain('.webp');

    // 编码器确实返回 WebP 字节
    const webpBlob = new Blob([WEBP_BYTES.slice()], { type: 'image/webp' });
    vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation(cb => cb(webpBlob));
    saveForUpload.mockResolvedValueOnce({ relPath: 'a.assets/大图.webp', mime: 'image/webp', size: WEBP_BYTES.length, sha1: 'a'.repeat(40), uploadTicket: null, skipReason: 'limit' });
    const webpHost = setupEditor({ enabled: true });
    webpHost.pasteFiles([makeFile('大图.png', 'image/png', bigRaw)]);
    expect(await webpHost.host.waitForImages()).toBe(true);
    const [, webpName, webpBytes] = saveForUpload.mock.calls[1];
    expect(webpName).toBe('大图.webp');
    expect(String.fromCharCode(...webpBytes.slice(0, 4))).toBe('RIFF');
    expect(String.fromCharCode(...webpBytes.slice(8, 12))).toBe('WEBP');
    expect(webpHost.imageNodes()[0].src).toBe('a.assets/%E5%A4%A7%E5%9B%BE.webp');
  });
});

describe('异步回填与编辑追踪', () => {
  it('同址 250 个节点只保留最新 200 个完成锚点，异图冲突立即释放全部锚点', async () => {
    vi.spyOn(bridge, 'saveAssetForUpload').mockImplementation(async (_d, name) =>
      savedAsset(name, `ticket-${name}`, (name === '250.png' ? 'b' : 'a').repeat(40)));
    const { pasteFiles, host, ctrl, uploads, registry } = setupEditor();
    const enqueue = vi.spyOn(ctrl, 'enqueue');
    const url = 'https://cdn.example.com/a.png';
    const completed = () => enqueue.mock.calls.flatMap(([items]) => items.map(item => host.getImageUploadAnchor(item.token)));
    for (let start = 0; start <= 250; start += 10) {
      const end = Math.min(start + 10, 251);
      pasteFiles(Array.from({ length: end - start }, (_, i) => makeFile(`${start + i}.png`, 'image/png')));
      expect(await host.waitForImages()).toBe(true);
      for (let i = start; i < end; i++) {
        uploads[i].deferred.resolve({ ok: true, url });
        await settle();
      }
      expect(ctrl.getPendingCount()).toBe(0);
      if (end === 250) {
        expect(registry.size).toBe(200);
        expect(completed()).toEqual([...Array(50).fill(null), ...Array(200).fill('done')]);
      }
    }
    expect(registry.size).toBe(0);
    expect(completed()).toEqual(Array(251).fill(null));
  }, 30000);
  it('上传期间继续输入、缩放宽度再回填外链，撤销缩放不会把地址滚回本地路径', async () => {
    vi.spyOn(bridge, 'saveAssetForUpload').mockResolvedValue(savedAsset('p.png', 'ticket-p'));
    const { pasteFiles, host, view, imageNodes, uploads, registry } = setupEditor({ enabled: true });
    pasteFiles([makeFile('p.png', 'image/png')]);
    expect(await host.waitForImages()).toBe(true);
    expect(uploads).toHaveLength(1);
    expect(imageNodes()[0]).toMatchObject({ pos: 1, src: 'a.assets/p.png', width: null });

    // 图片前面继续打字：位置跟随移动
    view.dispatch(view.state.tr.insertText('前面', 1));
    expect(imageNodes()[0].pos).toBe(3);

    // 通过真实的右下角缩放手柄改宽度
    const handle = view.dom.querySelector<HTMLElement>('.img-resize-handle')!;
    expect(handle).toBeTruthy();
    handle.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, clientX: 100 }));
    window.dispatchEvent(new MouseEvent('mousemove', { clientX: 300 }));
    window.dispatchEvent(new MouseEvent('mouseup'));
    expect(imageNodes()[0]).toMatchObject({ pos: 3, src: 'a.assets/p.png', width: '520' });

    // 回填外链：只改 src，宽度和文字都保留
    uploads[0].deferred.resolve({ ok: true, url: 'https://cdn.example.com/p.png' });
    await settle();
    expect(imageNodes()[0]).toMatchObject({ pos: 3, src: 'https://cdn.example.com/p.png', width: '520' });
    expect(host.getMarkdown()).toContain('前面');
    expect(registry.size).toBe(1);

    // 第一次撤销：只撤销缩放，src 仍是外链，不回滚成旧本地路径
    expect(host.editor.commands.undo()).toBe(true);
    expect(imageNodes()[0]).toMatchObject({ pos: 3, src: 'https://cdn.example.com/p.png', width: null });
    // 第二次撤销：撤掉刚才输入的文字，图片仍是外链
    expect(host.editor.commands.undo()).toBe(true);
    expect(host.getMarkdown()).not.toContain('前面');
    expect(imageNodes()[0]).toMatchObject({ pos: 1, src: 'https://cdn.example.com/p.png', width: null });
    // 第三次撤销：删掉插图
    expect(host.editor.commands.undo()).toBe(true);
    expect(imageNodes()).toHaveLength(0);
    // 三次重做：恢复外链图、文字和缩放宽度，不会重新上传
    expect(host.editor.commands.redo()).toBe(true);
    expect(host.editor.commands.redo()).toBe(true);
    expect(host.editor.commands.redo()).toBe(true);
    expect(imageNodes()[0]).toMatchObject({ pos: 3, src: 'https://cdn.example.com/p.png', width: '520' });
    expect(host.getMarkdown()).toContain('前面');
    expect(uploads).toHaveLength(1);
  });

  it('一次粘贴只对应一条插图历史，撤销一步就能撤掉整批图片', async () => {
    vi.spyOn(bridge, 'saveAssetForUpload')
      .mockResolvedValueOnce(savedAsset('1.png', 't1'))
      .mockResolvedValueOnce(savedAsset('2.png', 't2'));
    const { pasteFiles, host, imageNodes } = setupEditor({ enabled: true });
    pasteFiles([makeFile('1.png', 'image/png'), makeFile('2.png', 'image/png')]);
    expect(await host.waitForImages()).toBe(true);
    expect(imageNodes()).toHaveLength(2);
    expect(host.editor.commands.undo()).toBe(true);
    expect(imageNodes()).toHaveLength(0);
  });

  it('中文输入法组词中延迟复核，组词结束后再回填', async () => {
    vi.spyOn(bridge, 'saveAssetForUpload').mockResolvedValue(savedAsset('p.png', 'ticket-p'));
    const { pasteFiles, host, imageNodes, uploads, setComposing } = setupEditor({ enabled: true });
    pasteFiles([makeFile('p.png', 'image/png')]);
    expect(await host.waitForImages()).toBe(true);
    setComposing(true);
    uploads[0].deferred.resolve({ ok: true, url: 'https://cdn.example.com/p.png' });
    await settle();
    expect(imageNodes()[0].src).toBe('a.assets/p.png');
    setComposing(false);
    document.dispatchEvent(new Event('compositionend'));
    await vi.waitFor(() => expect(imageNodes()[0].src).toBe('https://cdn.example.com/p.png'));
  });

  it('删除图片、撤销插图、重载文档或切换标签后迟到的结果不会插错或复活', async () => {
    const save = vi.spyOn(bridge, 'saveAssetForUpload').mockImplementation(async (_d, name) => savedAsset(name, `ticket-${name}`));

    // 删除图片
    const deleted = setupEditor({ enabled: true });
    deleted.pasteFiles([makeFile('p.png', 'image/png')]);
    await deleted.host.waitForImages();
    deleted.view.dispatch(deleted.view.state.tr.delete(1, 2));
    await settle();
    deleted.uploads[0].deferred.resolve({ ok: true, url: 'https://cdn.example.com/p.png' });
    await settle();
    expect(deleted.imageNodes()).toHaveLength(0);
    expect(deleted.registry.size).toBe(0);

    // 撤销插图后再重做：回来的本地图不自动重传
    const undone = setupEditor({ enabled: true });
    undone.pasteFiles([makeFile('u.png', 'image/png')]);
    await undone.host.waitForImages();
    expect(undone.host.editor.commands.undo()).toBe(true);
    await settle();
    undone.uploads[0].deferred.resolve({ ok: true, url: 'https://cdn.example.com/u.png' });
    await settle();
    expect(undone.imageNodes()).toHaveLength(0);
    expect(undone.host.editor.commands.redo()).toBe(true);
    expect(undone.imageNodes()[0].src).toBe('a.assets/u.png');
    expect(undone.uploads).toHaveLength(1);

    // 重载文档
    const reloaded = setupEditor({ enabled: true });
    reloaded.pasteFiles([makeFile('r.png', 'image/png')]);
    await reloaded.host.waitForImages();
    reloaded.host.setMarkdown('新的正文');
    reloaded.uploads[0].deferred.resolve({ ok: true, url: 'https://cdn.example.com/r.png' });
    await settle();
    expect(reloaded.host.getMarkdown()).toBe('新的正文\n');
    expect(reloaded.imageNodes()).toHaveLength(0);

    // 切换标签
    const switched = setupEditor({ enabled: true });
    switched.pasteFiles([makeFile('s.png', 'image/png')]);
    await switched.host.waitForImages();
    switched.setTabId('tab-2');
    switched.uploads[0].deferred.resolve({ ok: true, url: 'https://cdn.example.com/s.png' });
    await settle();
    expect(switched.imageNodes()[0].src).toBe('a.assets/s.png');

    // 切到源码模式（suspendDocument）与时光机恢复（replaceMarkdownUndoable）同样作废
    const sourceSide = setupEditor({ enabled: true });
    sourceSide.pasteFiles([makeFile('m.png', 'image/png')]);
    await sourceSide.host.waitForImages();
    sourceSide.host.suspendDocument();
    sourceSide.uploads[0].deferred.resolve({ ok: true, url: 'https://cdn.example.com/m.png' });
    await settle();
    expect(sourceSide.imageNodes()).toHaveLength(0);
    expect(sourceSide.host.getMarkdown()).toBe('');

    const restored = setupEditor({ enabled: true });
    restored.pasteFiles([makeFile('h.png', 'image/png')]);
    await restored.host.waitForImages();
    restored.host.replaceMarkdownUndoable('时光机恢复的正文');
    restored.uploads[0].deferred.resolve({ ok: true, url: 'https://cdn.example.com/h.png' });
    await settle();
    expect(restored.host.getMarkdown()).toBe('时光机恢复的正文\n');
    expect(restored.imageNodes()).toHaveLength(0);

    // 外部冲突 / 源码侧未同步编辑：canApplyToTab 为 false 时保留本地
    const conflicted = setupEditor({ enabled: true });
    conflicted.pasteFiles([makeFile('c.png', 'image/png')]);
    await conflicted.host.waitForImages();
    conflicted.setCanApply(false);
    conflicted.uploads[0].deferred.resolve({ ok: true, url: 'https://cdn.example.com/c.png' });
    await settle();
    expect(conflicted.imageNodes()[0].src).toBe('a.assets/c.png');
    expect(conflicted.toasts).toContain('有 1 张图片未能上传，已保留本地图片');
    expect(save).toHaveBeenCalled();
  });

  it('上传成功后登记记录；删除图片、改地址、重载或 invalidateImages 都会立即作废记录', async () => {
    vi.spyOn(bridge, 'saveAssetForUpload').mockImplementation(async (_d, name) => savedAsset(name, `ticket-${name}`));

    // 删除已回填图片
    const a = setupEditor({ enabled: true });
    a.pasteFiles([makeFile('a.png', 'image/png')]);
    await a.host.waitForImages();
    a.uploads[0].deferred.resolve({ ok: true, url: 'https://cdn.example.com/a.png' });
    await settle();
    expect(a.registry.size).toBe(1);
    const pos = a.imageNodes()[0].pos;
    a.view.dispatch(a.view.state.tr.delete(pos, pos + 1));
    await settle();
    expect(a.registry.size).toBe(0);

    // 手动改地址
    const b = setupEditor({ enabled: true });
    b.pasteFiles([makeFile('b.png', 'image/png')]);
    await b.host.waitForImages();
    b.uploads[0].deferred.resolve({ ok: true, url: 'https://cdn.example.com/b.png' });
    await settle();
    expect(b.registry.size).toBe(1);
    const bPos = b.imageNodes()[0].pos;
    b.view.dispatch(b.view.state.tr.setNodeAttribute(bPos, 'src', 'https://other.example.com/b.png'));
    await settle();
    expect(b.registry.size).toBe(0);

    // 重载
    const c = setupEditor({ enabled: true });
    c.pasteFiles([makeFile('c.png', 'image/png')]);
    await c.host.waitForImages();
    c.uploads[0].deferred.resolve({ ok: true, url: 'https://cdn.example.com/c.png' });
    await settle();
    expect(c.registry.size).toBe(1);
    c.host.setMarkdown('![图](https://cdn.example.com/c.png)');
    await settle();
    expect(c.registry.size).toBe(0);

    // 显式失效（另存为 / 外部刷新）
    const d = setupEditor({ enabled: true });
    d.pasteFiles([makeFile('d.png', 'image/png')]);
    await d.host.waitForImages();
    d.uploads[0].deferred.resolve({ ok: true, url: 'https://cdn.example.com/d.png' });
    await settle();
    expect(d.registry.size).toBe(1);
    d.host.invalidateImages();
    await settle();
    expect(d.registry.size).toBe(0);
  });

  it('复制粘贴出来的图片副本不继承上传任务，只有原节点会回填', async () => {
    vi.spyOn(bridge, 'saveAssetForUpload').mockResolvedValue(savedAsset('p.png', 'ticket-p'));
    const { pasteFiles, host, view, imageNodes, uploads } = setupEditor({ enabled: true });
    pasteFiles([makeFile('p.png', 'image/png')]);
    expect(await host.waitForImages()).toBe(true);
    // 在图片后面再插入一个同地址图片节点（模拟粘贴副本）
    const node = view.state.doc.nodeAt(1)!;
    view.dispatch(view.state.tr.insert(2, node));
    expect(imageNodes()).toHaveLength(2);
    uploads[0].deferred.resolve({ ok: true, url: 'https://cdn.example.com/p.png' });
    await settle();
    expect(imageNodes().map(n => n.src)).toEqual(['https://cdn.example.com/p.png', 'a.assets/p.png']);
  });

  it('后台上传不阻塞 waitForImages，等待只覆盖本地插图', async () => {
    vi.spyOn(bridge, 'saveAssetForUpload').mockResolvedValue(savedAsset('p.png', 'ticket-p'));
    const { pasteFiles, host, uploads, ctrl } = setupEditor({ enabled: true });
    pasteFiles([makeFile('p.png', 'image/png')]);
    // 上传 Promise 一直不 resolve，本地插图任务仍能完成
    expect(await host.waitForImages()).toBe(true);
    expect(uploads).toHaveLength(1);
    expect(ctrl.getPendingCount()).toBe(1);
  });

  it('H4 配置编号变化（改端口/关闭后重开）后，挂起的本地保存返回旧凭据绝不入队并立即丢弃', async () => {
    let resolveSave!: (value: SavedAssetForUpload) => void;
    vi.spyOn(bridge, 'saveAssetForUpload').mockImplementation(() => new Promise(res => { resolveSave = res; }));
    const discard = vi.spyOn(bridge, 'discardImageUploadTickets').mockResolvedValue(undefined);
    const { pasteFiles, host, ctrl, uploads, imageNodes, setEnabled, setPort } = setupEditor({ enabled: true, port: 36677 });
    pasteFiles([makeFile('p.png', 'image/png')]);
    await settle();
    expect(resolveSave).toBeTruthy();
    // 用户开始改端口：写入后端之前编号递增、进入保存中并作废旧批次
    ctrl.beginConfigChange('port');
    setPort(36678);
    resolveSave(savedAsset('p.png', 'ticket-old'));
    expect(await host.waitForImages()).toBe(true);
    await settle();
    expect(uploads).toHaveLength(0);
    expect(discard).toHaveBeenCalledWith(['ticket-old']);
    expect(imageNodes()[0].src).toBe('a.assets/p.png');
    expect(ctrl.isConfigPending()).toBe(true);
    // 端口保存结束后新批次使用新编号与新端口正常上传
    ctrl.endConfigChange();
    expect(ctrl.isConfigPending()).toBe(false);
    vi.spyOn(bridge, 'saveAssetForUpload').mockResolvedValue(savedAsset('q.png', 'ticket-new'));
    pasteFiles([makeFile('q.png', 'image/png')]);
    expect(await host.waitForImages()).toBe(true);
    expect(uploads.map(u => [u.ticket, u.port])).toEqual([['ticket-new', 36678]]);

    // 关闭上传后立即重新开启：旧批次编号已变，返回的旧凭据同样作废
    let resolveThird!: (value: SavedAssetForUpload) => void;
    vi.mocked(bridge.saveAssetForUpload).mockImplementationOnce(() => new Promise(res => { resolveThird = res; }));
    pasteFiles([makeFile('r.png', 'image/png')]);
    await settle();
    ctrl.beginConfigChange('disable');
    setEnabled(false);
    ctrl.onSettingsChanged();
    ctrl.endConfigChange();
    setEnabled(true);
    ctrl.onSettingsChanged();
    resolveThird(savedAsset('r.png', 'ticket-reopened'));
    expect(await host.waitForImages()).toBe(true);
    await settle();
    expect(discard).toHaveBeenCalledWith(['ticket-reopened']);
    expect(uploads.map(u => u.ticket)).toEqual(['ticket-new']);
  });

  it('H4 端口保存期间暂停新请求，不申请上传凭据也不入队', async () => {
    const saveForUpload = vi.spyOn(bridge, 'saveAssetForUpload');
    const saveAsset = vi.spyOn(bridge, 'saveAsset').mockResolvedValue('a.assets/p.png');
    const { pasteFiles, host, ctrl, uploads } = setupEditor({ enabled: true });
    ctrl.beginConfigChange('port');
    pasteFiles([makeFile('p.png', 'image/png')]);
    expect(await host.waitForImages()).toBe(true);
    expect(saveForUpload).not.toHaveBeenCalled();
    expect(saveAsset).toHaveBeenCalledTimes(1);
    expect(uploads).toHaveLength(0);
    ctrl.endConfigChange();
  });

  it('H4 本地保存期间标签进入关闭态，返回的凭据被丢弃且不入队', async () => {
    let allow = true;
    let resolveSave!: (value: SavedAssetForUpload) => void;
    vi.spyOn(bridge, 'saveAssetForUpload').mockImplementation(() => new Promise(res => { resolveSave = res; }));
    const discard = vi.spyOn(bridge, 'discardImageUploadTickets').mockResolvedValue(undefined);
    const { pasteFiles, host, uploads, imageNodes } = setupEditor({ enabled: true, canUploadImage: () => allow });
    pasteFiles([makeFile('p.png', 'image/png')]);
    await settle();
    allow = false;
    resolveSave(savedAsset('p.png', 'ticket-closing'));
    expect(await host.waitForImages()).toBe(true);
    await settle();
    expect(uploads).toHaveLength(0);
    expect(discard).toHaveBeenCalledWith(['ticket-closing']);
    expect(imageNodes()[0].src).toBe('a.assets/p.png');
  });

  it('M5 批次中途目标失效时，前面已拿到但未移交的凭据在 finally 统一丢弃', async () => {
    let resolveSecond!: (value: SavedAssetForUpload) => void;
    const save = vi.spyOn(bridge, 'saveAssetForUpload')
      .mockResolvedValueOnce(savedAsset('1.png', 'ticket-first'))
      .mockImplementationOnce(() => new Promise<SavedAssetForUpload>(res => { resolveSecond = res; }));
    const discard = vi.spyOn(bridge, 'discardImageUploadTickets').mockResolvedValue(undefined);
    const { pasteFiles, host, uploads, setTabId, toasts, imageNodes } = setupEditor({ enabled: true });
    pasteFiles([makeFile('1.png', 'image/png'), makeFile('2.png', 'image/png')]);
    await vi.waitFor(() => expect(resolveSecond).toBeTruthy());
    setTabId('tab-2');
    resolveSecond(savedAsset('2.png', 'ticket-second'));
    expect(await host.waitForImages()).toBe(false);
    await settle();
    expect(uploads).toHaveLength(0);
    expect(imageNodes()).toHaveLength(0);
    expect(discard).toHaveBeenCalledWith(['ticket-second']);
    expect(discard).toHaveBeenCalledWith(['ticket-first']);
    expect(toasts.some(msg => msg.includes('文档已切换'))).toBe(true);
    expect(save).toHaveBeenCalledTimes(2);
  });

  it('M6 未签发凭据的已知原因与需要认证的上传失败给出简短中文提示，不暴露内部错误码或地址', async () => {
    vi.spyOn(bridge, 'saveAssetForUpload')
      .mockResolvedValueOnce({ relPath: 'a.assets/big.png', mime: 'image/png', size: 100, sha1: 'a'.repeat(40), uploadTicket: null, skipReason: 'too_large' })
      .mockResolvedValueOnce({ relPath: 'a.assets/many.png', mime: 'image/png', size: 100, sha1: 'b'.repeat(40), uploadTicket: null, skipReason: 'quota_exceeded' })
      .mockResolvedValueOnce({ relPath: 'a.assets/x.tiff', mime: 'image/tiff', size: 100, sha1: 'c'.repeat(40), uploadTicket: null, skipReason: 'unsupported_format' });
    const host = setupEditor({ enabled: true });
    for (const name of ['big.png', 'many.png', 'x.tiff']) {
      host.pasteFiles([makeFile(name, 'image/png')]);
      expect(await host.host.waitForImages()).toBe(true);
    }
    expect(host.uploads).toHaveLength(0);
    const skipText = host.toasts.join('\n');
    expect(skipText).toContain('超过上传大小限制');
    expect(skipText).toContain('上传数量已达上限');
    expect(skipText).toContain('格式不支持自动上传');
    expect(skipText).not.toMatch(/too_large|quota_exceeded|unsupported_format|skipReason/);

    vi.spyOn(bridge, 'saveAssetForUpload').mockResolvedValue(savedAsset('auth.png', 'ticket-auth'));
    const auth = setupEditor({ enabled: true });
    auth.pasteFiles([makeFile('auth.png', 'image/png')]);
    expect(await auth.host.waitForImages()).toBe(true);
    expect(auth.uploads).toHaveLength(1);
    auth.uploads[0].deferred.resolve({ ok: false, code: 'auth_required', message: '本机图床服务要求身份验证，请先在客户端完成密钥配置' });
    await settle();
    expect(auth.imageNodes()[0].src).toBe('a.assets/auth.png');
    expect(auth.toasts.some(msg => msg.includes('身份验证') && msg.includes('已保留本地图片'))).toBe(true);
    const authText = auth.toasts.join('\n');
    expect(authText).not.toContain('auth_required');
    expect(authText).not.toMatch(/https?:\/\//);
  });
});

// ---------- 发布 / 导出弹窗：待上传轻提示、当次本地副本选择与导出统计 ----------

describe('发布与导出弹窗的本机图床联动', () => {
  const page = new DOMParser().parseFromString(readFileSync('index.html', 'utf8'), 'text/html');
  const toast = vi.fn();
  let markdown = '';
  let tab = { id: 'tab-1', title: 'A.md', path: '/A/A.md' };
  let pendingCtrl: ImageUploadController | null = null;

  function resetDom() {
    document.body.replaceChildren(...page.body.cloneNode(true).childNodes);
    document.querySelectorAll('dialog').forEach(dlg => {
      (dlg as HTMLDialogElement).showModal = () => { dlg.open = true; };
      (dlg as HTMLDialogElement).close = () => { dlg.open = false; dlg.dispatchEvent(new Event('close')); };
    });
  }

  function initDialog(overrides: Partial<Parameters<typeof initPublishDialog>[0]> = {}) {
    initPublishDialog({
      getActiveTab: () => tab,
      getMarkdown: () => markdown,
      getSelectionText: () => '',
      getEditorText: () => markdown,
      getEditorJson: () => ({} as never),
      getEditorDom: () => null,
      isSourceMode: () => true,
      getFallbackSkin: () => 'porcelain',
      getSoftLineBreaks: () => true,
      showToast: toast,
      highlighter: null,
      getLoadGen: () => 7,
      ...overrides,
    });
    bindPublishDialogEvents();
  }

  function addPendingController(tabId = 'tab-1') {
    const pending: Array<ReturnType<typeof deferred<ImageUploadResult>>> = [];
    const ctrl = createImageUploadController({
      registry: new ImageUploadRegistry(),
      getSettings: () => ({ enabled: true, port: 36677 }),
      getActiveTabId: () => tabId,
      getDocPath: () => '/A/A.md',
      getLoadGen: () => 7,
      canApplyToTab: () => true,
      isComposing: () => false,
      applySrc: () => 'ok',
      getAnchor: () => 'pending',
      dropAnchor: () => {},
      showToast: () => {},
      discardTickets: () => {},
      uploadTicket: () => { const d = deferred<ImageUploadResult>(); pending.push(d); return d.promise; },
      validateUrl: raw => validateUploadedImageUrl(raw),
      preloadImage: async () => true,
    });
    controllers.push(ctrl);
    pendingCtrl = ctrl;
    setActiveImageUploadController(ctrl);
    ctrl.enqueue([{
      token: 't1', tabId, docPath: '/A/A.md', loadGen: 7, src: 'A.assets/a.png', relPath: 'A.assets/a.png',
      sha1: 'a'.repeat(40), size: 100, mime: 'image/png', ticket: 'ticket-1',
    }]);
    return { ctrl, pending };
  }

  afterEach(() => {
    epubExport.mockReset();
    invalidatePublish();
    imageUploadRegistry.clear();
    setActiveImageUploadController(null);
    document.body.replaceChildren();
    toast.mockReset();
    tab = { id: 'tab-1', title: 'A.md', path: '/A/A.md' };
  });

  it('H1 有本地副本候选时默认不预选，未选择前 Word 不可提交且导出不读本地副本，选定后随冻结正文复用并准确计数', async () => {
    resetDom();
    markdown = '# 标题\n\n![图](https://cdn.example.com/a.png)';
    imageUploadRegistry.add(record({
      tabId: 'tab-1', docPath: '/A/A.md', loadGen: 7, nodeToken: 't1',
      url: 'https://cdn.example.com/a.png', relPath: 'A.assets/a.png', sha1: 'a'.repeat(40), size: 100,
    }));
    addPendingController();
    initDialog();
    openPublishDialog('export');

    expect($('pub-upload-busy-tip').classList.contains('hidden')).toBe(false);
    expect($('pub-upload-busy-tip').textContent).toContain('有图片正在上传，本次按当前内容导出');
    expect($('docx-local-copy-choice').classList.contains('hidden')).toBe(false);
    expect($('docx-local-copy-label').textContent).toBe('本次会话刚上传的 1 张图片：使用上传前的本地图片');
    expect($('aimg-local-copy-choice').classList.contains('hidden')).toBe(false);
    // 隐私红线：两个单选项都保持未选择，导出按钮暂不可用并给出提示
    expect($<HTMLInputElement>('docx-local-copy-option-local').checked).toBe(false);
    expect($<HTMLInputElement>('docx-local-copy-option-remote').checked).toBe(false);
    expect($<HTMLInputElement>('aimg-local-copy-option-local').checked).toBe(false);
    expect($<HTMLInputElement>('btn-export-docx').disabled).toBe(true);
    expect($<HTMLButtonElement>('btn-export-epub').disabled).toBe(true);
    expect($('docx-local-copy-hint').classList.contains('hidden')).toBe(false);
    expect($('docx-local-copy-hint').textContent).toBe('请先选择此次导出要使用的图片方式');

    // 打开弹窗后继续改稿：导出仍用冻结的正文与候选记录
    markdown = '改稿后的内容，不含图片';
    const captured: Array<{ markdown: string; opts: publish.WordExportOptions }> = [];
    const docx = vi.spyOn(publish, 'exportDocxBytes').mockImplementation(async (input, _path, _soft, opts) => {
      captured.push({ markdown: String(input), opts: opts || {} });
      opts!.stats!.reusedLocalCount = opts!.localAssets ? 1 : 0;
      opts!.stats!.missingImageCount = 2;
      return new Uint8Array([1, 2, 3]);
    });
    const epub = epubExport.mockImplementation(async (_input: unknown, opts?: { localAssets?: LocalAssetSnapshot }) => {
      captured.push({ markdown: String((_input as { markdown: string }).markdown), opts: { localAssets: opts?.localAssets } });
      return {
        bytes: new Uint8Array([4, 5]),
        stats: { reusedLocalCount: opts?.localAssets ? 1 : 0, missingImageCount: 2, diagramFallbackCount: 0, mathFallbackCount: 0 },
      };
    });
    vi.spyOn(platformBridge, 'isTauri').mockReturnValue(true);
    const pick = vi.spyOn(bridge, 'pickSaveFile').mockImplementation(async name => name);
    const write = vi.spyOn(bridge, 'writeBinaryFile').mockResolvedValue(undefined);

    // 未选择任何图片方式时直接调用两种导出：不弹保存框、不读取本地副本、不生成文件
    await handleExportDocx();
    await handleExportEpub();
    expect(docx).not.toHaveBeenCalled();
    expect(epub).not.toHaveBeenCalled();
    expect(pick).not.toHaveBeenCalled();
    expect(toast).toHaveBeenLastCalledWith('请先选择此次导出要使用的图片方式');

    // 当次明确选择「使用上传前的本地图片」后两按钮可用并携带冻结候选导出
    const local = $<HTMLInputElement>('docx-local-copy-option-local');
    local.checked = true;
    local.dispatchEvent(new Event('change'));
    expect($<HTMLButtonElement>('btn-export-docx').disabled).toBe(false);
    expect($<HTMLButtonElement>('btn-export-epub').disabled).toBe(false);
    expect($('docx-local-copy-hint').classList.contains('hidden')).toBe(true);
    expect($('docx-export-choice-status').textContent).toBe('本次使用本地原图');
    expect($('epub-export-choice-status').textContent).toBe('本次使用本地原图');
    await handleExportDocx();
    expect(captured).toHaveLength(1);
    expect(captured[0].markdown).toBe('# 标题\n\n![图](https://cdn.example.com/a.png)');
    expect(captured[0].opts.localAssets?.urls).toEqual(['https://cdn.example.com/a.png']);
    expect(captured[0].opts.localAssets?.candidates.get('https://cdn.example.com/a.png')?.relPath).toBe('A.assets/a.png');
    expect(write).toHaveBeenCalledWith('A.docx', new Uint8Array([1, 2, 3]));
    expect(toast).toHaveBeenLastCalledWith('Word 文档已保存：复用 1 张本地副本，2 张图片未能嵌入');
    await handleExportEpub();
    expect(captured).toHaveLength(2);
    expect(captured[1].markdown).toBe('# 标题\n\n![图](https://cdn.example.com/a.png)');
    expect(captured[1].opts.localAssets?.urls).toEqual(['https://cdn.example.com/a.png']);
    expect(write).toHaveBeenCalledWith('A.epub', new Uint8Array([4, 5]));
    expect(toast).toHaveBeenLastCalledWith('EPUB 电子书已保存，复用了 1 张本地副本，2 张图片未能嵌入');

    // 选「仅用外链」后两种导出均不携带本地副本，也不调用任何本地读取
    const readVerified = vi.spyOn(bridge, 'readVerifiedLocalAsset');
    const remote = $<HTMLInputElement>('docx-local-copy-option-remote');
    remote.checked = true;
    remote.dispatchEvent(new Event('change'));
    expect($('docx-export-choice-status').textContent).toBe('本次仅用外链');
    expect($('epub-export-choice-status').textContent).toBe('本次仅用外链');
    await handleExportDocx();
    expect(captured).toHaveLength(3);
    expect(captured[2].opts.localAssets).toBeUndefined();
    expect(readVerified).not.toHaveBeenCalled();
    expect(toast).toHaveBeenLastCalledWith('Word 文档已保存，但有 2 张图片未能嵌入');
    await handleExportEpub();
    expect(captured).toHaveLength(4);
    expect(captured[3].opts.localAssets).toBeUndefined();
    expect(readVerified).not.toHaveBeenCalled();
    expect(toast).toHaveBeenLastCalledWith('EPUB 电子书已保存，复用了 0 张本地副本，2 张图片未能嵌入');

    docx.mockRestore();
  });

  it('H1 关闭弹窗后清除当次选择，再次打开仍保持未选择；命令面板直出 Word / EPUB 遇到候选时改为打开导出页选择', async () => {
    resetDom();
    markdown = '# 标题\n\n![图](https://cdn.example.com/a.png)';
    imageUploadRegistry.add(record({
      tabId: 'tab-1', docPath: '/A/A.md', loadGen: 7, nodeToken: 't1',
      url: 'https://cdn.example.com/a.png', relPath: 'A.assets/a.png', sha1: 'a'.repeat(40), size: 100,
    }));
    initDialog();
    const docx = vi.spyOn(publish, 'exportDocxBytes');
    const pick = vi.spyOn(bridge, 'pickSaveFile');

    // 命令面板直出（弹窗未打开）：有候选时不直接导出，改为打开发布弹窗并切到文档导出页
    await handleExportDocx();
    expect(docx).not.toHaveBeenCalled();
    expect(pick).not.toHaveBeenCalled();
    expect(epubExport).not.toHaveBeenCalled();
    const dlg = $<HTMLDialogElement>('publish-dialog');
    expect(dlg.open).toBe(true);
    expect($('pub-pane-export').classList.contains('hidden')).toBe(false);
    expect($<HTMLButtonElement>('btn-export-docx').disabled).toBe(true);
    expect($<HTMLButtonElement>('btn-export-epub').disabled).toBe(true);
    expect(document.activeElement?.id).toBe('docx-local-copy-options');
    expect(toast).toHaveBeenLastCalledWith('请先选择此次导出要使用的图片方式');

    // 选择后关闭再打开：选择被清除，两个单选项重新保持未选择
    const local = $<HTMLInputElement>('docx-local-copy-option-local');
    local.checked = true;
    local.dispatchEvent(new Event('change'));
    expect($<HTMLButtonElement>('btn-export-docx').disabled).toBe(false);
    expect($<HTMLButtonElement>('btn-export-epub').disabled).toBe(false);
    dlg.close();
    openPublishDialog('export');
    expect($<HTMLInputElement>('docx-local-copy-option-local').checked).toBe(false);
    expect($<HTMLInputElement>('docx-local-copy-option-remote').checked).toBe(false);
    expect($<HTMLButtonElement>('btn-export-docx').disabled).toBe(true);
    expect($<HTMLButtonElement>('btn-export-epub').disabled).toBe(true);

    // 命令面板直出 EPUB 同样先打开导出页，不弹保存框
    dlg.close();
    await handleExportEpub();
    expect(epubExport).not.toHaveBeenCalled();
    expect(pick).not.toHaveBeenCalled();
    expect(dlg.open).toBe(true);
    expect($<HTMLButtonElement>('btn-export-epub').disabled).toBe(true);
  });

  it.each(['docx', 'epub'] as const)('%s 挂起保存后关窗换稿并重开，旧任务只用原稿和原选择，新弹窗保留仅用外链', async format => {
    resetDom();
    const freeze = vi.spyOn(imageUpload, 'freezeLocalAssetSnapshot');
    const oldMarkdown = '# 标题\n\n第一行\n第二行\n\n![图](https://cdn.example.com/a.png)';
    markdown = oldMarkdown;
    imageUploadRegistry.add(record({
      tabId: 'tab-1', docPath: '/A/A.md', loadGen: 7, nodeToken: 't1',
      url: 'https://cdn.example.com/a.png', relPath: 'A.assets/a.png', sha1: 'a'.repeat(40), size: 100,
    }));
    vi.spyOn(platformBridge, 'isTauri').mockReturnValue(true);
    initDialog();
    openPublishDialog('export');

    // 先选择本地并让长图独立同意 local，再点整理排版重采：三者全部清零（候选数不变也要清零）
    $<HTMLInputElement>('docx-local-copy-option-local').click();
    $<HTMLInputElement>('aimg-local-copy-option-local').click();
    expect($<HTMLInputElement>('aimg-local-copy-option-local').checked).toBe(true);
    recapturePublishSnapshot();
    expect($<HTMLInputElement>('docx-local-copy-option-local').checked).toBe(false);
    expect($<HTMLInputElement>('docx-local-copy-option-remote').checked).toBe(false);
    expect($<HTMLInputElement>('aimg-local-copy-option-local').checked).toBe(false);
    expect($<HTMLButtonElement>('btn-export-docx').disabled).toBe(true);
    expect($<HTMLButtonElement>('btn-export-epub').disabled).toBe(true);
    expect($('docx-export-choice-status').textContent).toBe('');
    expect($('epub-export-choice-status').textContent).toBe('');

    const snapshot = freeze.mock.results.at(-1)!.value as LocalAssetSnapshot;
    const originalCreate = snapshot.createResolver!;
    const create = vi.fn(() => {
      const resolver = originalCreate();
      vi.spyOn(resolver, 'dispose');
      return resolver;
    });
    snapshot.createResolver = create;
    const verify = vi.spyOn(bridge, 'readVerifiedLocalAsset').mockResolvedValue({ matched: true, mime: 'image/png', base64: PNG_BASE64 });
    vi.stubGlobal('Image', class {
      naturalWidth = 1;
      naturalHeight = 1;
      onload?: () => void;
      set src(_value: string) { queueMicrotask(() => this.onload?.()); }
    });
    const docx = vi.spyOn(publish, 'exportDocxBytes');
    const epub = await vi.importActual<typeof import('../../services/epub')>('../../services/epub');
    epubExport.mockImplementation(epub.exportEpubBytes);
    const pick = deferred<string | null>();
    vi.spyOn(bridge, 'pickSaveFile').mockReturnValueOnce(pick.promise);
    const write = vi.spyOn(bridge, 'writeBinaryFile').mockResolvedValue(undefined);
    $<HTMLInputElement>('docx-local-copy-option-local').click();
    const exporting = format === 'docx' ? handleExportDocx() : handleExportEpub();
    refreshPublishLineBreaks(false);
    await handleExportDocx();
    await handleExportEpub();
    expect(bridge.pickSaveFile).toHaveBeenCalledTimes(1);
    expect($<HTMLButtonElement>('btn-export-docx').disabled).toBe(true);
    expect($<HTMLButtonElement>('btn-export-epub').disabled).toBe(true);
    const remote = $<HTMLInputElement>('docx-local-copy-option-remote');
    remote.click();
    $<HTMLDialogElement>('publish-dialog').close();
    markdown = '另一篇新稿\n\n![新图](https://cdn.example.com/b.png)';
    tab = { id: 'tab-2', title: 'B.md', path: '/B/B.md' };
    imageUploadRegistry.clear();
    imageUploadRegistry.add(record({
      tabId: 'tab-2', docPath: '/B/B.md', loadGen: 7, nodeToken: 't2',
      url: 'https://cdn.example.com/b.png', relPath: 'B.assets/b.png', sha1: 'b'.repeat(40), size: 200,
    }));
    openPublishDialog('export');
    expect(remote.checked).toBe(false);
    remote.click();
    expect(remote.checked).toBe(true);
    expect(create).not.toHaveBeenCalled();
    pick.resolve(`A-frozen.${format}`);
    await exporting;
    if (format === 'docx') {
      expect(docx).toHaveBeenCalledTimes(1);
      expect(docx).toHaveBeenCalledWith(oldMarkdown, '/A/A.md', true, expect.objectContaining({ localAssets: snapshot }));
      expect(epubExport).not.toHaveBeenCalled();
      expect(toast).toHaveBeenLastCalledWith('Word 文档已保存：复用了 1 张本地副本');
    } else {
      expect(epubExport).toHaveBeenCalledTimes(1);
      expect(epubExport).toHaveBeenCalledWith({
        title: 'A.md', markdown: oldMarkdown, filePath: '/A/A.md', softLineBreaks: true,
      }, { localAssets: snapshot });
      expect(docx).not.toHaveBeenCalled();
      expect(toast).toHaveBeenLastCalledWith('EPUB 电子书已保存，复用了 1 张本地副本，0 张图片未能嵌入');
    }
    expect(write).toHaveBeenCalledTimes(1);
    expect(write.mock.calls[0][0]).toBe(`A-frozen.${format}`);
    expect(snapshot.urls).toEqual(['https://cdn.example.com/a.png']);
    expect(create).toHaveBeenCalledTimes(1);
    expect(verify).toHaveBeenCalledTimes(1);
    expect(verify).toHaveBeenCalledWith(expect.objectContaining({
      docPath: '/A/A.md', relPath: 'A.assets/a.png', expectedSha1: 'a'.repeat(40), expectedSize: 100,
    }));
    expect(create.mock.results[0].value.dispose).toHaveBeenCalledTimes(1);
    expect($<HTMLDialogElement>('publish-dialog').open).toBe(true);
    expect($<HTMLInputElement>('docx-local-copy-option-local').checked).toBe(false);
    expect(remote.checked).toBe(true);
    expect($('docx-export-choice-status').textContent).toBe('本次仅用外链');
    expect($('epub-export-choice-status').textContent).toBe('本次仅用外链');
    expect($<HTMLButtonElement>('btn-export-docx').disabled).toBe(false);
    expect($<HTMLButtonElement>('btn-export-epub').disabled).toBe(false);
  });

  it.each([handleExportDocx, handleExportEpub])('直达 %s 时只准备一次正文，源码金句取自冻结稿', async run => {
    resetDom();
    markdown = '**这段正文应该来自冻结的稿件**\n\n![图](https://cdn.example.com/a.png)';
    imageUploadRegistry.add(record({ docPath: tab.path, loadGen: 7 }));
    const prepare = vi.fn(() => true);
    const getEditorText = vi.fn(() => '实时正文');
    initDialog({ prepare, getMarkdown: () => { prepare(); return markdown; }, getEditorText });
    await run();
    expect(prepare).toHaveBeenCalledTimes(1);
    expect(getEditorText).not.toHaveBeenCalled();
    expect($<HTMLTextAreaElement>('card-text').value).toBe('这段正文应该来自冻结的稿件');
    recapturePublishSnapshot();
    expect(prepare).toHaveBeenCalledTimes(2);
  });

  it('命令打开图片选择页时在惰性文档里冻结完整富文本，供 PDF 读取', async () => {
    resetDom();
    markdown = '![图](https://cdn.example.com/a.png)';
    imageUploadRegistry.add(record({ docPath: tab.path, loadGen: 7 }));
    const dom = document.createElement('div');
    dom.innerHTML = '<pre><code>旧稿</code></pre><img src="https://cdn.example.com/broken.png?sig=FAKE">';
    const html = dom.innerHTML;
    initDialog({ isSourceMode: () => false, getEditorDom: () => dom });
    const build = vi.spyOn(publish, 'buildPrintHtmlWithReport').mockRejectedValue(new Error('仅读取打印入参'));
    await handleExportEpub();
    dom.textContent = '新稿';
    await handleExportPdf();
    const frozen = build.mock.calls[0][3]!;
    expect(frozen.ownerDocument).not.toBe(document);
    expect(frozen.ownerDocument).toBe(document.createElement('template').content.ownerDocument);
    expect(frozen.innerHTML).toBe(html);
  });

  it('无候选命令面板直出 EPUB 直接用冻结快照，打开导出页不提前请求图片', async () => {
    resetDom();
    markdown = '# 标题\n\n正文';
    vi.spyOn(platformBridge, 'isTauri').mockReturnValue(true);
    const readImage = vi.spyOn(bridge, 'readImageBase64');
    initDialog();
    epubExport.mockResolvedValue({
      bytes: new Uint8Array([1]),
      stats: { reusedLocalCount: 0, missingImageCount: 0, diagramFallbackCount: 0, mathFallbackCount: 0 },
    });
    vi.spyOn(bridge, 'pickSaveFile').mockResolvedValue('A.epub');
    vi.spyOn(bridge, 'writeBinaryFile').mockResolvedValue(undefined);
    await handleExportEpub();
    expect(epubExport).toHaveBeenCalledTimes(1);
    expect($<HTMLDialogElement>('publish-dialog').open).toBe(false);
    expect(readImage).not.toHaveBeenCalled();
    expect(toast).toHaveBeenLastCalledWith('EPUB 电子书已保存，复用了 0 张本地副本，0 张图片未能嵌入');

    // 直达导出页也不提前触发平台预览的图片请求
    openPublishDialog('export');
    expect($('pub-pane-export').classList.contains('hidden')).toBe(false);
    expect(readImage).not.toHaveBeenCalled();
    expect($('docx-local-copy-choice').classList.contains('hidden')).toBe(true);
    expect($<HTMLButtonElement>('btn-export-docx').disabled).toBe(false);
    expect($<HTMLButtonElement>('btn-export-epub').disabled).toBe(false);
  });

  it('没有可用本地副本时不显示选择块，Word 仍报告缺图张数', async () => {
    resetDom();
    markdown = '![缺图](https://cdn.example.com/missing.png)';
    initDialog();
    openPublishDialog('export');
    expect($('docx-local-copy-choice').classList.contains('hidden')).toBe(true);
    expect($('aimg-local-copy-choice').classList.contains('hidden')).toBe(true);
    expect($('pub-upload-busy-tip').classList.contains('hidden')).toBe(true);
    vi.spyOn(publish, 'exportDocxBytes').mockImplementation(async (_input, _path, _soft, opts) => {
      opts!.stats!.missingImageCount = 1;
      return new Uint8Array([1]);
    });
    vi.spyOn(bridge, 'pickSaveFile').mockResolvedValue('A.docx');
    vi.spyOn(bridge, 'writeBinaryFile').mockResolvedValue(undefined);
    await handleExportDocx();
    expect(toast).toHaveBeenLastCalledWith('Word 文档已保存，但有 1 张图片未能嵌入');
  });

  it('HTML 与 PDF 导出提示外链图片需要联网，平台复制提示核对草稿', async () => {
    resetDom();
    markdown = '正文\n\n![外链](https://cdn.example.com/a.png)';
    initDialog();
    vi.spyOn(bridge, 'pickSaveFile').mockImplementation(async name => name);
    vi.spyOn(bridge, 'writeBinaryFile').mockResolvedValue(undefined);
    vi.spyOn(publish, 'buildStandaloneHtmlWithReport').mockResolvedValue({ html: '<html></html>', missingLocalImages: 0 });
    await handleExportHtml();
    expect(toast).toHaveBeenLastCalledWith('单文件 HTML 导出完成：有 1 张外链图片需要联网才能显示');

    vi.spyOn(publish, 'buildPrintHtmlWithReport').mockRejectedValue(new Error('停止打印测试'));
    await handleExportPdf();
    expect(toast).toHaveBeenCalledWith('有 1 张外链图片需要联网才能显示');

    toast.mockClear();
    openPublishDialog('wechat');
    expect($('pub-remote-img-hint').classList.contains('hidden')).toBe(false);
    expect($('pub-remote-img-hint').textContent).toContain('1 张外链图片');
    vi.spyOn(publish, 'copyRichHtml').mockResolvedValue(true);
    $('btn-pub-copy').click();
    await vi.waitFor(() => expect(toast).toHaveBeenCalledWith(expect.stringContaining('含 1 张外链图片，请核对平台草稿显示')));
  });

  it('图片仍在等待上传时，上传完成后提示自动隐藏', async () => {
    resetDom();
    markdown = '正文';
    const { ctrl, pending } = addPendingController();
    initDialog();
    openPublishDialog('export');
    expect($('pub-upload-busy-tip').classList.contains('hidden')).toBe(false);
    ctrl.onAnchorLost([{ token: 't1', phase: 'pending' }]);
    await settle();
    expect($('pub-upload-busy-tip').classList.contains('hidden')).toBe(true);
    expect(pending).toHaveLength(1);
  });

  it('H7 上传中切换平台沿用同一份冻结快照，不混入迟到回填的外链，候选数量保持不变', async () => {
    resetDom();
    markdown = '![一](https://cdn.example.com/a.png)\n\n![二](A.assets/b.png)';
    imageUploadRegistry.add(record({
      tabId: 'tab-1', docPath: '/A/A.md', loadGen: 7, nodeToken: 't1',
      url: 'https://cdn.example.com/a.png', relPath: 'A.assets/a.png', sha1: 'a'.repeat(40), size: 100,
    }));
    addPendingController();
    initDialog();
    openPublishDialog('wechat');
    expect($('pub-preview').innerHTML).toContain('[本地图片，请在后台重新上传]');
    // 模拟第二张图片迟到回填：实时正文已换成外链
    markdown = '![一](https://cdn.example.com/a.png)\n\n![二](https://cdn.example.com/b.png?late=1)';
    const platform = $<HTMLSelectElement>('pub-platform');
    platform.value = 'zhihu';
    platform.dispatchEvent(new Event('change'));
    await settle();
    expect($('pub-preview').innerHTML).not.toContain('late=1');
    expect($('pub-preview').innerHTML).toContain('A.assets/b.png');
    // 文档导出页的候选仍只有打开时冻结的 1 张
    document.querySelector<HTMLElement>('.ptab[data-pub="export"]')!.click();
    expect($('docx-local-copy-label').textContent).toBe('本次会话刚上传的 1 张图片：使用上传前的本地图片');
    expect($<HTMLButtonElement>('btn-export-docx').disabled).toBe(true);
  });

  it('H7 从长图入口打开也冻结同一时刻的 Markdown 与 DOM，切到 PDF 打印不混读实时编辑区', async () => {
    resetDom();
    const editorDom = document.createElement('div');
    editorDom.innerHTML = '<p>正文</p><p><img src="https://cdn.example.com/a.png"></p><p><img src="A.assets/b.png"></p>';
    markdown = '![一](https://cdn.example.com/a.png)\n\n![二](A.assets/b.png)';
    vi.spyOn(bridge, 'supportsArticleImage').mockReturnValue(true);
    vi.spyOn(bridge, 'renderArticlePng').mockRejectedValue(new Error('测试不渲染真实长图'));
    vi.spyOn(bridge, 'cancelArticlePng').mockResolvedValue(undefined);
    const readImageBase64 = vi.spyOn(bridge, 'readImageBase64').mockResolvedValue({ mime: 'image/png', base64: 'AAAA' });
    initDialog({ isSourceMode: () => false, getEditorDom: () => editorDom });
    openPublishDialog('image');
    expect($('pub-pane-image').classList.contains('hidden')).toBe(false);
    // 迟到回填后：实时正文与实时 DOM 都换成带查询串的新外链
    markdown = '![一](https://cdn.example.com/a.png?freeze)\n\n![二](https://cdn.example.com/b.png?other)';
    editorDom.innerHTML = '<p>正文</p><p><img src="https://cdn.example.com/a.png?freeze"></p><p><img src="https://cdn.example.com/b.png?other"></p>';
    const print = vi.spyOn(window, 'print').mockImplementation(() => {});
    await handleExportPdf();
    const printRoot = document.getElementById('publish-print');
    expect(printRoot).not.toBeNull();
    const srcs = [...printRoot!.querySelectorAll('img')].map(img => img.getAttribute('src') || '');
    expect(srcs).toContain('https://cdn.example.com/a.png');
    expect(srcs).toContain('data:image/png;base64,AAAA');
    expect(srcs.some(src => src.includes('freeze') || src.includes('other'))).toBe(false);
    expect(print).toHaveBeenCalled();
    expect(toast).toHaveBeenCalledWith('有 1 张外链图片需要联网才能显示');
    expect(readImageBase64).toHaveBeenCalledWith('/A/A.assets/b.png');
    expect(readImageBase64.mock.calls.every(call => !String(call[0]).includes('freeze') && !String(call[0]).includes('other'))).toBe(true);
    window.dispatchEvent(new Event('afterprint'));
  });

  it('H7 只有用户明确点击整理排版（重新采集）后才更新发布快照', async () => {
    resetDom();
    markdown = '第一版正文';
    initDialog();
    openPublishDialog('wechat');
    expect($('pub-preview').innerHTML).toContain('第一版正文');
    markdown = '第二版正文';
    const platform = $<HTMLSelectElement>('pub-platform');
    platform.value = 'zhihu';
    platform.dispatchEvent(new Event('change'));
    await settle();
    // 普通切换平台不会重新采集实时正文
    expect($('pub-preview').innerHTML).toContain('第一版正文');
    expect($('pub-preview').innerHTML).not.toContain('第二版正文');
    // 明确触发重新采集后，平台切换才会显示新正文
    recapturePublishSnapshot();
    await settle();
    expect($('pub-preview').innerHTML).toContain('第二版正文');
  });
});
