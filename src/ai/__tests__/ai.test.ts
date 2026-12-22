// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import { Editor } from '@tiptap/core';
import StarterKit from '@tiptap/starter-kit';
import {
  buildTextOffsetMap,
  extractGhostContext,
  extractHeadingPath,
  extractOutlineAndSection,
  extractSourceOutlineAndSection,
  isAtCompletionPoint,
  stripOuterCodeFence,
  stripThinkTags,
} from '../context';
import * as aiClient from '../client';
import { acceptGhostTextUndoable, applyMarkdownRangeUndoable } from '../applyEdit';
import { attachGhostTextPlugin, ghostTextKey } from '../ghostText';
import { mountAiSettingsTab } from '../settingsTab';

function makeEditor(html: string) {
  const el = document.createElement('div');
  document.body.appendChild(el);
  const editor = new Editor({
    element: el,
    extensions: [StarterKit],
    content: html,
  });
  return {
    editor,
    cleanup: () => {
      editor.destroy();
      el.remove();
    },
  };
}

describe('AI context helpers & cleaners', () => {
  it('strips accidental outer markdown fences while preserving inner code blocks', () => {
    expect(stripOuterCodeFence('```markdown\n你好世界\n```')).toBe('你好世界');
    expect(stripOuterCodeFence('```md\n一段内容\n\n```js\nconsole.log(1)\n```\n```')).toBe(
      '一段内容\n\n```js\nconsole.log(1)\n```'
    );
    expect(stripOuterCodeFence('```ma', true)).toBe('');
    expect(stripOuterCodeFence('正常文本')).toBe('正常文本');
    expect(stripThinkTags('<think>推理</think>\n正文')).toBe('正文');
  });

  it('extracts heading path, completion point and ghost context', () => {
    const { editor, cleanup } = makeEditor(
      '<h1>第一章</h1><h2>背景</h2><p>这是已经写好的前文内容。</p><h3>子标题</h3><p>后文</p>'
    );
    try {
      let targetPos = 0;
      editor.state.doc.descendants((node, pos) => {
        if (node.isText && node.text?.includes('已经写好')) {
          targetPos = pos + node.text.length;
        }
      });
      expect(extractHeadingPath(editor.state.doc, targetPos)).toBe('# 第一章 > ## 背景');
      expect(isAtCompletionPoint(editor.state.doc, targetPos, targetPos)).toBe(true);
      expect(isAtCompletionPoint(editor.state.doc, targetPos - 2, targetPos - 2)).toBe(false);

      const ctx = extractGhostContext(editor.state.doc, targetPos, 20, 10);
      expect(ctx.headingPath).toBe('# 第一章 > ## 背景');
      expect(ctx.prefix).toContain('已经写好的前文内容。');
      expect(ctx.suffix.length).toBeLessThanOrEqual(10);

      const outline = extractOutlineAndSection(editor.state.doc, targetPos);
      expect(outline.headingCount).toBe(3);
      expect(outline.outline).toContain('# 第一章');
      expect(outline.outline).toContain('## 背景');
      expect(outline.sectionTitle).toBe('## 背景');
      expect(outline.sectionBody).toContain('已经写好的前文内容');
    } finally {
      cleanup();
    }
  });

  it('extracts source outline skipping headings inside fenced code blocks', () => {
    const md = '# 标题一\n\n```md\n# 假标题\n```\n\n## 小节\n正文内容\n\n# 标题二\n尾巴';
    const cursor = md.indexOf('正文内容');
    const info = extractSourceOutlineAndSection(md, cursor);
    expect(info.headingCount).toBe(3);
    expect(info.outline).not.toContain('假标题');
    expect(info.sectionTitle).toBe('## 小节');
    expect(info.sectionBody).toContain('正文内容');
    expect(info.sectionBody).not.toContain('尾巴');
  });

  it('maps formatted and multi-paragraph text offsets accurately for inline diff', () => {
    const { editor, cleanup } = makeEditor('<p>你好<strong>世界</strong></p><p>第二段</p>');
    try {
      const from = 1;
      const to = editor.state.doc.content.size - 1;
      const map = buildTextOffsetMap(editor.state.doc, from, to);
      expect(map.text).toBe('你好世界\n第二段');
      const spans = map.rangeToPmSpans(1, 3);
      expect(spans.length).toBe(1);
      expect(editor.state.doc.textBetween(spans[0].from, spans[0].to)).toBe('好世');
      const cross = map.rangeToPmSpans(3, 6);
      expect(cross.length).toBe(2);
      expect(editor.state.doc.textBetween(cross[0].from, cross[0].to)).toBe('界');
      expect(editor.state.doc.textBetween(cross[1].from, cross[1].to)).toBe('第');
    } finally {
      cleanup();
    }
  });
});

