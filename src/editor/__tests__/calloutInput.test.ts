import { afterEach, describe, expect, it, vi } from 'vitest';
import { createBlueEditor } from '../createEditor';
import { SlashMenuController } from '../slash';

const hosts: ReturnType<typeof createBlueEditor>[] = [];
afterEach(() => {
  hosts.splice(0).forEach(host => host.destroy());
  vi.restoreAllMocks();
});

function setup(markdown = '') {
  const div = () => document.createElement('div');
  const slashMenuEl = div();
  const host = createBlueEditor({
    element: div(), scrollContainer: div(), slashMenuEl, tableBarEl: div(), bubbleBarEl: div(),
    getDocPath: () => '/docs/a.md', isTypewriter: () => false, isFocusMode: () => false,
    onChange: vi.fn(), onSelectionChange: vi.fn(), onOpenCard: vi.fn(), onOpenLink: vi.fn(), onToast: vi.fn(),
  });
  hosts.push(host);
  const { editor } = host;
  const view = editor.view;
  vi.spyOn(view, 'coordsAtPos').mockReturnValue({ left: 0, right: 1, top: 0, bottom: 20 });
  host.setMarkdown(markdown);
  const press = (key: string, options: KeyboardEventInit = {}) => {
    const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...options });
    view.dom.dispatchEvent(event);
    return event;
  };
  const inputChar = (ch: string) => {
    const { from, to } = view.state.selection;
    const deflt = () => view.state.tr.insertText(ch, from, to).scrollIntoView();
    const handled = view.someProp('handleTextInput', fn => fn(view, from, to, ch, deflt));
    if (!handled) view.dispatch(deflt());
    return handled;
  };
  const type = (text: string) => {
    for (const ch of text) inputChar(ch);
  };
  return { host, editor, view, slashMenuEl, press, inputChar, type };
}

function docWith(content: unknown[]) {
  return { type: 'doc', content };
}

