import { describe, expect, it } from 'vitest';
import { pairAlignBlocks, pairAlignRegions, parseAlignTag, scanAlignTags } from '../htmlAlign';

function regionsOf(tags: string[]): number[][] {
  return pairAlignRegions(tags.map(parseAlignTag)).map(({ open, close }) => [open, close]);
}

describe('parseAlignTag', () => {
  it.each([
    '<div align="center">',
    "<div align='center'>",
    '<div align=center>',
    '<div ALIGN="CENTER">',
    '<DIV align="center">',
    '<div align = "center">',
    '<div align= center>',
    '<div title="a > b" align="center">',
    '<div id="top" class="hero" align="center">',
    '<p align="center" class="lead">',
    '<center>',
    '<CENTER class="hero">',
    '<div align="center" >',
    '<div\talign="center">',
  ])('%s 识别为居中开始标签', (raw) => {
    const parsed = parseAlignTag(raw);
    expect(parsed).toMatchObject({ kind: 'open', selfClosing: false, center: true });
  });

  it('按真实属性边界解析，引号内的 > 与 = 不会截断标签', () => {
    const parsed = parseAlignTag('<div title="a > b" align="center" data-note=\'x > y = z\'>');
    expect(parsed).toMatchObject({ kind: 'open', tag: 'div', center: true });
    expect(parsed?.attributes).toEqual([
      { name: 'title', value: 'a > b' },
      { name: 'align', value: 'center' },
      { name: 'data-note', value: 'x > y = z' },
    ]);
  });

  it.each([
    '<div>',
    '<div class="x">',
    '<p>',
    '<div data-align="center">',
    '<div class="x" data-align="center">',
    '<p data-align="center">',
    '<div title="align=center">',
    '<div title="a align=center b">',
    '<div title="a > align=center">',
    '<div align="left">',
    '<div align="centerx">',
    '<div align="center ">',
    '<div align="">',
  ])('%s 不会被误判为居中', (raw) => {
    expect(parseAlignTag(raw)).toMatchObject({ kind: 'open', center: false });
  });

  it.each([
    '</div>',
    '</div >',
    '</DIV>',
    '</p\t>',
    '</center >',
  ])('%s 识别为结束标签', (raw) => {
    expect(parseAlignTag(raw)).toMatchObject({ kind: 'close' });
  });

  it.each([
    '<div align="center"',
    '<div align="center">尾随文字',
    '<div align="center"></div>',
    '<div align="center" align="left" extra',
    '<div title="未闭合引号 align="center">',
    '<div align=center/ >x',
    '</div x>',
    '</ div>',
    '<span align="center">',
    '普通文字',
    '<!-- <div align="center"> -->',
  ])('非法候选或非目标标签 %s 返回 undefined', (raw) => {
    expect(parseAlignTag(raw)).toBeUndefined();
  });

  it.each([
    '<div align="center"/>',
    '<div align="center" />',
    '<div align=center/>',
    '<div align=center />',
    '<p align="center" />',
    '<center />',
  ])('自闭合写法 %s 标记为 selfClosing', (raw) => {
    expect(parseAlignTag(raw)).toMatchObject({ kind: 'open', selfClosing: true });
  });
});

