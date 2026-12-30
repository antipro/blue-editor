import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const themesCss = readFileSync('src/styles/themes.css', 'utf8');
const websiteThemesCss = readFileSync('website/themes.css', 'utf8');
const appCss = readFileSync('src/styles/app.css', 'utf8');
const articleImageCss = readFileSync('src/services/articleImage.css', 'utf8');

describe('第 5 种提示框警示样式', () => {
  it('六套皮肤都定义了 --callout-caution，默认皮肤直接复用 --ui-danger', () => {
    expect(themesCss).toContain('--callout-caution: var(--ui-danger);');
    expect(themesCss.match(/--callout-caution\s*:/g) ?? []).toHaveLength(6);
    // 每套皮肤分组里都要有 --ui-danger 兜底
    for (const skin of ['porcelain', 'paper', 'editorial', 'midnight', 'obsidian', 'dusk']) {
      const block = themesCss.slice(themesCss.indexOf(`html[data-skin="${skin}"]`));
      const end = block.indexOf('\n}');
      expect(block.slice(0, end), skin).toMatch(/--ui-danger\s*:/);
      expect(block.slice(0, end), skin).toMatch(/--callout-caution\s*:/);
    }
    expect(websiteThemesCss).toBe(themesCss);
  });

  it('编辑区、长图导出都有 caution 类型样式，发布导出由真实输出覆盖', () => {
    expect(appCss).toMatch(/\.callout-box\[data-kind="caution"\]\s*\{[^}]*--callout-tone:\s*var\(--callout-caution\)/);
    expect(articleImageCss).toMatch(/\.blue-article-root \.callout-box\[data-kind="caution"\]\s*\{[^}]*--callout-tone:\s*var\(--ai-callout-caution\)/);
  });
});