describe('富文本手打 [!KIND] 触发提示框', () => {
  it.each(['NOTE', 'TIP', 'IMPORTANT', 'WARNING', 'CAUTION'])('引用块第一段输入 [!%s] 加空格升级为对应提示框', (kind) => {
    const { editor, host, type } = setup('> 原句');
    editor.commands.setTextSelection(2);
    type(`[!${kind}] `);
    const node = editor.state.doc.firstChild;
    expect(node.type.name).toBe('callout');
    expect(node.attrs.kind).toBe(kind.toLowerCase());
    expect(node.textContent).toBe('原句');
    expect(editor.state.selection.$from.parent.type.name).toBe('paragraph');
    expect(editor.state.selection.$from.parentOffset).toBe(0);
    expect(host.getMarkdown()).toBe(`> [!${kind}]\n> 原句\n`);
  });

  it('小写 [!important] 加空格同样触发，空引用块升级后保留空段落', () => {
    const { editor, type } = setup('');
    editor.commands.setContent(docWith([{ type: 'blockquote', content: [{ type: 'paragraph' }] }]));
    editor.commands.setTextSelection(2);
    type('[!important] ');
    const node = editor.state.doc.firstChild;
    expect(node.type.name).toBe('callout');
    expect(node.attrs.kind).toBe('important');
    expect(node.childCount).toBe(1);
    expect(node.firstChild.type.name).toBe('paragraph');
    expect(node.textContent).toBe('');
    expect(editor.state.selection.$from.parent.type.name).toBe('paragraph');
    expect(editor.state.selection.$from.parentOffset).toBe(0);
  });

  it.each([['CAUTION', '警示'], ['NOTE', '说明'], ['TIP', '提示'], ['IMPORTANT', '重点'], ['WARNING', '注意']])(
    '引用块第一段输入 [!%s] 后按回车升级为提示框，单步可撤销',
    (kind, label) => {
      const { editor, view, press, type } = setup('');
      editor.commands.setContent(docWith([{ type: 'blockquote', content: [{ type: 'paragraph' }] }]));
      editor.commands.setTextSelection(2);
      type(`[!${kind}]`);
      expect(editor.state.doc.firstChild.type.name).toBe('blockquote');
      press('Enter');
      const node = editor.state.doc.firstChild;
      expect(node.type.name).toBe('callout');
      expect(node.attrs.kind).toBe(kind.toLowerCase());
      expect(node.childCount).toBe(1);
      expect(node.firstChild.type.name).toBe('paragraph');
      expect(node.textContent).toBe('');
      expect(editor.state.selection.$from.parent.type.name).toBe('paragraph');
      expect(editor.state.selection.$from.parentOffset).toBe(0);
      expect(view.dom.querySelector('.callout-head')?.textContent).toBe(label);
      editor.commands.undo();
      const restored = editor.state.doc.firstChild;
      expect(restored.type.name).toBe('blockquote');
      expect(restored.textContent).toBe(`[!${kind}]`);
    },
  );

  it('引用块有多段时回车移除标记段，光标落到后续第一段开头，单步撤销恢复', () => {
    const { editor, press } = setup('');
    editor.commands.setContent(docWith([{
      type: 'blockquote',
      content: [
        { type: 'paragraph', content: [{ type: 'text', text: '[!CAUTION]' }] },
        { type: 'paragraph', content: [{ type: 'text', text: '后续段落' }] },
      ],
    }]));
    // 第一段文本起点 2，`[!CAUTION]` 共 10 个字符
    editor.commands.setTextSelection(12);
    press('Enter');
    const node = editor.state.doc.firstChild;
    expect(node.type.name).toBe('callout');
    expect(node.attrs.kind).toBe('caution');
    expect(node.childCount).toBe(1);
    expect(node.firstChild.type.name).toBe('paragraph');
    expect(node.firstChild.textContent).toBe('后续段落');
    expect(editor.state.selection.$from.parent.type.name).toBe('paragraph');
    expect(editor.state.selection.$from.parentOffset).toBe(0);
    expect(editor.state.selection.$from.parent.textContent).toBe('后续段落');
    editor.commands.undo();
    const restored = editor.state.doc.firstChild;
    expect(restored.type.name).toBe('blockquote');
    expect(restored.childCount).toBe(2);
    expect(restored.child(0).textContent).toBe('[!CAUTION]');
    expect(restored.child(1).textContent).toBe('后续段落');
  });

  it('普通段落一次性输入 > [!TIP] 加空格直接转为提示框', () => {
    const { editor, view, inputChar } = setup('');
    view.dispatch(editor.state.tr.insertText('> [!TIP]'));
    expect(inputChar(' ')).toBe(true);
    const node = editor.state.doc.firstChild;
    expect(node.type.name).toBe('callout');
    expect(node.attrs.kind).toBe('tip');
    expect(node.firstChild.type.name).toBe('paragraph');
    expect(node.textContent).toBe('');
    expect(editor.state.selection.$from.parent.type.name).toBe('paragraph');
    expect(editor.state.selection.$from.parentOffset).toBe(0);
  });

  it('普通空段落逐字输入 > [!CAUTION] 加空格最终得到警示提示框', () => {
    const { editor, type } = setup('');
    type('> [!CAUTION] ');
    const node = editor.state.doc.firstChild;
    expect(node.type.name).toBe('callout');
    expect(node.attrs.kind).toBe('caution');
    expect(node.textContent).toBe('');
  });

  it('提示框内嵌套的引用块升级时保留外层提示框结构', () => {
    const { editor, type } = setup('> [!NOTE]\n> > 内层');
    let innerPos = -1;
    editor.state.doc.descendants((node, pos) => {
      if (innerPos < 0 && node.isText && node.text === '内层') innerPos = pos;
    });
    expect(innerPos).toBeGreaterThan(0);
    editor.commands.setTextSelection(innerPos);
    type('[!TIP] ');
    const outer = editor.state.doc.firstChild;
    expect(outer.type.name).toBe('callout');
    expect(outer.attrs.kind).toBe('note');
    const inner = outer.firstChild;
    expect(inner.type.name).toBe('callout');
    expect(inner.attrs.kind).toBe('tip');
    expect(inner.textContent).toBe('内层');
  });
});