describe('pairAlignRegions', () => {
  it('普通同名标签入栈就近配对，嵌套普通 div 不提前结束外层居中 div', () => {
    expect(regionsOf([
      '<div align="center">', '居中一', '<div>', '内层普通', '</div>', '仍在居中', '</div>', '外部',
    ])).toEqual([[0, 6]]);
  });

  it('不同名闭合标签被忽略，不会关闭或吞并居中区域', () => {
    expect(regionsOf(['<div align="center">', '甲', '</p>', '乙', '</div>', '丙'])).toEqual([[0, 4]]);
    expect(regionsOf(['<div align="center">', '甲', '</center>', '乙', '</div>', '丙'])).toEqual([[0, 4]]);
  });

  it('未闭合的居中标签不产生任何区间', () => {
    expect(regionsOf(['<div align="center">', '甲', '乙'])).toEqual([]);
    expect(regionsOf(['<center>', '甲', '<div>', '</div>'])).toEqual([]);
    expect(regionsOf(['<div align="center">', '<div>', '甲'])).toEqual([]);
  });

  it('自闭合标签不入栈，也不开启区域', () => {
    expect(regionsOf(['<div align="center"/>', '<center />', '文本', '</div>', '</center>'])).toEqual([]);
    expect(regionsOf([
      '<div align="center"/>', '<center />', '文本', '<div align="center">', '乙', '</div>',
    ])).toEqual([[3, 5]]);
  });

  it('文档中的多个居中区域各自配对，嵌套居中区域也完整配对', () => {
    expect(regionsOf([
      '<div align="center">', 'a', '</div>', '中间', '<center>', 'b', '</center>',
    ])).toEqual([[0, 2], [4, 6]]);
    expect(regionsOf([
      '<div align="center">', 'a', '<p align="center">', 'b', '</p>', 'c', '</div>',
    ])).toEqual([[2, 4], [0, 6]]);
  });

  it('外层居中的闭合会清理上方未闭合的内层普通标签', () => {
    expect(regionsOf(['<div align="center">', 'a', '<p>', 'b', '</div>', 'c', '</p>'])).toEqual([[0, 4]]);
  });

  it('深层嵌套标签按最近同名规则配对', () => {
    const depth = 3000;
    const tags = [
      '<div align="center">',
      ...Array.from({ length: depth }, () => '<div>'),
      ...Array.from({ length: depth }, () => '</div>'),
      '</div>',
    ];
    expect(regionsOf(tags)).toEqual([[0, tags.length - 1]]);
  });

  it('未闭合标签与错误闭合标签交替出现时仍保持线性、结果正确', () => {
    const count = 5000;
    const tags = [
      ...Array.from({ length: count }, () => '<p>'),
      ...Array.from({ length: count }, () => '</center>'),
      '<center>',
      '内容',
      '</center>',
    ];
    expect(regionsOf(tags)).toEqual([[count * 2, count * 2 + 2]]);
  });
});

describe('scanAlignTags', () => {
  it('按出现顺序扫描块内全部目标标签，区分引号内的 >、= 与空白', () => {
    const tags = scanAlignTags('<div title="a > b" align="center"><p data-note=\'x > y = z\'>正文</p><center /></DIV>');
    expect(tags.map(t => ({ kind: t.kind, tag: t.tag, center: t.center, selfClosing: t.selfClosing }))).toEqual([
      { kind: 'open', tag: 'div', center: true, selfClosing: false },
      { kind: 'open', tag: 'p', center: false, selfClosing: false },
      { kind: 'close', tag: 'p', center: false, selfClosing: false },
      { kind: 'open', tag: 'center', center: true, selfClosing: true },
      { kind: 'close', tag: 'div', center: false, selfClosing: false },
    ]);
  });

  it('跳过注释与 pre/code/script/style 内部文本里的伪标签（大小写不敏感）', () => {
    expect(scanAlignTags('<!-- <div> --><PRE a="1"><div></PRE><code><p></code><Script>"</div>"</SCRIPT><style><center></style>')).toEqual([]);
    expect(scanAlignTags('<pre>\n<div align="center">\n</pre><p>真实</p>').map(t => ({ kind: t.kind, tag: t.tag }))).toEqual([
      { kind: 'open', tag: 'p' },
      { kind: 'close', tag: 'p' },
    ]);
  });

  it('普通正文与不含目标标签的块直接跳过，data-align/title 不误判为居中', () => {
    expect(scanAlignTags('普通文字')).toEqual([]);
    expect(scanAlignTags('<span align="center">x</span>')).toEqual([]);
    expect(scanAlignTags('<div data-align="center" title="a align=center b"></div>').map(t => t.center)).toEqual([false, false]);
  });

  it('属性值内含 > 的标签正常扫描，未闭合引号或残缺标签不会误吞后续结构', () => {
    expect(scanAlignTags('<div title="a > b"><p>x</p>').map(t => t.tag)).toEqual(['div', 'p', 'p']);
    expect(scanAlignTags('<div title="x><p>正文')).toEqual([]);
    expect(scanAlignTags('a < b <div align=center>').map(t => ({ tag: t.tag, center: t.center }))).toEqual([
      { tag: 'div', center: true },
    ]);
  });

  it('自闭合标签标记 selfClosing，属性按顺序保留', () => {
    expect(scanAlignTags('<div align="center"/><p align="center" /><center />')).toEqual([
      expect.objectContaining({
        kind: 'open', tag: 'div', selfClosing: true, center: true,
        attributes: [{ name: 'align', value: 'center' }],
      }),
      expect.objectContaining({ kind: 'open', tag: 'p', selfClosing: true, center: true }),
      expect.objectContaining({ kind: 'open', tag: 'center', selfClosing: true, center: true }),
    ]);
  });
});

