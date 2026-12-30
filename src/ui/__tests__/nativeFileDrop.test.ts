import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { bridge, type ClassifiedDroppedPath, type NativeDragDropPayload } from '../../services/bridge';
import { initNativeFileDrop } from '../nativeFileDrop';

const markdown = (path: string): ClassifiedDroppedPath => ({ path, kind: 'markdown' });
const classify = vi.fn(async (paths: string[]): Promise<ClassifiedDroppedPath[]> => paths.map(markdown));
const openFile = vi.fn(async (_path: string): Promise<unknown> => undefined);
const openDir = vi.fn(async (_path: string) => {});
const toast = vi.fn();
const insertImages = vi.fn(async (_paths: string[]) => {});
let imageTarget = 0;
const unsubscribe = vi.fn();
let emit: (event: NativeDragDropPayload) => void;
let destroy: () => void;
let overlay: HTMLElement;
const enter = () => emit({ type: 'enter', paths: ['a.md'] });
const drop = (...paths: string[]) => emit({ type: 'drop', paths });
function dialog() {
  const el = document.createElement('dialog');
  document.body.append(el);
  el.open = true;
  return el;
}

beforeEach(async () => {
  vi.useFakeTimers();
  destroy = await initNativeFileDrop({
    onNativeFileDrop: async handler => {
      emit = handler;
      return unsubscribe;
    },
    classifyDroppedPaths: classify,
    openWorkspaceDir: openDir,
    openFileByPath: openFile,
    insertDroppedImages: insertImages,
    getImageTarget: () => imageTarget,
    showToast: toast,
  });
  overlay = document.querySelector('.native-drop-overlay')!;
});

afterEach(() => {
  destroy();
  document.body.replaceChildren();
  vi.clearAllMocks();
  vi.useRealTimers();
});

describe('原生拖放提示', () => {
  it('没有路径时不显示也不分类', async () => {
    expect(overlay.hidden).toBe(true);
    emit({ type: 'enter' });
    emit({ type: 'enter', paths: [] });
    expect(overlay.hidden).toBe(true);
    enter();
    await drop();
    await drop('');
    expect(overlay.hidden).toBe(true);
    expect(classify).not.toHaveBeenCalled();
  });

  it('连续经过只延长提示，超时不再显示，但仍能松开打开', async () => {
    enter();
    for (let i = 0; i < 3; i++) {
      vi.advanceTimersByTime(2900);
      emit({ type: 'over' });
      expect(overlay.hidden).toBe(false);
    }
    vi.advanceTimersByTime(3000);
    emit({ type: 'over' });
    expect(overlay.hidden).toBe(true);
    expect(classify).not.toHaveBeenCalled();
    await drop('a.md');
    expect(openFile).toHaveBeenCalledOnce();
  });

  it('移出、失焦、页面切换和弹窗出现都立即清理', async () => {
    for (const cancel of [
      () => emit({ type: 'leave' }),
      () => window.dispatchEvent(new Event('blur')),
      () => document.dispatchEvent(new Event('visibilitychange')),
      dialog,
    ]) {
      enter();
      expect(overlay.hidden).toBe(false);
      cancel();
      await Promise.resolve();
      expect(overlay.hidden).toBe(true);
    }
  });

  it('内部拖拽不拦截，结束后恢复', async () => {
    const event = new Event('dragstart', { cancelable: true, bubbles: true });
    document.body.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(false);
    enter();
    await drop('a.md');
    expect(overlay.hidden).toBe(true);
    expect(classify).not.toHaveBeenCalled();
    document.dispatchEvent(new Event('dragend'));
    await drop('a.md');
    expect(openFile).toHaveBeenCalledOnce();
  });

  it('分类前已经隐藏，异常后下一批仍可打开', async () => {
    enter();
    classify.mockRejectedValueOnce(new Error());
    const task = drop('a');
    expect(overlay.hidden).toBe(true);
    await task;
    expect(toast).toHaveBeenCalledWith('无法访问拖入的文件或文件夹');
    await drop('b');
    expect(openFile).toHaveBeenCalledOnce();
  });

  it('销毁时停止监听、计时和正在等待分类的批次', async () => {
    const task = drop('a');
    destroy();
    await task;
    enter();
    expect(overlay.isConnected).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
    expect(unsubscribe).toHaveBeenCalledOnce();
    expect(openFile).not.toHaveBeenCalled();
  });

  it('浏览器模式无需原生接口', async () => {
    expect(await bridge.classifyDroppedPaths(['a'])).toEqual([]);
    const off = await bridge.onNativeFileDrop(vi.fn());
    expect(off).not.toThrow();
  });
});