describe('手打触发的防误触保护', () => {
  it('引用块第二段输入 [!IMPORTANT] 加空格不触发', () => {
    const { editor, type } = setup('');
    editor.commands.setContent(docWith([{
      type: 'blockquote',
      content: [
        { type: 'paragraph', content: [{ type: 'text', text: '甲' }] },
        { type: 'paragraph' },
      ],
    }]));
    // 第一段“甲”节点大小 3，第二段文本起点为 5
    editor.commands.setTextSelection(5);
    type('[!IMPORTANT] ');
    expect(editor.state.doc.firstChild.type.name).toBe('blockquote');
    expect(editor.state.doc.firstChild.child(1).textContent).toBe('[!IMPORTANT] ');
    expect(editor.state.doc.firstChild.child(1).type.name).toBe('paragraph');
  });

  it('引用块第二段输入 [!CAUTION] 按回车不触发', () => {
    const { editor, press } = setup('');
    editor.commands.setContent(docWith([{
      type: 'blockquote',
      content: [
        { type: 'paragraph', content: [{ type: 'text', text: '甲' }] },
        { type: 'paragraph', content: [{ type: 'text', text: '[!CAUTION]' }] },
      ],
    }]));
    // 第二段文本起点 5，标记长 10，光标放到段尾
    editor.commands.setTextSelection(15);
    press('Enter');
    expect(editor.state.doc.firstChild.type.name).toBe('blockquote');
    let callouts = 0;
    editor.state.doc.descendants(node => { if (node.type.name === 'callout') callouts++; });
    expect(callouts).toBe(0);
  });

  it('引用块第一段标记后还有文字时按回车不触发', () => {
    const { editor, press } = setup('');
    editor.commands.setContent(docWith([{
      type: 'blockquote',
      content: [{ type: 'paragraph', content: [{ type: 'text', text: '[!CAUTION] 后面' }] }],
    }]));
    editor.commands.setTextSelection(15);
    press('Enter');
    expect(editor.state.doc.firstChild.type.name).toBe('blockquote');
    let callouts = 0;
    editor.state.doc.descendants(node => { if (node.type.name === 'callout') callouts++; });
    expect(callouts).toBe(0);
  });

  it('代码块内输入 [!IMPORTANT] 加空格不触发', () => {
    const { editor, type } = setup('');
    editor.commands.setContent(docWith([{ type: 'codeBlock' }]));
    editor.commands.setTextSelection(1);
    type('[!IMPORTANT] ');
    const node = editor.state.doc.firstChild;
    expect(node.type.name).toBe('codeBlock');
    expect(node.textContent).toBe('[!IMPORTANT] ');
  });

  it('行内代码内输入 [!IMPORTANT] 加空格不触发', () => {
    const { editor, inputChar } = setup('');
    editor.commands.setContent(docWith([{
      type: 'paragraph',
      content: [{ type: 'text', marks: [{ type: 'code' }], text: '[!IMPORTANT]' }],
    }]));
    editor.commands.setTextSelection(13);
    inputChar(' ');
    const node = editor.state.doc.firstChild;
    expect(node.type.name).toBe('paragraph');
    expect(node.textContent).toBe('[!IMPORTANT] ');
  });

  it('表格单元格内输入 [!IMPORTANT] 加空格或 > [!TIP] 加空格都不触发', () => {
    for (const source of ['[!IMPORTANT]', '> [!TIP]']) {
      const { editor, type } = setup('| 甲 |\n| --- |\n| 乙 |');
      let cellTextPos = -1;
      editor.state.doc.descendants((node, pos) => {
        if (cellTextPos < 0 && node.isText && node.text === '乙') cellTextPos = pos;
      });
      expect(cellTextPos).toBeGreaterThan(0);
      editor.commands.setTextSelection(cellTextPos);
      type(`${source} `);
      expect(editor.state.doc.firstChild.type.name).toBe('table');
      let callouts = 0;
      editor.state.doc.descendants(node => { if (node.type.name === 'callout') callouts++; });
      expect(callouts).toBe(0);
    }
  });

  it('输入法组词期间不触发加空格和回车转换', () => {
    const { editor, view, press, type } = setup('> 原句');
    editor.commands.setTextSelection(2);
    const composing = vi.spyOn(view, 'composing', 'get').mockReturnValue(true);
    type('[!IMPORTANT] ');
    expect(editor.state.doc.firstChild.type.name).toBe('blockquote');
    expect(editor.state.doc.firstChild.textContent).toBe('[!IMPORTANT] 原句');
    composing.mockRestore();

    editor.commands.setContent(docWith([{
      type: 'blockquote',
      content: [{ type: 'paragraph', content: [{ type: 'text', text: '[!CAUTION]' }] }],
    }]));
    editor.commands.setTextSelection(12);
    vi.spyOn(view, 'composing', 'get').mockReturnValue(true);
    press('Enter');
    expect(editor.state.doc.firstChild.type.name).toBe('blockquote');
    let callouts = 0;
    editor.state.doc.descendants(node => { if (node.type.name === 'callout') callouts++; });
    expect(callouts).toBe(0);
  });

  it('输入法按键事件 isComposing 期间按回车不触发', () => {
    const { editor, press } = setup('');
    editor.commands.setContent(docWith([{
      type: 'blockquote',
      content: [{ type: 'paragraph', content: [{ type: 'text', text: '[!CAUTION]' }] }],
    }]));
    editor.commands.setTextSelection(12);
    press('Enter', { isComposing: true });
    expect(editor.state.doc.firstChild.type.name).toBe('blockquote');
  });
});

