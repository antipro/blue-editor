import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { common, createLowlight } from 'lowlight';
import * as mermaid from '../mermaid';
import { builtinDiagramTheme, paperDiagramTheme } from '../mermaidTheme';
import { embedArticleDiagramSvgs, embedDiagramSvgs } from '../mermaidExport';
import {
  ARTICLE_IMAGE_WIDTHS,
  buildArticleImage,
  type ArticleImageHighlighter,
  type ArticleImageSnapshot,
} from '../articleImage';

vi.mock('../publish', () => ({ collectStrictKatexCss: vi.fn() }));
vi.mock('../bridge', () => ({ bridge: { readImageBase64: vi.fn() } }));
// Vitest 默认把 CSS 导入置空（包括 ?raw），测试里直接从磁盘读取真实样式表
vi.mock('../articleImage.css?raw', async () => {
  const { readFileSync } = await import('node:fs');
  const { resolve } = await import('node:path');
  return { default: readFileSync(resolve(process.cwd(), 'src/services/articleImage.css'), 'utf-8') };
});

import { bridge } from '../bridge';
import { collectStrictKatexCss } from '../publish';

const snap = (markdown: string, overrides: Partial<ArticleImageSnapshot> = {}): ArticleImageSnapshot => ({
  tabId: 'tab-1',
  title: '测试文章',
  filePath: null,
  markdown,
  softLineBreaks: true,
  skin: 'porcelain',
  ...overrides,
});

const parse = (html: string) => {
  const host = document.createElement('div');
  host.innerHTML = html;
  return host;
};

function cssVars(css: string): Record<string, string> {
  const vars: Record<string, string> = {};
  for (const match of css.matchAll(/--ai-([a-z0-9-]+)\s*:\s*([^;]+);/g)) vars[match[1]] = match[2].trim();
  return vars;
}

function rgb(hex: string): [number, number, number] {
  const value = hex.replace('#', '');
  return [0, 2, 4].map((start) => parseInt(value.slice(start, start + 2), 16)) as [number, number, number];
}

