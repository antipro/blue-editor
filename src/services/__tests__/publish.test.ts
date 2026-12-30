import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { JSONContent } from '@tiptap/core';

vi.mock('../bridge', () => ({
  isMac: () => false,
  resolveLocalFilePath: vi.fn((src: string) => (src === './local.png' ? '/docs/local.png' : null)),
  bridge: { readImageBase64: vi.fn() },
}));

import { bridge, resolveLocalFilePath } from '../bridge';
import { migrateSkinId } from '../../styles/skins';
import { createBlueEditor } from '../../editor/createEditor';
import { editorJsonToMarkdown, renderSplitPreview } from '../markdown';
import { unzipSync, strFromU8 } from 'fflate';
import {
  buildPlatformArticle,
  buildPlatformHtml,
  buildPrintHtml,
  buildPrintHtmlWithReport,
  buildStandaloneHtml,
  buildStandaloneHtmlWithReport,
  countExternalImages,
  exportDocxBytes,
  renderQuoteCard,
} from '../publish';
import type { LocalAssetSnapshot } from '../../ui/imageUpload';
import { freezeLocalAssetSnapshot, ImageUploadRegistry } from '../../ui/imageUpload';

it('括号公式在分屏、网页、打印、三平台与 Word 中保留数学结构', async () => {
  const md = String.raw`行内 \(x^2\)

\[ e\sim\pi_\theta(e\mid s) \]

\[
\frac{a}{\sqrt{b}}
\]`;
  const pages = [await buildStandaloneHtml('', md, null), await buildPrintHtml('', md, null)];
  for (const root of [renderSplitPreview(md).fragment, ...pages.map(html => new DOMParser().parseFromString(html, 'text/html').body)]) {
    expect(root.querySelectorAll('.katex')).toHaveLength(3);
    expect(root.querySelectorAll('.katex-display')).toHaveLength(2);
  }
  for (const platform of ['wechat', 'zhihu', 'juejin'] as const) {
    const article = await buildPlatformArticle(md, platform, 'blue');
    const body = new DOMParser().parseFromString(article.html, 'text/html').body;
    expect(body.querySelectorAll('math')).toHaveLength(3);
    expect(body.querySelectorAll('math[display="block"]')).toHaveLength(2);
  }
  const xml = strFromU8(unzipSync(await exportDocxBytes(md))['word/document.xml']);
  const doc = new DOMParser().parseFromString(xml, 'application/xml');
  expect(doc.getElementsByTagName('m:oMath')).toHaveLength(3);
  for (const tag of ['m:sSup', 'm:sSub', 'm:f', 'm:rad']) expect(doc.getElementsByTagName(tag)).toHaveLength(1);
  expect(doc.getElementsByTagName('m:oMath')[1].textContent).toBe('e∼πθ(e∣s)');
});

it('Word 把美元符号公式写成原生公式，价格、转义美元符号和代码保留原文', async () => {
  const markdown = [
    '花费 $5 和 $10，区间 $10-$20，行内 $x^2$。还有 $2^3$4。',
    '$$a+b$$',
    '$$\n\\frac{1}{2}\n$$',
    '行内代码 `$y^3$` 与转义 \\$z\\$',
    '```text\n$$c+d$$\n$u$\n```',
  ].join('\n\n');
  const xml = strFromU8(unzipSync(await exportDocxBytes(markdown))['word/document.xml']);
  const doc = new DOMParser().parseFromString(xml, 'application/xml');
  const formulas = [...doc.getElementsByTagName('m:oMath')];
  expect(formulas.map(eq => eq.textContent)).toEqual(['x2', 'a+b', '12']);
  expect(formulas[0].getElementsByTagName('m:sSup')).toHaveLength(1);
  expect(formulas[2].getElementsByTagName('m:f')).toHaveLength(1);
  const text = [...doc.getElementsByTagName('w:t')].map(run => run.textContent).join('');
  for (const value of ['花费 $5 和 $10', '$10-$20', '$2^3$4', '$y^3$', '$z$', '$$c+d$$', '$u$']) expect(text).toContain(value);
  expect(text).not.toContain('x^2');
});

it('Word 仅把价格后面的公式写进 OMML，正文保留完整价格', async () => {
  const cases = [
    ['$10-$20（含税），另有$x^2$', '$10-$20（含税），另有', 'x2', true],
    ['$10-$20 (incl. tax)，另有$x^2$', '$10-$20 (incl. tax)，另有', 'x2', true],
    ['$10-$20，另有$x^2$', '$10-$20，另有', 'x2', true],
    ['共有$5!$种排列', '共有种排列', '5!', false],
    ['花费 $5 和 $10 计算 $a+b$', '花费 $5 和 $10 计算 ', 'a+b', false],
    ['$2 xy$', '', '2xy', false],
    ['$2 x + 1$', '', '2x+1', false],
    ['$3.14 r^2$', '', '3.14r2', true],
    ['$2 \\times 3$', '', '2×3', false],
    ['$1+1=2$', '', '1+1=2', false],
    ['$$a+b$$', '', 'a+b', false],
    ['\\(x^2\\)', '', 'x2', true],
  ] as const;
  const source = cases.map(([markdown]) => markdown).join('\n\n');
  const xml = strFromU8(unzipSync(await exportDocxBytes(source))['word/document.xml']);
  const doc = new DOMParser().parseFromString(xml, 'application/xml');
  const paragraphs = [...doc.getElementsByTagName('w:p')];
  expect(paragraphs).toHaveLength(cases.length);
  cases.forEach(([markdown, text, formula, hasExponent], i) => {
    const paragraph = paragraphs[i];
    expect([...paragraph.getElementsByTagName('w:t')].map(t => t.textContent).join(''), markdown).toBe(text);
    const equations = [...paragraph.getElementsByTagName('m:oMath')];
    expect(equations.map(m => m.textContent), markdown).toEqual([formula]);
    expect(equations[0].getElementsByTagName('m:sSup'), markdown).toHaveLength(hasExponent ? 1 : 0);
  });
});

it('Word 原生公式区分数学字母、粗体和正体', async () => {
  const md = String.raw`\(\mathbb{R}=R\) \(\mathbf{v}=v\) \(\mathrm{x}=x\) \(\mathcal{R}\mathfrak{R}\mathsf{R}\mathtt{R}\)`;
  const xml = strFromU8(unzipSync(await exportDocxBytes(md))['word/document.xml']);
  const doc = new DOMParser().parseFromString(xml, 'application/xml');
  const equations = [...doc.getElementsByTagName('m:oMath')];
  expect(equations.map(eq => eq.textContent)).toEqual(['ℝ=R', 'v=v', 'x=x', 'ℛℜ𝖱𝚁']);
  for (const [i, style] of [[1, 'b'], [2, 'p']] as const) {
    const runs = equations[i].getElementsByTagName('m:r');
    expect(runs[0].getElementsByTagName('m:sty')[0].getAttribute('m:val')).toBe(style);
    expect(runs[2].getElementsByTagName('m:sty')).toHaveLength(0);
  }
});