describe('回车转换不误伤非文本节点与行内代码', () => {
  const nodeCases: Array<[string, unknown[], string]> = [
    ['图片', [{ type: 'image', attrs: { src: 'https://a.cn/x.png' } }, { type: 'text', text: '[!CAUTION]' }], 'image'],
    ['行内公式', [{ type: 'mathInline', attrs: { latex: 'x+1' } }, { type: 'text', text: '[!CAUTION]' }], 'mathInline'],
    ['硬换行', [{ type: 'hardBreak' }, { type: 'text', text: '[!CAUTION]' }], 'hardBreak'],
  ];
  for (const [label, content, nodeName] of nodeCases) {
    it(`引用首段含${label}时按回车不转换且保留原节点`, () => {
      const { editor, press } = setup('');
      editor.commands.setContent(docWith([{
        type: 'blockquote',
        content: [{ type: 'paragraph', content }],
      }]));
      let markerEnd = -1;
      editor.state.doc.descendants((node, pos) => {
        if (markerEnd < 0 && node.isText && node.text === '[!CAUTION]') markerEnd = pos + node.text.length;
      });
      editor.commands.setTextSelection(markerEnd);
      press('Enter');
      expect(editor.state.doc.firstChild?.type.name).toBe('blockquote');
      let callouts = 0;
      let nodes = 0;
      editor.state.doc.descendants(node => {
        if (node.type.name === 'callout') callouts++;
        if (node.type.name === nodeName) nodes++;
      });
      expect(callouts).toBe(0);
      expect(nodes).toBe(1);
    });
  }

  it('引用首段是行内代码标记时按回车不转换且保留代码文字', () => {
    const { editor, press } = setup('');
    editor.commands.setContent(docWith([{
      type: 'blockquote',
      content: [{ type: 'paragraph', content: [{ type: 'text', marks: [{ type: 'code' }], text: '[!CAUTION]' }] }],
    }]));
    editor.commands.setTextSelection(12);
    press('Enter');
    expect(editor.state.doc.firstChild?.type.name).toBe('blockquote');
    let callouts = 0;
    let codeText = '';
    editor.state.doc.descendants(node => {
      if (node.type.name === 'callout') callouts++;
      if (node.isText && node.marks.some(mark => mark.type.name === 'code')) codeText += node.text;
    });
    expect(callouts).toBe(0);
    expect(codeText).toBe('[!CAUTION]');
  });

  it('引用首段含图片时输入 [!TIP] 加空格也不转换且保留图片', () => {
    const { editor, type } = setup('');
    editor.commands.setContent(docWith([{
      type: 'blockquote',
      content: [{ type: 'paragraph', content: [{ type: 'image', attrs: { src: 'https://a.cn/x.png' } }] }],
    }]));
    // 段落内容从 2 开始，图片占 1 个位置，光标放到图片后的段尾
    editor.commands.setTextSelection(3);
    type('[!TIP] ');
    expect(editor.state.doc.firstChild?.type.name).toBe('blockquote');
    let callouts = 0;
    let images = 0;
    editor.state.doc.descendants(node => {
      if (node.type.name === 'callout') callouts++;
      if (node.type.name === 'image') images++;
    });
    expect(callouts).toBe(0);
    expect(images).toBe(1);
  });

  it('引用首段含行内代码时输入 [!TIP] 加空格也不转换且保留代码文字', () => {
    const { editor, type } = setup('');
    editor.commands.setContent(docWith([{
      type: 'blockquote',
      content: [{ type: 'paragraph', content: [
        { type: 'text', text: '甲' },
        { type: 'text', marks: [{ type: 'code' }], text: '代码' },
      ] }],
    }]));
    // 光标放在段首普通文字前，输入的标记是普通文字，但首段仍含行内代码节点
    editor.commands.setTextSelection(2);
    type('[!TIP] ');
    expect(editor.state.doc.firstChild?.type.name).toBe('blockquote');
    let callouts = 0;
    let codeText = '';
    editor.state.doc.descendants(node => {
      if (node.type.name === 'callout') callouts++;
      if (node.isText && node.marks.some(mark => mark.type.name === 'code')) codeText += node.text;
    });
    expect(callouts).toBe(0);
    expect(codeText).toBe('代码');
  });
});

