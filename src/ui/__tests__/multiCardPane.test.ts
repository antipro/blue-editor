import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { destroyMultiCardPane, initMultiCardPane, mountMultiCardPane, updateMultiCardSource } from '../multiCardPane';

const io = {
  showToast: vi.fn(),
  pickExportDir: vi.fn(async (): Promise<string | null> => 'D:\\卡片\\'),
  listDir: vi.fn(async (_dir: string) => ({ dirs: [] as { name: string }[], files: [] as { name: string }[] })),
  createDir: vi.fn(async (dir: string, name: string) => navigator.platform === 'Win32' ? `${dir}\\${name}`.replace(/\\+/g, '\\') : `${dir}/${name}`),
  writeBinaryFile: vi.fn(async (_path: string, _bytes: Uint8Array) => {}),
  pickSavePath: vi.fn(async (): Promise<string | null> => '/tmp/当前页.png'),
  copyPngBlob: vi.fn(async (_blob: Blob) => {}),
};
const source = { title: '文稿', markdown: '# 标题\n导语\n## 第二节\n正文\n---\n结尾\n![图](a.png)', skin: 'paper' };
const btn = (name: string) => document.querySelector<HTMLButtonElement>(`.mc-${name}`)!;
const pages = () => document.querySelectorAll<HTMLButtonElement>('.mc-pages button');
const cover = () => document.querySelector<HTMLInputElement>('input[type=checkbox]')!;
const status = () => document.querySelector('.mc-status')?.textContent || '';
let charWidth = 24;
const mode = (value: string) => {
  const select = document.querySelector('select')!;
  select.value = value;
  select.dispatchEvent(new Event('change'));
};

beforeEach(() => {
  vi.spyOn(navigator, 'platform', 'get').mockReturnValue('Win32');
  charWidth = 24;
  const ctx = new Proxy({
    createLinearGradient: () => ({ addColorStop() {} }),
    measureText: (text: string) => ({ width: text.length * charWidth }),
  }, { get: (obj, key) => Reflect.get(obj, key) ?? (() => {}) });
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(ctx as unknown as CanvasRenderingContext2D);
  vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation(cb => cb(new Blob(['png'], { type: 'image/png' })));
  initMultiCardPane(io);
  mountMultiCardPane(document.body);
  updateMultiCardSource(source);
});

