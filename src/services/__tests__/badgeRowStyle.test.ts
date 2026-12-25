import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const appCss = readFileSync('src/styles/app.css', 'utf8');
const articleImageCss = readFileSync('src/services/articleImage.css', 'utf8');

function rule(css: string, selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = css.match(new RegExp(`(?:^|\\n)\\s*${escaped}\\s*\\{([^}]*)\\}`));
  expect(match, selector).not.toBeNull();
  return match![0];
}

describe('徽章横排行（.blue-img-row）样式规范', () => {
  it('编辑区徽章限高 28px 且保持比例，左右留出间距', () => {
    const wrap = rule(appCss, '.ProseMirror p.blue-img-row .resizable-img-wrap');
    expect(wrap).toMatch(/margin:\s*0 4px/);
    expect(wrap).toMatch(/vertical-align:\s*middle/);
    const img = rule(appCss, '.ProseMirror p.blue-img-row .resizable-img-wrap img');
    expect(img).toMatch(/max-height:\s*28px/);
    expect(img).toMatch(/width:\s*auto/);
    expect(img).toMatch(/height:\s*auto/);
    // 只缩不放：用 max-height 而不是写死 height，标准 20px 小徽章保持原尺寸不被拉伸模糊
    expect(img).not.toMatch(/(?<!max-)height:\s*28px/);
    expect(img).not.toMatch(/object-fit:\s*fill/);
  });

  it('分屏预览徽章同样限高与留间距', () => {
    const img = rule(appCss, '.split-preview p.blue-img-row img');
    expect(img).toMatch(/max-height:\s*28px/);
    expect(img).toMatch(/width:\s*auto/);
    expect(img).toMatch(/height:\s*auto/);
    expect(img).toMatch(/margin:\s*0 4px 4px 0/);
  });

  it('正文独立大图不受限高影响（限高只在徽章行作用域内生效）', () => {
    const big = rule(appCss, '.resizable-img-wrap img');
    expect(big).not.toMatch(/max-height/);
    expect(big).toMatch(/height:\s*auto/);
    const splitBase = rule(appCss, '.split-preview img');
    expect(splitBase).not.toMatch(/max-height/);
    // 不存在无作用域的 p img 限高规则，普通段落图片不会被波及
    expect(appCss).not.toMatch(/(?:^|[,\s])p img\s*\{[^}]*max-height/m);
  });

  it('长图导出样式为徽章行限高 28px，普通图片规则不变', () => {
    const img = rule(articleImageCss, '.blue-article-root p.blue-img-row img');
    expect(img).toMatch(/max-height:\s*28px/);
    expect(img).toMatch(/width:\s*auto/);
    expect(img).toMatch(/height:\s*auto/);
    const base = rule(articleImageCss, '.blue-article-root img');
    expect(base).not.toMatch(/max-height/);
  });
});