describe('回车转换后光标留在提示框内且不覆盖后续内容', () => {
  const nextCases: Array<[string, unknown, boolean]> = [
    ['mathBlock', { type: 'mathBlock', attrs: { latex: 'a^2+b^2' } }, false],
    ['mathBlock', { type: 'mathBlock', attrs: { latex: 'a^2+b^2' } }, true],
    ['horizontalRule', { type: 'horizontalRule' }, false],
    ['horizontalRule', { type: 'horizontalRule' }, true],
  ];
  for (const [nextType, nextNode, withFollowing] of nextCases) {
    it(`[!CAUTION] 后接 ${nextType}${withFollowing ? ' 且文中有后续正文' : '（文末）'}时转换后光标在提示框空段落内，继续输入不覆盖不跳出`, () => {
      const { editor, press, type } = setup('');
      const docContent: unknown[] = [{
        type: 'blockquote',
        content: [
          { type: 'paragraph', content: [{ type: 'text', text: '[!CAUTION]' }] },
          nextNode,
        ],
      }];
      if (withFollowing) docContent.push({ type: 'paragraph', content: [{ type: 'text', text: '后续正文' }] });
      editor.commands.setContent(docWith(docContent));
      let markerEnd = -1;
      editor.state.doc.descendants((node, pos) => {
        if (markerEnd < 0 && node.isText && node.text === '[!CAUTION]') markerEnd = pos + node.text.length;
      });
      editor.commands.setTextSelection(markerEnd);
      press('Enter');

      const doc = editor.state.doc;
      const callout = doc.firstChild!;
      expect(callout.type.name).toBe('callout');
      expect(callout.attrs.kind).toBe('caution');
      expect(callout.childCount).toBe(2);
      expect(callout.child(0).type.name).toBe('paragraph');
      expect(callout.child(0).textContent).toBe('');
      expect(callout.child(1).type.name).toBe(nextType);
      if (nextType === 'mathBlock') expect(callout.child(1).attrs.latex).toBe('a^2+b^2');
      if (withFollowing) {
        expect(doc.childCount).toBe(2);
        expect(doc.child(1).type.name).toBe('paragraph');
        expect(doc.child(1).textContent).toBe('后续正文');
      } else {
        expect(doc.childCount).toBe(1);
      }

      const { $from } = editor.state.selection;
      expect($from.parent.type.name).toBe('paragraph');
      expect($from.parentOffset).toBe(0);
      expect($from.node(-1).type.name).toBe('callout');
      expect($from.node(-1).attrs.kind).toBe('caution');

      type('补充');
      const after = editor.state.doc;
      expect(after.firstChild?.type.name).toBe('callout');
      expect(after.firstChild?.childCount).toBe(2);
      expect(after.firstChild?.child(0).textContent).toBe('补充');
      expect(after.firstChild?.child(1).type.name).toBe(nextType);
      if (nextType === 'mathBlock') expect(after.firstChild?.child(1).attrs.latex).toBe('a^2+b^2');
      if (withFollowing) {
        expect(after.childCount).toBe(2);
        expect(after.child(1).textContent).toBe('后续正文');
      } else {
        expect(after.childCount).toBe(1);
      }
    });
  }
});

