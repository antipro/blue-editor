import { errorCode } from './largeFile';
import { isSamePath, normalizeLegacyDriveRoot } from './paths';

export interface LastSession {
  workspaceDir: string | null;
  files: string[];
  activePath: string | null;
}

export const SESSION_MAX_FILES = 20;
export const SESSION_RESTORE_TIMEOUT_MS = 3000;
export const SESSION_RESTORE_BUDGET_MS = SESSION_RESTORE_TIMEOUT_MS * 2;

function absolute(path: unknown): path is string {
  return typeof path === 'string' && !path.includes('\0') &&
    /^(?:[a-z]:[\\/]|\/(?!\/)|[\\/]{2}[^\\/]+[\\/][^\\/]+)/i.test(path);
}

export function normalizeSession(raw: unknown): LastSession {
  const input = (raw ?? {}) as Partial<LastSession>;
  const dir = typeof input.workspaceDir === 'string' ? normalizeLegacyDriveRoot(input.workspaceDir) : null;
  const files: string[] = [];
  for (const path of Array.isArray(input.files) ? input.files : []) {
    if (!absolute(path) || !/\.(md|markdown|mdown|txt)$/i.test(path)) continue;
    if (!files.some(file => isSamePath(file, path))) files.push(path);
    if (files.length === SESSION_MAX_FILES) break;
  }
  const active = input.activePath;
  return {
    workspaceDir: absolute(dir) ? dir : null,
    files,
    activePath: absolute(active) ? files.find(file => isSamePath(file, active)) ?? null : null,
  };
}

export function sameSession(a: LastSession | null, b: LastSession): boolean {
  return !!a && a.workspaceDir === b.workspaceDir && a.activePath === b.activePath &&
    a.files.length === b.files.length && a.files.every((path, i) => path === b.files[i]);
}

export function chooseActiveTab<T extends { path: string | null }>(
  tabs: T[], external: T | null, previous?: string | null
): T | undefined {
  return external ?? tabs.find(tab => isSamePath(tab.path, previous)) ?? tabs[0];
}

export function restoreSetting(on: boolean) {
  return on ? { restoreSession: true } : { restoreSession: false, lastSession: null };
}

export function createSessionSaver(save: (session: LastSession) => Promise<boolean>) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let pending: LastSession | null = null;
  let saved: LastSession | null = null;
  let running: Promise<void> | null = null;
  let paused = false;
  let generation = 0;

  function cancel() {
    clearTimeout(timer);
    pending = saved = null;
    generation++;
  }

  async function flush(): Promise<void> {
    clearTimeout(timer);
    // 每次等待后重新取最新快照，多个同时调用的刷新也不能并发写入。
    while (running || (!paused && pending)) {
      if (running) {
        await running;
        continue;
      }
      const next = pending!;
      pending = null;
      if (sameSession(saved, next)) continue;
      const version = generation;
      running = save(next).then(ok => {
        if (ok && generation === version) saved = next;
      }).catch(err => console.warn('未能保存上次会话', err)).finally(() => { running = null; });
    }
  }

  return {
    cancel, flush,
    pause() { paused = true; cancel(); },
    resume(previous: LastSession | null = null) { saved = previous; paused = false; },
    schedule(next: LastSession) {
      if (paused) return;
      pending = next;
      clearTimeout(timer);
      timer = setTimeout(() => void flush(), 300);
    },
  };
}

export type ReadResult<T> = { status: 'ok'; value: T } | { status: 'not_found' | 'timeout_or_error' | 'large_skipped' | 'too_large' };

export function isMissingFileError(err: unknown): boolean {
  const code = errorCode(err);
  if (code) return code === 'MISSING';
  return /\bENOENT\b|\bnot_found\b|no such file|\(os error [23]\)/i.test(String(err));
}

export async function readWithTimeout<T>(read: () => Promise<T>, onTimeout?: () => void, timeoutMs = SESSION_RESTORE_TIMEOUT_MS): Promise<ReadResult<T>> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => { onTimeout?.(); reject(new Error('读取超时')); }, timeoutMs);
    });
    return { status: 'ok', value: await Promise.race([read(), timeout]) };
  } catch (err) {
    const code = errorCode(err);
    if (code === 'TOO_LARGE') return { status: 'too_large' };
    if (code === 'LARGE_FILE') return { status: 'large_skipped' };
    return { status: isMissingFileError(err) ? 'not_found' : 'timeout_or_error' };
  } finally {
    clearTimeout(timer);
  }
}

export async function readSessionFiles<T>(paths: string[], read: (path: string, smallOnly?: boolean) => Promise<T>, active?: string | null) {
  const results: ReadResult<T>[] = [];
  const deadline = Date.now() + SESSION_RESTORE_BUDGET_MS;
  for (const path of paths) {
    const remaining = deadline - Date.now();
    results.push(remaining <= 0 ? { status: 'timeout_or_error' } : await readWithTimeout(
      () => isSamePath(active, path) ? read(path) : read(path, true), undefined,
      Math.min(SESSION_RESTORE_TIMEOUT_MS, remaining)));
  }
  return results;
}

export function shouldSaveAfterRestore(results: ReadResult<unknown>[], externalOpened: boolean): boolean {
  // 单个网络盘暂时不可用时也不主动删掉它的记录，等用户下次操作。
  if (results.some(r => r.status === 'large_skipped' || r.status === 'too_large')) return false;
  return externalOpened || (results.some(r => r.status === 'not_found') &&
    !results.some(r => r.status === 'timeout_or_error'));
}