describe('buildPlatformHtml', () => {
  it('公众号脚注把网址里的标签当作原文显示', () => {
    const md = '<div><a href="https://example.com/&lt;em&gt;x&lt;/em&gt;">链接</a></div>';
    const { html } = buildPlatformHtml(md, 'wechat', 'blue');
    const body = new DOMParser().parseFromString(html, 'text/html').body;
    expect(body.querySelector('h3 + p')?.textContent).toBe('[1] https://example.com/<em>x</em>');
    expect(body.querySelector('em')).toBeNull();
  });

  it.each(['![徽章](https://img.example/a.png "图注")', '前**文**![徽章](https://img.example/a.png "图注")后文'])
    ('公众号把外链改成脚注时完整保留图文顺序和图片属性 %s', content => {
      const result = buildPlatformHtml(`[${content}](https://example.com/page)`, 'wechat', 'blue');
      const body = new DOMParser().parseFromString(result.html, 'text/html').body;
      expect(result.remoteImgCount).toBe(1);
      expect(result.refCount).toBe(1);
      expect(body.querySelector('a')).toBeNull();
      const img = body.querySelector('img')!;
      expect(img.getAttribute('src')).toBe('https://img.example/a.png');
      expect(img.alt).toBe('徽章');
      expect(img.title).toBe('图注');
      expect(img.style.maxWidth).toBe('100%');
      expect(img.style.height).toBe('auto');
      img.replaceWith('【图】');
      expect(body.querySelector('p')?.textContent).toBe(content.startsWith('!') ? '【图】[1]' : '前文【图】后文[1]');
      expect(body.querySelector('h3 + p')?.textContent).toBe('[1] https://example.com/page');
    });

  it('公众号去掉外链时保留分数结构和脚注', () => {
    const { html } = buildPlatformHtml(String.raw`[\(\frac{a}{b}\)](https://example.com)`, 'wechat', 'blue');
    const body = new DOMParser().parseFromString(html, 'text/html').body;
    expect(body.querySelector('a')).toBeNull();
    expect(body.querySelectorAll('math mfrac')).toHaveLength(1);
    expect(body.querySelector('math')?.parentElement?.nextElementSibling?.textContent).toBe('[1]');
    expect(body.textContent).toContain('https://example.com');
  });
  it.each(['wechat', 'zhihu', 'juejin'] as const)('%s：公式只输出一份原生 MathML，块级公式可横向滚动', (platform) => {
    const md = '$E = mc^2$\n\n$$ \\int_{-\\infty}^{+\\infty} e^{-x^2} dx = \\sqrt{\\pi} $$';
    const { html, plain } = buildPlatformHtml(md, platform, 'blue');
    const host = document.createElement('div');
    host.innerHTML = html;
    expect(host.querySelectorAll('math')).toHaveLength(2);
    expect(host.querySelector('span > math[display="inline"] msup')).not.toBeNull();
    const block = host.querySelector('section > math[display="block"]');
    expect(block?.querySelector('msqrt')).toBeTruthy();
    expect(block?.parentElement?.style.overflowX).toBe('auto');
    expect(html).not.toMatch(/class=|data-latex=|data-type=|<annotation/);
    expect(html + plain).not.toMatch(/\$|\\int/);
  });

  it('公众号外链转脚注、本地图片移除并注入内联样式', () => {
    const markdown = [
      '# 标题',
      '',
      '正文 [文档](https://example.com) 与 [相对](/docs/guide)。',
      '',
      '![本地](./local.png)，![网络](https://example.com/p.png)',
      '',
      '```js',
      'const a = 1;',
      '  indented',
      '```',
    ].join('\n');

    const result = buildPlatformHtml(markdown, 'wechat', 'blue');

    expect(result.localImgCount).toBe(1);
    expect(result.refCount).toBe(1);
    expect(result.html).toContain('[本地图片，请在后台重新上传]');
    expect(result.html).not.toContain('href="https://example.com"');
    expect(result.html).toContain('[1]');
    expect(result.html).toContain('参考资料');
    expect(result.html).toContain('https://example.com');
    expect(result.html).toContain('font-size: 22px');
    expect(result.html).toContain('rgb(29, 78, 216)');
    expect(result.html).toContain('<span style="color:#cf222e;font-weight:500">const</span> a = <span style="color:#0550ae">1</span>;<br> &nbsp;indented');
    expect(result.html).toContain('<section style="font-family:');
    expect(result.html).not.toContain('class=');
    expect(result.plain).toContain('正文 文档[1] 与 相对。');
  });

  it('知乎与掘金保留原链接且不加公众号主题色', () => {
    const markdown = '# 标题\n\n[文档](https://example.com)';
    for (const platform of ['zhihu', 'juejin'] as const) {
      const result = buildPlatformHtml(markdown, platform, 'simple');
      expect(result.refCount).toBe(0);
      expect(result.html).toContain('href="https://example.com"');
      expect(result.html).not.toContain('参考资料');
      expect(result.html).not.toContain('#1d4ed8');
      expect(result.html).toContain('font-size: 22px');
    }
  });

  it.each(['blue', 'simple', 'tech'] as const)('%s：宽表格和代码块独立滚动，行内代码折行', (theme) => {
    const hash = 'b8539569580771456407a464948cd49685ec75f9cb65b8ed46d4454880e85733';
    const md = [
      '| 层 | 路径 | 说明 |\n| --- | --- | --- |\n| 后端组件 | `yjs-parent/yjs-vue` | 同步文档 |',
      `- SHA：\`${hash}\``,
      '```\n' + hash + '\n```',
      '![网络](https://example.com/p.png)',
    ].join('\n\n');
    for (const platform of ['wechat', 'zhihu', 'juejin'] as const) {
      const host = document.createElement('div');
      host.innerHTML = buildPlatformHtml(md, platform, theme).html;
      const table = host.querySelector('section > section > table')!;
      expect(table.parentElement!.style.overflowX).toBe('auto');
      expect(table.parentElement!.style.maxWidth).toBe('100%');
      expect(table.querySelectorAll('th')).toHaveLength(3);
      expect(table.querySelector('td')!.style.minWidth).toBe('8em');
      const inline = host.querySelector('li code') as HTMLElement;
      expect(inline.style.overflowWrap).toBe('anywhere');
      expect(inline.style.whiteSpace).toBe('normal');
      const pre = host.querySelector('pre')!;
      expect(pre.style.overflowX).toBe('auto');
      expect(pre.style.maxWidth).toBe('100%');
      expect(pre.style.boxSizing).toBe('border-box');
      const block = pre.querySelector('code')!;
      expect(block.style.whiteSpace).toBe('pre');
      expect(block.style.wordBreak).toBe('normal');
      expect(block.style.overflowWrap).toBe('normal');
      expect(host.querySelector('img')!.style.maxWidth).toBe('100%');
      expect(host.querySelector('img')!.style.height).toBe('auto');
    }
  });

  it.each(['wechat', 'zhihu', 'juejin'] as const)('%s：任务列表在纯文本保留 [x]/[ ]，富文本改为无圆点的内联复选符号且不含 input/class/data-*', (platform) => {
    const { html, plain } = buildPlatformHtml('- [x] 复核\n- [ ] 待办', platform, 'blue');
    expect(html).toContain('☑');
    expect(html).toContain('☐');
    expect(html).toContain('line-through');
    expect(html).not.toContain('[x] 复核');
    expect(html).not.toContain('[ ] 待办');
    expect(html).not.toContain('<input');
    expect(html).not.toContain('data-checked');
    expect(html).not.toContain('data-type="taskList"');
    expect(html).not.toContain('class=');
    expect(plain).toContain('[x] 复核');
    expect(plain).toContain('[ ] 待办');
  });

  it.each(['wechat', 'zhihu', 'juejin'] as const)('%s：代码块输出纯内联语法高亮（无 class），微信换行转换不破坏 span 标签', (platform) => {
    const md = '```typescript\nconst greet = (name: string) => {\n  return name;\n};\n```';
    const { html: lightHtml } = buildPlatformHtml(md, platform, 'blue');
    expect(lightHtml).toContain('color:#cf222e');
    expect(lightHtml).not.toContain('class=');
    if (platform === 'wechat') expect(lightHtml).toContain('<br>');

    const { html: darkHtml } = buildPlatformHtml(md, platform, 'tech');
    expect(darkHtml).toContain('color:#7dd3fc');
    expect(darkHtml).not.toContain('class=');
  });

  it.each(['wechat', 'zhihu', 'juejin'] as const)('%s：松散任务列表含嵌套子列表和后续段落，顺序不变且不生成 span > p', (platform) => {
    const md = '- [x] **开始**\n  - [ ] 子项\n\n  后续段落';
    const { html } = buildPlatformHtml(md, platform, 'blue');
    const body = new DOMParser().parseFromString(html, 'text/html').body;
    const li = body.querySelector('li')!;
    // 节点顺序严格保持：首段 → 子列表 → 后续段落
    expect([...li.children].map((el) => el.tagName)).toEqual(['P', 'UL', 'P']);
    const text = (li.textContent || '').replace(/\s+/g, '');
    expect(text.indexOf('开始')).toBeGreaterThanOrEqual(0);
    expect(text.indexOf('开始')).toBeLessThan(text.indexOf('子项'));
    expect(text.indexOf('子项')).toBeLessThan(text.indexOf('后续段落'));
    // 绝不能把块级元素塞进 span
    expect(body.querySelector('span > p, span > div, span > pre')).toBeNull();
    // 复选符号位于首段内与正文同行，且本身不带删除线
    const firstP = li.querySelector('p')!;
    const icon = [...firstP.querySelectorAll('span')].find((el) => el.textContent === '☑')!;
    expect(icon).toBeTruthy();
    expect(firstP.textContent).toContain('开始');
    expect(icon.getAttribute('style') || '').not.toContain('line-through');
    // 首段正文带完成态颜色与删除线，且与复选符号同在首段内部
    const struck = [...firstP.querySelectorAll('span')].find((el) => (el.getAttribute('style') || '').includes('line-through'));
    expect(struck?.textContent).toContain('开始');
    expect(struck?.querySelector('p, div, pre')).toBeNull();
    // 后续独立段落只在其正文上带完成态，不包裹子列表
    const later = li.children[2] as HTMLElement;
    const laterStruck = [...later.querySelectorAll('span')].find((el) => (el.getAttribute('style') || '').includes('line-through'));
    expect(laterStruck?.textContent).toContain('后续段落');
    expect(laterStruck?.querySelector('ul, ol')).toBeNull();
    // 子项仍是未完成态
    const sub = body.querySelector('li li')!;
    expect(sub.textContent).toContain('☐');
    expect(sub.textContent).toContain('子项');
  });

  it.each(['wechat', 'zhihu', 'juejin'] as const)('%s：已完成父任务含未完成子任务，划线元素不包含子列表或子任务文本', (platform) => {
    const md = '- [x] 父任务\n  - [ ] 子任务';
    const { html } = buildPlatformHtml(md, platform, 'blue');
    const body = new DOMParser().parseFromString(html, 'text/html').body;
    const struck = [...body.querySelectorAll<HTMLElement>('*')].filter((el) => (el.getAttribute('style') || '').includes('line-through'));
    expect(struck.some((el) => el.textContent?.includes('父任务'))).toBe(true);
    for (const el of struck) {
      expect(el.textContent).not.toContain('子任务');
      expect(el.textContent).not.toContain('☐');
      expect(el.querySelector('ul, ol')).toBeNull();
    }
    expect(body.querySelector('span > ul, span > li, span > p')).toBeNull();
    const text = (body.textContent || '').replace(/\s+/g, '');
    expect(text.indexOf('父任务')).toBeLessThan(text.indexOf('子任务'));
  });

  it.each(['wechat', 'zhihu', 'juejin'] as const)('%s：任务项内含链接、粗斜体与行内代码仍排版自然', (platform) => {
    const md = '- [x] 查看 [文档](https://example.com) 和 **粗体** *斜体* `code`\n- [ ] 待办 **加粗** [链接](https://example.com/a)';
    const { html } = buildPlatformHtml(md, platform, 'blue');
    const body = new DOMParser().parseFromString(html, 'text/html').body;
    expect(body.querySelectorAll('li')).toHaveLength(2);
    expect(body.querySelector('span > p, span > div, span > pre')).toBeNull();
    const first = body.querySelector('li')!;
    expect(first.textContent).toContain('☑');
    expect(first.textContent).toContain('文档');
    expect(first.textContent).toContain('粗体');
    expect(first.textContent).toContain('斜体');
    expect(first.querySelector('strong')?.textContent).toBe('粗体');
    expect(first.querySelector('em')?.textContent).toBe('斜体');
    expect(first.querySelector('code')?.textContent).toBe('code');
    if (platform === 'wechat') {
      expect(first.querySelector('a')).toBeNull();
      expect(first.textContent).toContain('文档[1]');
    } else {
      expect(first.querySelector('a')?.getAttribute('href')).toBe('https://example.com');
      expect(first.querySelector('a')?.textContent).toBe('文档');
    }
    const struck = [...first.querySelectorAll<HTMLElement>('*')].find((el) => (el.getAttribute('style') || '').includes('line-through'));
    expect(struck?.textContent).toContain('粗体');
    expect(struck?.textContent).toContain('斜体');
    const second = body.querySelectorAll('li')[1];
    expect(second.textContent).toContain('☐');
    expect(second.querySelector('strong')?.textContent).toBe('加粗');
    expect(second.querySelector('span[style*="line-through"]')).toBeNull();
  });

  it('公众号代码块缩进与多行字符串换行保留', () => {
    const md = '```js\nconst s = `第一行\n  第二行`;\n  indented\n```';
    const { html } = buildPlatformHtml(md, 'wechat', 'blue');
    expect(html).toContain('<br>');
    // 缩进保留为不换行空格
    expect(html).toMatch(/&nbsp;| \u00a0/);
    const body = new DOMParser().parseFromString(html, 'text/html').body;
    const code = body.querySelector('pre > code')!;
    // 把 <br> 还原成换行后，代码各行内容与原文逐行一致
    const clone = code.cloneNode(true) as HTMLElement;
    clone.querySelectorAll('br').forEach((br) => br.replaceWith('\n'));
    expect((clone.textContent || '').replace(/\u00a0/g, ' ').replace(/\n$/, '')).toBe('const s = `第一行\n  第二行`;\n  indented');
    // 多行代码至少保留 2 个换行分隔
    expect((html.match(/<br>/g) || []).length).toBeGreaterThanOrEqual(2);
  });

  it('五种提示框（含 [!CAUTION]）在公众号复制、单文件 HTML 与打印稿中都有警示色', async () => {
    const md = [
      '> [!NOTE]', '> 说明',
      '', '> [!TIP]', '> 提示',
      '', '> [!WARNING]', '> 注意',
      '', '> [!IMPORTANT]', '> 重点',
      '', '> [!CAUTION]', '> 警示内容',
    ].join('\n');
    for (const platform of ['wechat', 'zhihu', 'juejin'] as const) {
      const result = buildPlatformHtml(md, platform, 'blue', true);
      expect(result.html).toMatch(/color:\s*(?:#a63446|rgb\(166,\s*52,\s*70\))/i);
      expect(result.plain).toContain('警示');
      expect(result.html).not.toContain('[!CAUTION]');
    }
    for (const html of [await buildStandaloneHtml('标题', md, null, true), await buildPrintHtml('标题', md, null, null, true)]) {
      expect(html).toContain('.callout-box[data-kind="caution"] { --callout-tone: #a63446; }');
      const page = new DOMParser().parseFromString(html, 'text/html');
      expect(page.querySelector('.callout-box[data-kind="caution"] .callout-head')?.textContent).toBe('警示');
      expect(page.querySelectorAll('.callout-box')).toHaveLength(5);
    }
  });

  it('单文件 HTML 与源码模式打印稿渲染只读复选框并输出 .hljs-* 高亮与样式', async () => {
    const md = '- [ ] 待办事项\n- [x] 已完成事项\n\n```typescript\nconst answer = 42;\n```';
    for (const html of [await buildStandaloneHtml('文', md, null), await buildPrintHtml('文', md, null)]) {
      const doc = new DOMParser().parseFromString(html, 'text/html');
      const items = doc.querySelectorAll('ul[data-type="taskList"] > li[data-type="taskItem"]');
      expect(items).toHaveLength(2);
      const inputs = doc.querySelectorAll<HTMLInputElement>('input[type="checkbox"]');
      expect(inputs).toHaveLength(2);
      expect(inputs[0].hasAttribute('checked')).toBe(false);
      expect(inputs[0].disabled).toBe(true);
      expect(inputs[1].hasAttribute('checked')).toBe(true);
      expect(inputs[1].disabled).toBe(true);
      expect(doc.body.textContent).not.toContain('[x]');
      expect(doc.body.textContent).not.toContain('[ ]');
      expect(doc.querySelector('pre > code .hljs-keyword')?.textContent).toBe('const');
      expect(doc.querySelector('pre > code .hljs-number')?.textContent).toBe('42');
      expect(doc.head.querySelector('style')?.textContent).toContain('.hljs-keyword');
    }
  });

  it('空文档只有容器和默认主题样式', () => {
    const result = buildPlatformHtml('', 'zhihu', 'tech');
    expect(result.refCount).toBe(0);
    expect(result.localImgCount).toBe(0);
    expect(result.plain).toBe('');
    expect(result.html).toContain('<section style="font-family:');
    expect(result.html).not.toContain('参考资料');
  });
});

describe('buildStandaloneHtml', () => {
  beforeEach(() => {
    vi.mocked(bridge.readImageBase64).mockReset();
  });

  it('内嵌本地图片并转义标题', async () => {
    vi.mocked(bridge.readImageBase64).mockResolvedValue({ mime: 'image/png', base64: 'AAAA' });
    const html = await buildStandaloneHtml(
      '<测试> & "标题"',
      '![本地](./local.png)',
      '/docs/article.md'
    );

    expect(html).toContain('<title>&lt;测试&gt; &amp; &quot;标题&quot;</title>');
    expect(html).toContain('src="data:image/png;base64,AAAA"');
    expect(html).toContain('max-width: 780px');
  });

  it('图片读取失败时保留原引用', async () => {
    vi.mocked(bridge.readImageBase64).mockRejectedValue(new Error('读取失败'));
    const html = await buildStandaloneHtml('标题', '![本地](./local.png)', '/docs/article.md');
    expect(html).toContain('src="./local.png"');
  });
});

describe('打印与单文件 HTML 表格对齐', () => {
  it('富文本 DOM 来源保留合法对齐，剥离 width 与其它内联样式', async () => {
    const dom = document.createElement('div');
    dom.innerHTML = [
      '<table width="600" style="color:red"><col style="width:80px">',
      '<tr>',
      '<th style="text-align: center; color: red; background: url(javascript:alert(1))">居中</th>',
      '<th align="RIGHT">右</th>',
      '<th style="text-align: LEFT">左</th>',
      '<th style="text-align: justify; color: red">非法</th>',
      '<th align="right" style="text-align: center">样式优先</th>',
      '</tr><tr>',
      '<td align=" left " style="width:100px;color:blue">一</td>',
      '<td style="TEXT-ALIGN: Right">二</td>',
      '<td style="text-align:center" onclick="alert(1)">三</td>',
      '</tr></table>',
    ].join('');
    const html = await buildPrintHtml('标题', '', null, dom);
    const page = new DOMParser().parseFromString(html, 'text/html');
    const table = page.querySelector('table')!;
    expect(table.hasAttribute('width')).toBe(false);
    expect(table.hasAttribute('style')).toBe(false);
    expect(page.querySelector('col')!.hasAttribute('style')).toBe(false);
    const cells = [...page.querySelectorAll<HTMLElement>('th, td')];
    expect(cells.map((cell) => cell.style.textAlign)).toEqual([
      'center', 'right', 'left', '', 'center',
      'left', 'right', 'center',
    ]);
    expect(cells.map((cell) => cell.getAttribute('align'))).toEqual(cells.map(() => null));
    for (const cell of cells) {
      expect(cell.style.color).toBe('');
      expect(cell.style.width).toBe('');
      expect(cell.style.background).toBe('');
      expect(cell.getAttribute('style') || '').not.toMatch(/color|width|background|javascript|onclick/i);
    }
  });

  it('Markdown 表格在单文件 HTML 与打印稿中都保留左右和居中对齐', async () => {
    const md = '| 左 | 中 | 右 | 默认 |\n| :--- | :---: | ---: | --- |\n| 一 | 二 | 三 | 四 |';
    for (const html of [await buildStandaloneHtml('标题', md, null), await buildPrintHtml('标题', md, null)]) {
      const page = new DOMParser().parseFromString(html, 'text/html');
      expect([...page.querySelectorAll<HTMLElement>('th')].map((cell) => cell.style.textAlign))
        .toEqual(['left', 'center', 'right', '']);
      expect([...page.querySelectorAll<HTMLElement>('td')].map((cell) => cell.style.textAlign))
        .toEqual(['left', 'center', 'right', '']);
    }
  });

  it('Markdown 原始 HTML 表格的 align 属性也转为内联对齐，不被默认左对齐覆盖', async () => {
    const md = '<table><tr><td align="center">中</td><td align="RIGHT">右</td><td align="justify">非法</td></tr></table>';
    for (const html of [await buildStandaloneHtml('标题', md, null), await buildPrintHtml('标题', md, null)]) {
      const page = new DOMParser().parseFromString(html, 'text/html');
      expect([...page.querySelectorAll<HTMLElement>('td')].map((cell) => cell.style.textAlign))
        .toEqual(['center', 'right', '']);
    }
  });
});

describe('独立 HTML 与打印稿的本地缺图统计', () => {
  beforeEach(() => {
    vi.mocked(resolveLocalFilePath).mockImplementation((src: string, docPath: string | null) => {
      if (src === './local.png') return '/docs/local.png';
      if (!docPath) return null;
      if (src.startsWith('./')) return `/docs/${src.slice(2)}`;
      return null;
    });
    vi.mocked(bridge.readImageBase64).mockReset();
  });

  afterEach(() => {
    vi.mocked(resolveLocalFilePath).mockImplementation((src: string) => (src === './local.png' ? '/docs/local.png' : null));
    vi.unstubAllGlobals();
  });

  it('本地图片正常嵌入时缺图数为 0，外链与 data 图片不计入', async () => {
    vi.mocked(bridge.readImageBase64).mockResolvedValue({ mime: 'image/png', base64: 'AAAA' });
    const md = '![本地](./ok.png)\n\n![外链](https://cdn.test/a.png)\n\n![内嵌](data:image/png;base64,AAAA)';
    const report = await buildStandaloneHtmlWithReport('标题', md, '/docs/a.md');
    expect(report.missingLocalImages).toBe(0);
    expect(report.html).toContain('src="data:image/png;base64,AAAA"');
    expect(report.html).toContain('src="https://cdn.test/a.png"');
    expect(bridge.readImageBase64).toHaveBeenCalledTimes(1);
    expect(bridge.readImageBase64).toHaveBeenCalledWith('/docs/ok.png');
  });

  it('本地图片缺失或超过 10 MB 读取失败时逐张计数，外链不误算', async () => {
    vi.mocked(bridge.readImageBase64).mockImplementation(async (localPath: string) => {
      if (localPath.endsWith('large.png')) throw new Error('图片超过 10 MB');
      throw new Error('文件不存在');
    });
    const md = '![缺图](./missing.png)\n\n![过大](./large.png)\n\n![外链](https://cdn.test/a.png)';
    const report = await buildStandaloneHtmlWithReport('标题', md, '/docs/a.md');
    expect(report.missingLocalImages).toBe(2);
    expect(report.html).toContain('src="./missing.png"');
    expect(report.html).toContain('src="./large.png"');
    expect(report.html).toContain('src="https://cdn.test/a.png"');
  });

  it('未保存文档的相对路径与无法解析的 asset 资源都计为本地缺图，data 与外链不计入', async () => {
    const md = '![未保存](./unsaved.png)\n\n![外链](https://cdn.test/a.png)\n\n![内嵌](data:image/png;base64,AAAA)\n\n![资源](asset://localhost/C:/a.png)';
    const report = await buildStandaloneHtmlWithReport('标题', md, null);
    expect(report.missingLocalImages).toBe(2);
  });

  it('asset.localhost 严格按完整主机名分类，相似域名只算外链也不算本地缺图', async () => {
    const similar = 'https://asset.localhost.example.com/img.jpg';
    const asset = 'https://asset.localhost/missing.png';
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 404 })));
    expect(countExternalImages(`![相似](${similar})`)).toBe(1);
    expect(countExternalImages(`![资源](${asset})`)).toBe(0);

    const standalone = await buildStandaloneHtmlWithReport('标题', `![相似](${similar})\n\n![资源](${asset})`, '/docs/a.md');
    expect(standalone.missingLocalImages).toBe(1);
    expect(standalone.html).toContain(`src="${similar}"`);
    expect(standalone.html).toContain(`src="${asset}"`);

    vi.mocked(bridge.readImageBase64).mockRejectedValue(new Error('文件不存在'));
    const fromMarkdown = await buildPrintHtmlWithReport('标题', `![相似](${similar})\n\n![资源](${asset})`, '/docs/a.md');
    expect(fromMarkdown.missingLocalImages).toBe(1);
    expect(fromMarkdown.html).toContain(`src="${similar}"`);

    const dom = document.createElement('div');
    dom.innerHTML = `<img src="${similar}"><img src="${asset}">`;
    const fetchMock = vi.fn(async () => ({ ok: false, status: 404 }));
    vi.stubGlobal('fetch', fetchMock);
    const fromDom = await buildPrintHtmlWithReport('标题', '', null, dom);
    expect(fromDom.missingLocalImages).toBe(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(asset);
    expect(fromDom.html).toContain(`src="${similar}"`);
  });

  it('asset 地址解析成本地路径后，读取成功不计数、读取失败计 1 张', async () => {
    vi.mocked(resolveLocalFilePath).mockImplementation((src: string) => {
      if (src === 'https://asset.localhost/ok.png') return '/C:/ok.png';
      if (src === 'https://asset.localhost/broken.png') return '/C:/broken.png';
      return null;
    });
    vi.mocked(bridge.readImageBase64).mockImplementation(async (localPath: string) => {
      if (localPath.endsWith('broken.png')) throw new Error('读取失败');
      return { mime: 'image/png', base64: 'AAAA' };
    });
    const ok = await buildStandaloneHtmlWithReport('标题', '![正常](https://asset.localhost/ok.png)', '/docs/a.md');
    expect(ok.missingLocalImages).toBe(0);
    expect(ok.html).toContain('src="data:image/png;base64,AAAA"');
    const broken = await buildStandaloneHtmlWithReport('标题', '![缺图](https://asset.localhost/broken.png)', '/docs/a.md');
    expect(broken.missingLocalImages).toBe(1);
  });

  it('并发 12 次缺图构建各自准确返回缺图数，零串台零丢数', async () => {
    vi.mocked(bridge.readImageBase64).mockRejectedValue(new Error('文件不存在'));
    const count = 12;
    const [standalone, print] = await Promise.all([
      Promise.all(Array.from({ length: count }, (_, i) =>
        buildStandaloneHtmlWithReport(`单文件${i}`, `![缺图${i}](./missing-${i}.png)`, '/docs/a.md'))),
      Promise.all(Array.from({ length: count }, (_, i) =>
        buildPrintHtmlWithReport(`打印${i}`, `![缺图${i}](./missing-${i}.png)`, '/docs/a.md'))),
    ]);
    standalone.forEach((report, i) => {
      expect(report.missingLocalImages).toBe(1);
      expect(report.html).toContain(`<title>单文件${i}</title>`);
      expect(report.html).toContain(`src="./missing-${i}.png"`);
    });
    print.forEach((report, i) => {
      expect(report.missingLocalImages).toBe(1);
      expect(report.html).toContain(`<title>打印${i}</title>`);
      expect(report.html).toContain(`src="./missing-${i}.png"`);
    });
  });

  it('打印稿只统计本地读取失败的图片，外链与 data 不计入', async () => {
    vi.mocked(bridge.readImageBase64).mockRejectedValue(new Error('读取失败'));
    const md = '![缺图](./missing.png)\n\n![外链](https://cdn.test/a.png)\n\n![内嵌](data:image/png;base64,AAAA)';
    const report = await buildPrintHtmlWithReport('标题', md, '/docs/a.md');
    expect(report.missingLocalImages).toBe(1);
    expect(report.html).toContain('src="./missing.png"');
    expect(report.html).toContain('src="https://cdn.test/a.png"');
  });

  it('打印稿 asset:// 与 asset.localhost 兜底 fetch 成功时不误报，失败才计数', async () => {
    const dom = document.createElement('div');
    dom.innerHTML = '<img src="asset://localhost/C:/a.png"><img src="https://asset.localhost/C:/b.png">';
    const fetchOk = vi.fn(async () => ({
      ok: true,
      blob: async () => new Blob(['png'], { type: 'image/png' }),
    }));
    vi.stubGlobal('fetch', fetchOk);
    const ok = await buildPrintHtmlWithReport('标题', '', null, dom);
    expect(fetchOk).toHaveBeenCalledTimes(2);
    expect(ok.missingLocalImages).toBe(0);
    const page = new DOMParser().parseFromString(ok.html, 'text/html');
    expect([...page.querySelectorAll('img')].map((img) => img.getAttribute('src')?.startsWith('data:image/png;base64,')))
      .toEqual([true, true]);

    // 本地读取失败后仍可由 WebView 兜底成功，同样不计数
    vi.mocked(resolveLocalFilePath).mockImplementation((src: string) => (src === 'asset://localhost/C:/a.png' ? '/C:/a.png' : null));
    vi.mocked(bridge.readImageBase64).mockRejectedValue(new Error('本地读取失败'));
    const single = document.createElement('div');
    single.innerHTML = '<img src="asset://localhost/C:/a.png">';
    const fallback = await buildPrintHtmlWithReport('标题', '', null, single);
    expect(fallback.missingLocalImages).toBe(0);
    expect(fallback.html).toContain('data:image/png;base64,');

    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 404 })));
    const failed = await buildPrintHtmlWithReport('标题', '', null, dom);
    expect(failed.missingLocalImages).toBe(2);
  });

  it('打印稿未保存文档的相对路径计为本地缺图，blob、锚点、data 与外链不计入', async () => {
    const dom = document.createElement('div');
    dom.innerHTML = [
      '<img src="./unsaved.png">',
      '<img src="blob:https://example.com/x">',
      '<img src="#frag">',
      '<img src="data:image/png;base64,AAAA">',
      '<img src="https://cdn.test/a.png">',
    ].join('');
    const report = await buildPrintHtmlWithReport('标题', '', null, dom);
    expect(report.missingLocalImages).toBe(1);
    expect(bridge.readImageBase64).not.toHaveBeenCalled();
  });
});