describe('pairAlignBlocks', () => {
  const regionsOfBlocks = (raws: Array<string | undefined>) =>
    pairAlignBlocks(raws).map(({ open, close }) => [open, close]);

  it('内层开标签与正文同块（<div>\\n内层\\n）仍入栈，不会错关外层居中区域', () => {
    expect(regionsOfBlocks([
      '<div align=center>\n', '甲', '<div>\n内层\n', '</div>\n', '乙', '</div>\n', '丙',
    ])).toEqual([[0, 5]]);
  });

  it('外层未闭合时，内层普通标签消耗唯一闭标签，外层不产生居中区间', () => {
    expect(regionsOfBlocks([
      '<div align=center>\n', '甲', '<div>\n内层\n', '后文', '</div>',
    ])).toEqual([]);
  });

  it('注释、pre/code/script/style 里的伪标签不影响配对', () => {
    expect(regionsOfBlocks([
      '<div align="center">\n', '甲', '<!-- <div> -->\n', '乙', '<pre><div></pre>\n', '丙', '<code>\n<p>\n</code>\n', '丁', '</div>\n',
    ])).toEqual([[0, 8]]);
    expect(regionsOfBlocks([
      '<div align="center">\n', '甲', '<script>"</div>"</script>\n', '乙', '<style><p></style>\n', '丙', '</div>\n',
    ])).toEqual([[0, 6]]);
  });

  it('同块自平衡的 <div>a</div> 不会提前关闭外层居中', () => {
    expect(regionsOfBlocks([
      '<div align="center">\n', '甲', '<div>a</div>\n', '乙', '</div>\n', '丙',
    ])).toEqual([[0, 4]]);
    expect(regionsOfBlocks([
      '<div align="center">\n', '甲', '<div>\n内层</div>\n', '乙', '</div>\n',
    ])).toEqual([[0, 4]]);
  });

  it('连续结束标签 </div>\\n</div> 同块时依次关闭内层普通标签与外层居中区域', () => {
    expect(regionsOfBlocks([
      '<div align=center>\n', '甲', '<div>\n内层\n', '</div>\n</div>\n', '乙',
    ])).toEqual([[0, 3]]);
  });

  it('嵌套居中区域共享同一结束块时两个区域都能配对', () => {
    expect(regionsOfBlocks([
      '<div align=center>\n', '甲', '<div align=center>\n', '乙', '</div>\n</div>\n', '丙',
    ])).toEqual([[2, 4], [0, 4]]);
  });

  it('开标签与正文同块或同块多个开标签只维护栈深度，不作为边界也不吞掉后文', () => {
    expect(regionsOfBlocks([
      '<div align=center>\n甲\n', '乙', '</div>\n', '丙',
    ])).toEqual([]);
    expect(regionsOfBlocks([
      '<div align="center"><div>\n', '甲', '</div>\n', '</div>\n', '乙',
    ])).toEqual([]);
    // 混有正文的结束块不作为边界，但会正常出栈，后面的外层仍按栈配对。
    expect(regionsOfBlocks([
      '<div align=center>\n', '甲', '</div> 尾\n', '丙',
    ])).toEqual([]);
  });

  it('自闭合标签不入栈，普通属性里的 align=center 不会误判', () => {
    expect(regionsOfBlocks([
      '<div align="center"/>\n', '<p title="a align=center b">\n', '甲', '</p>\n', '</div>\n',
    ])).toEqual([]);
  });

  it('大块混合正文同样保持线性配对', () => {
    const count = 2000;
    const raws = [
      '<div align="center">\n',
      ...Array.from({ length: count }, () => '<div>\n正文\n'),
      ...Array.from({ length: count }, () => '</div>\n'),
      '</div>\n',
    ];
    expect(regionsOfBlocks(raws)).toEqual([[0, raws.length - 1]]);
  });
});

