import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as platform from '../../services/bridge';
import { bridge } from '../../services/bridge';
import { $ } from '../dom';
import {
  bindPublishDialogEvents,
  handleExportHtml,
  handleExportPdf,
  initPublishDialog,
  invalidatePublish,
  printCurrentDocument,
} from '../publishDialog';

const page = new DOMParser().parseFromString(readFileSync('index.html', 'utf8'), 'text/html');
const toast = vi.fn();
let tab: { id: string; title: string; path: string | null };
let markdown = '';

beforeEach(() => {
  document.body.replaceChildren(...page.body.cloneNode(true).childNodes);
  document.querySelectorAll('dialog').forEach((dlg) => {
    dlg.showModal = () => { dlg.open = true; };
    dlg.close = () => { dlg.open = false; dlg.dispatchEvent(new Event('close')); };
  });
  tab = { id: 'a', title: 'A.md', path: '/A/A.md' };
  markdown = '';
  toast.mockClear();
  initPublishDialog({
    getActiveTab: () => tab,
    getMarkdown: () => markdown,
    getSelectionText: () => '',
    getEditorText: () => markdown,
    getEditorJson: () => ({} as never),
    getEditorDom: () => null,
    isSourceMode: () => true,
    getSoftLineBreaks: () => true,
    getFallbackSkin: () => 'porcelain',
    showToast: toast,
  });
  bindPublishDialogEvents();
});

