# 体检固定文档

极轻、极快、完全本地的中文写作台。

普通段落：这一段用来确认正文排版、行距与纸页宽度保持稳定。行内公式 $E = mc^2$ 正常显示。

## 超宽表格

| Header01Column | Header02Column | Header03Column | Header04Column | Header05Column | Header06Column | Header07Column | Header08Column | Header09Column | Header10Column | Header11Column | Header12Column | Header13Column | Header14Column | Header15Column | Header16Column |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Cell01SampleValue | Cell02SampleValue | Cell03SampleValue | Cell04SampleValue | Cell05SampleValue | Cell06SampleValue | Cell07SampleValue | Cell08SampleValue | Cell09SampleValue | Cell10SampleValue | Cell11SampleValue | Cell12SampleValue | Cell13SampleValue | Cell14SampleValue | Cell15SampleValue | Cell16SampleValue |
| Data01SampleValue | Data02SampleValue | Data03SampleValue | Data04SampleValue | Data05SampleValue | Data06SampleValue | Data07SampleValue | Data08SampleValue | Data09SampleValue | Data10SampleValue | Data11SampleValue | Data12SampleValue | Data13SampleValue | Data14SampleValue | Data15SampleValue | Data16SampleValue |

## 超长代码行

```ts
const longLine = "0123456789abcdefghij0123456789abcdefghij0123456789abcdefghij0123456789abcdefghij0123456789abcdefghij0123456789abcdefghij0123456789abcdefghij0123456789abcdefghij0123456789abcdefghij0123456789abcdefghij0123456789abcdefghij0123456789abcdefghij0123456789abcdefghij0123456789abcdefghij0123456789abcdefghij0123456789abcdefghij0123456789abcdefghij0123456789abcdefghij0123456789abcdefghij0123456789abcdefghij0123456789abcdefghij0123456789abcdefghij0123456789abcdefghij0123456789abcdefghij0123456789";
```

## 普通表格换行

| 项目 | 说明 | 参考链接 |
| --- | --- | --- |
| 排版 | 这一段较长的中文说明用来确认表格里的正文抵达列边界时能够自然换行，即使同一行还有很长的英文链接，整张表也应该留在正文区域之内，读者无需左右拖动滚动条就能看完所有内容。 | <https://example.org/ThisIsASingleLongEnglishPathWithoutSpacesOrHyphensThatMustWrapInsideTheTableCellWithoutExpandingThePage> |

| 名称 | 年份 | 月份 | 数量 | 单位 | 备注 |
| --- | --- | --- | --- | --- | --- |
| 样书 | 2026 | 12 | 120 | 册 | LongUnbrokenEnglishTextThatMustWrapEvenWhenSixColumnsShareANarrowPage |

## 块级公式

$$
\int_{-\infty}^{+\infty} e^{-x^2} dx = \sqrt{\pi}
$$

## 原生 HTML 表格

<details open><summary>10 列原生 HTML 表格</summary><table><tr><th>A</th><th>B</th><th>C</th><th>D</th><th>E</th><th>F</th><th>G</th><th>H</th><th>I</th><th>J</th></tr><tr><td>1</td><td>2</td><td>3</td><td>4</td><td>5</td><td>6</td><td>7</td><td>8</td><td>9</td><td>0</td></tr></table></details>

## 结尾段落

最后一段正文，用来确认整篇文档滚动顺畅。