afterEach(() => {
  destroyMultiCardPane();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

describe('多页卡片面板', () => {
  it('挂载后仅创建一张预览，切换方式与封面即时重排，重复挂载不会叠加', () => {
    expect(document.querySelectorAll('canvas')).toHaveLength(1);
    expect(document.querySelector('.mc-status')?.textContent).toContain('1 处');
    expect(pages()).toHaveLength(2);
    mode('heading');
    expect(pages()).toHaveLength(3);
    expect(btn('all').textContent).toBe('批量导出全部 3 张');
    cover().click();
    expect(pages()).toHaveLength(2);
    expect(pages()[0].textContent).toBe('1');
    mode('auto');
    expect(pages()).toHaveLength(1);
    mode('hr');
    expect(pages()).toHaveLength(2);
    mountMultiCardPane(document.body);
    expect(document.querySelectorAll('.multi-card')).toHaveLength(1);
    destroyMultiCardPane();
    expect(document.querySelector('canvas')).toBeNull();
  });

  it('首页、尾页不可越界，点击页码可切换，署名编辑保留当前页', () => {
    mode('hr');
    expect(btn('prev').disabled).toBe(true);
    btn('prev').click();
    btn('next').click();
    expect(pages()[1].getAttribute('aria-current')).toBe('page');
    pages()[2].click();
    expect(btn('next').disabled).toBe(true);
    btn('next').click();
    const input = document.querySelector<HTMLInputElement>('input[type=text]')!;
    input.value = '山水';
    input.dispatchEvent(new Event('input'));
    expect(pages()[2].getAttribute('aria-current')).toBe('page');
    btn('prev').click();
    expect(pages()[1].getAttribute('aria-current')).toBe('page');
  });

  it('复制和另存为均使用点击时选中的页', async () => {
    btn('next').click();
    btn('copy').click();
    await vi.waitFor(() => expect(io.showToast).toHaveBeenCalledWith('已复制第 2 页'));
    expect(io.copyPngBlob.mock.calls[0][0]).toMatchObject({ type: 'image/png', size: 3 });
    btn('save').click();
    btn('prev').click();
    await vi.waitFor(() => expect(io.writeBinaryFile).toHaveBeenCalledOnce());
    expect(io.pickSavePath).toHaveBeenCalledWith('标题-02.png', 'PNG 图片', 'png');
    const [path, bytes] = io.writeBinaryFile.mock.calls[0];
    expect(path).toBe('/tmp/当前页.png');
    expect(Array.from(bytes)).toEqual([112, 110, 103]);
  });

  it('按顺序逐张写入，防止重复点击，上一张写完才渲染下一张', async () => {
    mode('heading');
    let resume!: () => void;
    io.writeBinaryFile.mockImplementationOnce(() => new Promise<void>(resolve => { resume = resolve; }));
    btn('all').click();
    btn('all').click();
    await vi.waitFor(() => expect(io.writeBinaryFile).toHaveBeenCalledOnce());
    expect(HTMLCanvasElement.prototype.toBlob).toHaveBeenCalledOnce();
    expect(io.pickExportDir).toHaveBeenCalledOnce();
    resume();
    await vi.waitFor(() => expect(io.showToast).toHaveBeenCalledWith('已导出 3 张卡片到「标题-图文卡片」'));
    expect(io.listDir).toHaveBeenCalledWith('D:\\卡片\\');
    expect(io.createDir).toHaveBeenCalledWith('D:\\卡片\\', '标题-图文卡片');
    expect(io.writeBinaryFile.mock.calls.map(([path]) => path)).toEqual(['D:\\卡片\\标题-图文卡片\\标题-01.png', 'D:\\卡片\\标题-图文卡片\\标题-02.png', 'D:\\卡片\\标题-图文卡片\\标题-03.png']);
    expect(btn('all').disabled).toBe(false);
  });

  it('第二张写入失败时报告页码、保留首张并停止后续写入', async () => {
    mode('hr');
    vi.spyOn(navigator, 'platform', 'get').mockReturnValue('MacIntel');
    io.pickExportDir.mockResolvedValueOnce('/tmp/cards');
    io.writeBinaryFile.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('失败'));
    btn('all').click();
    await vi.waitFor(() => expect(io.showToast).toHaveBeenCalledWith('第 2 页导出失败，已保存 1 张到「标题-图文卡片」'));
    expect(io.writeBinaryFile.mock.calls.map(([path]) => path)).toEqual(['/tmp/cards/标题-图文卡片/标题-01.png', '/tmp/cards/标题-图文卡片/标题-02.png']);
    expect(btn('all').disabled).toBe(false);
  });

  it('H1 macOS 父目录名中有反斜杠时，所有图片仍在新建子目录内', async () => {
    vi.spyOn(navigator, 'platform', 'get').mockReturnValue('MacIntel');
    const parent = '/Users/作者/甲\\乙\\';
    io.pickExportDir.mockResolvedValueOnce(parent);
    btn('all').click();
    await vi.waitFor(() => expect(io.writeBinaryFile).toHaveBeenCalledTimes(2));
    expect(io.writeBinaryFile.mock.calls.map(([path]) => path)).toEqual([
      `${parent}/标题-图文卡片/标题-01.png`, `${parent}/标题-图文卡片/标题-02.png`,
    ]);
  });

  it('H1 枚举时空目录，创建前连续被其他实例占用时只写入第三个目录', async () => {
    io.createDir.mockRejectedValueOnce('已存在同名文件夹').mockRejectedValueOnce(new Error('已存在同名文件夹'));
    btn('all').click();
    await vi.waitFor(() => expect(io.showToast).toHaveBeenCalledWith('已导出 2 张卡片到「标题-图文卡片-3」'));
    expect(io.createDir.mock.calls.map(([, name]) => name)).toEqual(['标题-图文卡片', '标题-图文卡片-2', '标题-图文卡片-3']);
    expect(io.writeBinaryFile.mock.calls.map(([path]) => path)).toEqual([
      'D:\\卡片\\标题-图文卡片-3\\标题-01.png', 'D:\\卡片\\标题-图文卡片-3\\标题-02.png',
    ]);
  });

  it('H1 已有两批和同名旧尾页，创建时遇到重名也继续顺延，不写入旧目录', async () => {
    vi.spyOn(navigator, 'platform', 'get').mockReturnValue('MacIntel');
    io.pickExportDir.mockResolvedValueOnce('/tmp');
    io.listDir.mockResolvedValueOnce({ dirs: [{ name: '标题-图文卡片' }, { name: '标题-图文卡片-2' }], files: [{ name: '标题-03.png' }] });
    io.createDir.mockRejectedValueOnce('已存在同名文件夹');
    btn('all').click();
    await vi.waitFor(() => expect(io.showToast).toHaveBeenCalledWith('已导出 2 张卡片到「标题-图文卡片-4」'));
    expect(io.createDir.mock.calls).toEqual([['/tmp', '标题-图文卡片-3'], ['/tmp', '标题-图文卡片-4']]);
    expect(io.writeBinaryFile.mock.calls.map(([path]) => path)).toEqual(['/tmp/标题-图文卡片-4/标题-01.png', '/tmp/标题-图文卡片-4/标题-02.png']);
  });

  it('H1 创建失败不会退回父目录写入', async () => {
    io.createDir.mockRejectedValueOnce('无权限');
    btn('all').click();
    await vi.waitFor(() => expect(io.showToast).toHaveBeenCalledWith(expect.stringContaining('无法新建')));
    expect(io.writeBinaryFile).not.toHaveBeenCalled();
    expect(btn('all').disabled).toBe(false);
  });

  it('取消选择路径或关闭面板后不会继续写文件', async () => {
    io.pickSavePath.mockResolvedValueOnce(null);
    btn('save').click();
    await vi.waitFor(() => expect(btn('all').disabled).toBe(false));
    btn('all').click();
    destroyMultiCardPane();
    await Promise.resolve();
    expect(io.writeBinaryFile).not.toHaveBeenCalled();
    expect(io.showToast).not.toHaveBeenCalled();
  });

  it('同一份稿件切换皮肤时停留在当前页，换成另一篇稿件回到第 1 页', () => {
    mode('hr');
    expect(pages()).toHaveLength(3);
    pages()[2].click();
    expect(pages()[2].getAttribute('aria-current')).toBe('page');
    expect(status()).toContain('第 3 页');

    updateMultiCardSource({ ...source, skin: 'porcelain' });
    expect(pages()).toHaveLength(3);
    expect(pages()[2].getAttribute('aria-current')).toBe('page');
    expect(status()).toContain('第 3 页');

    updateMultiCardSource({ ...source, title: '另一篇', markdown: '# 另一篇\n正文', skin: 'porcelain' });
    expect(pages()[0].getAttribute('aria-current')).toBe('page');
    expect(status()).toContain('第 1 页');

    pages()[1].click();
    updateMultiCardSource({ ...source, markdown: source.markdown + '\n新增正文', skin: 'porcelain' });
    expect(pages()[0].getAttribute('aria-current')).toBe('page');
    expect(status()).toContain('第 1 页');
  });

  it('两份同名同内容稿件按 docKey 区分，不会互相沿用页码；未传 docKey 时仍按标题和正文判断', () => {
    mode('hr');
    expect(pages()).toHaveLength(3);
    pages()[2].click();
    expect(status()).toContain('第 3 页');

    // 同 docKey 只换皮肤保留当前页
    updateMultiCardSource({ ...source, docKey: '/A/同名.md', skin: 'porcelain' });
    expect(status()).toContain('第 3 页');
    // 不同目录下同名同内容：docKey 不同必须回到第 1 页
    updateMultiCardSource({ ...source, docKey: '/B/同名.md', skin: 'porcelain' });
    expect(pages()[0].getAttribute('aria-current')).toBe('page');
    expect(status()).toContain('第 1 页');
    // 未传 docKey 的旧调用仍按标题 + 正文判断同稿
    pages()[2].click();
    expect(status()).toContain('第 3 页');
    updateMultiCardSource({ ...source, skin: 'porcelain' });
    expect(status()).toContain('第 3 页');
  });

  it('新皮肤排版页数变少时安全停在最后一页', () => {
    const body = Array.from({ length: 6 }, (_, i) => `第${i + 1}段${'内容'.repeat(31)}`).join('\n\n');
    const longMarkdown = `# 标题\n\n${body}`;
    charWidth = 48;
    updateMultiCardSource({ title: '长文', markdown: longMarkdown, skin: 'paper' });
    const before = pages().length;
    expect(before).toBeGreaterThan(2);
    pages()[before - 1].click();
    expect(status()).toContain(`第 ${before} 页`);

    charWidth = 8;
    updateMultiCardSource({ title: '长文', markdown: longMarkdown, skin: 'porcelain' });
    const after = pages().length;
    expect(after).toBeLessThan(before);
    expect(pages()[after - 1].getAttribute('aria-current')).toBe('page');
    expect(status()).toContain(`第 ${after} 页`);
  });

  it('封面标题超过 5 行时状态栏显示提示，关闭封面后不显示', () => {
    expect(status()).not.toContain('封面标题过长');
    updateMultiCardSource({ title: '长标题', markdown: `# ${'甲'.repeat(141)}\n\n正文`, skin: 'paper' });
    expect(status()).toContain('封面标题过长，已省略部分文字');
    expect(status()).toContain('第 1 页');
    cover().click();
    expect(status()).not.toContain('封面标题过长');
  });
});