describe('AI atomic undoable edits', () => {
  it('replaces inline phrase without splitting paragraph and undoes in one step', () => {
    const { editor, cleanup } = makeEditor('<p>今天天气很好，适合出门。</p>');
    try {
      const originalText = editor.getText();
      const start = 1 + '今天天气'.length;
      const end = start + '很好'.length;
      expect(applyMarkdownRangeUndoable(editor, '**非常舒适**', start, end, { focus: false })).toBe(true);
      expect(editor.state.doc.childCount).toBe(1);
      expect(editor.getHTML()).toContain('<strong>非常舒适</strong>');
      expect(editor.commands.undo()).toBe(true);
      expect(editor.getText()).toBe(originalText);
    } finally {
      cleanup();
    }
  });

  it('accepts ghost text as a single undo entry', () => {
    const origGetClientRects = Range.prototype.getClientRects;
    const origGetBoundingClientRect = Range.prototype.getBoundingClientRect;
    Range.prototype.getClientRects = () => ({ length: 0, item: () => null, [Symbol.iterator]: function* () {} } as DOMRectList);
    Range.prototype.getBoundingClientRect = () => new DOMRect(0, 0, 0, 0);
    const { editor, cleanup } = makeEditor('<p>开头</p>');
    try {
      const endPos = editor.state.doc.content.size - 1;
      expect(acceptGhostTextUndoable(editor, '继续补充一句话。', endPos)).toBe(true);
      expect(editor.getText()).toBe('开头继续补充一句话。');
      expect(editor.commands.undo()).toBe(true);
      expect(editor.getText()).toBe('开头');
    } finally {
      cleanup();
      Range.prototype.getClientRects = origGetClientRects;
      Range.prototype.getBoundingClientRect = origGetBoundingClientRect;
    }
  });

  it('requires Tab+ArrowRight to accept ghost text and ignores bare Tab', () => {
    const origGetClientRects = Range.prototype.getClientRects;
    const origGetBoundingClientRect = Range.prototype.getBoundingClientRect;
    Range.prototype.getClientRects = () => ({ length: 0, item: () => null, [Symbol.iterator]: function* () {} } as DOMRectList);
    Range.prototype.getBoundingClientRect = () => new DOMRect(0, 0, 0, 0);
    const { editor, cleanup } = makeEditor('<p>开头</p>');
    const ghost = attachGhostTextPlugin({ editor, isBlocked: () => false });
    try {
      const endPos = editor.state.doc.content.size - 1;
      editor.view.dispatch(
        editor.state.tr.setMeta(ghostTextKey, {
          requestId: 'g-1',
          pos: endPos,
          text: '补全内容',
          streaming: false,
        })
      );

      // 裸按 Tab 不应直接采纳幽灵文本（模拟 Windows WebView2 IME 残留 keyCode=229）
      const tabDown = new KeyboardEvent('keydown', { key: 'Tab', code: 'Tab', keyCode: 229, bubbles: true, cancelable: true });
      editor.view.dom.dispatchEvent(tabDown);
      expect(tabDown.defaultPrevented).toBe(true);
      expect(editor.getText()).toBe('开头');

      // 按住 Tab 再按右方向键才采纳
      const rightDown = new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true });
      editor.view.dom.dispatchEvent(rightDown);
      expect(rightDown.defaultPrevented).toBe(true);
      expect(editor.getText()).toBe('开头补全内容');

      // 单独按 Tab 释放不应出错
      editor.view.dom.dispatchEvent(new KeyboardEvent('keyup', { key: 'Tab', bubbles: true }));
      expect(editor.commands.undo()).toBe(true);
      expect(editor.getText()).toBe('开头');
    } finally {
      ghost.destroy();
      cleanup();
      Range.prototype.getClientRects = origGetClientRects;
      Range.prototype.getBoundingClientRect = origGetBoundingClientRect;
    }
  });

  it('triggers ghost text after Chinese IME compositionend', async () => {
    vi.useFakeTimers();
    const origGetClientRects = Range.prototype.getClientRects;
    const origGetBoundingClientRect = Range.prototype.getBoundingClientRect;
    Range.prototype.getClientRects = () => ({ length: 0, item: () => null, [Symbol.iterator]: function* () {} } as DOMRectList);
    Range.prototype.getBoundingClientRect = () => new DOMRect(0, 0, 0, 0);
    const readySpy = vi.spyOn(aiClient, 'isAiReady').mockReturnValue(true);
    const startSpy = vi.spyOn(aiClient, 'startAiStream').mockResolvedValue(undefined);
    const { editor, cleanup } = makeEditor('<p>修改前</p>');
    Object.defineProperty(editor.view, 'hasFocus', { value: () => true });
    const ghost = attachGhostTextPlugin({ editor, isBlocked: () => false });
    try {
      const endPos = editor.state.doc.content.size - 1;
      editor.commands.setTextSelection(endPos);
      editor.view.dom.dispatchEvent(new Event('compositionstart', { bubbles: true }));
      editor.view.dom.dispatchEvent(new Event('compositionend', { bubbles: true }));
      // 等待 IME 收尾(10ms) + 默认防抖(250ms)
      await vi.advanceTimersByTimeAsync(400);
      expect(startSpy).toHaveBeenCalledTimes(1);
      expect(startSpy.mock.calls[0][0].taskKind).toBe('ghost_complete');
    } finally {
      ghost.destroy();
      cleanup();
      readySpy.mockRestore();
      startSpy.mockRestore();
      vi.useRealTimers();
      Range.prototype.getClientRects = origGetClientRects;
      Range.prototype.getBoundingClientRect = origGetBoundingClientRect;
    }
  });
});

describe('AI settings tab injection', () => {
  it('injects AI tab before about tab and fills provider presets cleanly', () => {
    document.body.innerHTML = `
      <dialog id="settings-dialog">
        <div class="settings-tabs">
          <button class="settab" data-set="appearance"></button>
          <button class="settab" data-set="about"></button>
        </div>
        <div class="settings-body">
          <section id="set-pane-appearance"></section>
          <section id="set-pane-writing"></section>
          <section id="set-pane-about"></section>
        </div>
      </dialog>
    `;
    const handle = mountAiSettingsTab({ showToast: () => {}, onSelectTab: () => {} });
    try {
      const tabs = [...document.querySelectorAll('.settab')].map((el) => el.getAttribute('data-set'));
      expect(tabs).toEqual(['appearance', 'ai', 'about']);

      const ollamaBtn = document.querySelector<HTMLButtonElement>('[data-ai-preset="ollama"]')!;
      ollamaBtn.click();
      expect(document.querySelector<HTMLInputElement>('#ai-set-base-url')!.value).toBe('http://127.0.0.1:11434/v1');
      expect(document.querySelector<HTMLInputElement>('#ai-set-chat-model')!.value).toBe('qwen2.5:7b');
    } finally {
      handle.destroy();
    }
  });
});