afterEach(() => {
  window.dispatchEvent(new Event('afterprint'));
  invalidatePublish();
  vi.useRealTimers();
  document.body.replaceChildren();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('HTML 与 PDF 导出缺图提示', () => {
  it('单文件 HTML 本地图片正常嵌入时只提示导出完成', async () => {
    markdown = '![本地](./ok.png)';
    vi.spyOn(bridge, 'readImageBase64').mockResolvedValue({ mime: 'image/png', base64: 'AAAA' });
    vi.spyOn(bridge, 'pickSaveFile').mockResolvedValue('A.html');
    vi.spyOn(bridge, 'writeBinaryFile').mockResolvedValue(undefined);
    await handleExportHtml();
    expect(toast).toHaveBeenLastCalledWith('单文件 HTML 导出完成');
  });

  it('单文件 HTML 导出同时提示本地缺图与外链图片', async () => {
    markdown = '![缺图](./missing.png)\n\n![外链](https://cdn.test/a.png)';
    vi.spyOn(bridge, 'readImageBase64').mockRejectedValue(new Error('图片超过 10 MB'));
    vi.spyOn(bridge, 'pickSaveFile').mockResolvedValue('A.html');
    const write = vi.spyOn(bridge, 'writeBinaryFile').mockResolvedValue(undefined);
    await handleExportHtml();
    expect(write).toHaveBeenCalledOnce();
    expect(toast).toHaveBeenLastCalledWith(
      '单文件 HTML 导出完成：有 1 张本地图片未能嵌入（文件不存在或超过 10 MB）；有 1 张外链图片需要联网才能显示',
    );
  });

  it('单文件 HTML 只有本地缺图时明确告知张数', async () => {
    markdown = '![缺图](./missing.png)';
    vi.spyOn(bridge, 'readImageBase64').mockRejectedValue(new Error('文件不存在'));
    vi.spyOn(bridge, 'pickSaveFile').mockResolvedValue('A.html');
    vi.spyOn(bridge, 'writeBinaryFile').mockResolvedValue(undefined);
    await handleExportHtml();
    expect(toast).toHaveBeenLastCalledWith(
      '单文件 HTML 导出完成：有 1 张本地图片未能嵌入（文件不存在或超过 10 MB）',
    );
  });

  it('Windows PDF 导出成功后最终提示同时汇总本地缺图与外链图片', async () => {
    vi.spyOn(platform, 'isTauri').mockReturnValue(true);
    vi.spyOn(platform, 'isMac').mockReturnValue(false);
    markdown = '![缺图](./missing.png)\n\n![外链](https://cdn.test/a.png)';
    vi.spyOn(bridge, 'readImageBase64').mockRejectedValue(new Error('文件不存在'));
    vi.spyOn(bridge, 'pickSaveFile').mockResolvedValue('D:/out/A.pdf');
    vi.spyOn(bridge, 'onExportProgress').mockResolvedValue(vi.fn());
    const pdf = vi.spyOn(bridge, 'exportPdf').mockResolvedValue('D:/out/A.pdf');
    vi.useFakeTimers();
    const job = handleExportPdf();
    await vi.runAllTimersAsync();
    await job;
    expect(pdf).toHaveBeenCalledOnce();
    expect(toast).toHaveBeenLastCalledWith(
      '无页眉页脚 PDF 已保存：A.pdf；有 1 张本地图片未能嵌入（文件不存在或超过 10 MB）；有 1 张外链图片需要联网才能显示',
    );
  });

  it('macOS 系统打印前把本地缺图与外链提示合并告知', async () => {
    vi.spyOn(platform, 'isMac').mockReturnValue(true);
    vi.spyOn(platform, 'isTauri').mockReturnValue(true);
    markdown = '![缺图](./missing.png)\n\n![外链](https://cdn.test/a.png)';
    vi.spyOn(bridge, 'readImageBase64').mockRejectedValue(new Error('文件不存在'));
    const print = vi.spyOn(window, 'print').mockImplementation(() => {});
    await handleExportPdf();
    expect(print).toHaveBeenCalledOnce();
    expect(toast).toHaveBeenLastCalledWith(
      '请在打印窗口左下角选择「PDF → 存储为 PDF」（建议取消页眉页脚）；有 1 张本地图片未能嵌入（文件不存在或超过 10 MB）；有 1 张外链图片需要联网才能显示',
    );
  });

  it('浏览器系统打印前也提示本地缺图', async () => {
    vi.spyOn(platform, 'isMac').mockReturnValue(false);
    vi.spyOn(platform, 'isTauri').mockReturnValue(false);
    markdown = '![缺图](./missing.png)';
    vi.spyOn(bridge, 'readImageBase64').mockRejectedValue(new Error('文件不存在'));
    const print = vi.spyOn(window, 'print').mockImplementation(() => {});
    await handleExportPdf();
    expect(print).toHaveBeenCalledOnce();
    expect(toast).toHaveBeenLastCalledWith('有 1 张本地图片未能嵌入（文件不存在或超过 10 MB）');
  });

  it('打印前刚弹出缺图提示时，第一帧不打印，第二帧才调起系统打印', async () => {
    vi.spyOn(platform, 'isMac').mockReturnValue(false);
    vi.spyOn(platform, 'isTauri').mockReturnValue(false);
    markdown = '![缺图](./missing.png)';
    vi.spyOn(bridge, 'readImageBase64').mockRejectedValue(new Error('文件不存在'));
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      frames.push(cb);
      return frames.length;
    });
    vi.stubGlobal('cancelAnimationFrame', () => {});
    const print = vi.spyOn(window, 'print').mockImplementation(() => {});
    const job = handleExportPdf();
    await vi.waitFor(() => expect(frames).toHaveLength(1), { interval: 1 });
    expect(toast).toHaveBeenLastCalledWith('有 1 张本地图片未能嵌入（文件不存在或超过 10 MB）');
    expect(print).not.toHaveBeenCalled();
    frames[0](0);
    await new Promise(resolve => window.setTimeout(resolve, 0));
    expect(frames).toHaveLength(2);
    expect(print).not.toHaveBeenCalled();
    frames[1](16);
    await job;
    expect(print).toHaveBeenCalledOnce();
  });

  it('第一帧结束后被新一轮打印取代时，旧的第二帧不能调起系统打印', async () => {
    vi.spyOn(platform, 'isMac').mockReturnValue(false);
    vi.spyOn(platform, 'isTauri').mockReturnValue(false);
    markdown = '![缺图](./missing.png)';
    vi.spyOn(bridge, 'readImageBase64').mockRejectedValue(new Error('文件不存在'));
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      frames.push(cb);
      return frames.length;
    });
    vi.stubGlobal('cancelAnimationFrame', () => {});
    const print = vi.spyOn(window, 'print').mockImplementation(() => {});
    const first = handleExportPdf();
    await vi.waitFor(() => expect(frames).toHaveLength(1), { interval: 1 });
    frames[0](0);
    expect(frames).toHaveLength(2);
    const second = handleExportPdf();
    await vi.waitFor(() => expect(frames).toHaveLength(3), { interval: 1 });
    frames[1](16);
    frames[2](16);
    await first;
    expect(print).not.toHaveBeenCalled();
    expect(frames).toHaveLength(4);
    frames[3](32);
    await second;
    expect(print).toHaveBeenCalledOnce();
    expect(document.querySelectorAll('#publish-print')).toHaveLength(1);
  });

  it.each(['没有 rAF', '假定时器'])('%s 时不等待绘制也能打印', async mode => {
    markdown = '![缺图](./missing.png)';
    vi.spyOn(bridge, 'readImageBase64').mockRejectedValue(new Error('文件不存在'));
    const print = vi.spyOn(window, 'print').mockImplementation(() => {});
    const frame = vi.fn();
    if (mode === '假定时器') vi.useFakeTimers();
    vi.stubGlobal('requestAnimationFrame', mode === '没有 rAF' ? undefined : frame);
    await handleExportPdf();
    expect(frame).not.toHaveBeenCalled();
    expect(print).toHaveBeenCalledOnce();
  });

  it('第二帧迟迟不到时仍能打印，迟到的回调不会重复打印', async () => {
    markdown = '![缺图](./missing.png)';
    vi.spyOn(bridge, 'readImageBase64').mockRejectedValue(new Error('文件不存在'));
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => frames.push(cb));
    const print = vi.spyOn(window, 'print').mockImplementation(() => {});
    const job = handleExportPdf();
    await vi.waitFor(() => expect(frames).toHaveLength(1), { interval: 1 });
    frames[0](0);
    await job;
    expect(frames).toHaveLength(2);
    expect(print).toHaveBeenCalledOnce();
    frames[1](500);
    await Promise.resolve();
    expect(print).toHaveBeenCalledOnce();
  });

  it('Ctrl+P 打印前同样提示未能嵌入的本地图片', async () => {
    markdown = '![缺图](./missing.png)';
    vi.spyOn(bridge, 'readImageBase64').mockRejectedValue(new Error('文件不存在'));
    const print = vi.spyOn(window, 'print').mockImplementation(() => {});
    await printCurrentDocument();
    expect(print).toHaveBeenCalledOnce();
    expect(toast).toHaveBeenLastCalledWith('有 1 张本地图片未能嵌入（文件不存在或超过 10 MB）');
  });
});
