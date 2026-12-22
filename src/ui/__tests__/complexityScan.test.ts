import { describe, expect, it } from 'vitest';
import { inspectDocumentComplexity } from '../largeFile';

function scanLinear(text: string) {
  const A = globalThis.Array, S = String.prototype;
  const { charCodeAt, indexOf, split } = S;
  const budget = 24 * text.length + 256;
  let work = 0;
  const tick = (n = 1) => {
    if ((work += n) > budget) throw new Error('扫描次数超出线性预算');
  };
  const counted = <T extends unknown[]>(a: T): T => new Proxy(a, {
    get(target, key) {
      if (typeof key === 'string' && /^\d+$/.test(key)) tick();
      return Reflect.get(target, key);
    },
  });
  let result: ReturnType<typeof inspectDocumentComplexity>;
  try {
    globalThis.Array = new Proxy(A, {
      construct(target, args) { return counted(Reflect.construct(target, args)); },
    });
    S.split = function (sep, limit) {
      const a = split.call(this, sep, limit);
      return sep === '\n' ? counted(a) : a;
    } as typeof split;
    S.charCodeAt = function (i) { tick(); return charCodeAt.call(this, i); };
    S.indexOf = function (q, start = 0) {
      const p = indexOf.call(this, q, start);
      tick(1 + Math.max(0, (p < 0 ? this.length : p) - start));
      return p;
    };
    result = inspectDocumentComplexity(text);
  } finally {
    globalThis.Array = A;
    Object.assign(S, { charCodeAt, indexOf, split });
  }
  expect(work).toBeGreaterThan(0);
  expect(work).toBeLessThanOrEqual(budget);
  return result;
}