it('单文件表格独立滚动，公式按需加载', async () => {
  const html = await buildStandaloneHtml('', '| A | B |\n|---|---|\n| 1 | 2 |', null);
  expect(html).toContain('name="viewport"');
  expect(html).toContain('class="table-scroll"');
  expect(html).toContain('code { overflow-wrap: anywhere');
  expect(html).not.toContain('katex');
  expect(await buildStandaloneHtml('', '$x$', null)).toContain('class="katex"');
});

it('打印保留正文和源码公式，移除 HTML 编辑控件', async () => {
  const el = document.createElement('div');
  el.innerHTML = '<button class="raw-html-edit-btn">HTML</button><textarea class="raw-html-editor"></textarea><p>正文</p>';
  const html = await buildPrintHtml('', '', null, el);
  expect(html).toContain('正文');
  expect(html).not.toContain('raw-html-edit');
  expect(html).toContain('table-layout: auto');
  expect(html).toContain('th, td { overflow-wrap: anywhere');
  expect(await buildPrintHtml('', '$x$', null)).toContain('class="katex"');
});

describe('buildPrintHtml 富文本任务列表', () => {
  it('打印稿保留编辑器里的真实勾选状态', async () => {
    const md = '- [x] 复核\n- [ ] 复核';
    const div = () => document.createElement('div');
    const host = createBlueEditor({
      element: div(), scrollContainer: div(), slashMenuEl: div(), tableBarEl: div(), bubbleBarEl: div(),
      getDocPath: () => null, isTypewriter: () => false, isFocusMode: () => false, getSoftLineBreaks: () => true,
      onChange: vi.fn(), onSelectionChange: vi.fn(), onOpenCard: vi.fn(), onOpenLink: vi.fn(), onToast: vi.fn(),
    });
    try {
      host.setMarkdown(md);
      const editorDom = host.editor.view.dom;
      const liveInputs = [...editorDom.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')];
      // 真实编辑器 DOM 的勾选状态只保存在 input.checked 属性上
      expect(liveInputs.map(input => input.checked)).toEqual([true, false]);
      expect(liveInputs.map(input => input.hasAttribute('checked'))).toEqual([false, false]);
      const html = await buildPrintHtml('标题', md, null, editorDom);
      const printed = [...new DOMParser().parseFromString(html, 'text/html')
        .querySelectorAll<HTMLInputElement>('input[type="checkbox"]')];
      expect(printed).toHaveLength(2);
      expect(printed.map(input => input.hasAttribute('checked'))).toEqual([true, false]);
      // 传入编辑器 DOM 的克隆副本时也保留勾选状态
      const cloned = await buildPrintHtml('标题', md, null, editorDom.cloneNode(true) as HTMLElement);
      const clonedPrinted = [...new DOMParser().parseFromString(cloned, 'text/html')
        .querySelectorAll<HTMLInputElement>('input[type="checkbox"]')];
      expect(clonedPrinted.map(input => input.hasAttribute('checked'))).toEqual([true, false]);
    } finally {
      host.destroy();
    }
  });
});

describe('buildPrintHtml 居中与徽章横排', () => {
  it('徽章行忽略软换行保持横排，打印样式补齐居中与图片包装规则', async () => {
    const dom = document.createElement('div');
    dom.innerHTML = [
      '<p class="blue-img-row">',
      '<span class="resizable-img-wrap"><img src="data:image/png;base64,AAAA" alt="徽章甲"></span>',
      '<br data-blue-soft="1">',
      '<span class="resizable-img-wrap"><img src="data:image/png;base64,AAAA" alt="徽章乙"></span>',
      '<span data-blue-soft="1"> </span>',
      '</p>',
      '<p class="blue-align-center">居中段落</p>',
      '<p>普通第一行<br data-blue-soft="1">普通第二行</p>',
    ].join('');
    const before = dom.innerHTML;
    for (const on of [true, false]) {
      const html = await buildPrintHtml('标题', '', null, dom, on);
      const page = new DOMParser().parseFromString(html, 'text/html');
      const row = page.querySelector('p.blue-img-row')!;
      expect(row.querySelectorAll('img')).toHaveLength(2);
      expect(row.querySelectorAll('br')).toHaveLength(0);
      const wraps = [...row.querySelectorAll('.resizable-img-wrap')];
      expect(wraps).toHaveLength(2);
      // 两枚徽章之间与行尾都只留空格，不插 <br> 把徽章挤成竖排。
      expect(wraps[0].nextSibling?.textContent).toBe(' ');
      expect(wraps[1].nextSibling?.textContent).toBe(' ');
      expect(row.innerHTML).not.toContain('<br');
      expect(html).not.toContain('data-blue-soft');
      expect(page.querySelector('p.blue-align-center')?.textContent).toBe('居中段落');

      // 非徽章段落的软换行仍按偏好处理：开启保留 <br>，关闭换成空格。
      const body = [...page.querySelectorAll('p')].find(p => p.textContent?.includes('普通第一行'))!;
      expect(body.querySelectorAll('br')).toHaveLength(on ? 1 : 0);
      expect(body.textContent).toBe(on ? '普通第一行普通第二行' : '普通第一行 普通第二行');

      const css = page.querySelector('style')!.textContent ?? '';
      expect(css).toMatch(/\.blue-align-center\s*\{\s*text-align:\s*center;\s*\}/);
      expect(css).toMatch(/\.resizable-img-wrap\s*\{[^}]*display:\s*inline-block;[^}]*max-width:\s*100%;/);
      expect(css).toMatch(/\.raw-html-block-preview\s+\[align="center"\]\s*\{\s*text-align:\s*center;\s*\}/);
      expect(css).toMatch(/p\.blue-img-row\s+img,\s*p\.blue-img-row\s+\.resizable-img-wrap\s*\{[^}]*display:\s*inline-block;[^}]*vertical-align:\s*middle;[^}]*margin:\s*0 3px 4px 0;/);
    }
    expect(dom.innerHTML).toBe(before);
  });

  it('徽章行打印与单文件 HTML 导出均限高 28px 且保持比例，正文大图规则不受影响', async () => {
    const dom = document.createElement('div');
    dom.innerHTML = [
      '<p class="blue-img-row">',
      '<span class="resizable-img-wrap"><img src="data:image/png;base64,AAAA" alt="徽章甲"></span>',
      '<span class="resizable-img-wrap"><img src="data:image/png;base64,AAAA" alt="徽章乙"></span>',
      '</p>',
    ].join('');
    const printCss = new DOMParser()
      .parseFromString(await buildPrintHtml('标题', '', null, dom, true), 'text/html')
      .querySelector('style')!.textContent ?? '';
    const printBadgeRule = printCss.match(/p\.blue-img-row img \{[^}]*\}/)?.[0] ?? '';
    expect(printBadgeRule).toMatch(/max-height:\s*28px/);
    expect(printBadgeRule).toMatch(/width:\s*auto/);
    expect(printBadgeRule).toMatch(/height:\s*auto/);
    expect(printBadgeRule).not.toMatch(/(?<!max-)height:\s*28px/);
    // 打印稿里的普通图片仍按 max-width 100% + height auto 缩放，不套用徽章限高
    const printBaseImg = printCss.match(/(?:^|\n)\s*img \{[^}]*\}/)?.[0] ?? '';
    expect(printBaseImg).toContain('max-width: 100%');
    expect(printBaseImg).not.toContain('max-height');

    const standaloneHtml = await buildStandaloneHtml('标题', '![徽章甲](https://example.com/a.png)\n![徽章乙](https://example.com/b.png)', null);
    const page = new DOMParser().parseFromString(standaloneHtml, 'text/html');
    expect(page.querySelector('p.blue-img-row')?.querySelectorAll('img')).toHaveLength(2);
    const standaloneCss = page.querySelector('style')!.textContent ?? '';
    expect(standaloneCss).toMatch(/p\.blue-img-row img \{[^}]*max-height:\s*28px/);
    expect(standaloneCss).toMatch(/(?:^|\n)\s*img \{ max-width: 100%; border-radius: 6px; \}/);
  });
});