describe('从资源管理器拖入图片', () => {
  const image = (path: string): ClassifiedDroppedPath => ({ path, kind: 'image' });

  it('纯图片只交给编辑器，按拖入顺序去重', async () => {
    enter();
    expect(overlay.textContent).toBe('松开以打开文档、文件夹或插入图片');
    classify.mockResolvedValueOnce(['C:/a.png', 'c:\\a.png', 'B.jpg'].map(image));
    await drop('图片');
    expect(insertImages).toHaveBeenCalledExactlyOnceWith(['C:/a.png', 'B.jpg']);
    expect(openFile).not.toHaveBeenCalled();
    expect(openDir).not.toHaveBeenCalled();
  });

  it('混入文档时先打开文档，提示图片单独拖入', async () => {
    classify.mockResolvedValueOnce([image('a.png'), markdown('b.md')]);
    await drop('a.png', 'b.md');
    expect(openFile).toHaveBeenCalledOnce();
    expect(insertImages).not.toHaveBeenCalled();
    expect(toast).toHaveBeenCalledWith('图片请单独拖入要插入的文档');
  });

  it('有无法访问的项目、超过上限或分类时切换文档，都提示后停止', async () => {
    classify.mockResolvedValueOnce([image('a.png'), { path: 'b', kind: 'unavailable' }]);
    await drop('a.png', 'b');
    expect(toast).toHaveBeenLastCalledWith(expect.stringContaining('无法访问'));
    const batch = Array.from({ length: 21 }, (_, i) => `${i}.png`);
    classify.mockResolvedValueOnce(batch.map(image));
    await drop(...batch);
    expect(toast).toHaveBeenLastCalledWith(expect.stringContaining('20 张'));
    classify.mockResolvedValueOnce([image('a.png')]);
    const task = drop('a.png');
    imageTarget++;
    await task;
    expect(toast).toHaveBeenLastCalledWith(expect.stringContaining('文档已切换'));
    expect(insertImages).not.toHaveBeenCalled();
  });

  it('插入失败时提示并允许下一次重试', async () => {
    classify.mockResolvedValueOnce([image('a.png')]).mockResolvedValueOnce([image('b.png')]);
    insertImages.mockRejectedValueOnce(new Error('插入失败'));
    await drop('a.png');
    expect(toast).toHaveBeenCalledWith('图片未能插入，请重试');
    await drop('b.png');
    expect(insertImages).toHaveBeenLastCalledWith(['b.png']);
  });
});

describe('顺序打开拖入的项目', () => {
  it('弹窗已打开或分类期间打开都静默停止', async () => {
    const dlg = dialog();
    enter();
    await drop('a');
    expect(overlay.hidden).toBe(true);
    expect(classify).not.toHaveBeenCalled();
    dlg.open = false;
    const task = drop('a');
    dlg.open = true;
    await task;
    expect(openFile).not.toHaveBeenCalled();
    expect(toast).not.toHaveBeenCalled();
  });

  it('第一项打开时弹出对话框，不继续下一项', async () => {
    openFile.mockImplementationOnce(async () => dialog());
    await drop('a', 'b');
    expect(openFile).toHaveBeenCalledOnce();
    expect(toast).not.toHaveBeenCalled();
  });

  it('混合拖放先等首个目录打开，文档去重后逐一打开，只汇总一次', async () => {
    const order: string[] = [];
    classify.mockResolvedValueOnce([
      markdown('C:/a.md'), { path: 'dir', kind: 'directory' }, markdown('C:\\a.md'),
      { path: 'other', kind: 'directory' }, { path: 'p', kind: 'image' },
      { path: 'x', kind: 'unavailable' }, markdown('b.txt'), { path: 'z', kind: 'unsupported' },
    ]);
    openDir.mockImplementationOnce(async path => { await Promise.resolve(); order.push(path); });
    openFile.mockImplementationOnce(async path => { await Promise.resolve(); order.push(path); });
    openFile.mockImplementationOnce(async path => order.push(path));
    await drop('mixed');
    expect(order).toEqual(['dir', 'C:/a.md', 'b.txt']);
    expect(openDir).toHaveBeenCalledOnce();
    expect(toast).toHaveBeenCalledOnce();
    expect(insertImages).not.toHaveBeenCalled();
    expect(toast).toHaveBeenCalledWith('已打开第一个文件夹，其余 1 个文件夹未切换；图片请单独拖入要插入的文档；已跳过 2 个不支持或无法访问的项目');
  });

  it('超过 100 项不分类，正好 100 项只打开前 20 个不同文档', async () => {
    const paths = Array.from({ length: 100 }, (_, i) => `${i}.md`);
    await drop(...paths, 'a');
    expect(classify).not.toHaveBeenCalled();
    expect(toast).toHaveBeenCalledWith('一次拖入的项目太多，请分批打开');
    await drop(...paths);
    expect(openFile.mock.calls.map(([path]) => path)).toEqual(paths.slice(0, 20));
    expect(toast).toHaveBeenLastCalledWith('单次最多打开 20 个文档，其余已跳过');
  });

  it('单项异常或返回空值不影响后续文档', async () => {
    openFile.mockRejectedValueOnce(new Error()).mockResolvedValueOnce(null);
    await drop('a', 'b', 'c');
    expect(openFile.mock.calls.map(([path]) => path)).toEqual(['a', 'b', 'c']);
    expect(toast).toHaveBeenCalledWith('2 个文档未能打开');
  });

  it.each([
    ['unsupported', '支持拖入 Markdown、文本文件、文件夹或图片'],
    ['unavailable', '无法访问拖入的文件或文件夹'],
  ] as const)('%s 给出对应提示', async (kind, message) => {
    classify.mockResolvedValueOnce([{ path: 'a', kind }]);
    await drop('a');
    expect(toast).toHaveBeenCalledWith(message);
    expect(openFile).not.toHaveBeenCalled();
  });

  it('上一批未完成不交叉处理', async () => {
    const first = drop('a');
    await drop('b');
    await first;
    expect(classify).toHaveBeenCalledOnce();
    expect(openFile.mock.calls[0][0]).toBe('a');
  });
});