describe('提示框类型解析与点击切换', () => {
  it('点击标题按 说明→提示→注意→重点→警示 循环切换', () => {
    const { editor, view } = setup('> [!NOTE]\n> 内容');
    const box = view.dom.querySelector<HTMLElement>('.callout-box')!;
    const head = box.querySelector<HTMLElement>('.callout-head')!;
    const expected = [
      ['tip', '提示'],
      ['warning', '注意'],
      ['important', '重点'],
      ['caution', '警示'],
      ['note', '说明'],
    ];
    expect(box.dataset.kind).toBe('note');
    for (const [kind, label] of expected) {
      head.click();
      expect(editor.state.doc.firstChild.attrs.kind).toBe(kind);
      expect(box.dataset.kind).toBe(kind);
      expect(head.textContent).toBe(label);
    }
  });

  it('data-kind 白名单规范化：未知值回落为 note，大写与合法值正常识别', () => {
    const { editor } = setup('');
    editor.commands.setContent('<div data-type="callout" data-kind="bogus"><p>甲</p></div>');
    expect(editor.state.doc.firstChild.type.name).toBe('callout');
    expect(editor.state.doc.firstChild.attrs.kind).toBe('note');
    editor.commands.setContent('<div data-type="callout" data-kind="CAUTION"><p>甲</p></div>');
    expect(editor.state.doc.firstChild.attrs.kind).toBe('caution');
    editor.commands.setContent('<div data-type="callout" data-kind="Warning"><p>甲</p></div>');
    expect(editor.state.doc.firstChild.attrs.kind).toBe('warning');
  });

  it.each(['important', 'caution', '警示'])('斜杠菜单搜索 %s 只出现一个提示框入口', (query) => {
    const { editor, slashMenuEl } = setup('');
    const menu = new SlashMenuController(slashMenuEl, editor);
    editor.commands.insertContent(`/${query}`);
    menu.update();
    const titles = [...slashMenuEl.querySelectorAll('.slash-title')].map(node => node.textContent);
    expect(titles).toEqual(['提示框 Callout']);
  });
});

describe('带链接的标记不误转提示框', () => {
  const href = 'https://example.test/guide';
  const linksOf = (editor: ReturnType<typeof setup>['editor']) => {
    const hrefs: string[] = [];
    editor.state.doc.descendants(node => {
      if (node.isText) node.marks.forEach(mark => { if (mark.type.name === 'link') hrefs.push(String(mark.attrs.href)); });
    });
    return [...new Set(hrefs)];
  };
  const calloutsOf = (editor: ReturnType<typeof setup>['editor']) => {
    let count = 0;
    editor.state.doc.descendants(node => { if (node.type.name === 'callout') count++; });
    return count;
  };

  it('引用块首段是带链接的 [!CAUTION] 时按回车不转换且保留链接', () => {
    const { editor, press } = setup(`> [[!CAUTION]](${href})`);
    // 引用块第一段文本起点为 2，标记长 10，光标放到段尾
    editor.commands.setTextSelection(12);
    press('Enter');
    expect(editor.state.doc.firstChild?.type.name).toBe('blockquote');
    expect(calloutsOf(editor)).toBe(0);
    expect(linksOf(editor)).toEqual([href]);
    expect(editor.state.doc.textContent).toBe('[!CAUTION]');
  });

  it('引用块首段是带链接的 [!CAUTION] 时输入空格不转换且保留链接', () => {
    const { editor, type } = setup(`> [[!CAUTION]](${href})`);
    editor.commands.setTextSelection(12);
    type(' ');
    expect(editor.state.doc.firstChild?.type.name).toBe('blockquote');
    expect(calloutsOf(editor)).toBe(0);
    expect(linksOf(editor)).toEqual([href]);
    expect(editor.state.doc.textContent).toBe('[!CAUTION] ');
  });

  it('普通段落里带链接的 > [!CAUTION] 输入空格不转换且保留链接', () => {
    const { editor, type } = setup(`[> [!CAUTION]](${href})`);
    // 段落文本起点为 1，`> [!CAUTION]` 长 12，光标放到段尾
    editor.commands.setTextSelection(13);
    type(' ');
    expect(editor.state.doc.firstChild?.type.name).toBe('paragraph');
    expect(calloutsOf(editor)).toBe(0);
    expect(linksOf(editor)).toEqual([href]);
    expect(editor.state.doc.textContent).toBe('> [!CAUTION] ');
  });
});