describe('inspectDocumentComplexity 越界回归', () => {
  it('引用块内的围栏代码整段跳过公式、表格与折叠统计', () => {
    const js = ['> ```js', ...Array.from({ length: 1_001 }, () => '> let s = "$x$";'), '> ```'];
    const quoted = inspectDocumentComplexity(js.join('\n'));
    expect(quoted.mathCount).toBe(0);
    expect(quoted.isComplex).toBe(false);

    const nested = ['> > ```python', ...Array.from({ length: 1_001 }, () => '> > let t = "$y$";'), '> > ```'];
    expect(inspectDocumentComplexity(nested.join('\n')).mathCount).toBe(0);

    const details = ['> ```html', '> <details>', `> ${'甲'.repeat(600_000)}`, '> </details>', '> ```'];
    expect(inspectDocumentComplexity(details.join('\n')).detailsChars).toBe(0);

    const table = [
      '> ```',
      '> | a | b |',
      '> | --- | --- |',
      ...Array.from({ length: 10_000 }, () => '> | 1 | 2 |'),
      '> ```',
    ];
    expect(inspectDocumentComplexity(table.join('\n')).tableCells).toBe(0);

    // 顶层围栏里的引用样式反引号只是普通内容，不会提前闭合围栏
    const topLevel = ['```md', '> ```js', '$x$', '```'].join('\n');
    expect(inspectDocumentComplexity(topLevel).mathCount).toBe(0);

    // 引用围栏内更深层引用的围栏行同样不会提前闭合外层
    const nestedContent = ['> ```js', '> > ```', '> let s = "$y$";', '> ```'].join('\n');
    expect(inspectDocumentComplexity(nestedContent).mathCount).toBe(0);
  });

  it('4 空格或 Tab 缩进代码块整段跳过公式、表格与折叠统计，列表续行仍按正文统计', () => {
    const spaces = Array.from({ length: 1_001 }, () => '    let s = "$x$";').join('\n');
    expect(inspectDocumentComplexity(spaces).mathCount).toBe(0);

    const tabs = Array.from({ length: 1_001 }, () => '\tlet s = "$x$";').join('\n');
    expect(inspectDocumentComplexity(tabs).mathCount).toBe(0);

    const mixed = [
      '前言',
      '',
      ...Array.from({ length: 1_001 }, () => '    let s = "$x$";'),
      '',
      '    <details>',
      `    ${'甲'.repeat(600_000)}`,
      '    </details>',
      '',
      '正文 $y$ 结束',
    ].join('\n');
    const result = inspectDocumentComplexity(mixed);
    expect(result.mathCount).toBe(1);
    expect(result.detailsChars).toBe(0);
    expect(result.tableCells).toBe(0);

    // 引用块内剥离前缀后仍是 4 空格缩进代码
    const quoted = Array.from({ length: 1_001 }, () => '>     let s = "$x$";').join('\n');
    expect(inspectDocumentComplexity(quoted).mathCount).toBe(0);

    // 列表项之后的 4 空格缩进是列表续行正文，不是缩进代码块
    const list = ['- 列表项', '', '    $x$ 仍属列表项正文'].join('\n');
    expect(inspectDocumentComplexity(list).mathCount).toBe(1);
  });

  it('行内代码与转义中的 <details> 不触发折叠字符累计', () => {
    const inline = ['行内代码 `<details>` 与 ``<details>`` 以及 `</details>`', '', '甲'.repeat(500_010)].join('\n');
    const result = inspectDocumentComplexity(inline);
    expect(result.detailsChars).toBe(0);
    expect(result.isComplex).toBe(false);

    const escaped = ['\\<details>', '', '乙'.repeat(500_010)].join('\n');
    const escapedResult = inspectDocumentComplexity(escaped);
    expect(escapedResult.detailsChars).toBe(0);
    expect(escapedResult.isComplex).toBe(false);

    // 真正的折叠块里出现行内代码假标签时，内容照常计数且嵌套深度不被破坏
    const real = ['<details>', '`<details>` 与 `</details>`', '内容内容', '</details>'].join('\n');
    const realResult = inspectDocumentComplexity(real);
    expect(realResult.detailsChars).toBeGreaterThan(0);
    expect(realResult.isComplex).toBe(false);
  });

  it('引用块内的 Markdown 表格正确计入单元格并判定复杂', () => {
    const lines = [
      '> | 列一 | 列二 |',
      '> | --- | --- |',
      ...Array.from({ length: 10_000 }, (_, i) => `> | ${i} | 值${i} |`),
    ];
    const result = inspectDocumentComplexity(lines.join('\n'));
    expect(result.tableCells).toBe(20_002);
    expect(result.isComplex).toBe(true);
    expect(result.reasons).toContain('表格约 20,002 个单元格');

    // 多层引用与省略外侧竖线的 GFM 表格同样生效
    const nested = ['> > a | b', '> > --- | ---', ...Array.from({ length: 5 }, () => '> > 1 | 2')];
    expect(inspectDocumentComplexity(nested.join('\n')).tableCells).toBe(12);

    // 引用表格内的公式仍按普通正文统计
    const withMath = [
      '> | a | b |',
      '> | --- | --- |',
      ...Array.from({ length: 3 }, () => '> | $x$ | $y$ |'),
    ];
    const math = inspectDocumentComplexity(withMath.join('\n'));
    expect(math.tableCells).toBe(8);
    expect(math.mathCount).toBe(6);
  });

  it('货币金额、转义美元与四反引号包裹都不误判为公式', () => {
    expect(inspectDocumentComplexity('$100').mathCount).toBe(0);
    expect(inspectDocumentComplexity('价格 $100，原价 $200').mathCount).toBe(0);
    expect(inspectDocumentComplexity('￥100 与 $100，原价 $200 以及 $300').mathCount).toBe(0);
    expect(inspectDocumentComplexity('转义美元 \\$100 与 \\$200 结束').mathCount).toBe(0);
    expect(inspectDocumentComplexity('\\$x\\$ 也不是公式').mathCount).toBe(0);

    const fenced = ['````', '```', '$x$', '```', '````'].join('\n');
    expect(inspectDocumentComplexity(fenced).mathCount).toBe(0);
    const inline = '```` ``` $x$ ``` ````';
    expect(inspectDocumentComplexity(inline).mathCount).toBe(0);

    expect(inspectDocumentComplexity('真实 $x + y$ 公式').mathCount).toBe(1);
    expect(inspectDocumentComplexity('行内 \\(a+b\\) 与 $c$').mathCount).toBe(2);
  });

  it('未闭合公式和折叠标签按输入长度线性扫描且不误报', () => {
    const unclosedDollar = Array.from({ length: 12_000 }, (_, i) => `$$ 未闭合公式 ${i} 没有结尾`).join('\n');
    const dollar = scanLinear(unclosedDollar);
    expect(dollar.mathCount).toBe(0);
    expect(dollar.isComplex).toBe(false);

    const unclosedBracket = Array.from({ length: 20_000 }, () => '\\[').join('\n');
    const bracket = scanLinear(unclosedBracket);
    expect(bracket.mathCount).toBe(0);
    expect(bracket.isComplex).toBe(false);

    const fakeDetails = `${'<details '.repeat(50_000)}\n${'甲'.repeat(500_010)}`;
    const details = scanLinear(fakeDetails);
    expect(details.detailsChars).toBe(0);
    expect(details.isComplex).toBe(false);

    const codeDetails = `行内 \`${'<details>'.repeat(20_000)}\` 后文\n${'乙'.repeat(500_010)}`;
    const codeResult = scanLinear(codeDetails);
    expect(codeResult.detailsChars).toBe(0);
    expect(codeResult.isComplex).toBe(false);
  });

  it('常规文档、围栏代码、折叠块与空文档保持原有统计语义', () => {
    const plain = '# 标题\n\n普通段落，含 $x$ 一个公式。\n\n| A | B |\n| --- | --- |\n| 1 | 2 |\n';
    expect(inspectDocumentComplexity(plain)).toEqual({
      isComplex: false, reasons: [], mathCount: 1, tableCells: 4, detailsChars: 0,
    });
    expect(inspectDocumentComplexity('').isComplex).toBe(false);

    const fences = ['```md', '$a$', '```', '~~~', '$d$', '~~~', '行内 `$fake$` 与真 $real$'].join('\n');
    expect(inspectDocumentComplexity(fences).mathCount).toBe(1);

    const details = `<details>\n<summary>标题</summary>\n${'甲'.repeat(600_000)}\n</details>`;
    const result = inspectDocumentComplexity(details);
    expect(result.isComplex).toBe(true);
    expect(result.reasons[0]).toBe('折叠内容约 60 万字');
  });
});