describe('details 隔离容器与 pre/code 跳过加固', () => {
  const regionsOfBlocks = (raws: Array<string | undefined>) =>
    pairAlignBlocks(raws).map(({ open, close }) => [open, close]);
  const wrapped = (body: string) => [
    '<div align=center>\n', '甲\n', `<details><summary>示例</summary>\n\n${body}\n\n</details>\n`, '乙\n', '</div>\n', '丙\n',
  ];
  const centeredWith = (pseudo: string) => [
    '<div align="center">\n', '甲\n', `${pseudo}\n`, '乙\n', '</div>\n', '丙\n',
  ];

  it.each([
    ['围栏代码', '```html\n<div>\n```'],
    ['波浪号围栏', '~~~html\n<div>\n~~~'],
    ['行内代码', '`<div>`'],
    ['真正未闭合的 <div>', '<div>\n未闭合的内层'],
    ['嵌套 details 与未闭合 <div>', '<details><summary>内层</summary>\n\n<div>\n\n</details>\n\n<div>\n'],
  ])('已闭合 details 内的%s不参与外层配对，外层居中区域仍完整闭合', (_name, body) => {
    expect(scanAlignTags(`<details><summary>示例</summary>\n\n${body}\n\n</details>`)).toEqual([]);
    expect(regionsOfBlocks(wrapped(body))).toEqual([[0, 4]]);
  });

  it.each([
    ['围栏代码', '```html\n</details>\n<div>\n```'],
    ['波浪号围栏', '~~~html\n</details>\n<div>\n~~~'],
    ['行内代码', '`</details>`\n\n<div>'],
    ['HTML 注释', '<!-- </details> -->\n\n<div>'],
    ['pre 内部', '<pre></details><div></pre>'],
  ])('details 内%s里的伪 </details> 不会提前结束隔离范围', (_name, body) => {
    expect(scanAlignTags(`<details><summary>示例</summary>\n\n${body}\n\n</details>`)).toEqual([]);
    expect(regionsOfBlocks(wrapped(body))).toEqual([[0, 4]]);
  });

  it('details 内未闭合注释/围栏不会死循环，也不把内部伪标签放进栈', () => {
    expect(scanAlignTags('<details><summary>示例</summary><!-- </details><div> --></details>')).toEqual([]);
    expect(scanAlignTags('<details><summary>示例</summary><!-- </details><div> --></details><p>真实</p>').map(t => t.tag)).toEqual(['p', 'p']);
    expect(scanAlignTags('<details><summary>示例</summary>\n```html\n</details>\n<div>\n```\n</details>')).toEqual([]);
  });

  it('<pre> 内注释与标签属性里的伪 </pre> 不提前结束跳过，内部 <div> 不入栈', () => {
    const pseudos = [
      '<pre><!-- </pre><div> --></pre>',
      '<pre><span title="</pre>"><div></span></pre>',
      '<code><!-- </code><div> --></code>',
      '<code><span title="</code>"><div></span></code>',
    ];
    for (const pseudo of pseudos) {
      expect(scanAlignTags(pseudo), pseudo).toEqual([]);
      expect(regionsOfBlocks(centeredWith(pseudo)), pseudo).toEqual([[0, 4]]);
    }
    expect(scanAlignTags('<pre><!-- </pre><div> --></pre><p>真实</p>').map(t => t.tag)).toEqual(['p', 'p']);
  });

  it('未闭合注释或引号不会死循环，也不会把后续伪标签放入栈', () => {
    expect(scanAlignTags('<pre><!-- </pre><div>')).toEqual([]);
    expect(scanAlignTags('<pre><span title="</pre><div>')).toEqual([]);
    expect(scanAlignTags('<code><!-- </code><div>')).toEqual([]);
  });

  it('普通围栏代码里带引用前缀的 ``` 行不会提前结束围栏，内部 <div> 仍被隔离', () => {
    const body = '```html\n> ```\n<div>\n```';
    const raw = `<details><summary>示例</summary>\n\n${body}\n\n</details>`;
    expect(scanAlignTags(raw)).toEqual([]);
    expect(scanAlignTags(`${raw}<p>真实</p>`).map(t => t.tag)).toEqual(['p', 'p']);
    expect(regionsOfBlocks(wrapped(body))).toEqual([[0, 4]]);
    expect(regionsOfBlocks(centeredWith(raw))).toEqual([[0, 4]]);
  });

  it('引用内围栏与普通围栏按相同引用深度配对结束围栏', () => {
    const quoted = '> ```html\n> <div>\n```\n> ```';
    expect(scanAlignTags(`<details><summary>示例</summary>\n\n${quoted}\n\n</details>`)).toEqual([]);
    expect(regionsOfBlocks(wrapped(quoted))).toEqual([[0, 4]]);
  });
});

