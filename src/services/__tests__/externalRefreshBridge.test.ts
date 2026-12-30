// 外部文件与目录树自动刷新的桥接层：命令名、参数、响应形状、事件订阅与浏览器降级

import { afterEach, describe, expect, it, vi } from 'vitest';

const invokeMock = vi.fn();
const listenMock = vi.fn();

vi.mock('@tauri-apps/api/core', () => ({
  invoke: (...args: unknown[]) => invokeMock(...args),
  convertFileSrc: (path: string) => path,
}));
vi.mock('@tauri-apps/api/event', () => ({
  listen: (...args: unknown[]) => listenMock(...args),
}));
vi.mock('@tauri-apps/api/webview', () => ({
  getCurrentWebview: () => ({ onDragDropEvent: async () => () => {} }),
}));
vi.mock('@tauri-apps/api/window', () => ({
  getCurrentWindow: () => ({}),
}));
vi.mock('@tauri-apps/plugin-dialog', () => ({ open: vi.fn(), save: vi.fn() }));
vi.mock('@tauri-apps/plugin-opener', () => ({ openUrl: vi.fn(), revealItemInDir: vi.fn() }));

import { bridge } from '../bridge';

function enterDesktop(): void {
  (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
}

afterEach(() => {
  delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
  invokeMock.mockReset();
  listenMock.mockReset();
});

describe('syncWatchedDirs', () => {
  it('桌面端把完整目标 { root, dirs } 交给 sync_watched_dirs 并返回 { watched, failed }', async () => {
    enterDesktop();
    invokeMock.mockResolvedValue({ watched: ['C:/notes', 'C:/notes/a'], failed: ['C:/notes/b'] });
    const resp = await bridge.syncWatchedDirs('C:/notes', ['C:/notes', 'C:/notes/a', 'C:/notes/b']);
    expect(invokeMock).toHaveBeenCalledWith('sync_watched_dirs', {
      root: 'C:/notes',
      dirs: ['C:/notes', 'C:/notes/a', 'C:/notes/b'],
    });
    expect(resp).toEqual({ watched: ['C:/notes', 'C:/notes/a'], failed: ['C:/notes/b'] });
  });

  it('关闭工作区发送空目标 { root: null, dirs: [] }', async () => {
    enterDesktop();
    invokeMock.mockResolvedValue({ watched: [], failed: [] });
    const resp = await bridge.syncWatchedDirs(null, []);
    expect(invokeMock).toHaveBeenCalledWith('sync_watched_dirs', { root: null, dirs: [] });
    expect(resp).toEqual({ watched: [], failed: [] });
  });

  it('后端拒绝时原样抛出错误码，调用方据此重试', async () => {
    enterDesktop();
    invokeMock.mockRejectedValue('[INVALID_PATH] 目录路径无效');
    await expect(bridge.syncWatchedDirs('/notes', ['/notes/a'])).rejects.toBe('[INVALID_PATH] 目录路径无效');
    invokeMock.mockReset();
    invokeMock.mockRejectedValue('[WATCH_FAILED] 无法更新目录监听');
    await expect(bridge.syncWatchedDirs('/notes', ['/notes'])).rejects.toBe('[WATCH_FAILED] 无法更新目录监听');
  });

  it('响应缺字段时安全兜底为两个数组，不把 undefined 交给上层', async () => {
    enterDesktop();
    invokeMock.mockResolvedValue({ watched: ['/notes', 2], failed: null });
    await expect(bridge.syncWatchedDirs('/notes', ['/notes'])).resolves.toEqual({ watched: ['/notes'], failed: [] });
    invokeMock.mockResolvedValue(undefined);
    await expect(bridge.syncWatchedDirs('/notes', ['/notes'])).resolves.toEqual({ watched: [], failed: [] });
  });

  it('浏览器模式返回空数组对象且不调用 invoke', async () => {
    const resp = await bridge.syncWatchedDirs('/notes', ['/notes', '/notes/a']);
    expect(resp).toEqual({ watched: [], failed: [] });
    expect(invokeMock).not.toHaveBeenCalled();
  });
});

describe('onWorkspaceDirsChanged', () => {
  it('桌面端订阅 workspace-dirs-changed 并把 ev.payload 交给回调，返回取消函数', async () => {
    enterDesktop();
    const unlisten = vi.fn();
    listenMock.mockResolvedValue(unlisten);
    const received: unknown[] = [];
    const stop = await bridge.onWorkspaceDirsChanged(ev => received.push(ev));
    expect(listenMock).toHaveBeenCalledWith('workspace-dirs-changed', expect.any(Function));
    const handler = listenMock.mock.calls[0][1] as (ev: { payload: unknown }) => void;
    const payload = { root: 'C:/notes', dirs: ['C:/notes', 'C:/notes/a'], timestamp: 1798000000000 };
    handler({ payload });
    expect(received).toEqual([payload]);
    expect(typeof stop).toBe('function');
    stop();
    expect(unlisten).toHaveBeenCalledOnce();
  });

  it('浏览器模式返回空清理函数且不订阅也不调用 invoke', async () => {
    const stop = await bridge.onWorkspaceDirsChanged(() => {});
    expect(typeof stop).toBe('function');
    expect(stop()).toBeUndefined();
    expect(listenMock).not.toHaveBeenCalled();
    expect(invokeMock).not.toHaveBeenCalled();
  });
});

describe('statFileFingerprint', () => {
  it('参数固定为 { path }，三种合法响应原样返回', async () => {
    enterDesktop();
    const shapes = [
      { exists: true, fingerprint: 'da39a3ee5e6b4b0d3255bfef95601890afd80709', diskBytes: 0, tooLarge: false },
      { exists: false, fingerprint: null, diskBytes: 0, tooLarge: false },
      { exists: true, fingerprint: null, diskBytes: 10000001, tooLarge: true },
    ];
    for (const shape of shapes) {
      invokeMock.mockResolvedValueOnce(shape);
      await expect(bridge.statFileFingerprint('C:/notes/a.md')).resolves.toEqual(shape);
    }
    expect(invokeMock).toHaveBeenCalledTimes(3);
    for (const call of invokeMock.mock.calls) {
      expect(call).toEqual(['stat_file_fingerprint', { path: 'C:/notes/a.md' }]);
    }
  });

  it.each([
    ['[INVALID_PATH] 文件路径无效'],
    ['[UNSUPPORTED] 仅支持打开 Markdown / 文本文件'],
    ['[NOT_FILE] 只能读取普通文件'],
    ['[READ_FAILED] 无法核对磁盘文件'],
    ['[FILE_CHANGED] 文件正在变化，请稍后再试'],
  ])('后端拒绝 %s 时原样抛给调用方，由调用方保留保护而不当作删除', async (code) => {
    enterDesktop();
    invokeMock.mockRejectedValue(code);
    await expect(bridge.statFileFingerprint('C:/notes/a.md')).rejects.toBe(code);
  });

  it.each([
    null,
    undefined,
    {},
    { exists: true, fingerprint: 'abc', diskBytes: 1 },
    { exists: 'true', fingerprint: 'abc', diskBytes: 1, tooLarge: false },
    { exists: true, fingerprint: 123, diskBytes: 1, tooLarge: false },
    { exists: true, fingerprint: null, diskBytes: 1, tooLarge: false },
    { exists: false, fingerprint: 'abc', diskBytes: 0, tooLarge: false },
    { exists: false, fingerprint: null, diskBytes: 0, tooLarge: true },
  ])('字段缺失或形状异常 %j 返回 null，绝不解释为删除或修改', async (broken) => {
    enterDesktop();
    invokeMock.mockResolvedValue(broken);
    await expect(bridge.statFileFingerprint('C:/notes/a.md')).resolves.toBeNull();
  });

  it('浏览器模式返回 null 且不调用 invoke', async () => {
    await expect(bridge.statFileFingerprint('C:/notes/a.md')).resolves.toBeNull();
    expect(invokeMock).not.toHaveBeenCalled();
  });
});

describe('旧接口保持兼容', () => {
  it('watch_file / unwatch_file 参数不变，失败仍静默吸收', async () => {
    enterDesktop();
    invokeMock.mockResolvedValue(null);
    await bridge.watchFile('C:/notes/a.md');
    await bridge.unwatchFile('C:/notes/a.md');
    expect(invokeMock.mock.calls).toEqual([
      ['watch_file', { path: 'C:/notes/a.md' }],
      ['unwatch_file', { path: 'C:/notes/a.md' }],
    ]);
    invokeMock.mockRejectedValue(new Error('注册失败'));
    await expect(bridge.watchFile('C:/notes/a.md')).resolves.toBeUndefined();
    await expect(bridge.unwatchFile('C:/notes/a.md')).resolves.toBeUndefined();
  });

  it('file-external-changed 事件名与三字段载荷不变', async () => {
    enterDesktop();
    listenMock.mockResolvedValue(() => {});
    const received: unknown[] = [];
    await bridge.onExternalFileChanged(ev => received.push(ev));
    expect(listenMock).toHaveBeenCalledWith('file-external-changed', expect.any(Function));
    const handler = listenMock.mock.calls[0][1] as (ev: { payload: unknown }) => void;
    const payload = { path: 'C:/notes/a.md', kind: 'modified', timestamp: 1798000000000 };
    handler({ payload });
    expect(received).toEqual([payload]);
  });

  it('list_dir 参数与响应形状不变', async () => {
    enterDesktop();
    const resp = { path: 'C:/notes', dirs: [], files: [{ name: 'a.md', path: 'C:/notes/a.md' }] };
    invokeMock.mockResolvedValue(resp);
    await expect(bridge.listDir('C:/notes')).resolves.toEqual(resp);
    expect(invokeMock).toHaveBeenCalledWith('list_dir', { dir: 'C:/notes' });
  });
});

describe('statFileFingerprint 响应形状的防御性校验（L1 补齐）', () => {
  const hex40 = '0123456789abcdef0123456789abcdef01234567';
  it.each([
    ['负数字节数', { exists: true, fingerprint: hex40, diskBytes: -1, tooLarge: false }],
    ['NaN 字节数', { exists: true, fingerprint: hex40, diskBytes: Number.NaN, tooLarge: false }],
    ['无穷字节数', { exists: true, fingerprint: hex40, diskBytes: Number.POSITIVE_INFINITY, tooLarge: false }],
    ['大写十六进制指纹', { exists: true, fingerprint: 'ABCDEF0123456789abcdef0123456789abcdef01', diskBytes: 1, tooLarge: false }],
    ['39 位短指纹', { exists: true, fingerprint: 'a'.repeat(39), diskBytes: 1, tooLarge: false }],
    ['41 位长指纹', { exists: true, fingerprint: 'a'.repeat(41), diskBytes: 1, tooLarge: false }],
    ['非十六进制指纹', { exists: true, fingerprint: 'g'.repeat(40), diskBytes: 1, tooLarge: false }],
    ['超限却仍带指纹', { exists: true, fingerprint: hex40, diskBytes: 10000001, tooLarge: true }],
    ['存在且未超限却缺 tooLarge', { exists: true, fingerprint: hex40, diskBytes: 1 }],
    ['缺失却带字节数以外的矛盾字段', { exists: false, fingerprint: null, diskBytes: 0, tooLarge: true }],
  ])('%s 一律返回 null', async (_name, broken) => {
    enterDesktop();
    invokeMock.mockResolvedValue(broken);
    await expect(bridge.statFileFingerprint('C:/notes/a.md')).resolves.toBeNull();
  });

  it('40 位小写十六进制指纹与非负有限字节数原样返回', async () => {
    enterDesktop();
    const shape = { exists: true, fingerprint: hex40, diskBytes: 0, tooLarge: false };
    invokeMock.mockResolvedValue(shape);
    await expect(bridge.statFileFingerprint('C:/notes/a.md')).resolves.toEqual(shape);
    const large = { exists: true, fingerprint: null, diskBytes: 10000001, tooLarge: true };
    invokeMock.mockResolvedValue(large);
    await expect(bridge.statFileFingerprint('C:/notes/a.md')).resolves.toEqual(large);
  });
});