function luminance(hex: string): number {
  const [r, g, b] = rgb(hex).map((channel) => channel / 255).map((channel) =>
    channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(a: string, b: string): number {
  const x = luminance(a), y = luminance(b);
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}

function fakeHighlighter(overrides: Partial<ArticleImageHighlighter> = {}): ArticleImageHighlighter {
  return {
    registered: vi.fn((language: string) => language === 'ts' || language === 'js'),
    highlight: vi.fn((_language: string, value: string) => {
      const cut = Math.min(5, value.length);
      return {
        children: [
          { type: 'element', tagName: 'span', properties: { className: ['hljs-keyword', 'not-allowed', 'hljs-title'] }, children: [{ type: 'text', value: value.slice(0, cut) }] },
          { type: 'text', value: value.slice(cut) },
        ],
      };
    }),
    ...overrides,
  };
}

const VALID_KATEX_CSS = '@font-face{font-family:KaTeX_Main;src:url("data:font/woff2;base64,d09GMgABAAAAAA") format("woff2")}.katex{font-style:normal;display:inline-block}';

beforeEach(() => {
  vi.spyOn(mermaid, 'renderMermaid').mockResolvedValue({ ok: false, reason: 'syntax', message: '测试默认失败' });
  vi.mocked(bridge.readImageBase64).mockReset();
  vi.mocked(collectStrictKatexCss).mockReset();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('buildArticleImage 基础校验与尺寸', () => {
  it('暴露桌面 800 与手机 375 两档宽度', () => {
    expect(ARTICLE_IMAGE_WIDTHS).toEqual({ desktop: 800, mobile: 375 });
  });

  it('空正文与超长正文给出中文提示', async () => {
    await expect(buildArticleImage(snap(''), 'desktop', null)).rejects.toThrow('正文还是空的');
    await expect(buildArticleImage(snap('   \n\t '), 'mobile', null)).rejects.toThrow('正文还是空的');
    await expect(buildArticleImage(snap('<script>alert(1)</script>'), 'desktop', null)).rejects.toThrow('正文还是空的');
    await expect(buildArticleImage(snap('a'.repeat(2_000_000)), 'desktop', null)).rejects.toThrow(/太长|过大/);
  });

  it('只有图片或图表的文稿允许导出', async () => {
    vi.mocked(bridge.readImageBase64).mockResolvedValue({ mime: 'image/png', base64: 'iVBORw0KGgo=' });
    const image = await buildArticleImage(snap('![图](./a.png)', { filePath: '/docs/a.md' }), 'desktop', null);
    expect(image.body).toContain('data:image/png;base64,iVBORw0KGgo=');
    const diagram = await buildArticleImage(snap('```mermaid\nflowchart LR\nA-->B\n```'), 'desktop', null);
    expect(diagram.body).toContain('language-mermaid');
  });

  it.each([true, false])('按快照的软换行偏好（%s）渲染正文', async (on) => {
    const result = await buildArticleImage(snap('甲\n乙', { softLineBreaks: on }), 'desktop', null);
    const host = parse(result.body);
    if (on) {
      expect(host.querySelector('br')).not.toBeNull();
      expect(host.textContent).toContain('甲');
      expect(host.textContent).toContain('乙');
    } else {
      expect(host.querySelector('br')).toBeNull();
      expect(host.textContent).toContain('甲 乙');
    }
  });

  it('Typora 未编码空格图片路径与公式在长图里正常处理', async () => {
    vi.mocked(bridge.readImageBase64).mockResolvedValue({ mime: 'image/png', base64: 'iVBORw0KGgo=' });
    vi.mocked(collectStrictKatexCss).mockResolvedValue(VALID_KATEX_CSS);
    const md = '![图](C:/My Docs/a b.png)\n\n行内 $x^2$\n\n\\[\na+b\n\\]';
    const result = await buildArticleImage(snap(md), 'desktop', null);
    expect(bridge.readImageBase64).toHaveBeenCalledWith('C:\\My Docs\\a b.png');
    expect(result.body).toContain('data:image/png;base64,');
    expect(result.body).toContain('class="katex"');
    expect(result.body).toContain('katex-display');
  });

  it.each([
    ['desktop', 800, '40px', '44px', '720px'],
    ['mobile', 375, '20px', '24px', '335px'],
  ] as const)('%s 模式版心、留白与页面宽度正确', async (mode, width, padX, padY, contentWidth) => {
    const result = await buildArticleImage(snap('# 标题\n\n正文内容'), mode, null);
    expect(result.width).toBe(width);
    const vars = cssVars(result.css);
    expect(vars['pad-x']).toBe(padX);
    expect(vars['pad-y']).toBe(padY);
    expect(vars['content-width']).toBe(contentWidth);
    expect(result.css).toContain('background: var(--ai-bg)');
    expect(result.css).toContain('border-radius: 8px');
    expect(result.css).toContain('.blue-article-root');
    expect(result.body).toContain('正文内容');
  });

  it('样式不含非法标签、外部资源或 @import', async () => {
    vi.mocked(collectStrictKatexCss).mockResolvedValue(VALID_KATEX_CSS);
    for (const mode of ['desktop', 'mobile'] as const) {
      const result = await buildArticleImage(snap('# 标题\n\n$E=mc^2$\n\n正文 $x^2$'), mode, null);
      const css = result.css.toLowerCase();
      expect(css).not.toContain('</style');
      expect(css).not.toContain('@import');
      expect(css).not.toContain('url(http');
      expect(css).not.toContain('url(//');
      expect(css).not.toContain('url(\'http');
      expect(css).not.toContain('url("http');
    }
  });
});

describe('六套内置皮肤配色', () => {
  const skins = ['porcelain', 'paper', 'editorial', 'midnight', 'obsidian', 'dusk'] as const;
  const darkSkins = new Set(['midnight', 'obsidian', 'dusk']);
  const paletteSample = [
    '# 标题',
    '',
    '正文 **加粗** 与 `行内代码`。',
    '',
    '> 引用文字',
    '',
    '> [!NOTE]',
    '> 说明内容',
    '',
    '> [!TIP]',
    '> 提示内容',
    '',
    '> [!WARNING]',
    '> 注意内容',
    '',
    '> [!IMPORTANT]',
    '> 重点内容',
    '',
    '> [!CAUTION]',
    '> 警示内容',
    '',
    '| 列一 | 列二 |',
    '| --- | --- |',
    '| 甲 | 乙 |',
    '',
    '```ts',
    'const count = 1; // 注释',
    '```',
  ].join('\n');

  it.each(skins)('%s：正文、标题、代码高亮、引用、提示框与表格均有清晰对比度', async (skin) => {
    const result = await buildArticleImage(snap(paletteSample, { skin }), 'desktop', fakeHighlighter());
    const v = cssVars(result.css);
    expect(v.bg).toMatch(/^#[0-9A-F]{6}$/i);
    // 正文/标题在页面底色上高对比
    expect(contrast(v.text, v.bg)).toBeGreaterThanOrEqual(7);
    expect(contrast(v.heading, v.bg)).toBeGreaterThanOrEqual(7);
    expect(contrast(v.muted, v.bg)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(v.accent, v.bg)).toBeGreaterThanOrEqual(4.5);
    if (darkSkins.has(skin)) {
      expect(luminance(v.bg)).toBeLessThan(0.2);
      expect(luminance(v.text)).toBeGreaterThan(0.5);
    } else {
      expect(luminance(v.bg)).toBeGreaterThan(0.7);
      expect(luminance(v.text)).toBeLessThan(0.2);
    }
    // 代码块与语法高亮
    expect(contrast(v['code-text'], v['code-bg'])).toBeGreaterThanOrEqual(7);
    for (const token of ['comment', 'keyword', 'string', 'title', 'number', 'type', 'attr', 'punct']) {
      expect(contrast(v[`hl-${token}`], v['code-bg']), token).toBeGreaterThanOrEqual(4.5);
    }
    expect(contrast(v['inline-code-text'], v['inline-code-bg'])).toBeGreaterThanOrEqual(4.5);
    // 引用块与 5 种 Callout
    expect(contrast(v['quote-text'], v['quote-bg'])).toBeGreaterThanOrEqual(7);
    expect(contrast(v['quote-border'], v['quote-bg'])).toBeGreaterThanOrEqual(3);
    for (const kind of ['note', 'tip', 'warning', 'important', 'caution']) {
      expect(contrast(v[`callout-${kind}`], v[`callout-${kind}-bg`]), kind).toBeGreaterThanOrEqual(4.5);
      expect(contrast(v.text, v[`callout-${kind}-bg`]), `${kind}-text`).toBeGreaterThanOrEqual(7);
    }
    expect(v['callout-caution']).not.toBe(v['callout-important']);
    expect(result.css).toContain('.callout-box[data-kind="caution"]');
    expect(result.body).toContain('data-kind="caution"');
    // 表格、卡片、占位、任务勾选框
    expect(contrast(v.heading, v['table-head-bg'])).toBeGreaterThanOrEqual(4.5);
    expect(contrast(v.text, v['table-zebra'])).toBeGreaterThanOrEqual(7);
    expect(contrast(v['card-label'], v['card-bg'])).toBeGreaterThanOrEqual(4.5);
    expect(contrast(v.text, v['card-bg'])).toBeGreaterThanOrEqual(7);
    expect(contrast(v['placeholder-text'], v['placeholder-bg'])).toBeGreaterThanOrEqual(4.5);
    expect(contrast(v['on-accent'], v.accent)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(v['check-border'], v.bg)).toBeGreaterThanOrEqual(3);
    // 皮肤配色确实进入渲染结果
    expect(result.body).toContain('callout-box');
    expect(result.body).toContain('hljs-keyword');
  });

  it('旧版皮肤名按迁移表规范化，未知皮肤回退青瓷', async () => {
    const legacy = await buildArticleImage(snap('正文', { skin: 'zen' }), 'desktop', null);
    expect(cssVars(legacy.css).bg).toBe('#FFF4DB');
    const unknown = await buildArticleImage(snap('正文', { skin: 'user-custom-theme' }), 'desktop', null);
    expect(cssVars(unknown.css).bg).toBe('#FCFEFF');
    const nordic = await buildArticleImage(snap('正文', { skin: 'nordic' }), 'desktop', null);
    expect(cssVars(nordic.css).bg).toBe('#FCFEFF');
  });
});

describe('正文静态化准备', () => {
  it('剥离图片提前加载属性，链接改为不可跳转文本，details 全部展开', async () => {
    vi.mocked(bridge.readImageBase64).mockRejectedValue(new Error('缺图'));
    const md = [
      '[外部链接](https://example.com/path) 与 [本地文档](./doc.md)',
      '',
      '<details><summary>更多</summary>',
      '',
      '折叠正文',
      '',
      '</details>',
      '',
      '<img src="https://example.com/x.png" alt="示例图" onerror="alert(1)">',
      '',
      '<div><a href="javascript:alert(1)">危险链接</a></div>',
    ].join('\n');
    class FailingImage {
      crossOrigin = '';
      referrerPolicy = '';
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      naturalWidth = 0;
      naturalHeight = 0;
      set src(_value: string) { queueMicrotask(() => this.onerror?.()); }
    }
    vi.stubGlobal('Image', FailingImage);
    const result = await buildArticleImage(snap(md, { filePath: '/docs/a.md' }), 'desktop', null);
    const host = parse(result.body);
    expect(host.querySelector('a')).toBeNull();
    expect(result.body).not.toContain('href=');
    expect(result.body).not.toContain('javascript:');
    expect(result.body).not.toContain('onerror');
    expect(host.querySelectorAll('.blue-article-link')).toHaveLength(3);
    expect(host.textContent).toContain('外部链接');
    const details = host.querySelector('details')!;
    expect(details.hasAttribute('open')).toBe(true);
    expect(details.querySelector('summary')?.textContent).toContain('更多');
    expect(details.textContent).toContain('折叠正文');
    // 网络图片加载失败保留 alt 占位并提示
    const placeholder = host.querySelector('.blue-img-placeholder')!;
    expect(placeholder.textContent).toBe('示例图');
    expect(result.warnings).toContain('有 1 张网络图片未能加载，已保留占位');
  });

  it('任务列表渲染静态勾选框而不是原生 checkbox', async () => {
    const md = '- [ ] 待办事项\n- [x] 已经完成\n\n普通列表\n\n- 普通项';
    const result = await buildArticleImage(snap(md), 'mobile', null);
    const host = parse(result.body);
    const items = host.querySelectorAll('ul[data-type="taskList"] li[data-type="taskItem"]');
    expect(items).toHaveLength(2);
    expect(host.querySelector('input[type="checkbox"]')).toBeNull();
    expect(items[0].querySelector('.blue-task-box')).not.toBeNull();
    expect(items[0].querySelector('.blue-task-box')!.classList.contains('is-checked')).toBe(false);
    expect(items[1].querySelector('.blue-task-box')!.classList.contains('is-checked')).toBe(true);
    expect(items[0].textContent).toContain('待办事项');
    expect(items[0].textContent).not.toContain('[ ]');
    expect(items[1].textContent).toBe('已经完成');
    expect(host.querySelector('ul:not([data-type="taskList"]) li')?.textContent).toBe('普通项');
  });

  it('手机版 4 列表格卡片化并保留行序与列名', async () => {
    const md = [
      '| 名称 | 说明 | 负责人 | 状态 |',
      '| --- | --- | --- | --- |',
      '| 甲项目 | 第一个 **重点** | 张三 | 完成 |',
      '| 乙项目 | 第二个 | 李四 | 进行中 |',
    ].join('\n');
    const mobile = await buildArticleImage(snap(md), 'mobile', null);
    const host = parse(mobile.body);
    expect(host.querySelector('table')).toBeNull();
    expect(host.querySelector('.blue-article-table-wrap')).toBeNull();
    const cards = host.querySelectorAll('.blue-table-card');
    expect(cards).toHaveLength(2);
    expect([...cards[0].querySelectorAll('.blue-table-card-label')].map((el) => el.textContent)).toEqual(['名称', '说明', '负责人', '状态']);
    expect([...cards[0].querySelectorAll('.blue-table-card-value')].map((el) => el.textContent)).toEqual(['甲项目', '第一个 重点', '张三', '完成']);
    expect(cards[0].querySelector('.blue-table-card-value strong')?.textContent).toBe('重点');
    expect([...cards[1].querySelectorAll('.blue-table-card-value')].map((el) => el.textContent)).toEqual(['乙项目', '第二个', '李四', '进行中']);
  });

  it('手机版 4 列表头含公式或图片时保留原表格，不把富表头压成纯文本标签', async () => {
    vi.mocked(bridge.readImageBase64).mockResolvedValue({ mime: 'image/png', base64: 'iVBORw0KGgo=' });
    vi.mocked(collectStrictKatexCss).mockResolvedValue(VALID_KATEX_CSS);
    const md = [
      '| $x^2$ | ![图例](./a.png) | 甲 | 乙 |',
      '| --- | --- | --- | --- |',
      '| 1 | 2 | 3 | 4 |',
    ].join('\n');
    const result = await buildArticleImage(snap(md, { filePath: '/docs/a.md' }), 'mobile', null);
    const host = parse(result.body);
    expect(result.warnings).toEqual([]);
    expect(host.querySelector('.blue-table-cards')).toBeNull();
    expect(host.querySelector('.blue-table-card')).toBeNull();
    const table = host.querySelector('.blue-article-table-wrap table');
    expect(table).not.toBeNull();
    const headers = [...table!.querySelectorAll('th')];
    expect(headers).toHaveLength(4);
    expect(headers[0].querySelector('.katex')).not.toBeNull();
    expect(headers[1].querySelector('img')?.getAttribute('src')).toBe('data:image/png;base64,iVBORw0KGgo=');
    expect(headers[2].textContent).toBe('甲');
    expect(headers[3].textContent).toBe('乙');
    expect([...table!.querySelectorAll('tbody td')].map(cell => cell.textContent)).toEqual(['1', '2', '3', '4']);
  });

  it('桌面版宽表格与手机版合并单元格表格保留在 .blue-article-table-wrap 中', async () => {
    const md = '| 名称 | 说明 | 负责人 | 状态 |\n| --- | --- | --- | --- |\n| 甲 | 一 | 张三 | 完成 |';
    const desktop = await buildArticleImage(snap(md), 'desktop', null);
    const desktopHost = parse(desktop.body);
    expect(desktopHost.querySelector('.blue-article-table-wrap table')).not.toBeNull();
    expect(desktopHost.querySelector('.blue-table-cards')).toBeNull();
    expect(desktopHost.querySelector('.table-scroll')).toBeNull();

    const merged = '<table><thead><tr><th colspan="2">合并</th><th>丙</th><th>丁</th></tr></thead><tbody><tr><td>1</td><td>2</td><td>3</td><td>4</td></tr></tbody></table>';
    const mobile = await buildArticleImage(snap(merged), 'mobile', null);
    const mobileHost = parse(mobile.body);
    expect(mobileHost.querySelector('.blue-article-table-wrap table')).not.toBeNull();
    expect(mobileHost.querySelector('.blue-table-cards')).toBeNull();
    expect(mobileHost.querySelector('th')?.getAttribute('colspan')).toBe('2');
  });

  it('手机版窄小表格保持表格形态，内容拥挤的 3 列表格转为卡片', async () => {
    const small = '| 键 | 值 |\n| --- | --- |\n| a | 1 |';
    const smallHost = parse((await buildArticleImage(snap(small), 'mobile', null)).body);
    expect(smallHost.querySelector('.blue-article-table-wrap table')).not.toBeNull();

    const crowded = [
      '| 参数名称 | 默认取值 | 详细说明文字 |',
      '| --- | --- | --- |',
      '| 自动保存间隔时间设置 | 默认三千毫秒左右 | 超过设定时长后会自动触发一次本地保存并写入磁盘 |',
    ].join('\n');
    const crowdedHost = parse((await buildArticleImage(snap(crowded), 'mobile', null)).body);
    expect(crowdedHost.querySelector('.blue-table-card')).not.toBeNull();
    expect(crowdedHost.querySelector('table')).toBeNull();
  });
});

describe('代码高亮安全渲染', () => {
  it('只生成纯文本和白名单 hljs-* span，未知语言与超大块回退纯文本', async () => {
    const highlighter = fakeHighlighter();
    const big = 'x'.repeat(40_001);
    const md = [
      '```ts',
      'const value = 1;',
      '```',
      '',
      '```unknown-lang',
      '<img src=x onerror=alert(1)>',
      '```',
      '',
      '```js',
      big,
      '```',
    ].join('\n');
    const result = await buildArticleImage(snap(md), 'desktop', highlighter);
    const host = parse(result.body);
    const ts = host.querySelector('pre code.language-ts')!;
    expect(ts.textContent).toBe('const value = 1;\n');
    expect(ts.classList.contains('hljs')).toBe(true);
    const spans = [...ts.querySelectorAll('span')];
    expect(spans.length).toBeGreaterThan(0);
    for (const span of spans) {
      expect(span.className.split(/\s+/).every((name) => /^hljs-[a-z0-9_-]+$/i.test(name))).toBe(true);
    }
    expect(ts.querySelector('img')).toBeNull();

    const unknown = host.querySelector('pre code.language-unknown-lang')!;
    expect(unknown.querySelector('span')).toBeNull();
    expect(unknown.textContent).toContain('<img src=x onerror=alert(1)>');
    expect(result.body).not.toContain('<img src=x');

    // 超大块不调用高亮器
    expect(highlighter.highlight).toHaveBeenCalledTimes(1);
    expect(host.querySelector('pre code.language-js')!.querySelector('span')).toBeNull();
  });

  it('高亮器返回非法标签、伪造 class 或篡改文本时全部回退纯代码文本', async () => {
    const evilTag = fakeHighlighter({
      highlight: () => ({ children: [{ type: 'element', tagName: 'img', properties: { src: 'x' }, children: [] }] }),
    });
    const tagResult = await buildArticleImage(snap('```js\nconst a = 1;\n```'), 'desktop', evilTag);
    const tagHost = parse(tagResult.body);
    expect(tagHost.querySelector('pre code img')).toBeNull();
    expect(tagHost.querySelector('pre code')!.textContent).toBe('const a = 1;\n');

    const badClass = fakeHighlighter({
      highlight: () => ({
        children: [{
          type: 'element',
          tagName: 'span',
          properties: { className: ['hljs-keyword', 'x" onclick="alert(1)', 'evil'] },
          children: [{ type: 'text', value: 'const a = 1;\n' }],
        }],
      }),
    });
    const classResult = await buildArticleImage(snap('```js\nconst a = 1;\n```'), 'desktop', badClass);
    const classHost = parse(classResult.body);
    const span = classHost.querySelector('pre code span')!;
    expect(span.className).toBe('hljs-keyword');
    expect(classResult.body).not.toContain('onclick');

    const mismatch = fakeHighlighter({
      highlight: () => ({ children: [{ type: 'text', value: '被篡改的文本' }] }),
    });
    const mismatchResult = await buildArticleImage(snap('```js\nconst a = 1;\n```'), 'desktop', mismatch);
    const mismatchHost = parse(mismatchResult.body);
    expect(mismatchHost.querySelector('pre code span')).toBeNull();
    expect(mismatchHost.querySelector('pre code')!.textContent).toBe('const a = 1;\n');

    const throwing = fakeHighlighter({
      highlight: () => { throw new Error('解析失败'); },
    });
    const throwResult = await buildArticleImage(snap('```js\nconst a = 1;\n```'), 'desktop', throwing);
    expect(parse(throwResult.body).querySelector('pre code span')).toBeNull();
  });

  it('与 lowlight 真实高亮器兼容', async () => {
    const lowlight = createLowlight(common);
    const result = await buildArticleImage(snap('```js\nconst answer = 42; // 你好\n```'), 'desktop', lowlight);
    const code = parse(result.body).querySelector('pre code.language-js')!;
    expect(code.textContent).toBe('const answer = 42; // 你好\n');
    expect(code.classList.contains('hljs')).toBe(true);
    const spans = [...code.querySelectorAll('span')];
    expect(spans.some((span) => span.classList.contains('hljs-keyword'))).toBe(true);
    expect(spans.some((span) => span.classList.contains('hljs-comment'))).toBe(true);
    for (const span of spans) {
      for (const name of span.classList) expect(name).toMatch(/^hljs-/);
    }
  });

  it('未注入高亮器时保留纯代码文本', async () => {
    const result = await buildArticleImage(snap('```ts\nconst a = 1;\n```'), 'desktop', null);
    const code = parse(result.body).querySelector('pre code')!;
    expect(code.textContent).toBe('const a = 1;\n');
    expect(code.querySelector('span')).toBeNull();
  });
});

describe('Mermaid 图表', () => {
  const frame = {
    width: 1200,
    height: 600,
    diagramType: 'flowchart',
    svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1200 600"><text>图表内容</text></svg>',
  };

  it('按快照皮肤主题渲染并在手机版按正文宽度等比缩小', async () => {
    vi.mocked(mermaid.renderMermaid).mockResolvedValueOnce({ ok: true, frame });
    const result = await buildArticleImage(
      snap('```mermaid\nflowchart LR\nA-->B\n```', { skin: 'midnight' }),
      'mobile',
      null,
    );
    const calls = vi.mocked(mermaid.renderMermaid).mock.calls;
    expect(calls).toHaveLength(1);
    expect(calls[0][1]).toMatchObject({ theme: builtinDiagramTheme('midnight'), priority: 'export' });
    expect(calls[0][1].signal).toBeInstanceOf(AbortSignal);
    const host = parse(result.body);
    const figure = host.querySelector('figure.blue-diagram')!;
    expect(figure).not.toBeNull();
    const svg = figure.querySelector('svg')!;
    expect(svg.getAttribute('width')).toBe('335');
    expect(Number(svg.getAttribute('height'))).toBeCloseTo(167.5, 5);
    expect(svg.querySelector('title')?.textContent).toBe('流程图');
    expect(host.querySelector('pre')).toBeNull();
    expect(result.warnings).toEqual([]);
  });

  it('桌面版不放大原本更窄的图表', async () => {
    vi.mocked(mermaid.renderMermaid).mockResolvedValueOnce({
      ok: true,
      frame: { ...frame, width: 400, height: 300, diagramType: 'sequence' },
    });
    const result = await buildArticleImage(snap('```mermaid\nsequenceDiagram\nA->>B: 你好\n```'), 'desktop', null);
    const svg = parse(result.body).querySelector('figure.blue-diagram svg')!;
    expect(svg.getAttribute('width')).toBe('400');
    expect(svg.getAttribute('height')).toBe('300');
    expect(svg.querySelector('title')?.textContent).toBe('时序图');
  });

  it('失败或超时保留源码并汇总为一条中文提示，失败块不再高亮', async () => {
    const highlighter = fakeHighlighter({ registered: () => true });
    vi.mocked(mermaid.renderMermaid)
      .mockResolvedValueOnce({ ok: false, reason: 'syntax', message: '语法错误' })
      .mockResolvedValueOnce({ ok: false, reason: 'timeout', message: '绘制时间过长' })
      .mockRejectedValueOnce(new Error('worker 异常'));
    const md = '```mermaid\n错误一\n```\n\n```mermaid\n错误二\n```\n\n```mermaid\n错误三\n```';
    const result = await buildArticleImage(snap(md), 'desktop', highlighter);
    expect(result.warnings).toContain('有 3 张图表未生成，已保留源码');
    const host = parse(result.body);
    const blocks = host.querySelectorAll('pre code.language-mermaid');
    expect(blocks).toHaveLength(3);
    expect(blocks[0].textContent).toBe('错误一\n');
    expect(host.querySelector('figure.blue-diagram')).toBeNull();
    expect(highlighter.highlight).not.toHaveBeenCalled();
  });

  it('内置皮肤图表主题只取内置配色', () => {
    const expectations: Array<[string, string]> = [
      ['porcelain', '#FCFEFF'], ['paper', '#FFF4DB'], ['editorial', '#F5F6EC'],
      ['midnight', '#182740'], ['obsidian', '#1C1E1B'], ['dusk', '#201C18'],
    ];
    for (const [skin, bg] of expectations) {
      expect(builtinDiagramTheme(skin).variables.background, skin).toBe(bg);
    }
    expect(builtinDiagramTheme('zen').variables.background).toBe('#FFF4DB');
    expect(builtinDiagramTheme('not-exist').variables.background).toBe('#FCFEFF');
  });
});

describe('KaTeX 数学公式', () => {
  it('有公式时提取严格模式样式并内联进 css', async () => {
    vi.mocked(collectStrictKatexCss).mockResolvedValue(VALID_KATEX_CSS);
    const result = await buildArticleImage(snap('行内 $x^2$ 与\n\n$$\\frac{a}{b}$$'), 'desktop', null);
    expect(collectStrictKatexCss).toHaveBeenCalledTimes(1);
    expect(result.css).toContain('data:font/woff2;base64,');
    expect(result.css).toContain('.katex');
    expect(result.body).toContain('class="katex"');
    expect(result.body).toContain('katex-display');
    expect(result.warnings).toEqual([]);
  });

  it('没有公式时不读取 KaTeX 样式', async () => {
    const result = await buildArticleImage(snap('只有普通正文'), 'desktop', null);
    expect(collectStrictKatexCss).not.toHaveBeenCalled();
    expect(result.css).not.toContain('@font-face');
  });

  it('字体样式失败或校验不通过时降级为可换行的公式原文并提示', async () => {
    vi.mocked(collectStrictKatexCss).mockRejectedValueOnce(new Error('字体读取失败'));
    const failed = await buildArticleImage(snap('行内 $x^2$\n\n$$a+b$$'), 'mobile', null);
    expect(failed.warnings.some((warning) => warning.includes('公式'))).toBe(true);
    const host = parse(failed.body);
    expect(host.querySelector('.katex')).toBeNull();
    expect(host.querySelector('.blue-math-fallback')?.textContent).toBe('x^2');
    expect(host.querySelector('.blue-math-block-fallback')?.textContent).toBe('a+b');
    expect(failed.css).not.toContain('data:font/woff2');

    vi.mocked(collectStrictKatexCss).mockResolvedValueOnce('.katex{background:url(https://evil.test/x.png)}');
    const unsafe = await buildArticleImage(snap('行内 $y^2$'), 'desktop', null);
    expect(unsafe.warnings.some((warning) => warning.includes('公式'))).toBe(true);
    expect(unsafe.css).not.toContain('evil.test');
    expect(parse(unsafe.body).querySelector('.blue-math-fallback')?.textContent).toBe('y^2');
  });
});

describe('图片资源与取消', () => {
  it('本地图片内联为 data URI，读取失败保留 alt 或默认占位', async () => {
    vi.mocked(bridge.readImageBase64).mockImplementation(async (path: string) => {
      if (path.endsWith('ok.png')) return { mime: 'image/png', base64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=' };
      throw new Error('读取失败');
    });
    const md = '![好图](./ok.png) 与 ![坏图](./missing.png) 以及 ![](./missing2.png)';
    const result = await buildArticleImage(snap(md, { filePath: '/docs/a.md' }), 'desktop', null);
    const host = parse(result.body);
    expect(host.querySelector('img')?.getAttribute('src')).toMatch(/^data:image\/png;base64,/);
    const placeholders = [...host.querySelectorAll('.blue-img-placeholder')].map((el) => el.textContent);
    expect(placeholders).toEqual(['坏图', '图片未加载']);
    expect(result.warnings).toContain('有 2 张本地图片未能读取，已保留占位');
  });

  it('网络图片加载失败保留优雅占位并汇总提示', async () => {
    class FailingImage {
      crossOrigin = '';
      referrerPolicy = '';
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      naturalWidth = 0;
      naturalHeight = 0;
      set src(_value: string) { queueMicrotask(() => this.onerror?.()); }
    }
    vi.stubGlobal('Image', FailingImage);
    const md = '![网络甲](https://a.test/1.png)\n\n![](https://b.test/2.png)';
    const result = await buildArticleImage(snap(md), 'desktop', null);
    const host = parse(result.body);
    expect(host.querySelector('img')).toBeNull();
    expect([...host.querySelectorAll('.blue-img-placeholder')].map((el) => el.textContent)).toEqual(['网络甲', '图片未加载']);
    expect(result.warnings).toContain('有 2 张网络图片未能加载，已保留占位');
    expect(result.body).not.toContain('https://a.test');
  });

  it('网络图片解码后按目标宽度等比缩成 PNG data URI', async () => {
    class LoadedImage {
      crossOrigin = '';
      referrerPolicy = '';
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      naturalWidth = 2400;
      naturalHeight = 1200;
      set src(_value: string) { queueMicrotask(() => this.onload?.()); }
    }
    vi.stubGlobal('Image', LoadedImage);
    const ctx = { drawImage: vi.fn() };
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(ctx as unknown as CanvasRenderingContext2D);
    let drawnSize: { width: number; height: number } | null = null;
    vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockImplementation(function (this: HTMLCanvasElement) {
      drawnSize = { width: this.width, height: this.height };
      return 'data:image/png;base64,QUJD';
    });
    const result = await buildArticleImage(snap('![远程图](https://cdn.test/pic.png)'), 'mobile', null);
    const img = parse(result.body).querySelector('img')!;
    expect(img.getAttribute('src')).toBe('data:image/png;base64,QUJD');
    expect(ctx.drawImage).toHaveBeenCalled();
    // 手机版正文宽 335，按 2 倍准备像素后封顶 670×335
    expect(drawnSize).toEqual({ width: 670, height: 335 });
    expect(result.warnings).toEqual([]);
  });

  it('提前取消信号时抛出 AbortError', async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(buildArticleImage(snap('正文'), 'desktop', null, controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('等待公式字体加载期间取消导出也会立即中止', async () => {
    let aborted = false;
    vi.mocked(collectStrictKatexCss).mockImplementation((signal?: AbortSignal) => new Promise<string>((_resolve, reject) => {
      signal?.addEventListener('abort', () => {
        aborted = true;
        const error = new Error('导出已取消');
        error.name = 'AbortError';
        reject(error);
      }, { once: true });
    }));
    const controller = new AbortController();
    const pending = buildArticleImage(snap('行内 $x^2$'), 'desktop', null, controller.signal);
    for (let i = 0; i < 20 && vi.mocked(collectStrictKatexCss).mock.calls.length === 0; i++) await Promise.resolve();
    expect(collectStrictKatexCss).toHaveBeenCalledTimes(1);
    controller.abort();
    expect(aborted).toBe(true);
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('等待图片期间取消导出会立即中止', async () => {
    vi.mocked(bridge.readImageBase64).mockReturnValue(new Promise(() => {}));
    const controller = new AbortController();
    const pending = buildArticleImage(snap('![图](./slow.png)', { filePath: '/docs/a.md' }), 'desktop', null, controller.signal);
    await Promise.resolve();
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
  });
});

describe('mermaidExport 可选主题与失败计数', () => {
  it('旧调用方默认仍使用白底印刷主题，并可显式传入内置皮肤主题', async () => {
    const frame = { width: 600, height: 300, diagramType: 'flowchart', svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 600 300"><text>图</text></svg>' };
    vi.mocked(mermaid.renderMermaid)
      .mockResolvedValueOnce({ ok: true, frame })
      .mockResolvedValueOnce({ ok: false, reason: 'syntax', message: '语法错误' })
      .mockResolvedValueOnce({ ok: true, frame });
    const host = document.createElement('div');
    host.innerHTML = '<pre><code class="language-mermaid">a</code></pre><pre><code class="language-mermaid">b</code></pre><pre><code class="language-mermaid">c</code></pre>';
    const failures = await embedDiagramSvgs(host, 'html', 1);
    expect(failures).toBe(1);
    expect(vi.mocked(mermaid.renderMermaid).mock.calls.map((call) => call[1].theme)).toEqual([
      paperDiagramTheme(), paperDiagramTheme(), paperDiagramTheme(),
    ]);
    expect(host.querySelectorAll('figure.blue-diagram')).toHaveLength(2);
    expect(host.querySelectorAll('pre')).toHaveLength(1);

    const themed = document.createElement('div');
    themed.innerHTML = '<pre><code class="language-mermaid">a</code></pre>';
    const darkTheme = builtinDiagramTheme('obsidian');
    await embedDiagramSvgs(themed, 'html', 2, undefined, { theme: darkTheme });
    expect(vi.mocked(mermaid.renderMermaid).mock.calls.at(-1)?.[1].theme).toBe(darkTheme);
  });

  it('embedArticleDiagramSvgs 按最大宽度缩放并统计失败数量', async () => {
    const frame = { width: 1000, height: 500, diagramType: 'flowchart', svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1000 500"><text>图</text></svg>' };
    vi.mocked(mermaid.renderMermaid)
      .mockResolvedValueOnce({ ok: true, frame })
      .mockResolvedValueOnce({ ok: false, reason: 'limit', message: '太大' });
    const host = document.createElement('div');
    host.innerHTML = '<pre><code class="language-mermaid">a</code></pre><pre><code class="language-mermaid">b</code></pre>';
    const result = await embedArticleDiagramSvgs(host, { theme: builtinDiagramTheme('paper'), maxWidth: 720, now: 3 });
    expect(result).toEqual({ rendered: 1, failed: 1 });
    const svg = host.querySelector('figure.blue-diagram svg')!;
    expect(svg.getAttribute('width')).toBe('720');
    expect(svg.getAttribute('height')).toBe('360');
    expect(host.querySelectorAll('pre')).toHaveLength(1);
  });
});

describe('bridge 长图接口对接 Rust', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function withNavigator(platform: string, userAgent: string, run: () => void) {
    const platformDesc = Object.getOwnPropertyDescriptor(navigator, 'platform');
    const uaDesc = Object.getOwnPropertyDescriptor(navigator, 'userAgent');
    Object.defineProperty(navigator, 'platform', { value: platform, configurable: true });
    Object.defineProperty(navigator, 'userAgent', { value: userAgent, configurable: true });
    try {
      run();
    } finally {
      if (platformDesc) Object.defineProperty(navigator, 'platform', platformDesc);
      else delete (navigator as unknown as Record<string, unknown>).platform;
      if (uaDesc) Object.defineProperty(navigator, 'userAgent', uaDesc);
      else delete (navigator as unknown as Record<string, unknown>).userAgent;
    }
  }

  it('仅 Tauri 桌面端（Windows / macOS）支持，纯浏览器与 Linux 返回 false', async () => {
    const { bridge: realBridge } = await vi.importActual<typeof import('../bridge')>('../bridge');
    expect(realBridge.supportsArticleImage()).toBe(false);
    vi.stubGlobal('window', { __TAURI_INTERNALS__: { invoke: vi.fn() } });
    withNavigator('Win32', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)', () => {
      expect(realBridge.supportsArticleImage()).toBe(true);
    });
    withNavigator('MacIntel', 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0)', () => {
      expect(realBridge.supportsArticleImage()).toBe(true);
    });
    withNavigator('Linux x86_64', 'Mozilla/5.0 (X11; Linux x86_64)', () => {
      expect(realBridge.supportsArticleImage()).toBe(false);
    });
  });

  it('renderArticlePng 参数名与 Rust 一致并把原始二进制转为 Uint8Array', async () => {
    const { bridge: realBridge } = await vi.importActual<typeof import('../bridge')>('../bridge');
    const invoke = vi.fn();
    vi.stubGlobal('window', { __TAURI_INTERNALS__: { invoke } });
    invoke.mockResolvedValueOnce(new Uint8Array([1, 2, 3]).buffer);
    const params = { jobId: 'job_1-A', width: 800 as const, body: '<p>正文</p>', css: 'body{}' };
    const bytes = await realBridge.renderArticlePng(params);
    expect(bytes).toBeInstanceOf(Uint8Array);
    expect([...bytes]).toEqual([1, 2, 3]);
    expect(invoke.mock.calls[0].slice(0, 2)).toEqual([
      'render_article_png',
      { jobId: 'job_1-A', width: 800, body: '<p>正文</p>', css: 'body{}' },
    ]);

    invoke.mockResolvedValueOnce(new Uint8Array([9, 8]).buffer);
    expect([...(await realBridge.renderArticlePng({ ...params, width: 375 }))]).toEqual([9, 8]);
  });

  it('cancelArticlePng 在桌面端传 jobId，非桌面端静默返回', async () => {
    const { bridge: realBridge } = await vi.importActual<typeof import('../bridge')>('../bridge');
    await expect(realBridge.cancelArticlePng('job-1')).resolves.toBeUndefined();
    const invoke = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('window', { __TAURI_INTERNALS__: { invoke } });
    await realBridge.cancelArticlePng('job-1');
    expect(invoke.mock.calls[0].slice(0, 2)).toEqual(['cancel_article_png', { jobId: 'job-1' }]);
  });

  it('saveArticlePng 以 JSON 传 path 与 pngBase64，解码后与原字节逐字节一致', async () => {
    const { bridge: realBridge } = await vi.importActual<typeof import('../bridge')>('../bridge');
    const invoke = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('window', { __TAURI_INTERNALS__: { invoke } });
    const bytes = new Uint8Array([137, 80, 78, 71, 0, 255, 127, 128]);
    const path = 'C:\\Users\\测试 图\\长图 1.png';
    await realBridge.saveArticlePng(path, bytes);
    expect(invoke).toHaveBeenCalledTimes(1);
    const [cmd, args, options] = invoke.mock.calls[0];
    expect(cmd).toBe('save_article_png');
    expect(options).toBeUndefined();
    expect(Object.keys(args).sort()).toEqual(['path', 'pngBase64']);
    expect(args.path).toBe(path);
    expect(typeof args.pngBase64).toBe('string');
    expect(args.pngBase64).toMatch(/^[A-Za-z0-9+/]+={0,2}$/);
    expect(args.pngBase64.length % 4).toBe(0);
    const decoded = Uint8Array.from(atob(args.pngBase64), (char) => char.charCodeAt(0));
    expect([...decoded]).toEqual([...bytes]);
  });

  it('saveArticlePng 编码超过 100 KB 的字节数组时分块处理不爆栈且字节完全一致', async () => {
    const { bridge: realBridge } = await vi.importActual<typeof import('../bridge')>('../bridge');
    const invoke = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('window', { __TAURI_INTERNALS__: { invoke } });
    // 长度跨越多个 32768 字节分块，且不是 3 的倍数，覆盖尾部填充
    const bytes = new Uint8Array(150_001);
    for (let i = 0; i < bytes.length; i++) bytes[i] = (i * 31 + (i >> 8)) & 0xff;
    await realBridge.saveArticlePng('/tmp/长图.png', bytes);
    const [cmd, args] = invoke.mock.calls[0];
    expect(cmd).toBe('save_article_png');
    expect(args.pngBase64.length).toBe(Math.ceil(bytes.length / 3) * 4);
    const decoded = Buffer.from(args.pngBase64, 'base64');
    expect(decoded.length).toBe(bytes.length);
    expect(decoded.equals(Buffer.from(bytes))).toBe(true);
  });
});

describe('与 publish 真实严格模式联动', () => {
  it('inlineWoff2CssFonts 拒绝残留外部引用与非法标签', async () => {
    const actual = await vi.importActual<typeof import('../publish')>('../publish');
    await expect(actual.inlineWoff2CssFonts('.katex{background:url("https://evil.test/a.png")}', { strict: true })).rejects.toThrow();
    await expect(actual.inlineWoff2CssFonts('@import url("x.css");', { strict: true })).rejects.toThrow();
    await expect(actual.inlineWoff2CssFonts('.katex{}</style>', { strict: true })).rejects.toThrow();
  });

  it('inlineWoff2CssFonts 非严格模式读取失败时保留原声明，保持旧导出降级行为', async () => {
    const actual = await vi.importActual<typeof import('../publish')>('../publish');
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('网络错误')));
    const css = await actual.inlineWoff2CssFonts('@font-face{font-family:KaTeX_Main;src:url("fonts/KaTeX_Main-Regular.woff2") format("woff2")}.katex{color:red}');
    expect(css).toContain('url("fonts/KaTeX_Main-Regular.woff2")');
    expect(css).toContain('.katex');
  });

  it('KaTeX 样式从样式表提取并全部内联 WOFF2；失败不缓存残缺样式', async () => {
    const actual = await vi.importActual<typeof import('../publish')>('../publish');
    const woff2 = new Uint8Array([0x77, 0x4f, 0x46, 0x32, 1, 2, 3, 4]);
    const style = document.createElement('style');
    style.textContent = '@font-face{font-family:KaTeX_Main;src:url("fonts/KaTeX_Main-Regular.woff2") format("woff2"),url("fonts/KaTeX_Main-Regular.woff") format("woff")}.katex{font-style:normal}';
    document.head.appendChild(style);
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    try {
      fetchMock.mockResolvedValueOnce({ ok: false, status: 500 } as unknown as Response);
      await expect(actual.collectStrictKatexCss()).rejects.toThrow();
      fetchMock.mockResolvedValueOnce({ ok: true, status: 200, arrayBuffer: async () => woff2.buffer } as unknown as Response);
      const css = await actual.collectStrictKatexCss();
      expect(css).toMatch(/data:font\/woff2;base64,d09G/);
      expect(css).toContain('format("woff2")');
      expect(css).not.toMatch(/\.woff["']?\)/);
      expect(css).not.toMatch(/url\(\s*["']?fonts\//);
      expect(css).toContain('.katex');
      // 已成功缓存：再次调用不再请求
      const calls = fetchMock.mock.calls.length;
      await expect(actual.collectStrictKatexCss()).resolves.toBe(css);
      expect(fetchMock.mock.calls.length).toBe(calls);
    } finally {
      style.remove();
    }
  });
});

describe('article_png/layout.js 测量与超宽公式处理', () => {
  const layoutSource = readFileSync('src-tauri/src/article_png/layout.js', 'utf8');
  interface Box { left: number; top: number; width: number; height: number; right: number; bottom: number }
  const box = (left: number, top: number, width: number, height: number): Box => ({
    left, top, width, height, right: left + width, bottom: top + height,
  });

  class FakeEl {
    attrs: Record<string, string> = {};
    style: Record<string, string> = {};
    className = '';
    textContent: string | null = '';
    children: FakeEl[] = [];
    parent: FakeEl | null = null;
    isConnected = true;
    replacedWith: FakeEl | null = null;
    clientWidth = 0;
    scrollWidth = 0;
    scrollHeight = 0;
    offsetWidth = 0;
    offsetHeight = 0;
    descendants: FakeEl[] = [];
    selectors: Record<string, FakeEl | null> = {};
    closestSelectors: Record<string, FakeEl | null> = {};
    transformOrigin: FakeEl | null = null;
    fixedRect = false;
    baseBox: Box;
    constructor(base: Box) { this.baseBox = base; }
    get firstElementChild(): FakeEl | null { return this.children[0] ?? null; }
    get parentElement(): FakeEl | null { return this.parent; }
    getBoundingClientRect(): Box {
      const origin = this.transformOrigin;
      const match = origin ? (origin.style.transform || '').match(/scale\(([^)]+)\)/) : null;
      if (origin && match && !this.fixedRect) {
        const scale = Number(match[1]);
        if (Number.isFinite(scale)) {
          const o = origin.baseBox;
          const left = o.left + (this.baseBox.left - o.left) * scale;
          const top = o.top + (this.baseBox.top - o.top) * scale;
          const right = o.left + (this.baseBox.right - o.left) * scale;
          const bottom = o.top + (this.baseBox.bottom - o.top) * scale;
          return { left, top, right, bottom, width: right - left, height: bottom - top };
        }
      }
      return { ...this.baseBox };
    }
    querySelectorAll(_selector: string): FakeEl[] { return this.descendants; }
    querySelector(selector: string): FakeEl | null { return this.selectors[selector] ?? null; }
    closest(selector: string): FakeEl | null { return this.closestSelectors[selector] ?? null; }
    getAttribute(name: string): string | null { return name in this.attrs ? this.attrs[name] : null; }
    setAttribute(name: string, value: string): void { this.attrs[name] = value; }
    replaceWith(node: FakeEl): void { this.replacedWith = node; this.isConnected = false; }
  }

  function makeFormula(options: {
    dataLatex?: string | null;
    annotation?: string;
    childRight: number;
    fixedOverflow?: boolean;
    hiddenMathmlRight?: number;
    svgPathRight?: number;
  }) {
    const outer = new FakeEl(box(20, 24, 335, 40));
    outer.attrs['data-type'] = 'math-block';
    if (options.dataLatex) outer.attrs['data-latex'] = options.dataLatex;
    const display = new FakeEl(box(20, 24, 335, 40));
    display.clientWidth = 335;
    display.scrollWidth = 335;
    const formula = new FakeEl(box(20, 24, 335, 40));
    formula.scrollWidth = 335;
    formula.scrollHeight = 40;
    formula.offsetWidth = 335;
    formula.offsetHeight = 40;
    formula.transformOrigin = formula;
    formula.parent = display;
    const child = new FakeEl(box(20, 24, options.childRight - 20, 56));
    child.transformOrigin = formula;
    child.parent = formula;
    child.fixedRect = Boolean(options.fixedOverflow);
    const noise: FakeEl[] = [];
    if (options.hiddenMathmlRight) {
      const mathml = new FakeEl(box(20, 24, options.hiddenMathmlRight - 20, 20));
      mathml.transformOrigin = formula;
      mathml.closestSelectors['.katex-mathml'] = mathml;
      noise.push(mathml);
    }
    if (options.svgPathRight) {
      const svg = new FakeEl(box(20, 24, 20, 20));
      svg.closestSelectors['svg'] = svg;
      const path = new FakeEl(box(20, 24, options.svgPathRight - 20, 16));
      path.transformOrigin = formula;
      path.parent = svg;
      noise.push(path);
    }
    formula.descendants = [child, ...noise];
    display.descendants = [formula, child, ...noise];
    display.selectors['.katex'] = formula;
    if (options.annotation) {
      const annotation = new FakeEl(box(0, 0, 0, 0));
      annotation.textContent = options.annotation;
      display.selectors['annotation[encoding="application/x-tex"]'] = annotation;
    }
    display.closestSelectors['[data-latex]'] = options.dataLatex ? outer : null;
    display.closestSelectors['[data-type="math-block"]'] = outer;
    outer.children = [display];
    display.parent = outer;
    return { outer, display, formula, child };
  }

  async function runLayoutScenario(options: {
    width: number;
    rootBox: Box | null;
    docScrollHeight: number;
    bodyScrollHeight?: number;
    bodyHeight?: number;
    displays?: FakeEl[];
    wraps?: FakeEl[];
  }) {
    const root = options.rootBox ? new FakeEl(options.rootBox) : null;
    if (root && options.rootBox) {
      root.clientWidth = options.width;
      root.scrollWidth = options.width;
      root.scrollHeight = options.rootBox.height;
    }
    const bodyHeight = options.bodyHeight ?? options.docScrollHeight;
    const body = new FakeEl(box(0, 0, options.width, bodyHeight));
    body.scrollHeight = options.bodyScrollHeight ?? options.docScrollHeight;
    body.scrollWidth = options.width;
    const created: FakeEl[] = [];
    const fakeDocument = {
      documentElement: { clientWidth: options.width, scrollWidth: options.width, scrollHeight: options.docScrollHeight },
      body,
      fonts: { ready: Promise.resolve() },
      images: [],
      getElementById: (id: string) => (id === 'blue-article-root' ? root : null),
      querySelectorAll: (selector: string) => {
        if (selector === '.blue-article-table-wrap') return options.wraps ?? [];
        if (selector === '.katex-display') return options.displays ?? [];
        return [];
      },
      createElement: () => {
        const el = new FakeEl(box(0, 0, 0, 0));
        created.push(el);
        return el;
      },
    };
    const fakeWindow = {
      getComputedStyle: () => ({
        paddingLeft: '0px',
        paddingRight: '0px',
        borderLeftWidth: '0px',
        marginTop: '0px',
        marginBottom: '0px',
      }),
      innerWidth: options.width,
      scrollY: 0,
      devicePixelRatio: 1,
    };
    vi.stubGlobal('document', fakeDocument);
    vi.stubGlobal('window', fakeWindow);
    const result = await new Function(`return ${layoutSource}`)();
    return { result, created };
  }

  it.each([
    ['一行短文（375 宽、900 高视口）', 375, 900, 75.89],
    ['一行短文（800 宽、1000 高视口）', 800, 1000, 117.11],
    ['不到一屏', 375, 900, 480],
    ['超过一屏', 375, 900, 1400],
  ])('%s：按 #blue-article-root 的真实高度截图，不被初始视口撑大', async (_name, width, viewport, rootHeight) => {
    const { result } = await runLayoutScenario({
      width,
      rootBox: box(0, 0, width, rootHeight),
      docScrollHeight: Math.max(viewport, rootHeight),
      bodyScrollHeight: Math.max(viewport, rootHeight),
    });
    expect(result.width).toBe(width);
    expect(result.height).toBeCloseTo(rootHeight, 2);
    if (rootHeight < viewport) expect(result.height).toBeLessThan(viewport);
    expect(result.overflowX).toBe(0);
    expect(result.fallbackMathCount).toBe(0);
  });

  it('找不到 #blue-article-root 时才回退到文档高度', async () => {
    const { result } = await runLayoutScenario({
      width: 375,
      rootBox: null,
      docScrollHeight: 1500,
      bodyScrollHeight: 1480,
      bodyHeight: 1480,
    });
    expect(result.height).toBe(1500);
  });

  it('正常宽度的块公式不缩放也不替换', async () => {
    const formula = makeFormula({ dataLatex: 'x^2', childRight: 355 });
    const { result } = await runLayoutScenario({
      width: 375,
      rootBox: box(0, 0, 375, 120),
      docScrollHeight: 900,
      displays: [formula.display],
    });
    expect(formula.formula.style.transform).toBeUndefined();
    expect(formula.outer.replacedWith).toBeNull();
    expect(result.fallbackMathCount).toBe(0);
  });

  it('超宽块公式按真实内容宽度等比缩放，不设置 overflow hidden 裁切', async () => {
    const formula = makeFormula({ dataLatex: 'x+y', childRight: 431.91 });
    const { result } = await runLayoutScenario({
      width: 375,
      rootBox: box(0, 0, 375, 160),
      docScrollHeight: 900,
      displays: [formula.display],
    });
    expect(formula.outer.replacedWith).toBeNull();
    expect(formula.formula.style.transform).toMatch(/^scale\(0\.81/);
    expect(formula.display.style.overflow).toBeUndefined();
    expect(formula.display.style.height).toBe('46px');
    expect(result.fallbackMathCount).toBe(0);
  });

  it('所需缩放比低于可读下限时替换为可换行源码块并从 data-latex 提取原文', async () => {
    const latex = `${'x+'.repeat(55)}y`;
    const formula = makeFormula({ dataLatex: latex, childRight: 1420 });
    const { result } = await runLayoutScenario({
      width: 375,
      rootBox: box(0, 0, 375, 160),
      docScrollHeight: 900,
      displays: [formula.display],
    });
    expect(formula.formula.style.transform).toBeUndefined();
    const block = formula.outer.replacedWith;
    expect(block).not.toBeNull();
    expect(block!.className).toBe('blue-math-overflow-fallback');
    expect(block!.textContent).toBe(latex);
    expect(block!.style.whiteSpace).toBe('pre-wrap');
    expect(block!.style.overflowWrap).toBe('anywhere');
    expect(result.fallbackMathCount).toBe(1);
  });

  it('缺少 data-latex 时从 KaTeX annotation 提取公式原文', async () => {
    const formula = makeFormula({ dataLatex: null, annotation: '\\frac{a}{b}+c', childRight: 1500 });
    const { result } = await runLayoutScenario({
      width: 375,
      rootBox: box(0, 0, 375, 160),
      docScrollHeight: 900,
      displays: [formula.display],
    });
    expect(formula.outer.replacedWith?.textContent).toBe('\\frac{a}{b}+c');
    expect(result.fallbackMathCount).toBe(1);
  });

  it('缩放后仍有子节点越过容器右边界时同样替换为源码块，绝不静默裁切', async () => {
    const formula = makeFormula({ dataLatex: 'a+b', childRight: 500, fixedOverflow: true });
    const { result } = await runLayoutScenario({
      width: 375,
      rootBox: box(0, 0, 375, 160),
      docScrollHeight: 900,
      displays: [formula.display],
    });
    expect(formula.formula.style.transform).toBe('');
    expect(formula.display.style.height).toBe('');
    expect(formula.outer.replacedWith?.className).toBe('blue-math-overflow-fallback');
    expect(formula.outer.replacedWith?.textContent).toBe('a+b');
    expect(result.fallbackMathCount).toBe(1);
  });

  it('隐藏的 MathML 副本与 SVG 内部图元不参与宽度测量和溢出判断', async () => {
    const normal = makeFormula({ dataLatex: 'E=mc^2', childRight: 355, hiddenMathmlRight: 5000, svgPathRight: 7000 });
    const first = await runLayoutScenario({
      width: 375,
      rootBox: box(0, 0, 375, 120),
      docScrollHeight: 900,
      displays: [normal.display],
    });
    expect(normal.formula.style.transform).toBeUndefined();
    expect(normal.outer.replacedWith).toBeNull();
    expect(first.result.fallbackMathCount).toBe(0);

    const scaled = makeFormula({ dataLatex: 'x+y', childRight: 431.91, hiddenMathmlRight: 5000, svgPathRight: 7000 });
    const second = await runLayoutScenario({
      width: 375,
      rootBox: box(0, 0, 375, 160),
      docScrollHeight: 900,
      displays: [scaled.display],
    });
    expect(scaled.formula.style.transform).toMatch(/^scale\(0\.81/);
    expect(scaled.outer.replacedWith).toBeNull();
    expect(second.result.fallbackMathCount).toBe(0);
  });

  it('长图样式为公式源码块提供柔和边框与自动换行', () => {
    const css = readFileSync('src/services/articleImage.css', 'utf8');
    const rule = css.match(/\.blue-math-overflow-fallback\s*\{[^}]*\}/)?.[0] ?? '';
    expect(rule).toContain('overflow-wrap: anywhere');
    expect(rule).toContain('white-space: pre-wrap');
    expect(rule).toContain('border: 1px solid');
    expect(rule).toContain('border-radius');
  });
});

describe('长图当次复用上传前的本地副本', () => {
  const SMALL_PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
  it('复用校验通过的本地副本，并分别报告复用张数与最终占位失败张数', async () => {
    class ImageStub {
      crossOrigin = '';
      referrerPolicy = '';
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      naturalWidth = 0;
      naturalHeight = 0;
      set src(value: string) {
        networkLoads.push(value);
        queueMicrotask(() => this.onerror?.());
      }
    }
    const networkLoads: string[] = [];
    vi.stubGlobal('Image', ImageStub);
    const resolve = vi.fn(async (url: string) => (url.includes('ok')
      ? { matched: true, mime: 'image/png', base64: SMALL_PNG }
      : { matched: false, reason: 'sha1_mismatch' }));
    const localAssets = {
      urls: ['https://cdn.test/ok.png', 'https://cdn.test/bad.png'],
      candidates: new Map(),
      has: (url: string) => url.includes('ok') || url.includes('bad'),
      resolve,
    };
    const result = await buildArticleImage(
      snap('![好](https://cdn.test/ok.png)\n\n![坏](https://cdn.test/bad.png)', { localAssets }),
      'desktop',
      null,
    );
    const host = parse(result.body);
    expect(host.querySelectorAll('img')).toHaveLength(1);
    expect(host.querySelector('img')?.getAttribute('src')).toBe(`data:image/png;base64,${SMALL_PNG}`);
    expect([...host.querySelectorAll('.blue-img-placeholder')].map((el) => el.textContent)).toEqual(['坏']);
    expect(result.reusedLocalCount).toBe(1);
    expect(result.failedImageCount).toBe(1);
    expect(result.warnings).toContain('有 1 张网络图片未能加载，已保留占位');
    expect(result.warnings).toContain('已复用 1 张上传前的本地副本');
    expect(result.warnings).toContain('共有 1 张图片未能嵌入，已保留占位');
    // 校验通过的本地副本不再走网络加载，只有退回外链的那张进入网络加载
    expect(networkLoads).toEqual(['https://cdn.test/bad.png']);
  });
});