describe('一稿多发（公众号 / 知乎 / 掘金）徽章横排行内联限高', () => {
  const md = '![徽章甲](https://example.com/a.png)\n![徽章乙](https://example.com/b.png)\n\n![独立大图](https://example.com/big.png)';

  it.each(['wechat', 'zhihu', 'juejin'] as const)('%s 路径为徽章行图片写入内联限高，独立大图不受影响', (platform) => {
    const article = buildPlatformHtml(md, platform, 'blue');
    expect(article.html).toContain('max-height: 28px');
    const body = new DOMParser().parseFromString(article.html, 'text/html').body;
    const badgeA = body.querySelector<HTMLImageElement>('img[alt="徽章甲"]')!;
    const badgeB = body.querySelector<HTMLImageElement>('img[alt="徽章乙"]')!;
    const big = body.querySelector<HTMLImageElement>('img[alt="独立大图"]')!;
    expect(badgeA).not.toBeNull();
    expect(badgeB).not.toBeNull();
    expect(big).not.toBeNull();
    for (const badge of [badgeA, badgeB]) {
      expect(badge.style.maxHeight).toBe('28px');
      expect(badge.style.width).toBe('auto');
      expect(badge.style.height).toBe('auto');
      expect(badge.getAttribute('style')).toContain('max-height: 28px');
      // 发布内容清理了徽章行类名，限高只能靠内联样式保留；只缩不放，不写死 height/border 破坏比例。
      expect(badge.style.cssText).not.toMatch(/(?<!max-)height:\s*28px/);
    }
    // 独立大图只按 max-width 缩放，不套用徽章限高，也不被强行改成固定宽高。
    expect(big.style.maxHeight).toBe('');
    expect(big.getAttribute('style') || '').not.toContain('max-height');
    expect(big.style.width).toBe('');
    expect(big.style.maxWidth).toBe('100%');
    expect(big.style.height).toBe('auto');
    // 清理类名后不再残留 blue-img-row 类。
    expect(article.html).not.toContain('blue-img-row');
  });

  it('关闭暗色主题（极客青墨）时徽章限高同样生效', () => {
    const body = new DOMParser().parseFromString(buildPlatformHtml(md, 'zhihu', 'tech').html, 'text/html').body;
    expect(body.querySelector<HTMLImageElement>('img[alt="徽章甲"]')!.style.maxHeight).toBe('28px');
    expect(body.querySelector<HTMLImageElement>('img[alt="独立大图"]')!.style.maxHeight).toBe('');
  });
});

