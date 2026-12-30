import { bridge, type NativeDragDropPayload } from '../services/bridge';
import { errorCode } from './largeFile';
import { isSamePath } from './paths';

interface DropDeps {
  onNativeFileDrop?: typeof bridge.onNativeFileDrop;
  classifyDroppedPaths?: typeof bridge.classifyDroppedPaths;
  openWorkspaceDir: (path: string) => Promise<void>;
  openFileByPath: (path: string, canOpen: () => boolean) => Promise<unknown>;
  insertDroppedImages?: (paths: string[]) => Promise<void>;
  getImageTarget?: () => number;
  showToast: (message: string) => void;
}

export async function initNativeFileDrop(deps: DropDeps): Promise<() => void> {
  const subscribe = deps.onNativeFileDrop ?? bridge.onNativeFileDrop;
  const classify = deps.classifyDroppedPaths ?? bridge.classifyDroppedPaths;
  const overlay = document.createElement('div');
  overlay.className = 'native-drop-overlay';
  overlay.hidden = true;
  const label = document.createElement('span');
  label.textContent = '松开以打开文档、文件夹或插入图片';
  overlay.append(label);
  document.body.append(overlay);

  let internal = false;
  let processing = false;
  let disposed = false;
  let timer: number | undefined;
  const canOpen = () => !disposed && !internal && !document.querySelector('dialog[open]');
  // 只在提示可见时观察弹窗，平时编辑文档不会触发检查。
  const observer = new MutationObserver(() => {
    if (!canOpen()) hide();
  });
  function hide() {
    window.clearTimeout(timer);
    observer.disconnect();
    overlay.hidden = true;
  }
  function startDrag(e: Event) {
    internal = true;
    hide();
    queueMicrotask(() => { if (e.defaultPrevented) internal = false; });
  }
  function endDrag() {
    internal = false;
    hide();
  }

  async function openBatch(paths: string[]) {
    if (paths.length > 100) {
      deps.showToast('一次拖入的项目太多，请分批打开');
      return;
    }
    const imageTarget = deps.getImageTarget?.();
    const items = await classify(paths);
    if (!canOpen()) return;
    const dirs = items.filter(item => item.kind === 'directory');
    const files: string[] = [], images: string[] = [];
    let skipped = 0;
    for (const { path, kind } of items) {
      if (kind === 'markdown') {
        if (!files.some(file => isSamePath(file, path))) files.push(path);
      } else if (kind === 'image') {
        if (!images.some(image => isSamePath(image, path))) images.push(path);
      } else if (kind !== 'directory') skipped++;
    }
    if (!dirs.length && !files.length) {
      if (!items.length || items.every(item => item.kind === 'unavailable')) {
        deps.showToast('无法访问拖入的文件或文件夹');
      } else if (images.length && skipped) {
        deps.showToast(`有 ${skipped} 个项目不支持或无法访问，请单独拖入图片`);
      } else if (!images.length) {
        deps.showToast('支持拖入 Markdown、文本文件、文件夹或图片');
      } else if (!deps.insertDroppedImages) {
        deps.showToast('当前窗口无法插入图片，请复制后粘贴');
      } else if (images.length > 20) {
        deps.showToast('一次最多拖入 20 张图片，请分批拖入');
      } else if (imageTarget !== deps.getImageTarget?.()) {
        deps.showToast('当前文档已切换，请重新拖入图片');
      } else {
        try { await deps.insertDroppedImages(images); }
        catch { if (canOpen()) deps.showToast('图片未能插入，请重试'); }
      }
      return;
    }

    const notes: string[] = [];
    if (dirs.length) {
      try {
        await deps.openWorkspaceDir(dirs[0].path);
        if (dirs.length > 1) notes.push(`已打开第一个文件夹，其余 ${dirs.length - 1} 个文件夹未切换`);
      } catch {
        notes.push('未能打开拖入的文件夹');
      }
    }
    let failures = 0, large = 0;
    for (const file of files.slice(0, 20)) {
      if (!canOpen()) return;
      try {
        if (await deps.openFileByPath(file, canOpen) === null) failures++;
      } catch (err) {
        if (errorCode(err) === 'TOO_LARGE') large++;
        else failures++;
      }
    }
    if (large) notes.push(`已跳过 ${large} 个超过 10 MB 的文件`);
    if (files.length > 20) notes.push('单次最多打开 20 个文档，其余已跳过');
    if (failures) notes.push(`${failures} 个文档未能打开`);
    if (images.length) notes.push('图片请单独拖入要插入的文档');
    if (skipped) notes.push(`已跳过 ${skipped} 个不支持或无法访问的项目`);
    if (notes.length && canOpen()) deps.showToast(notes.join('；'));
  }

  async function handle({ type, paths }: NativeDragDropPayload) {
    if (type !== 'over') hide();
    if (processing || !canOpen()) return hide();
    if (type === 'leave') return;
    if (type === 'over') {
      if (overlay.hidden) return;
    } else {
      if (!paths?.length || !paths.some(path => path.trim())) return;
      if (type === 'drop') {
        processing = true;
        try {
          await openBatch(paths);
        } catch {
          if (canOpen()) deps.showToast('无法访问拖入的文件或文件夹');
        } finally {
          processing = false;
        }
        return;
      }
      overlay.hidden = false;
      observer.observe(document.body, { subtree: true, childList: true, attributeFilter: ['open'] });
    }
    window.clearTimeout(timer);
    timer = window.setTimeout(hide, 3000);
  }

  document.addEventListener('dragstart', startDrag, true);
  document.addEventListener('dragend', endDrag, true);
  document.addEventListener('visibilitychange', hide);
  window.addEventListener('blur', hide);
  let unsubscribe: (() => void) | undefined;
  function destroy() {
    if (disposed) return;
    disposed = true;
    hide();
    overlay.remove();
    document.removeEventListener('dragstart', startDrag, true);
    document.removeEventListener('dragend', endDrag, true);
    document.removeEventListener('visibilitychange', hide);
    window.removeEventListener('blur', hide);
    unsubscribe?.();
  }
  try {
    unsubscribe = await subscribe(handle);
    return destroy;
  } catch (err) {
    destroy();
    throw err;
  }
}