describe('未闭合 details 与 pre/code/script/style 混合嵌套的线性性能', () => {
  const regionsOfBlocks = (raws: Array<string | undefined>) =>
    pairAlignBlocks(raws).map(({ open, close }) => [open, close]);

  it('数百层未闭合 <details> 与 <pre> 混合嵌套在 50ms 内完成且不产生伪标签', () => {
    const raw = '<details>'.repeat(500) + '<pre>'.repeat(500);
    expect(raw.length).toBe(7000);
    const scanStart = performance.now();
    const tags = scanAlignTags(raw);
    const scanMs = performance.now() - scanStart;
    const blockStart = performance.now();
    const regions = pairAlignBlocks([raw]);
    const blockMs = performance.now() - blockStart;
    expect(tags).toEqual([]);
    expect(regions).toEqual([]);
    expect(scanMs, `scanAlignTags 耗时 ${scanMs.toFixed(1)}ms`).toBeLessThan(50);
    expect(blockMs, `pairAlignBlocks 耗时 ${blockMs.toFixed(1)}ms`).toBeLessThan(50);
  });

  it('未闭合 <details> 与 <pre>/<code>/<script>/<style> 交替重复块同样保持线性且不卡顿', () => {
    const inputs = [
      '<details><pre><code><script><style>'.repeat(300),
      '<details>'.repeat(250) + '<pre>'.repeat(250) + '<code>'.repeat(200) + '<script>'.repeat(200) + '<style>'.repeat(200),
    ];
    for (const raw of inputs) {
      expect(raw.length).toBeGreaterThanOrEqual(6000);
      const scanStart = performance.now();
      const tags = scanAlignTags(raw);
      const scanMs = performance.now() - scanStart;
      const blockStart = performance.now();
      const regions = pairAlignBlocks([raw]);
      const blockMs = performance.now() - blockStart;
      expect(tags).toEqual([]);
      expect(regions).toEqual([]);
      expect(scanMs, `scanAlignTags 耗时 ${scanMs.toFixed(1)}ms`).toBeLessThan(50);
      expect(blockMs, `pairAlignBlocks 耗时 ${blockMs.toFixed(1)}ms`).toBeLessThan(50);
    }
  });

  it('未闭合 <details> 后紧跟正常闭合的 <details> 代码块仍被正确隔离', () => {
    const closedDetails = '<details>```html\n<div>\n```</details>';
    expect(scanAlignTags(`<details><summary>外层未闭合</summary>${closedDetails}`)).toEqual([]);
    expect(scanAlignTags(
      `<details><summary>外层未闭合</summary><div>外层正文</div>${closedDetails}`
    ).map(t => `${t.kind}:${t.tag}`)).toEqual(['open:div', 'close:div']);

    const withFenceOnNewLine = '<details>\n```html\n<div>\n```\n</details>';
    expect(scanAlignTags(`<details><summary>外层未闭合</summary>\n\n${withFenceOnNewLine}`)).toEqual([]);
    expect(regionsOfBlocks([
      '<div align=center>\n', '甲\n',
      `<details><summary>外层未闭合</summary>\n\n${withFenceOnNewLine}\n`,
      '乙\n', '</div>\n', '丙\n',
    ])).toEqual([[0, 4]]);
  });
});