it('继承来的 constructor 不作为皮肤名，回退到青瓷', () => {
  expect(migrateSkinId('constructor')).toBe('porcelain');
});

describe('renderQuoteCard', () => {
  it.each([
    // 统计裁剪区内的圆弧、三次曲线、填色和描边，避免六套皮肤退回同一底纹。
    ['porcelain', 1, 8, 4, 0],
    ['paper', 1, 8, 2, 5],
    ['editorial', 2, 0, 0, 4],
    ['midnight', 5, 5, 9, 3],
    ['obsidian', 0, 0, 0, 9],
    ['dusk', 1, 3, 3, 3],
    ['zen', 1, 8, 2, 5],
    ['unknown', 1, 8, 4, 0],
  ] as const)('%s 在正文前绘制专属底纹，图案不超出纸边', (skin, arcs, curves, fills, strokes) => {
    const counts = { arc: 0, bezierCurveTo: 0, fill: 0, stroke: 0 };
    let depth = 0, clipDepth = 0;
    const text: string[] = [];
    const ctx = new Proxy({
      save() { depth++; },
      clip() { clipDepth = depth; },
      restore() {
        if (depth === clipDepth) clipDepth = 0;
        depth--;
      },
      createLinearGradient: () => ({ addColorStop() {} }),
      measureText: (value: string) => ({ width: value.length * 24 }),
      fillText(value: string) {
        expect(clipDepth).toBe(0);
        expect(counts).toEqual({ arc: arcs, bezierCurveTo: curves, fill: fills, stroke: strokes });
        text.push(value);
      },
    }, { get: (obj, key) => Reflect.get(obj, key) ?? (() => {
      if (clipDepth && Object.hasOwn(counts, key)) counts[key as keyof typeof counts]++;
    }) });
    const canvas = { getContext: () => ctx } as unknown as HTMLCanvasElement;
    expect(renderQuoteCard(canvas, '', '山中来信', skin).truncated).toBe(false);
    expect([canvas.width, canvas.height, depth]).toEqual([900, 1200, 0]);
    expect(text).toContain('写作本该轻快而专注。');
    expect(text.at(-1)).toBe('山中来信');
  });
  it('长哈希拆行并缩字，超长正文和署名省略且不撞日期', () => {
    const draws: { text: string; x: number; y: number; width: number; size: number }[] = [];
    const ctx = new Proxy({
      font: '',
      createLinearGradient: () => ({ addColorStop() {} }),
      measureText(text: string) { return { width: text.length * Number(this.font.match(/(\d+)px/)![1]) }; },
      fillText(text: string, x: number, y: number) {
        draws.push({ text, x, y, ...this.measureText(text), size: Number(this.font.match(/(\d+)px/)![1]) });
      },
    }, { get: (obj, key) => Reflect.get(obj, key) ?? (() => {}) });
    const canvas = { getContext: () => ctx } as unknown as HTMLCanvasElement;
    expect(renderQuoteCard(canvas, 'a'.repeat(180), '作者', 'porcelain').truncated).toBe(false);
    const body = draws.filter(d => d.text.startsWith('a'));
    expect(body.map(d => d.text).join('')).toBe('a'.repeat(180));
    expect(body.every(d => d.width <= 612 && d.size < 48 && d.y < 960)).toBe(true);
    draws.length = 0;
    expect(renderQuoteCard(canvas, 'a'.repeat(1000), '名'.repeat(100), 'porcelain').truncated).toBe(true);
    expect(draws.filter(d => d.text.endsWith('…'))).toHaveLength(2);
    const author = draws.find(d => d.text.startsWith('名'))!;
    expect(author.x + author.width).toBeLessThan(draws.find(d => d.y === author.y && d !== author)!.x);
  });
  it('无 2d 上下文时直接返回', () => {
    const canvas = document.createElement('canvas');
    vi.spyOn(canvas, 'getContext').mockReturnValue(null);
    expect(() => renderQuoteCard(canvas, '金句', '作者', 'porcelain')).not.toThrow();
  });
});

