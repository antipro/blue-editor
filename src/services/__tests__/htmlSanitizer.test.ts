import { describe, expect, it, vi } from 'vitest';
import {
  hasActiveImageValidationScope,
  isAllowedImage,
  isValidBase64ImageDataUrl,
  sanitizeSafeHtml,
  withImageValidationScope,
} from '../htmlSanitizer';

/** 改造前的原始实现，仅作为 100% 等价性的对照基准。 */
function legacyIsAllowedImage(src: string): boolean {
  if (!src || src.trim() !== src || /[\x00-\x1f\x7f-\x9f]/.test(src)) return false;
  if (/^data:/i.test(src)) {
    const data = /^data:image\/(?:png|jpeg|gif|webp);base64,([a-z0-9+/]+={0,2})$/i.exec(src)?.[1];
    return !!data && (data.endsWith('=') ? data.length % 4 === 0 : data.length % 4 !== 1);
  }
  if (/^(?:https?|asset):\/\//i.test(src)) {
    try {
      const url = new URL(src);
      return !!url.hostname || (url.protocol === 'asset:' && url.pathname.length > 1);
    } catch { return false; }
  }
  if (/^[a-z]:[\\/]/i.test(src)) return !src.slice(2).includes(':');
  return !/^[\\/]{2}|^[?#]|:/.test(src);
}

describe('sanitizeSafeHtml', () => {
  it('移除脚本、iframe 等危险子树及其内容', () => {
    const html = sanitizeSafeHtml(
      '<p>保留</p><script>alert(1)</script><iframe src="https://example.com"></iframe>' +
        '<object data="x"></object><svg onload="alert(2)"></svg><style>p{color:red}</style>'
    );
    expect(html).toContain('<p>保留</p>');
    expect(html).not.toMatch(/<script|<iframe|<object|<svg|<style/i);
    expect(html).not.toContain('alert(');
  });

  it('移除事件属性、style 与其他非白名单属性', () => {
    const html = sanitizeSafeHtml(
      '<div class="x" data-secret="1" style="color:red"><img src="a.png" onerror="alert(1)" onclick="alert(2)"></div>'
    );
    expect(html).not.toContain('class=');
    expect(html).not.toContain('data-secret');
    expect(html).not.toContain('style=');
    expect(html).not.toContain('onerror');
    expect(html).not.toContain('onclick');
    expect(html).toContain('src="a.png"');
  });

  it('拦截危险链接协议与混淆写法', () => {
    const html = sanitizeSafeHtml(
      '<a href="javascript:alert(1)">js</a>' +
        '<a href="java\nscript:alert(2)">混淆</a>' +
        '<a href="vbscript:msgbox(1)">vbs</a>' +
        '<a href="data:text/html;base64,xxx">data</a>' +
        '<a href="https://example.com">安全</a>' +
        '<a href="#section">锚点</a>' +
        '<a href="/docs/guide">相对路径</a>'
    );
    expect(html).toContain('href="https://example.com"');
    expect(html).toContain('href="#section"');
    expect(html).toContain('href="/docs/guide"');
    expect(html).not.toMatch(/javascript|vbscript|data:text/i);
  });

  it('图片仅放行安全来源，并支持自定义地址解析', () => {
    const html = sanitizeSafeHtml(
      '<img src="javascript:alert(1)">' +
        '<img src="vbscript:msgbox(1)">' +
        '<img src="data:image/svg+xml;base64,xxx">' +
        '<img src="data:text/html;base64,xxx">' +
        '<img src="data:image/png;base64,AAAA" alt="图">' +
        '<img src="images/a.png">',
      { resolveImgSrc: (src) => (src.startsWith('images/') ? `asset:///docs/${src}` : src) }
    );
    expect(html).not.toMatch(/src="(javascript|vbscript|data:image\/svg|data:text\/html)/i);
    expect(html).toContain('src="data:image/png;base64,AAAA"');
    expect(html).toContain('src="asset:///docs/images/a.png"');
    expect(html).toContain('alt="图"');
  });

  it('合理控制及时调整 target 和 rel，未知安全标签解包保留文字', () => {
    const html = sanitizeSafeHtml(
      '<h2 style="color:red">小标题</h2>' +
        '<ul><li>列表</li></ul>' +
        '<table border="1"><tbody><tr><td colspan="2">单元格</td></tr></tbody></table>' +
        '<details open><summary>摘要</summary>正文</details>' +
        '<a href="https://example.com" target="_blank">外链</a>' +
        '<a href="https://example.com" target="frame">非法目标</a>' +
        '<custom-widget>保留文字</custom-widget>'
    );
    expect(html).toContain('<h2>小标题</h2>');
    expect(html).toContain('<li>列表</li>');
    expect(html).toContain('colspan="2"');
    expect(html).toContain('open=""');
    expect(html).toContain('rel="noopener noreferrer"');
    expect(html).not.toContain('target="frame"');
    expect(html).toContain('保留文字');
    expect(html).not.toContain('custom-widget');
  });

  it('空串保持为空，注释节点被移除', () => {
    expect(sanitizeSafeHtml('')).toBe('');
    expect(sanitizeSafeHtml('<p>保留</p><!-- 注释 -->')).not.toContain('注释');
  });
});

describe('isAllowedImage base64 线性校验', () => {
  it('合法与非法 base64 全部用例与旧实现 100% 等价', () => {
    const headers = [
      'data:image/png;base64,',
      'data:image/jpeg;base64,',
      'data:image/gif;base64,',
      'data:image/webp;base64,',
      'DATA:IMAGE/PNG;BASE64,',
      'Data:Image/Jpeg;Base64,',
      'data:image/svg+xml;base64,',
      'data:image/bmp;base64,',
      'data:image/jpg;base64,',
      'data:text/html;base64,',
      'data:image/png,',
      'data:image/png;base64',
      'data:image/png;base64;charset=utf-8,',
      'data:',
      'data:image/png;base64, ',
      ' data:image/png;base64,AAAA',
      'data:image/png;base64,AAAA ',
      'data:image/png;base64,AA\nAA',
      'data:image/png;base64,AA\tAA',
      'data:image/png;base64,\u0000AAAA',
    ];
    const payloads = [
      '', 'A', 'AB', 'ABC', 'ABCD', 'ABCDA', 'ABCDAB', 'ABCDABC',
      'AA==', 'AAA=', 'AAAA', 'AAAA=', 'AA=', 'AAAA==', 'AAAA===', '====', 'A===', 'AB=C', 'AB==C', 'AA==AA',
      'QUJD', 'QUJDRA==', 'QUJDRA', 'QUJDRA=', 'A+B/', 'A_B-', 'AA-A', 'AA A', 'AAAA=', 'AAAA====',
    ];
    for (const header of headers) {
      for (const payload of payloads) {
        const src = header + payload;
        expect(isAllowedImage(src), src).toBe(legacyIsAllowedImage(src));
        expect(isValidBase64ImageDataUrl(src), src).toBe(legacyIsAllowedImage(src));
      }
    }
    // 穷举短载荷（含填充与非法字符）确保模 4 与填充位置规则完全一致。
    const alphabet = ['A', 'z', '0', '+', '/', '=', '-', '_', ' '];
    const generate = (prefix: string, depth: number) => {
      for (const ch of alphabet) {
        const src = `data:image/png;base64,${prefix}${ch}`;
        expect(isAllowedImage(src), src).toBe(legacyIsAllowedImage(src));
        if (depth > 0) generate(`${prefix}${ch}`, depth - 1);
      }
    };
    generate('', 3);
  });

  it('明确拦截/放行代表性样本：非法字符、中间等号、3 个等号、非白名单 MIME、超长', () => {
    const allowed = [
      'data:image/png;base64,AAAA',
      'data:image/jpeg;base64,AA==',
      'data:image/gif;base64,QUJD',
      'data:image/webp;base64,QUJDRA==',
      'DATA:IMAGE/PNG;BASE64,AAAA',
    ];
    const blocked = [
      'data:image/png;base64,AA-A',
      'data:image/png;base64,AA_A',
      'data:image/png;base64,AA==AA',
      'data:image/png;base64,AA=A',
      'data:image/png;base64,AAA===',
      'data:image/png;base64,====',
      'data:image/png;base64,',
      'data:image/png;base64,A',
      'data:image/png;base64,AA=',
      'data:image/svg+xml;base64,AAAA',
      'data:image/bmp;base64,AAAA',
      'data:image/jpg;base64,AAAA',
      'data:text/html;base64,AAAA',
      'data:image/png,AAAA',
      'data:image/png;base64,AA AA',
    ];
    for (const src of allowed) expect(isAllowedImage(src), src).toBe(true);
    for (const src of blocked) expect(isAllowedImage(src), src).toBe(false);

    const hugeValid = `data:image/png;base64,${'A'.repeat(120_000)}`;
    expect(isAllowedImage(hugeValid)).toBe(true);
    expect(legacyIsAllowedImage(hugeValid)).toBe(true);
    const hugePadded = `data:image/webp;base64,${'QUJD'.repeat(29_999)}QU==`;
    expect(isAllowedImage(hugePadded)).toBe(legacyIsAllowedImage(hugePadded));
    expect(isAllowedImage(hugePadded)).toBe(true);
    const hugeBadChar = `data:image/png;base64,${'A'.repeat(60_000)}-${'A'.repeat(59_999)}`;
    expect(isAllowedImage(hugeBadChar)).toBe(false);
    expect(legacyIsAllowedImage(hugeBadChar)).toBe(false);
    const hugeBadLength = `data:image/png;base64,${'A'.repeat(120_001)}`;
    expect(isAllowedImage(hugeBadLength)).toBe(false);
    expect(legacyIsAllowedImage(hugeBadLength)).toBe(false);
    const hugeSvg = `data:image/svg+xml;base64,${'A'.repeat(120_000)}`;
    expect(isAllowedImage(hugeSvg)).toBe(false);
    expect(legacyIsAllowedImage(hugeSvg)).toBe(false);
  });

  it('单次加载作用域内复用同一 src 结果，结束后（含异常/嵌套）立即释放', () => {
    expect(hasActiveImageValidationScope()).toBe(false);
    const big = `data:image/png;base64,${'A'.repeat(20_000)}`;
    const result = withImageValidationScope(() => {
      expect(hasActiveImageValidationScope()).toBe(true);
      expect(isAllowedImage(big)).toBe(true);
      // 作用域内同一 src 第二次直接命中缓存，不再逐字符扫描。
      const scan = vi.spyOn(String.prototype, 'charCodeAt');
      expect(isAllowedImage(big)).toBe(true);
      const scanned = scan.mock.calls.length;
      scan.mockRestore();
      expect(scanned).toBe(0);
      expect(isAllowedImage('data:image/svg+xml;base64,AAAA')).toBe(false);
      expect(isAllowedImage('https://example.org/a.png')).toBe(true);
      withImageValidationScope(() => {
        expect(hasActiveImageValidationScope()).toBe(true);
        expect(isAllowedImage(big)).toBe(true);
      });
      expect(hasActiveImageValidationScope()).toBe(true);
      return 'done';
    });
    expect(result).toBe('done');
    expect(hasActiveImageValidationScope()).toBe(false);
    // 退出作用域后不保留缓存，同样的地址重新完整校验。
    const scanAfter = vi.spyOn(String.prototype, 'charCodeAt');
    expect(isAllowedImage(big)).toBe(true);
    expect(scanAfter.mock.calls.length).toBeGreaterThan(0);
    scanAfter.mockRestore();

    expect(() => withImageValidationScope(() => {
      expect(hasActiveImageValidationScope()).toBe(true);
      throw new Error('解析失败');
    })).toThrow('解析失败');
    expect(hasActiveImageValidationScope()).toBe(false);
  });
});
