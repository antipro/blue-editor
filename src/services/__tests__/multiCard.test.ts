import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SKINS, migrateSkinId } from '../../styles/skins';
import {
  buildMultiCardFileName, buildMultiCardPlan, parseMultiCardMarkdown,
  renderMultiCardPage, renderMultiCardPngBytes, type MultiCardMode,
} from '../multiCard';

function makeContext() {
  return new Proxy({
    font: '',
    createLinearGradient: () => ({ addColorStop() {} }),
    measureText(text: string) { return { width: Array.from(text).length * Number(this.font.match(/(\d+)px/)![1]) }; },
    fillText: vi.fn(),
    fillRect: vi.fn(),
    clip: vi.fn(),
  }, { get: (obj, key) => Reflect.get(obj, key) ?? (() => {}) });
}
let ctx: ReturnType<typeof makeContext>;
beforeEach(() => {
  ctx = makeContext();
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(ctx as unknown as CanvasRenderingContext2D);
});
afterEach(() => { vi.restoreAllMocks(); });

const build = (markdown: string, mode: MultiCardMode = 'auto', includeCover = false) =>
  buildMultiCardPlan({ title: '文稿.md', skin: 'paper', markdown, mode, includeCover });

describe('图文卡片排版', () => {
  it('标题、引用、列表、任务和行内文字按原意保留', () => {
    const { title, blocks } = parseMultiCardMarkdown('# **标题**\n## 甲\n### 乙\n#### 丙\n> [链接](https://a.com) 与 *文字* `ABC`\n- 苹果\n* 西瓜\n+ 梨\n13. 序号\n- [x] 完成\n- [ ] 待办\n***');
    expect(title).toBe('标题');
    expect(blocks.slice(0, 4).map(b => b.level)).toEqual([1, 2, 3, 4]);
    expect(blocks[4]).toMatchObject({ kind: 'quote', text: '链接 与 文字 ABC' });
    expect(blocks.slice(5, 11).map(b => b.marker)).toEqual(['•', '•', '•', '13.', '☑', '☐']);
    expect(blocks.at(-1)?.kind).toBe('hr');
  });

  it('五种 Callout 标记映射为中文标签，原始标记不会印到卡片上', () => {
    const kinds = [
      ['NOTE', '说明'],
      ['TIP', '提示'],
      ['WARNING', '注意'],
      ['IMPORTANT', '重点'],
      ['CAUTION', '警示'],
    ] as const;
    const md = kinds.map(([marker, label]) => `> [!${marker}]\n> ${label}正文\n\n> [!${marker.toLowerCase()}] 同段内容`).join('\n\n');
    const { blocks } = parseMultiCardMarkdown(md);
    const expected = kinds.flatMap(([, label]) => [label, `${label}正文`, `${label}：同段内容`]);
    expect(blocks.map(b => b.text)).toEqual(expected);
    expect(blocks.every(b => b.kind === 'quote')).toBe(true);
    expect(blocks.every(b => !b.text.includes('[!'))).toBe(true);

    const plan = build('> [!CAUTION]\n> 立即断电');
    const lines = plan.pages.flatMap(page => page.lines);
    expect(lines.map(line => line.text)).toEqual(['警示', '立即断电']);
    expect(lines.every(line => !line.text.includes('[!'))).toBe(true);
  });

  it('嵌套引用逐层显示五种中文标题，兼容连写和带空格的引用符', () => {
    const plan = build('> [!NOTE]\n> > [!CAUTION]\n> > 内文\n>>> [!tip] 同行\n> >> > [!WARNING]\n>>>>> [!IMPORTANT]\n> 外层正文');
    const lines = plan.pages.flatMap(page => page.lines);
    expect(lines.map(line => line.text)).toEqual(['说明', '警示', '内文', '提示：同行', '注意', '重点', '外层正文']);
    expect(lines.every(line => line.kind === 'quote')).toBe(true);
  });

  it('只转换新进入的引用层，保留续行、退回外层的字面标记和转义文字', () => {
    const { blocks } = parseMultiCardMarkdown('> 外层\n> > \\[!TIP]\n> > [!NOTE]\n> [!WARNING]\n> > [!CAUTION] **断电**\n> > 再检查');
    expect(blocks.map(b => b.text)).toEqual(['外层', '[!TIP]', '[!NOTE]', '[!WARNING]', '警示：断电', '再检查']);
  });

  it('引用里的链接按链接文字显示，网址不会被当成提示框正文印出', () => {
    const { blocks } = parseMultiCardMarkdown('> [!NOTE](https://example.test/a)\n> > [!CAUTION](https://example.test/b)');
    expect(blocks.map(b => b.text)).toEqual(['!NOTE', '!CAUTION']);
  });

  it('Markdown 和 HTML 删除线按片段保留，行内代码按字面显示，图片提示不带删除线', () => {
    const { blocks } = parseMultiCardMarkdown('~~原价 **99**~~ 现价 49\n<del>甲</del>与<s>乙</s> `~~丙~~`\n\n~~图前![图](a.png)图后~~');
    expect(blocks[0].text).toBe('原价 99 现价 49 甲与乙 ~~丙~~');
    expect(blocks[0].strikes?.map(([a, b]) => blocks[0].text.slice(a, b))).toEqual(['原价 99', '甲', '乙']);
    expect(blocks.slice(1).map(b => b.strikes)).toEqual([[[0, 2]], undefined, [[0, 2]]]);
    expect(blocks[2].text).toBe('[此处含配图，可在原稿查看]');
  });

  it.each([
    ['~~删除线\n继续~~', ['删除线', '继续']],
    ['<del>第一行\n第二行</del>', ['第一行', '第二行']],
    ['<s>甲\n乙\n丙</s>', ['甲', '乙', '丙']],
    ['- ~~甲\n  乙~~', ['甲', '乙']],
    ['> <del>甲\n> 乙</del>', ['甲', '乙']],
    ['~~单行~~', ['单行']],
  ] as const)('源码里的删除线在每行只划掉对应文字 %s', (source, expected) => {
    const plan = build(`${source} 现价`);
    const lines = plan.pages[0].lines;
    expect(lines.map(l => l.text)).toEqual(expected.map((text, i) => i === expected.length - 1 ? `${text} 现价` : text));
    expect(lines.map(l => l.strikes)).toEqual(expected.map(text => [[0, text.length]]));
    renderMultiCardPage(document.createElement('canvas'), plan, 0, 'porcelain');
    expect(ctx.fillRect.mock.calls.filter(([, , , height]) => height === 3))
      .toEqual(lines.map((line, i) => [line.x, line.y - 11, expected[i].length * 32, 3]));
  });

  it('段落、列表项和引用之间不串用删除线状态', () => {
    const { blocks } = parseMultiCardMarkdown('<del>甲\n\n乙\n- <s>丙\n- 丁\n> <del>戊\n>\n> 己');
    expect(blocks.map(b => b.text)).toEqual(['甲', '乙', '丙', '丁', '戊', '己']);
    expect(blocks.map(b => !!b.strikes)).toEqual([true, false, true, false, true, false]);
  });

  it('删除线跨行后按文字位置分段绘制，现价和空白不划线', () => {
    const plan = build(`前~~${'旧'.repeat(23)}~~ 现价 49`);
    const [first, second] = plan.pages[0].lines;
    expect(first.strikes).toEqual([[1, 21]]);
    expect(second.strikes).toEqual([[0, 3]]);
    renderMultiCardPage(document.createElement('canvas'), plan, 0, 'porcelain');
    const strokes = ctx.fillRect.mock.calls.filter(([, , , height]) => height === 3);
    expect(strokes).toEqual([
      [first.x + 32, first.y - 11, 20 * 32, 3],
      [second.x, second.y - 11, 3 * 32, 3],
    ]);
  });

  it('封面、手动换行和跨页续排都保留删除线，省略号不划线', () => {
    const plan = build(`# ~~旧标题~~\n\n~~原价 99<br>${'旧'.repeat(450)}~~ 现价 49`, 'auto', true);
    const [cover, ...pages] = plan.pages;
    expect(cover.lines[0].strikes).toEqual([[0, 3]]);
    expect(cover.lines[1].strikes).toEqual([[0, 5]]);
    const cut = cover.lines.at(-1)!;
    expect(cut.text.endsWith('…')).toBe(true);
    expect(cut.strikes).toEqual([[0, cut.text.length - 1]]);
    expect(pages.length).toBeGreaterThan(1);
    const struck = pages.flatMap(p => p.lines.flatMap(l => l.strikes?.map(([a, b]) => l.text.slice(a, b)) ?? []));
    expect(struck.join('')).toBe('原价 99' + '旧'.repeat(450));
  });

  it('M5 行内代码不按强调、图片或标签处理，普通乘法和强制换行保留', () => {
    const { blocks, hintCount } = parseMultiCardMarkdown('`foo__bar__baz` 与 `![a](b)<br>*x*`\n\n价格 2 * 3 * 4 元  \r\n第二行<br>第三行<BR />第四行\n软换行');
    expect(hintCount).toBe(0);
    expect(blocks.map(b => b.text)).toEqual(['foo__bar__baz 与 ![a](b)<br>*x*', '价格 2 * 3 * 4 元\n第二行\n第三行\n第四行 软换行']);
    expect(build('甲  \n乙<br>丙').pages[0].lines.map(l => l.text)).toEqual(['甲', '乙', '丙']);
    expect(build('甲<br><br>乙').pages[0].lines.map(l => l.text)).toEqual(['甲', '', '乙']);
    expect(parseMultiCardMarkdown('前![图][ref]后 `![图][ref]`').hintCount).toBe(1);
  });

  it('M5 行末反斜杠强制换行，成对转义和文末字面反斜杠不误判', () => {
    const slash = '\\';
    const markdown = `甲${slash}\r\n乙${slash.repeat(2)}\n丙${slash.repeat(3)}\n丁${slash}`;
    expect(parseMultiCardMarkdown(markdown).blocks.map(b => b.text)).toEqual([`甲\n乙${slash} 丙${slash}\n丁${slash}`]);
    expect(build(markdown).pages[0].lines.map(line => line.text)).toEqual(['甲', `乙${slash} 丙${slash}`, `丁${slash}`]);
  });

  it('M5 连续两次强制换行保留中间空行，也保留两行各自的换行', () => {
    const md = ['甲\\', '\\', '乙\\', '丙\\', '丁'].join('\r\n');
    expect(parseMultiCardMarkdown(md).blocks.map(b => b.text)).toEqual(['甲\n\n乙\n丙\n丁']);
    expect(build(md).pages[0].lines.map(l => l.text)).toEqual(['甲', '', '乙', '丙', '丁']);
  });

  it('M5 标题前、标题末尾及正文起始的字面反斜杠原样保留', () => {
    const md = ['正文\\', '## \\标题\\', '\\正文', '', '\\', '# 标题', '\\', '下一行'].join('\n');
    expect(parseMultiCardMarkdown(md).blocks.map(b => b.text)).toEqual(['正文\\', '\\标题\\', '\\正文', '\\', '标题', '\\ 下一行']);
  });

  it('M6 两个空行后接缩进续段保留编号，直接另起的列表仍重置', () => {
    const md = '1. 甲\n\n\n   补充\n1. 乙\n\n\n1. 丙';
    expect(parseMultiCardMarkdown(md).blocks.map(b => b.marker)).toEqual(['1.', undefined, '2.', '1.']);
  });

  it('M6 跨页嵌套的有序、无序子项独立计数，外层续号且新父项重开子列表', () => {
    const md = `1. 甲\n   - 子项\n1. 乙\n   1. ${'长'.repeat(800)}\n      - 孙项\n   1. 子二\n1. 丙\n   1. 子一\n1. 丁`;
    const { pages } = build(md);
    expect(pages.length).toBeGreaterThan(1);
    expect(pages.flatMap(p => p.lines.map(l => l.marker).filter(Boolean))).toEqual(['1.', '•', '2.', '1.', '•', '2.', '3.', '1.', '4.']);
  });

  it('M6 列表项缩进续行和缩进续段均保留编号，独立正文后重新计数', () => {
    const md = '1. 甲\n   补充\n   继续\n1. 乙\n\n   另起一段\n1. 丙\n独立正文\n1. 丁';
    const { blocks } = parseMultiCardMarkdown(md);
    expect(blocks.map(b => b.text)).toEqual(['甲', '补充 继续', '乙', '另起一段', '丙', '独立正文', '丁']);
    expect(blocks.filter(b => b.kind === 'list').map(b => b.marker)).toEqual(['1.', '2.', '3.', '1.']);
    expect(build('7) 甲\n\t补充\n1) 乙').pages[0].lines.map(l => l.marker)).toEqual(['7)', undefined, '8)']);
  });

  it('M6 连续 1. 从列表起点递增，跨页续行不重编号，另起列表重新计数', () => {
    const { pages } = build(`1. ${'甲'.repeat(800)}\n1. 乙\n1. 丙\n\n7. 丁\n1. 戊`);
    expect(pages.length).toBeGreaterThan(1);
    expect(pages[1].lines[0].marker).toBeUndefined();
    expect(pages.flatMap(p => p.lines.map(l => l.marker).filter(Boolean))).toEqual(['1.', '2.', '3.', '7.', '8.']);
  });

  it('自动排满、按二级标题和按分隔线分别换页，无多余空白页', () => {
    const md = '---\n开篇\n## 新章\n### 子节\n正文\n---\n---\n结尾\n---';
    expect(build(md).pages).toHaveLength(1);
    expect(build(md, 'heading').pages.map(p => p.lines[0].text)).toEqual(['开篇', '新章']);
    expect(build(md, 'hr').pages.map(p => p.lines[0].text)).toEqual(['开篇', '结尾']);
  });

  it('首个一级标题用于封面，导语仍保留在正文，关闭封面后标题回到正文', () => {
    const md = '# 标题\n第一段\n\n正文\n# 后一个标题';
    const { pages } = build(md, 'auto', true);
    expect(pages.map(p => p.kind)).toEqual(['cover', 'body']);
    expect(pages[0].lines.map(l => l.text)).toEqual(['标题', '第一段']);
    expect(pages[1].lines.map(l => l.text)).toEqual(['第一段', '正文', '后一个标题']);
    expect(build(md).pages[0].lines[0].text).toBe('标题');
  });

  it('封面主标题超过 5 行才标记截断，短标题或关闭封面时不标记', () => {
    const short = buildMultiCardPlan({ title: '文稿.md', skin: 'paper', markdown: '# 标题\n\n正文', includeCover: true });
    expect(short.coverTitleTruncated).toBe(false);
    // 封面主标题 68px、可用宽 692px：每行 10 个字，50 字正好 5 行，51 字进入第 6 行。
    const exact = buildMultiCardPlan({ title: '文稿.md', skin: 'paper', markdown: `# ${'甲'.repeat(50)}\n\n正文`, includeCover: true });
    expect(exact.coverTitleTruncated).toBe(false);
    const over = buildMultiCardPlan({ title: '文稿.md', skin: 'paper', markdown: `# ${'甲'.repeat(51)}\n\n正文`, includeCover: true });
    expect(over.coverTitleTruncated).toBe(true);
    const headings = over.pages[0].lines.filter(line => line.kind === 'heading');
    expect(headings).toHaveLength(5);
    expect(headings.at(-1)?.text).toContain('…');
    const noCover = buildMultiCardPlan({ title: '文稿.md', skin: 'paper', markdown: `# ${'甲'.repeat(120)}\n\n正文`, includeCover: false });
    expect(noCover.coverTitleTruncated).toBe(false);
  });

  it('页末只够标题和一行正文时，把标题推到下一页', () => {
    // 每行 21 个字，14 行后剩余 160 像素，能放标题和一行，放不下两行。
    const { pages } = build('前'.repeat(21 * 14) + '\n## 小节\n' + '后'.repeat(42));
    expect(pages[0].lines).toHaveLength(14);
    expect(pages[1].lines.map(l => l.text)).toEqual(['小节', '后'.repeat(21), '后'.repeat(21)]);
  });

  it('跨页保留有序列表的原始序号，长条目的续行不重复编号', () => {
    const numbers = Array.from({ length: 40 }, (_, i) => `${i + 7}.`);
    const { pages } = build(numbers.map((n, i) => `${n} ${i ? '内容' : '长'.repeat(500)}`).join('\n'));
    expect(pages.length).toBeGreaterThan(2);
    expect(pages.flatMap(p => p.lines.map(l => l.marker).filter(Boolean))).toEqual(numbers);
  });

  it.each(['auto', 'heading', 'hr'] as const)('%s 模式下超长网址逐字续页，行宽、页底和文字完整', mode => {
    const text = 'https://example.com/' + 'abc01234'.repeat(1300);
    const { pages } = build(text, mode);
    const lines = pages.flatMap(p => p.lines);
    expect(pages.length).toBeGreaterThan(10);
    expect(lines.map(l => l.text).join('')).toBe(text);
    expect(lines.every(l => l.text.length <= 21 && l.y < 1012)).toBe(true);
  });

  it('配图、表格、围栏和公式各占一条提示，保留图旁和块后的文字', () => {
    const { pages, hintCount } = build('图前![a](b.png)图后\n|甲|乙|\n|---|:--:|\n|1|2|\n表后\n```ts\n# 不是标题\n```\n代码后\n$$\na+b\n$$\n公式后\n$$a+b$$\n结尾');
    const lines = pages.flatMap(p => p.lines);
    expect(hintCount).toBe(5);
    expect(lines.filter(l => l.kind === 'hint')).toHaveLength(5);
    expect(lines.filter(l => l.kind !== 'hint').map(l => l.text)).toEqual(['图前', '图后', '表后', '代码后', '公式后', '结尾']);
    expect(build('~~~js\n正文\n\n$$\n后文').pages[0].lines.map(l => l.text)).toEqual(expect.arrayContaining(['正文', '后文']));
  });

  it('空文档只出一张，文件名过滤非法字符并为长文保留足够位数', () => {
    expect(build('').pages.map(p => p.kind)).toEqual(['body']);
    expect(buildMultiCardFileName('CON.资料', 1, 5)).toBe('_CON.资料-02.png');
    expect(build('', 'auto', true).pages[0].lines[0].text).toBe('文稿');
    expect(buildMultiCardFileName('文/稿\\:*?"<>|. ', 0, 2)).toBe('文稿-01.png');
    expect(buildMultiCardFileName('...', 8, 100)).toBe('未命名-009.png');
    expect(buildMultiCardFileName('长'.repeat(1000), 1, 10)).toBe('长'.repeat(60) + '-02.png');
  });

  it.each([...SKINS.map(s => s.id), 'zen', 'nordic', 'graphite', 'swiss', '未知'])('%s 复用皮肤和底纹绘制封面与正文', skin => {
    const plan = buildMultiCardPlan({ markdown: '# 标题\n> 引用\n1. 正文', title: '', skin, includeCover: true });
    const canvas = document.createElement('canvas');
    expect(plan.skin).toBe(migrateSkinId(skin));
    plan.pages.forEach((_, i) => renderMultiCardPage(canvas, plan, i, skin));
    expect([canvas.width, canvas.height]).toEqual([900, 1200]);
    expect(ctx.clip).toHaveBeenCalledTimes(2);
    expect(ctx.fillText.mock.calls.map(call => call[0])).toEqual(expect.arrayContaining(['标题', '引用', '1.', '正文', '02 / 02']));
  });

  it('预览和导出的文字与绘制位置一致，编码结束释放画布', async () => {
    const plan = build('正文');
    const preview = document.createElement('canvas');
    renderMultiCardPage(preview, plan, 0);
    const draws = ctx.fillText.mock.calls.slice();
    ctx.fillText.mockClear();
    const encode = vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation(cb => cb(new Blob(['png'])));
    const bytes = await renderMultiCardPngBytes(plan, 0);
    expect(Array.from(bytes)).toEqual([112, 110, 103]);
    expect(ctx.fillText.mock.calls).toEqual(draws);
    expect(encode.mock.contexts[0]).toMatchObject({ width: 0, height: 0 });
    expect(preview.width).toBe(900);
  });

  it('同一引用内空引用行后的 [!TIP] 以及引用式链接 [!TIP][id] 不误判为提示框', () => {
    const afterBlank = build('> 普通引用\n>\n> [!TIP] 后文').pages.flatMap(p => p.lines).map(l => l.text);
    expect(afterBlank).toContain('[!TIP] 后文');
    expect(afterBlank).not.toContain('提示：后文');

    const refLink = build('> [!TIP][id]\n\n[id]: https://example.test').pages.flatMap(p => p.lines).map(l => l.text);
    expect(refLink.some(t => t.includes('[!TIP]'))).toBe(true);
    expect(refLink).not.toContain('提示');

    const afterQuoteBlankAndEmptyLine = build('> 普通引用\n>\n\n> [!CAUTION] 独立提示').pages.flatMap(p => p.lines).map(l => l.text);
    expect(afterQuoteBlankAndEmptyLine).toContain('警示：独立提示');
  });
});