describe('exportDocxBytes', () => {
  async function wordParagraphs(input: JSONContent | string) {
    const files = unzipSync(await exportDocxBytes(input));
    const xml = strFromU8(files['word/document.xml']);
    const doc = new DOMParser().parseFromString(xml, 'application/xml');
    return [...doc.getElementsByTagName('w:p')].map(p => {
      const bold = p.getElementsByTagName('w:b')[0];
      return { text: p.textContent, bold: !!bold && bold.getAttribute('w:val') !== 'false' };
    });
  }

  it('发布台传入实时 Markdown 时，折叠块标题加粗、正文独立成段，前后文字顺序不变', async () => {
    const md = '前文FIRST\n\n<details open><summary>QASUMMARY</summary><p>QADETAIL</p></details>\n\n后文LAST';
    expect(await wordParagraphs(md)).toEqual([
      { text: '前文FIRST', bold: false }, { text: 'QASUMMARY', bold: true },
      { text: 'QADETAIL', bold: false }, { text: '后文LAST', bold: false },
    ]);
  });

  it('两种原始 HTML 属性都保留可读文字和换行，过滤危险子树', async () => {
    const paragraphs = await wordParagraphs({ type: 'doc', content: [
      { type: 'rawHtmlBlock', attrs: { rawHtml: '<details><summary>未展开</summary>甲 <b>乙</b><p>丙<br>丁</p>戊\n\n己</details>' } },
      { type: 'rawHtmlBlock', attrs: { raw: '<div>开头<script>忽略</script><style>忽略</style><iframe>忽略</iframe><p>A &amp; B</p>结尾</div>' } },
    ] });
    expect(paragraphs.map(p => p.text)).toEqual(['未展开', '甲 乙', '丙', '丁', '戊', '己', '开头', 'A & B', '结尾']);
  });

  it('实时 Markdown 保留多段列表、子列表、图片与缺图提示', async () => {
    vi.mocked(bridge.readImageBase64).mockResolvedValue({ mime: 'image/png', base64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=' });
    const md = '- 最新正文\n\n  第二段\n\n  - 子列表\n\n![图](./local.png) ![缺图](missing.png)';
    const files = unzipSync(await exportDocxBytes(md, '/docs/a.md'));
    const xml = strFromU8(files['word/document.xml']);
    for (const text of ['最新正文', '第二段', '子列表', 'w:left="720"', '[图片未能嵌入]', '<w:drawing>']) expect(xml).toContain(text);
    expect(Object.keys(files).some(name => name.endsWith('.png'))).toBe(true);
  });
  it('五种提示框导出 Word 保留加粗中文标题，空警示框也保留警示', async () => {
    const items = [
      ['NOTE', '说明', '说明正文'],
      ['TIP', '提示', '提示正文'],
      ['WARNING', '注意', '注意正文'],
      ['IMPORTANT', '重点', '重点正文'],
      ['CAUTION', '警示', '立即断电'],
    ] as const;
    const md = items.map(([kind, , body]) => `> [!${kind}]\n> ${body}`).join('\n\n');
    const files = unzipSync(await exportDocxBytes(md, null));
    const xml = strFromU8(files['word/document.xml']);
    const doc = new DOMParser().parseFromString(xml, 'application/xml');
    const paragraphs = [...doc.getElementsByTagName('w:p')].map(p => {
      const runs = [...p.getElementsByTagName('w:t')].map(t => t.textContent).join('');
      const bolds = p.getElementsByTagName('w:b');
      const bold = bolds.length > 0 && bolds[0].getAttribute('w:val') !== 'false';
      return { text: runs, bold };
    });
    expect(paragraphs).toEqual(items.flatMap(([, label, body]) => [
      { text: label, bold: true },
      { text: body, bold: false },
    ]));
    expect(xml).toContain('警示');
    expect(xml).toContain('立即断电');
    expect(xml).not.toContain('[!CAUTION]');

    const soloXml = strFromU8(unzipSync(await exportDocxBytes('> [!CAUTION]', null))['word/document.xml']);
    const soloDoc = new DOMParser().parseFromString(soloXml, 'application/xml');
    const soloTexts = [...soloDoc.getElementsByTagName('w:p')].map(p =>
      [...p.getElementsByTagName('w:t')].map(t => t.textContent).join(''));
    expect(soloTexts).toContain('警示');
    expect(soloXml).toContain('警示');

    const fallback = await wordParagraphs({ type: 'doc', content: [{
      type: 'callout', attrs: { kind: '未知类型' },
      content: [{ type: 'paragraph', content: [{ type: 'text', text: '兜底正文' }] }],
    }] });
    expect(fallback).toEqual([{ text: '说明', bold: true }, { text: '兜底正文', bold: false }]);
  });

  it('内嵌 WebP 直接解码，转为 PNG 写入 Word，不依赖 fetch', async () => {
    const webp = 'UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA';
    const png = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='), c => c.charCodeAt(0));
    const fetch = vi.fn().mockRejectedValue(new Error('CSP'));
    const drawImage = vi.fn();
    const createObjectURL = vi.fn(() => 'blob:test');
    const revokeObjectURL = vi.fn();
    vi.stubGlobal('fetch', fetch);
    vi.stubGlobal('URL', class extends URL {
      static createObjectURL = createObjectURL;
      static revokeObjectURL = revokeObjectURL;
    });
    vi.stubGlobal('Image', class { naturalWidth = 1; naturalHeight = 1; async decode() {} });
    const context = vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ drawImage } as unknown as CanvasRenderingContext2D);
    const toBlob = vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation(cb => cb({ arrayBuffer: async () => png.buffer } as Blob));
    try {
      const files = unzipSync(await exportDocxBytes(`![图](data:image/webp;base64,${webp})`));
      expect(fetch).not.toHaveBeenCalled();
      expect(createObjectURL).toHaveBeenCalledWith(expect.objectContaining({ type: 'image/webp', size: atob(webp).length }));
      expect(drawImage).toHaveBeenCalledOnce();
      expect(toBlob).toHaveBeenCalledWith(expect.any(Function), 'image/png');
      expect(revokeObjectURL).toHaveBeenCalledWith('blob:test');
      expect(strFromU8(files['word/document.xml'])).toContain('<w:drawing>');
      expect(Object.entries(files).find(([name]) => name.endsWith('.png'))?.[1]).toEqual(png);
    } finally {
      toBlob.mockRestore();
      context.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it('从 ProseMirror JSON 生成 DOCX 二进制', async () => {
    const doc: JSONContent = {
      type: 'doc',
      content: [
        { type: 'heading', attrs: { level: 1 }, content: [{ type: 'text', text: '文档标题' }] },
        {
          type: 'paragraph',
          content: [
            { type: 'text', text: '正文' },
            { type: 'text', text: '需要换行', marks: [{ type: 'hardBreak' }] },
          ],
        },
      ],
    };

    const bytes = await exportDocxBytes(doc);
    expect(bytes.byteLength).toBeGreaterThan(0);
    expect(bytes[0]).toBe(0x50);
    expect(bytes[1]).toBe(0x4b);
  });
});

describe('发布与导出统一换行和引用', () => {
  const md = '> [甲\n乙](https://example.org)  \n> 丙\n>\n> > 内层\n\n> [!TIP]\n> 说明';
  it.each([['wechat', 'blue'], ['zhihu', 'simple'], ['juejin', 'tech']] as const)('%s 的外链、纯文本、嵌套引用及提示', async (platform, theme) => {
    for (const on of [true, false]) {
      const article = await buildPlatformArticle(md, platform, theme, undefined, on);
      expect(article).toEqual(buildPlatformHtml(md, platform, theme, on));
      const host = document.createElement('div');
      host.innerHTML = article.html;
      const q = host.querySelector('blockquote')!;
      expect(q.style.borderLeftWidth).toBe('3px');
      expect(q.style.backgroundColor).toBeTruthy();
      expect(q.querySelector('p')?.style.color).toBe('inherit');
      expect(q.querySelector('blockquote')?.style.borderLeftWidth).toBe('2px');
      expect(q.querySelector('blockquote')?.style.backgroundColor).toBe('transparent');
      expect(host.querySelectorAll('blockquote')).toHaveLength(2);
      expect(q.querySelectorAll('br')).toHaveLength(on ? 2 : 1);
      expect(article.plain).toContain((on ? '甲\n乙' : '甲 乙') + (platform === 'wechat' ? '[1]' : '') + '\n丙');
      expect(article.html).not.toMatch(/data-blue-soft|data-kind|class=|\[!TIP\]/);
      expect(article.plain).toContain('提示');
    }
  });

  it.each([true, false])('打印快照只改副本，源码和独立网页按 %s 输出', async on => {
    const dom = document.createElement('div');
    dom.innerHTML = '<blockquote><p>甲<span data-blue-soft="1"> </span>乙<br data-blue-soft="1">丙<br>丁<br class="ProseMirror-trailingBreak"><img class="ProseMirror-separator"></p></blockquote>';
    const before = dom.innerHTML;
    for (const html of [await buildPrintHtml('文', '', null, dom, on), await buildPrintHtml('文', '> 甲\n> 乙\n> 丙  \n> 丁', null, null, on), await buildStandaloneHtml('文', '> 甲\n> 乙\n> 丙  \n> 丁', null, on)]) {
      const page = new DOMParser().parseFromString(html, 'text/html');
      expect(page.querySelectorAll('blockquote br')).toHaveLength(on ? 3 : 1);
      expect(html).toContain('3px solid #71839A');
      expect(html).toContain('background: #F4F6F9');
      expect(html).not.toMatch(/data-blue-soft|ProseMirror-/);
    }
    expect(dom.innerHTML).toBe(before);
  });

  it.each([true, false, undefined])('Word 字符串和 JSON 同段换行、缩进、底纹和左线，偏好 %s', async on => {
    const paragraph = { type: 'paragraph', content: [{ type: 'text', text: '甲' }, { type: 'hardBreak', attrs: { soft: true } }, { type: 'text', text: '乙' }, { type: 'hardBreak' }, { type: 'text', text: '丙' }] };
    for (const input of ['> 甲\n> 乙  \n> 丙\n>\n> > 内层\n\n> [!TIP]\n> 正文', { type: 'doc', content: [{ type: 'blockquote', content: [paragraph, { type: 'blockquote', content: [{ type: 'paragraph', content: [{ type: 'text', text: '内层' }] }] }] }, { type: 'callout', content: [{ type: 'paragraph', content: [{ type: 'text', text: '正文' }] }] }] }]) {
      const xml = strFromU8(unzipSync(await exportDocxBytes(input, null, on))['word/document.xml']);
      const doc = new DOMParser().parseFromString(xml, 'application/xml');
      const paragraphs = doc.getElementsByTagName('w:p');
      expect(paragraphs[0].getElementsByTagName('w:br')).toHaveLength(on ? 2 : 1);
      expect(paragraphs[0].textContent).toBe(on ? '甲乙丙' : '甲 乙丙');
      expect(xml.match(/w:fill="F4F6F9"/g)).toHaveLength(4);
      expect(xml.match(/w:color="71839A"/g)).toHaveLength(4);
      expect(xml).toContain('w:sz="18"');
      expect(xml).toContain('w:left="720"');
      // 提示框的加粗中文标题与内部正文沿用引用块的左边框与底纹
      expect(paragraphs[2].getElementsByTagName('w:pBdr')).toHaveLength(1);
      expect(paragraphs[2].getElementsByTagName('w:b')).toHaveLength(1);
      expect(['提示', '说明']).toContain(paragraphs[2].textContent);
      expect(paragraphs[3].textContent).toBe('正文');
      expect(paragraphs[3].getElementsByTagName('w:pBdr')).toHaveLength(1);
    }
  });

  it.each([true, false])('H1、H3 同一份保存稿在分屏、发布、网页、打印和 Word 里按偏好 %s 保留换行和标题', async on => {
    const text = (text: string) => ({ type: 'text', text });
    const soft = { type: 'hardBreak', attrs: { soft: true } };
    const hard = { type: 'hardBreak', attrs: { soft: false } };
    const content = [
      [soft, text('甲')], [text('乙'), soft], [text('甲'), hard, soft, text('乙')],
      [text('甲'), soft, hard, text('乙')], [text('甲'), soft, soft, text('乙')],
    ].map(content => ({ type: 'paragraph', content }));
    const headings = [1, 2, 3, 4, 5, 6].map(level => ({
      type: 'heading', attrs: { level }, content: [text('甲'), soft, text('乙'), ...(level > 2 ? [hard, text('丙')] : [])],
    }));
    const saved = editorJsonToMarkdown({ type: 'doc', content: [...content, ...headings] });
    const s = on ? '\n' : ' ';
    const expected = [`${s}甲`, `乙${s}`, `甲\n${s}乙`, `甲${s}\n乙`, `甲${s}${s}乙`,
      ...headings.map(h => `甲${s}乙${h.attrs.level > 2 ? '\n丙' : ''}`)];
    const pages = [
      buildPlatformHtml(saved, 'zhihu', 'simple', on).html,
      await buildStandaloneHtml('标题', saved, null, on),
      await buildPrintHtml('标题', saved, null, null, on),
    ].map(html => new DOMParser().parseFromString(html, 'text/html').body);
    for (const root of [renderSplitPreview(saved, undefined, on).fragment, ...pages]) {
      expect(root.querySelector('[data-blue-soft]')).toBeNull();
      root.querySelectorAll('br').forEach(br => br.replaceWith('\n'));
      const blocks = [...root.querySelectorAll('p,h1,h2,h3,h4,h5,h6')];
      expect(blocks.map(el => el.textContent)).toEqual(expected);
      expect(blocks.slice(content.length).map(el => el.tagName)).toEqual(['H1', 'H2', 'H3', 'H4', 'H5', 'H6']);
    }
    const xml = strFromU8(unzipSync(await exportDocxBytes(saved, null, on))['word/document.xml']);
    const doc = new DOMParser().parseFromString(xml, 'application/xml');
    for (const br of [...doc.getElementsByTagName('w:br')]) br.replaceWith('\n');
    expect([...doc.getElementsByTagName('w:p')].map(p => p.textContent)).toEqual(expected);
    expect([...doc.getElementsByTagName('w:pStyle')].map(p => p.getAttribute('w:val')))
      .toEqual(headings.map(h => `Heading${h.attrs.level}`));
  });

  it.each([true, false])('R2-H3 表格换行偏好 %s 下，改前言后两轮打印、网页、分屏、三平台和 Word 一致', async on => {
    const div = () => document.createElement('div');
    const host = createBlueEditor({
      element: div(), scrollContainer: div(), slashMenuEl: div(), tableBarEl: div(), bubbleBarEl: div(),
      getDocPath: () => null, isTypewriter: () => false, isFocusMode: () => false, getSoftLineBreaks: () => on,
      onChange: vi.fn(), onSelectionChange: vi.fn(), onOpenCard: vi.fn(), onOpenLink: vi.fn(), onToast: vi.fn(),
    });
    const expected = on ? '甲\n乙\n丙' : '甲 乙\n丙';
    try {
      host.setMarkdown('前言\n\n|列|\n|---|\n|甲&#10;乙<br>丙|');
      const { editor } = host;
      editor.view.dispatch(editor.state.tr.insertText('改', 1));
      const original = editor.getJSON();
      for (let i = 0; i < 2; i++) {
        const saved = host.getMarkdown();
        const pages = [
          await buildPrintHtml('文', saved, null, editor.view.dom, on),
          await buildPrintHtml('文', saved, null, null, on),
          await buildStandaloneHtml('文', saved, null, on),
        ];
        for (const [platform, theme] of [['wechat', 'blue'], ['zhihu', 'simple'], ['juejin', 'tech']] as const) {
          const article = await buildPlatformArticle(saved, platform, theme, undefined, on);
          expect(article.plain).toContain(expected);
          pages.push(article.html);
        }
        const roots = pages.map(html => new DOMParser().parseFromString(html, 'text/html').body);
        for (const root of [renderSplitPreview(saved, undefined, on).fragment, ...roots]) {
          root.querySelectorAll('br').forEach(br => br.replaceWith('\n'));
          expect(root.querySelector('td')?.textContent).toBe(expected);
        }
        for (const input of [editor.getJSON(), saved]) {
          const xml = strFromU8(unzipSync(await exportDocxBytes(input, null, on))['word/document.xml']);
          const doc = new DOMParser().parseFromString(xml, 'application/xml');
          for (const br of [...doc.getElementsByTagName('w:br')]) br.replaceWith('\n');
          expect([...doc.getElementsByTagName('w:tc')].map(cell => cell.textContent)).toEqual(['列', expected]);
        }
        host.setMarkdown(saved);
        expect(editor.getJSON()).toEqual(original);
      }
    } finally {
      host.destroy();
    }
  });

  it('Word 的折叠正文按偏好分段，列表继承引用样式', async () => {
    for (const on of [true, false]) {
      const source = '> - 列表\n\n<details><summary>详情</summary>甲\n乙</details>';
      const xml = strFromU8(unzipSync(await exportDocxBytes(source, null, on))['word/document.xml']);
      const paragraphs = new DOMParser().parseFromString(xml, 'application/xml').getElementsByTagName('w:p');
      expect(paragraphs[0].getElementsByTagName('w:pBdr')).toHaveLength(1);
      expect([...paragraphs].slice(1).map(p => p.textContent)).toEqual(on ? ['详情', '甲', '乙'] : ['详情', '甲 乙']);
    }
  });
});

// PR #10 回归：相邻两行加粗写进 Word 时，开启单回车换行保留换行，关闭时用空格分隔，不能粘成 NameAge。
it('PR #10 相邻两行加粗导出 Word：开启保留换行、关闭用空格分隔且都加粗', async () => {
  for (const on of [true, false]) {
    const xml = strFromU8(unzipSync(await exportDocxBytes('**Name**\n**Age**', null, on))['word/document.xml']);
    const paragraph = new DOMParser().parseFromString(xml, 'application/xml').getElementsByTagName('w:p')[0];
    const runs = [...paragraph.getElementsByTagName('w:r')];
    const rendered = runs.map(run => run.getElementsByTagName('w:br').length
      ? '\n'
      : [...run.getElementsByTagName('w:t')].map(t => t.textContent).join('')).join('');
    expect(rendered).toBe(on ? 'Name\nAge' : 'Name Age');
    expect(rendered).not.toContain('NameAge');
    expect(paragraph.getElementsByTagName('w:br')).toHaveLength(on ? 1 : 0);
    expect(runs.flatMap(run => [...run.getElementsByTagName('w:t')].map(t => t.textContent)))
      .toEqual(on ? ['Name', 'Age'] : ['Name', ' ', 'Age']);
    const boldRuns = runs.filter(run => run.getElementsByTagName('w:b').length === 1);
    expect(boldRuns.map(run => run.getElementsByTagName('w:t')[0].textContent)).toEqual(['Name', 'Age']);
    expect(xml).not.toContain('NameAge');
  }
});

describe('KaTeX 严格样式收集', () => {
  const woff2 = new Uint8Array([0x77, 0x4f, 0x46, 0x32, 1, 2, 3, 4]);
  const styles: HTMLStyleElement[] = [];
  const addStyle = (css: string, id = '') => {
    const style = document.createElement('style');
    if (id) style.id = id;
    style.textContent = css;
    document.head.appendChild(style);
    styles.push(style);
  };
  const freshCollect = async () => {
    vi.resetModules();
    const actual = await import('../publish');
    return actual.collectStrictKatexCss();
  };

  afterEach(() => {
    styles.splice(0).forEach(style => style.remove());
    vi.unstubAllGlobals();
  });

  it('跳过 #blue-custom-css-style 与自定义主题样式，只收集内置 KaTeX 来源', async () => {
    addStyle('@font-face{font-family:KaTeX_Main;src:url("fonts/KaTeX_Main-Regular.woff2") format("woff2")}.katex{font-style:normal}');
    addStyle('.ProseMirror .katex { font-size: 1em }', 'blue-custom-css-style');
    addStyle('.katex { color: red !important }', 'blue-custom-theme-style');
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200, arrayBuffer: async () => woff2.buffer } as unknown as Response);
    vi.stubGlobal('fetch', fetchMock);
    const css = await freshCollect();
    expect(css).toMatch(/data:font\/woff2;base64,d09G/);
    expect(css).toContain('.katex');
    expect(css).toMatch(/font-style\s*:\s*normal/);
    expect(css).not.toMatch(/font-size\s*:\s*1em/);
    expect(css).not.toMatch(/color\s*:\s*red/);
    expect(css).not.toMatch(/url\(\s*["']?fonts\//);
  });

  it('字体与普通公式规则分属两张内置样式表时，合并后统一校验且完整内联', async () => {
    addStyle('@font-face{font-family:KaTeX_Main;src:url("fonts/main.woff2") format("woff2"),url("fonts/main.woff") format("woff")}');
    addStyle('.katex{font-style:normal}');
    addStyle('.ProseMirror .katex { font-size: 1em }', 'blue-custom-css-style');
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200, arrayBuffer: async () => woff2.buffer } as unknown as Response);
    vi.stubGlobal('fetch', fetchMock);
    const css = await freshCollect();
    expect(css).toMatch(/data:font\/woff2;base64,d09G/);
    expect(css).toContain('.katex');
    expect(css).toMatch(/font-style\s*:\s*normal/);
    expect(css).not.toMatch(/url\(\s*["']?fonts\//);
    expect(css).not.toMatch(/font-size\s*:\s*1em/);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0][0])).toContain('fonts/main.woff2');
  });

  it('只有自定义样式含 .katex 时不会被当成内置公式样式', async () => {
    addStyle('.ProseMirror .katex { font-size: 1em }', 'blue-custom-css-style');
    await expect(freshCollect()).rejects.toThrow('未找到数学公式样式');
  });

  it('自定义样式与字体/规则分表同时存在时，长图公式完整内联且不降级', async () => {
    addStyle('@font-face{font-family:KaTeX_Main;src:url("fonts/main.woff2") format("woff2")}');
    addStyle('.katex{font-style:normal}');
    addStyle('.ProseMirror .katex { font-size: 1em }', 'blue-custom-css-style');
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200, arrayBuffer: async () => woff2.buffer } as unknown as Response);
    vi.stubGlobal('fetch', fetchMock);
    vi.resetModules();
    const { buildArticleImage } = await import('../articleImage');
    const result = await buildArticleImage({
      tabId: 'tab-1', title: '测试', filePath: null, markdown: '行内 $x^2$', softLineBreaks: true, skin: 'porcelain',
    }, 'desktop', null);
    expect(result.warnings).toEqual([]);
    expect(result.body).toContain('class="katex"');
    expect(result.body).not.toContain('blue-math-fallback');
    expect(result.css).toMatch(/data:font\/woff2;base64,d09G/);
    expect(result.css).not.toMatch(/font-size\s*:\s*1em/);
  });

  it('合并全部内置样式表后仍缺少字体的，严格模式照常报错', async () => {
    addStyle('.katex{font-style:normal}');
    await expect(freshCollect()).rejects.toThrow('数学公式样式不完整');
  });
});

