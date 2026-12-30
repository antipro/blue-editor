import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { bridge } from '../bridge';
import {
  OUTLINE_DOCK_WIDTH, OUTLINE_MIN_STAGE_WIDTH,
  clampSidebarDragWidth, clampSidebarPreference, normalizeOutlineDock, normalizeSidebarPane,
  resolveOutlineDock, sidebarDragPreference,
} from '../../ui/sidebarState';

describe('浏览器预览', () => {
  it.each(['null', '"不是设置对象"', '[]', '[1]', '42', 'false', '{bad json'])('异常设置 %s 按默认值运行，不覆盖原文', async raw => {
    const key = 'blue-editor-v1-settings';
    localStorage.setItem(key, raw);
    try {
      expect(await bridge.settingsGet()).toEqual({});
      expect(localStorage.getItem(key)).toBe(raw);
      await bridge.settingsSet({ sidebarWidth: 320 });
      expect(localStorage.getItem(key)).toBe(raw);
    } finally {
      localStorage.removeItem(key);
    }
  });

  it('底栏版本与项目版本一致', async () => {
    const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
    expect(await bridge.getAppVersion()).toBe(pkg.version);
  });

  it('底栏和设置中心的松烟缩略图与实际主题一致', () => {
    const style = document.createElement('style');
    style.textContent = ['themes', 'app'].map(name => readFileSync(`src/styles/${name}.css`, 'utf8')).join('\n');
    document.head.append(style);
    document.documentElement.dataset.skin = 'dusk';
    try {
      const theme = getComputedStyle(document.documentElement);
      for (const attr of ['data-skin-card', 'data-skin-opt']) {
        const button = document.createElement('button');
        button.setAttribute(attr, 'dusk');
        document.body.append(button);
        const thumb = getComputedStyle(button);
        for (const part of ['bg', 'panel', 'card', 'text', 'accent', 'border']) {
          const color = theme.getPropertyValue(`--ui-${part}`).trim();
          expect(color).toMatch(/^#[0-9a-f]{6}$/i);
          expect(thumb.getPropertyValue(`--thumb-${part}`).trim()).toBe(color);
        }
        button.remove();
      }
    } finally {
      style.remove();
      delete document.documentElement.dataset.skin;
    }
  });
});

describe('侧栏偏好', () => {
  it.each(['files', 'outline', 'search'])('保留合法标签 %s', (pane) => {
    expect(normalizeSidebarPane(pane)).toBe(pane);
  });

  it.each(['other', null, undefined])('无效标签 %s 回退到文件树', (pane) => {
    expect(normalizeSidebarPane(pane)).toBe('files');
  });

  it('恢复宽度只检查数字和固定范围', () => {
    expect([NaN, Infinity, 120, 480, 600].map(clampSidebarPreference)).toEqual([248, 248, 180, 480, 520]);
  });

  it('仅拖动时按窗口宽度限制上限', () => {
    expect(clampSidebarDragWidth(600, 1600)).toBe(520);
    expect(clampSidebarDragWidth(120, 1600)).toBe(180);
    expect(clampSidebarDragWidth(480, 602)).toBe(270);
    expect(clampSidebarDragWidth(480, 320)).toBe(180);
  });

  it('窄窗向外拖或回到起点时保留大宽度，向内拖才改变偏好', () => {
    expect(sidebarDragPreference(480, 270.9, 50, 602)).toBe(480);
    expect(sidebarDragPreference(480, 270.9, 0, 602)).toBe(480);
    expect(sidebarDragPreference(480, 270, -30, 600)).toBe(240);
  });

  it('浏览器连续保存宽度和标签时两个字段都保留', async () => {
    const data = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => data.get(key) ?? null,
      setItem: (key: string, value: string) => data.set(key, value),
    });
    try {
      await Promise.all([
        bridge.settingsSet({ sidebarWidth: 320 }),
        bridge.settingsSet({ sidebarPane: 'outline' }),
      ]);
      expect(await bridge.settingsGet()).toEqual({ sidebarWidth: 320, sidebarPane: 'outline' });
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('右侧大纲停靠判断', () => {
  it.each([undefined, null, 'left', 'LEFT', 'RIGHT', 'Right', ' right', 'right ', {}, [], false, 0, 1])('方向 %s 统一按左侧处理', (raw) => {
    expect(normalizeOutlineDock(raw)).toBe('left');
  });

  it('只有严格等于字符串 right 才表示右侧', () => {
    expect(normalizeOutlineDock('right')).toBe('right');
  });

  it('浏览器保存后按原值读回，缺字段不会主动改写老设置', async () => {
    const data = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => data.get(key) ?? null,
      setItem: (key: string, value: string) => data.set(key, value),
    });
    try {
      await bridge.settingsSet({ sidebarWidth: 300 });
      expect(await bridge.settingsGet()).toEqual({ sidebarWidth: 300 });
      expect(data.has('blue-editor-v1-settings')).toBe(true);
      expect(JSON.parse(data.get('blue-editor-v1-settings')!)).not.toHaveProperty('outlineDock');
      await bridge.settingsSet({ outlineDock: 'right' });
      expect(await bridge.settingsGet()).toMatchObject({ sidebarWidth: 300, outlineDock: 'right' });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('CSS 实宽、预留变量和首帧临界值与纯函数常量一致', () => {
    expect(OUTLINE_DOCK_WIDTH).toBe(208);
    expect(OUTLINE_MIN_STAGE_WIDTH).toBe(760);
    const css = readFileSync('src/styles/app.css', 'utf8');
    expect(css).toContain(`--outline-dock-width: ${OUTLINE_DOCK_WIDTH}px;`);
    expect(css).toContain('--outline-reserve: 0px;');
    expect(css).toMatch(/#outline-dock\s*\{[^}]*flex:\s*0 0 var\(--outline-dock-width\);/);
    expect(css).toContain('margin-inline: calc((var(--rail) + var(--outline-reserve)) / 2);');
    expect(css).toMatch(/@media screen\s*\{[^}]*html\.boot-outline-right:not\(\.boot-immersive\) #workspace::after\s*\{[^}]*flex:\s*0 0 var\(--outline-dock-width\);/);
    const boot = readFileSync('public/boot.js', 'utf8');
    expect(boot).toContain(`>= ${OUTLINE_DOCK_WIDTH + OUTLINE_MIN_STAGE_WIDTH}`);
    expect(boot).toContain('> 610');
  });

  const layout = (dock: unknown, workspaceWidth: number, leftWidth: number, extra: Record<string, boolean> = {}) =>
    resolveOutlineDock(dock, { workspaceWidth, leftWidth, ...extra });

  it('按工作区与左栏宽度表判断能否停靠', () => {
    expect(layout('right', 1366, 248)).toMatchObject({ fitsRight: true, rightVisible: true, reserveWidth: 208, stageWidth: 910 });
    expect(layout('right', 1366, 398)).toMatchObject({ fitsRight: true, rightVisible: true, stageWidth: 760 });
    expect(layout('right', 1366, 399)).toMatchObject({ fitsRight: false, rightVisible: false, reserveWidth: 0, stageWidth: 967 });
    expect(layout('right', 1366, 520)).toMatchObject({ fitsRight: false, stageWidth: 846 });
    expect(layout('right', 1366, 0)).toMatchObject({ fitsRight: true, stageWidth: 1158 });
    expect(layout('right', 1220, 248)).toMatchObject({ fitsRight: true, stageWidth: 764 });
    expect(layout('right', 1216, 248)).toMatchObject({ fitsRight: true, stageWidth: 760 });
    expect(layout('right', 1215, 248)).toMatchObject({ fitsRight: false, stageWidth: 967 });
    expect(layout('right', 968, 0)).toMatchObject({ fitsRight: true, stageWidth: 760 });
    expect(layout('right', 967, 0)).toMatchObject({ fitsRight: false, stageWidth: 967 });
    expect(layout('right', 760, 248)).toMatchObject({ fitsRight: false, stageWidth: 512 });
    expect(layout('right', 760, 0)).toMatchObject({ fitsRight: false, stageWidth: 760 });
  });

  it('恰好达标、差 1px、差 0.25px 与保留小数的左栏宽度都按同一条公式', () => {
    expect(layout('right', 968, 0).fitsRight).toBe(true);
    expect(layout('right', 967.75, 0).fitsRight).toBe(false);
    expect(layout('right', 1216, 248).fitsRight).toBe(true);
    expect(layout('right', 1215.75, 248).fitsRight).toBe(false);
    expect(layout('right', 1216.25, 248.25).fitsRight).toBe(true);
    expect(layout('right', 1216.25, 248.5).fitsRight).toBe(false);
    expect(layout('right', 0, 0).fitsRight).toBe(false);
    expect(layout('right', Number.NaN, 0).fitsRight).toBe(false);
  });

  it.each([undefined, 'left', 'RIGHT', {}, null])('偏好为 %s 时任何宽度都不会出现右栏', (dock) => {
    expect(layout(dock, 2560, 0)).toMatchObject({ fitsRight: false, rightVisible: false, reserveWidth: 0, stageWidth: 2560 });
  });

  it('抽屉、分屏、沉浸与延迟预览/大文件', () => {
    expect(layout('right', 1366, 0, { drawer: true })).toMatchObject({ fitsRight: false, rightVisible: false });
    expect(layout('right', 1366, 248, { split: true })).toMatchObject({ fitsRight: false, rightVisible: false, stageWidth: 1118 });
    // 全局分屏开着但当前页延迟预览（deferSplitPreview）或为大文件时，usesSplit 为 false，右栏仍可摆下
    expect(layout('right', 1366, 248, { split: false })).toMatchObject({ fitsRight: true, rightVisible: true });
    const immersed = layout('right', 1366, 248, { immersive: true });
    expect(immersed).toMatchObject({ fitsRight: true, rightVisible: false, reserveWidth: 208, immersiveWidth: 910 });
    expect(layout('right', 1366, 248, { immersive: true, split: true })).toMatchObject({ fitsRight: false, reserveWidth: 0, immersiveWidth: 1118 });
  });

  it('611–1920 与 6 种左栏宽度组合：普通与沉浸正文宽度恒等，760 必回左，1366 默认三栏可用', () => {
    const lefts = [0, 180, 248, 398, 399, 520];
    let combos = 0;
    for (let width = 611; width <= 1920; width++) {
      for (const leftWidth of lefts) {
        combos++;
        const normal = layout('right', width, leftWidth);
        const immersive = layout('right', width, leftWidth, { immersive: true });
        expect(immersive.fitsRight).toBe(normal.fitsRight);
        expect(immersive.rightVisible).toBe(false);
        expect(immersive.reserveWidth).toBe(normal.fitsRight ? OUTLINE_DOCK_WIDTH : 0);
        expect(immersive.immersiveWidth).toBe(normal.stageWidth);
        expect(normal.stageWidth).toBe(width - leftWidth - (normal.rightVisible ? OUTLINE_DOCK_WIDTH : 0));
        if (normal.rightVisible) expect(normal.stageWidth).toBeGreaterThanOrEqual(OUTLINE_MIN_STAGE_WIDTH);
        if (width === 760) expect(normal.fitsRight).toBe(false);
      }
    }
    expect(combos).toBe(7860);
    expect(layout('right', 1366, 248).stageWidth).toBe(910);
  });

  it('同一输入反复计算得到相同结果', () => {
    const input = { workspaceWidth: 1216, leftWidth: 248, drawer: false, split: false, immersive: false };
    const first = resolveOutlineDock('right', input);
    for (let i = 0; i < 20; i++) expect(resolveOutlineDock('right', input)).toEqual(first);
  });
});