describe('Word 导出图片计数与当次本地副本复用', () => {
  const PNG_BYTES = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='), c => c.charCodeAt(0));
  const WEBP_BASE64 = 'UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA';
  const WEBP_BYTES = Uint8Array.from(atob(WEBP_BASE64), c => c.charCodeAt(0));

  function stubWebpDecode() {
    const drawImage = vi.fn();
    const createObjectURL = vi.fn(() => 'blob:webp');
    const revokeObjectURL = vi.fn();
    vi.stubGlobal('URL', class extends URL {
      static createObjectURL = createObjectURL;
      static revokeObjectURL = revokeObjectURL;
    });
    vi.stubGlobal('Image', class { naturalWidth = 2; naturalHeight = 1; async decode() {} });
    const context = vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ drawImage } as unknown as CanvasRenderingContext2D);
    const toBlob = vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation(cb => cb(new Blob([PNG_BYTES.slice()], { type: 'image/png' })));
    return { drawImage, createObjectURL, revokeObjectURL, context, toBlob };
  }

  it('远程拉到的 WebP 也转成 PNG 写入 Word，并统计未嵌入张数', async () => {
    const fetch = vi.fn(async (url: string) => {
      if (url.endsWith('.webp')) return { ok: true, arrayBuffer: async () => WEBP_BYTES.slice().buffer };
      return { ok: false, status: 403 };
    });
    vi.stubGlobal('fetch', fetch);
    const s = stubWebpDecode();
    try {
      const stats = { reusedLocalCount: 0, missingImageCount: 0 };
      const files = unzipSync(await exportDocxBytes(
        '![远程图](https://cdn.test/a.webp)\n\n![缺图](https://cdn.test/b.png)',
        null, undefined, { stats },
      ));
      expect(fetch).toHaveBeenCalledTimes(2);
      expect(stats).toEqual({ reusedLocalCount: 0, missingImageCount: 1 });
      const xml = strFromU8(files['word/document.xml']);
      expect(xml).toContain('<w:drawing>');
      expect(xml).toContain('[图片未能嵌入]');
      expect(xml).not.toContain('图片未找到');
      expect(Object.entries(files).find(([name]) => name.endsWith('.png'))?.[1]).toEqual(PNG_BYTES);
      expect(s.toBlob).toHaveBeenCalledWith(expect.any(Function), 'image/png');
      expect(s.createObjectURL).toHaveBeenCalledWith(expect.objectContaining({ type: 'image/webp' }));
    } finally {
      s.toBlob.mockRestore();
      s.context.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it('Word 当次选择本地副本时优先复用上传前字节，校验失败退回外链', async () => {
    const fetch = vi.fn(async () => ({ ok: true, arrayBuffer: async () => PNG_BYTES.slice().buffer }));
    vi.stubGlobal('fetch', fetch);
    const s = stubWebpDecode();
    try {
      const resolve = vi.fn(async (url: string) => (url.includes('reuse-ok')
        ? { matched: true, mime: 'image/webp', base64: WEBP_BASE64 }
        : { matched: false, reason: 'sha1_mismatch' }));
      const localAssets: LocalAssetSnapshot = {
        urls: ['https://cdn.test/reuse-ok.webp', 'https://cdn.test/reuse-fail.webp'],
        candidates: new Map(),
        has: (url: string) => url.includes('reuse-'),
        resolve,
      };
      const stats = { reusedLocalCount: 0, missingImageCount: 0 };
      const files = unzipSync(await exportDocxBytes(
        '![复用](https://cdn.test/reuse-ok.webp)\n\n![退回](https://cdn.test/reuse-fail.webp)',
        null, undefined, { localAssets, stats },
      ));
      expect(resolve).toHaveBeenCalledTimes(2);
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(fetch).toHaveBeenCalledWith('https://cdn.test/reuse-fail.webp', expect.anything());
      expect(stats).toEqual({ reusedLocalCount: 1, missingImageCount: 0 });
      expect(Object.entries(files).find(([name]) => name.endsWith('.png'))?.[1]).toEqual(PNG_BYTES);
      expect(s.createObjectURL).toHaveBeenCalledWith(expect.objectContaining({ type: 'image/webp' }));
      expect(strFromU8(files['word/document.xml'])).not.toContain('图片未找到');
    } finally {
      s.toBlob.mockRestore();
      s.context.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it('H2 Word 缺图占位绝不写入图片地址或签名查询串，无 alt 与带地址的 alt 统一回落安全说明', async () => {
    const fetch = vi.fn(async () => ({ ok: false, status: 403 }));
    vi.stubGlobal('fetch', fetch);
    try {
      const signed = 'https://cdn.example.invalid/a.png?sig=SIGNED_R1_TEST&Expires=9';
      const alts = ['', signed, '?token=R2_QUERY', 'token=R2_TOKEN', '图注 token=R2_NOTICE&sig=R2_SIGN', '普通说明'];
      const files = unzipSync(await exportDocxBytes(
        alts.map(alt => `![${alt}](${signed}&token=SECRET_R1&sig=R2_SRC)`).join('\n\n'),
        null,
      ));
      const xml = strFromU8(files['word/document.xml']);
      expect(xml.match(/\[图片未能嵌入\]/g)).toHaveLength(alts.length);
      expect(xml).not.toMatch(/R2_|普通说明|图注|token=|sig=|Expires=/);
      expect(xml).not.toContain('SIGNED_R1_TEST');
      expect(xml).not.toContain('SECRET_R1');
      expect(xml).not.toContain('cdn.example.invalid');
      expect(xml).not.toContain('?sig');
      expect(xml).not.toContain('图片未找到');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('M4 Word 本地副本字节缓存只在当次导出内有效，下次导出重新向后端校验指纹', async () => {
    const fetch = vi.fn(async () => ({ ok: true, arrayBuffer: async () => PNG_BYTES.slice().buffer }));
    vi.stubGlobal('fetch', fetch);
    try {
      const readVerified = vi.fn(async () => ({ matched: true, mime: 'image/png', base64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=' }));
      const registry = new ImageUploadRegistry();
      const url = 'https://cdn.test/a.png';
      registry.add({
        windowScoped: true, tabId: 'tab-1', docPath: '/A/A.md', loadGen: 7, nodeToken: 'n1',
        url, relPath: 'A.assets/a.png', sha1: 'a'.repeat(40), size: 100,
      });
      const localAssets = freezeLocalAssetSnapshot({
        registry, tabId: 'tab-1', docPath: '/A/A.md', loadGen: 7, markdown: `![图](${url})`, readVerified,
      });
      const stats = { reusedLocalCount: 0, missingImageCount: 0 };
      await exportDocxBytes(`![图](${url})`, null, undefined, { localAssets, stats });
      expect(readVerified).toHaveBeenCalledTimes(1);
      expect(stats.reusedLocalCount).toBe(1);
      // 第二次导出即使使用同一份弹窗快照，也必须重新向后端校验；同一次导出内两张同址图只校验一次
      await exportDocxBytes(`![图](${url})\n\n![图](${url})`, null, undefined, { localAssets, stats });
      expect(readVerified).toHaveBeenCalledTimes(2);
      expect(stats.reusedLocalCount).toBe(2);
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('平台复制统计保留的外链图片张数', () => {
    const md = '![本地](./local.png) ![外链](https://cdn.test/a.png) ![外链2](http://cdn.test/b.png)';
    const wechat = buildPlatformHtml(md, 'wechat', 'blue');
    expect(wechat.localImgCount).toBe(1);
    expect(wechat.remoteImgCount).toBe(2);
    expect(wechat.html).toContain('https://cdn.test/a.png');
    const zhihu = buildPlatformHtml(md, 'zhihu', 'blue');
    expect(zhihu.localImgCount).toBe(1);
    expect(zhihu.remoteImgCount).toBe(2);
    // asset.localhost 属于本地资源，只有相似域名才算外链
    const asset = buildPlatformHtml('![资源](https://asset.localhost/C:/a.png) ![相似](https://asset.localhost.example.com/b.png)', 'zhihu', 'blue');
    expect(asset.localImgCount).toBe(1);
    expect(asset.remoteImgCount).toBe(1);
  });

  it('统计正文里需要联网的外链图片张数，不把本地和内嵌图片算进去', () => {
    const md = '![本地](./local.png)\n\n![内嵌](data:image/png;base64,AAAA)\n\n![一](https://cdn.test/a.png)\n\n![二](http://cdn.test/b.png)';
    expect(countExternalImages(md)).toBe(2);
    expect(countExternalImages('![本地](./local.png)')).toBe(0);
    expect(countExternalImages('![内嵌](data:image/png;base64,AAAA)')).toBe(0);
    expect(countExternalImages('![资源](https://asset.localhost/a.png)')).toBe(0);
    expect(countExternalImages('![相似域名](https://asset.localhost.example.com/a.png)')).toBe(1);
  });
});

describe('Word 导出解析器生命周期与旧行为回归', () => {
  it('当次导出只创建一次本地副本解析器并只释放一次', async () => {
    const dispose = vi.fn();
    const resolve = vi.fn(async () => ({ matched: true, mime: 'image/png', base64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=' }));
    const createResolver = vi.fn(() => ({ resolve, dispose }));
    const localAssets: LocalAssetSnapshot = {
      urls: ['https://cdn.test/a.png'],
      candidates: new Map(),
      has: (url: string) => url === 'https://cdn.test/a.png',
      resolve: async () => null,
      createResolver,
    };
    const stats = { reusedLocalCount: 0, missingImageCount: 0 };
    const files = unzipSync(await exportDocxBytes('![图](https://cdn.test/a.png)', null, undefined, { localAssets, stats }));
    expect(createResolver).toHaveBeenCalledTimes(1);
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(resolve).toHaveBeenCalledTimes(1);
    expect(resolve).toHaveBeenCalledWith('https://cdn.test/a.png');
    expect(stats).toEqual({ reusedLocalCount: 1, missingImageCount: 0 });
    expect(Object.entries(files).find(([name]) => name.endsWith('.png'))?.[1]).toBeTruthy();
  });

  it('Word 缺图与远程失败路径不抛出内部信息，解析器仍释放一次', async () => {
    const dispose = vi.fn();
    const createResolver = vi.fn(() => ({ resolve: vi.fn(async () => ({ matched: false })), dispose }));
    const localAssets: LocalAssetSnapshot = {
      urls: ['https://cdn.test/fail.png'],
      candidates: new Map(),
      has: (url: string) => url === 'https://cdn.test/fail.png',
      resolve: async () => null,
      createResolver,
    };
    const fetch = vi.fn(async () => ({ ok: false, status: 403 }));
    vi.stubGlobal('fetch', fetch);
    try {
      const stats = { reusedLocalCount: 0, missingImageCount: 0 };
      const files = unzipSync(await exportDocxBytes('![秘密](https://cdn.test/fail.png?sig=SECRET_WORD)', null, undefined, { localAssets, stats }));
      expect(createResolver).toHaveBeenCalledTimes(1);
      expect(dispose).toHaveBeenCalledTimes(1);
      expect(stats).toEqual({ reusedLocalCount: 0, missingImageCount: 1 });
      const xml = strFromU8(files['word/document.xml']);
      expect(xml).toContain('[图片未能嵌入]');
      expect(xml).not.toContain('SECRET_WORD');
      expect(xml).not.toContain('cdn.test');
      expect(xml).not.toContain('秘密');
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
