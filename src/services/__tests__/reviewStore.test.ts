import { describe, expect, it, vi } from 'vitest';
import {
  computeReviewDiff, createReviewAnnotation, createReviewStore, evaluateAnnotationsAgainstDiff,
  formatReviewFeedback, locateAnnotation, reviewDisplayPath, reviewDocKey,
} from '../reviewStore';

function note(text: string, quote: string, body = '请补证据') {
  const start = text.lastIndexOf(quote);
  return createReviewAnnotation(text, start, start + quote.length, body);
}

describe('独立保存审阅记录', () => {
  it('使用独立键，恢复全部字段，区分大小写敏感文件系统', () => {
    const store = createReviewStore();
    const text = '# 稿件\r\n\r\n原句';
    const doc = store.load('D:\\Docs\\A.md');
    const next = { ...doc, annotations: [note(text, '原句')], readOnly: true, baselineMarkdown: text, baselineAt: 123 };
    expect(store.save(next)).toBe(true);
    expect(store.load('d:/docs/a.md')).toEqual(next);
    expect(localStorage.getItem('blue_editor_review_v1:d:/docs/a.md')).toEqual(JSON.stringify(next));
    expect(reviewDocKey('/a/B')).not.toBe(reviewDocKey('/a/b'));
    localStorage.removeItem('blue_editor_review_v1:d:/docs/a.md');
  });
  it('M7 重命名先写后删，往返以最新记录为准，另存为后两份互不影响', () => {
    const data = new Map<string, string>();
    const setItem = vi.fn((key: string, value: string) => { data.set(key, value); });
    const removeItem = vi.fn((key: string) => { data.delete(key); });
    const store = createReviewStore({ getItem: key => data.get(key) ?? null, setItem, removeItem });
    const first = { ...store.load('A'), annotations: [note('首版', '首版')] };
    expect(store.save(first)).toBe(true);
    setItem.mockImplementationOnce(() => { throw Error('已满'); });
    expect(store.migrate('A', 'B', 'rename')).toBe(false);
    expect(removeItem).not.toHaveBeenCalled();
    expect(store.load('A')).toEqual(first);
    expect(store.migrate('A', 'B', 'rename')).toBe(true);
    expect(setItem.mock.invocationCallOrder.at(-1)!).toBeLessThan(removeItem.mock.invocationCallOrder[0]);
    expect(data.has('blue_editor_review_v1:A')).toBe(false);
    expect(store.load('B').annotations).toEqual(first.annotations);
    const revised = [note('新版', '新版')];
    expect(store.save({ ...store.load('B'), annotations: revised })).toBe(true);
    expect(store.migrate('B', 'A', 'rename')).toBe(true);
    expect(store.load('A').annotations).toEqual(revised);
    expect(store.load('B').annotations).toEqual([]);
    expect(store.migrate('A', '副本', 'saveAs')).toBe(true);
    expect(store.load('副本').annotations).toEqual(revised);
    expect(store.save({ ...store.load('副本'), annotations: [] })).toBe(true);
    expect(store.load('A').annotations).toEqual(revised);
  });
  it('目录改名合并同名稿件，重复 ID 取较新的完整批注，保留两份原文和只读保护', () => {
    const store = createReviewStore();
    const shared = note('新版', '新版');
    const old = { ...shared, comment: '先前的建议', updatedAt: shared.updatedAt - 1 };
    const source = { ...store.load('D:/Notes/a.md'), annotations: [shared, note('原稿', '原稿')],
      baselineMarkdown: '原稿', baselineAt: 100 };
    const target = { ...store.load('D:/Archive/a.md'), annotations: [old, { ...note('目标稿', '目标稿'), detached: true }],
      baselineMarkdown: '目标稿', baselineAt: 150, readOnly: true };
    expect(store.save(source)).toBe(true);
    expect(store.save(target)).toBe(true);
    expect(store.migrateFolder('D:/NOTES', 'd:/Notes')).toBe(true);
    expect(store.load(source.docKey)).toEqual(source);
    expect(store.migrateFolder('D:/Notes', 'd:/archive')).toBe(true);
    expect(store.load(target.docKey)).toEqual({ ...source, docKey: target.docKey, readOnly: true,
      annotations: [shared, target.annotations[1], source.annotations[1]],
      otherBaselines: [{ baselineMarkdown: '目标稿', baselineAt: 150 }] });
    expect(localStorage.getItem(`blue_editor_review_v1:${source.docKey}`)).toBeNull();
    localStorage.removeItem(`blue_editor_review_v1:${target.docKey}`);
  });
  it('源或目标损坏都只跳过这一对，原始字节不变，其他文档照常迁移', () => {
    const data = new Map<string, string>();
    const store = createReviewStore({ getItem: key => data.get(key) ?? null, setItem: (key, value) => data.set(key, value),
      removeItem: key => data.delete(key), get length() { return data.size; }, key: i => [...data.keys()][i] });
    for (const path of ['/new/bad.md', '/old/conflict.md', '/old/ok.md']) {
      expect(store.save({ ...store.load(path), annotations: [note('正文', '正文', path)] })).toBe(true);
    }
    data.set('blue_editor_review_v1:/old/bad.md', '{');
    data.set('blue_editor_review_v1:/new/conflict.md', '{"annotations":[]}');
    const before = new Map(data), skipped = new Set<string>();
    expect(store.migrateFolder('/old', '/new', skipped)).toBe(true);
    expect(skipped).toEqual(new Set(['/old/bad.md', '/old/conflict.md']));
    for (const [key, value] of before) if (!key.endsWith('/ok.md')) expect(data.get(key)).toBe(value);
    expect(store.load('/new/ok.md').annotations[0].comment).toBe('/old/ok.md');
    expect(data.has('blue_editor_review_v1:/old/ok.md')).toBe(false);
  });
  it('工作区内保留子目录，外部或未打开工作区时不泄露绝对路径', () => {
    expect(reviewDisplayPath('D:\\稿件\\章节\\A.md', 'd:/稿件/')).toBe('章节/A.md');
    expect(reviewDisplayPath('/notes2/章节/a.md', '/notes')).toBe('a.md');
    expect(reviewDisplayPath('/notes/章节/a.md', null)).toBe('a.md');
  });
  it('坏数据、读写异常和超过大小限制均不覆盖原记录', () => {
    let value = '{';
    const setItem = vi.fn((_key: string, raw: string) => { value = raw; });
    const store = createReviewStore({ getItem: () => value, setItem });
    const empty = store.load('doc');
    expect(empty).toEqual({ docKey: 'doc', readOnly: false, annotations: [], baselineMarkdown: null, baselineAt: null });
    value = JSON.stringify({ ...empty, annotations: [{}] });
    expect(store.load('doc')).toEqual(empty);
    expect(store.save({ ...empty, baselineAt: 1, baselineMarkdown: '字'.repeat(700_000) })).toBe(false);
    expect(setItem).not.toHaveBeenCalled();
    const fail = () => { throw Error('不可用'); };
    const blocked = createReviewStore({ getItem: fail, setItem: fail });
    expect(blocked.load('doc')).toEqual(empty);
    expect(blocked.save(empty)).toBe(false);
  });
});

describe('原句定位和意见顺序', () => {
  it('按上下文选择重复原句，前后各保留 24 个完整字符', () => {
    const text = `## 说明\n原句${'👋'.repeat(30)}原句${'后'.repeat(30)}`;
    const ann = note(text, '原句');
    expect(ann.prefix).toBe('👋'.repeat(24));
    expect(ann.suffix).toBe('后'.repeat(24));
    expect(locateAnnotation(text, ann)).toEqual({ status: 'found', start: text.lastIndexOf('原句'), end: text.length - 30 });
  });
  it('前后文变化时尝试同章唯一匹配，跳过代码围栏中的伪标题', () => {
    const text = '# 甲\n原句\n## 乙\n```txt\n# 示例\n```\n原句';
    const ann = note(text, '原句');
    expect(ann.sectionTitle).toBe('乙');
    const changed = '# 甲\n原句\n## 乙\n新文字原句';
    expect(locateAnnotation(changed, ann)).toMatchObject({ start: changed.lastIndexOf('原句') });
    expect(locateAnnotation('## 丙\n原句', ann)).toEqual({ status: 'changed' });
    expect(locateAnnotation('## 乙\n原句', ann)).toEqual({ status: 'changed' });
    expect(locateAnnotation('## 乙\n原句', { ...ann, sectionPath: undefined })).toEqual({ status: 'found', start: 5, end: 7 });
    for (const value of ['', '改写后', '原句原句', `${changed}原句`, `${text}\n${text}`]) {
      expect(locateAnnotation(value, ann)).toEqual({ status: 'changed' });
    }
  });
  it('H2 有章节标题时，即使另一章的后缀或完整上下文相同也不重挂', () => {
    const text = '# 甲\n甲段原句末尾';
    const ann = note(text, '原句');
    expect(locateAnnotation('# 乙\n乙段原句另结尾', ann)).toEqual({ status: 'changed' });
    expect(locateAnnotation('# 乙\n乙段原句末尾', ann)).toEqual({ status: 'changed' });
    expect(locateAnnotation(text, { ...ann, detached: true })).toEqual({ status: 'changed' });
    const same = '前'.repeat(24) + '原句' + '后'.repeat(24);
    const original = note(`# 乙\n${same}`, '原句');
    const moved = `# 甲\n${same}\n另一个原句\n# 乙\n新句`;
    expect(locateAnnotation(moved, original)).toEqual({ status: 'changed' });
    const retained = moved + '与原句';
    expect(locateAnnotation(retained, original)).toEqual({ status: 'found', start: retained.length - 2, end: retained.length });
  });
  it('H2 同名小结只在原路径定位，无基准和暂停对照时也不能跨章', () => {
    const same = '前'.repeat(24) + '原句' + '后'.repeat(24);
    const text = `## 甲章\n### 小结\n${same}\n## 乙章\n### 小结\n${same}`;
    const ann = note(text, '原句');
    expect(ann).toMatchObject({ sectionTitle: '小结', sectionPath: '乙章 > 小结' });
    expect(locateAnnotation(text, ann)).toMatchObject({ start: text.lastIndexOf('原句') });
    const next = text.slice(0, -same.length) + '改写';
    expect(locateAnnotation(next, ann)).toEqual({ status: 'changed' });
    expect(locateAnnotation(`# 乙章 > 小结\n${same}`, ann)).toEqual({ status: 'changed' });
    // 甲章保留唯一完整上下文，第三章也有原句，乙章只接受本章仍有的唯一匹配。
    const repeated = `## 前言\n原句\n${next}`;
    expect(locateAnnotation(repeated, ann)).toEqual({ status: 'changed' });
    expect(locateAnnotation(repeated + '原句', ann)).toMatchObject({ start: repeated.length });
    const long = next + '\n' + '长'.repeat(100_001);
    const diff = computeReviewDiff(text, long);
    expect(diff.skippedReason).toBe('too_large');
    expect(evaluateAnnotationsAgainstDiff([ann], text, long, diff)).toEqual([{ id: ann.id, status: 'changed' }]);
    expect(formatReviewFeedback({ displayPath: 'a.md', annotations: [ann], text: next })).toContain('## 意见 1 · 小结\n> 原文摘录');
  });
  it('H2 下划线标题、跳级和同级替换均保留正确路径，旧记录仍可读取', () => {
    const text = '稿件\r\n===\r\n甲章\r\n---\r\n### 小结\r\n###### 要点\r\n乙章\r\n---\r\n###### 要点\r\n原句';
    const ann = note(text, '原句');
    expect(ann.sectionPath).toBe('稿件 > 乙章 > 要点');
    delete ann.sectionPath;
    const store = createReviewStore({ getItem: () => JSON.stringify({ docKey: 'a', annotations: [ann],
      baselineMarkdown: null, baselineAt: null, readOnly: true }), setItem: vi.fn() });
    const legacy = store.load('a').annotations[0];
    expect(legacy).toEqual(ann);
    expect(locateAnnotation('###### 要点\n原句', legacy)).toMatchObject({ status: 'found' });
  });
  it('H2 未记录章节标题时，全文唯一原句仍可按相同后缀定位', () => {
    const ann = note('甲段原句末尾', '原句');
    expect(locateAnnotation('# 乙\n乙段原句另结尾', ann)).toEqual({ status: 'changed' });
    expect(locateAnnotation('# 乙\n乙段原句末尾', ann)).toEqual({ status: 'found', start: 6, end: 8 });
  });
  it('M2 多条批注共享章节索引，基准和正文各扫描一次，无批注时不扫描', () => {
    const base = Array.from({ length: 100 }, (_, i) => `## 第${i}章\n${'内容'.repeat(50)}原句\n`).join('');
    const current = base + '新增';
    const diff = computeReviewDiff(base, current);
    const scan = vi.spyOn(String.prototype, 'matchAll');
    try {
      evaluateAnnotationsAgainstDiff([], base, current, diff);
      const empty = scan.mock.calls.length;
      const annotations = Array.from({ length: 40 }, (_, i) => {
        const start = base.indexOf('原句', base.indexOf(`## 第${i}章`));
        return createReviewAnnotation(base, start, start + 2, '核对');
      });
      const ann = annotations[0];
      const results = evaluateAnnotationsAgainstDiff(annotations, base, current, diff);
      const calls = scan.mock.calls.length;
      for (let i = 0; i < 3; i++) evaluateAnnotationsAgainstDiff(annotations, base, current, diff);
      const repeated = scan.mock.calls.length;
      locateAnnotation(current + '第三版', ann);
      locateAnnotation(base, ann);
      locateAnnotation(current, ann);
      const afterEviction = scan.mock.calls.length;
      expect(repeated).toBe(2);
      expect(afterEviction).toBe(4);
      expect(empty).toBe(0);
      expect(calls).toBe(2);
      expect(results.every(r => r.status === 'pending')).toBe(true);
    } finally { scan.mockRestore(); }
  });
  it('按文稿顺序排列，失去位置的摘录留在末尾，保持原数组顺序', () => {
    const text = '# 计划\n第一\n第二\n第三';
    const annotations = [note('删掉', '删掉', '丙'), note(text, '第三', '乙'), note(text, '第一\n第二', '甲')];
    const output = formatReviewFeedback({ displayPath: 'docs\\稿件.md', annotations, text });
    expect(output).toContain('`docs/稿件.md`');
    expect(output).toContain('## 意见 1 · 计划\n> 原文：第一\n> 第二');
    expect(output).toMatch(/修改要求：甲[\s\S]+修改要求：乙[\s\S]+原文摘录[\s\S]+修改要求：丙/);
    expect(output.endsWith('未提及部分保持原样。')).toBe(true);
    expect(annotations[0].quote).toBe('删掉');
  });
});

describe('跨轮次对比', () => {
  it('三轮始终使用复制时的原稿，同一行未改的词仍待核对', () => {
    const baseline = '# 方案\n\n请审阅 draft，保持原样。\n\n十分钟保存。\n\n结尾。';
    const r1 = baseline.replace('draft', 'report');
    const r2 = r1.replace('十分钟', '三分钟');
    const r3 = r2.replace('结尾', '总结');
    expect([r1, r2, r3].map(text => computeReviewDiff(baseline, text).changeCount)).toEqual([1, 2, 3]);
    const { hunks } = computeReviewDiff(baseline, r3);
    expect(hunks[0].parts).toEqual([
      { type: 'equal', text: '请审阅 ' }, { type: 'delete', text: 'draft' },
      { type: 'insert', text: 'report' }, { type: 'equal', text: '，保持原样。\n' },
    ]);
    expect(hunks[1].parts).toContainEqual({ type: 'delete', text: '十' });
    const anns = [note(baseline, '十分钟'), note(baseline, '保持原样'), note('没有', '没有')];
    expect(evaluateAnnotationsAgainstDiff(anns, baseline, r3)).toEqual([
      { id: anns[0].id, status: 'updated', hunkId: hunks[1].id }, { id: anns[1].id, status: 'pending' },
      { id: anns[2].id, status: 'changed' },
    ]);
    expect(computeReviewDiff(r3, r3)).toEqual({ hunks: [], changeCount: 0 });
  });
  it('只在原句中间插入、整段删除都能跳转，句首扩写不误报', () => {
    const base = '甲乙丙\n删除\n末行';
    const next = '甲丁乙丙\n末行';
    const results = evaluateAnnotationsAgainstDiff(['甲乙', '乙丙', '删除'].map(q => note(base, q)), base, next);
    expect(results.map(r => r.status)).toEqual(['updated', 'pending', 'updated']);
  });
  it('中英文、纯增删、空行、换行变化及相邻改行可从片段还原原稿和终稿', () => {
    const values = ['', 'A\nB\nC', 'D\nB\r\nE', 'A\n\nB\nC', '你好，world!\n', '💡\r\n', 'A\nB\nC\n'];
    for (const before of values) for (const after of values) {
      const result = computeReviewDiff(before, after);
      let restored = before;
      for (const h of result.hunks.slice().reverse()) {
        const old = h.parts.filter(p => p.type !== 'insert').map(p => p.text).join('');
        const next = h.parts.filter(p => p.type !== 'delete').map(p => p.text).join('');
        expect(old).toBe(before.slice(h.baselineStart, h.baselineEnd));
        expect(next).toBe(after.slice(h.currentStart, h.currentEnd));
        restored = restored.slice(0, h.baselineStart) + next + restored.slice(h.baselineEnd);
      }
      expect(restored).toBe(after);
    }
  });
  it('长稿中相距几千行的小改动仍可逐处核对', () => {
    const middle = Array.from({ length: 2500 }, (_, i) => `段落 ${i}\n`).join('');
    const before = `原开头\n${middle}原结尾`, after = `新开头\n${middle}新结尾`;
    const diff = computeReviewDiff(before, after);
    expect(diff.changeCount).toBe(2);
    expect(diff.hunks[1].currentStart).toBe(after.indexOf('新结尾'));
    expect(diff.hunks[0].parts).toContainEqual({ type: 'insert', text: '新' });
    const inserted = computeReviewDiff(before, `前言\n${before}\n尾注`);
    expect(inserted.hunks[0].parts).toEqual([{ type: 'insert', text: '前言\n' }]);
    expect(inserted.hunks.at(-1)?.parts.at(-1)).toEqual({ type: 'insert', text: '尾注' });
  });
  it('按 UTF-8 字节和运算量拦截超大输入', () => {
    for (const text of ['a'.repeat(2_000_000), '中'.repeat(666_667), '\n'.repeat(70_000), '字'.repeat(100_001)]) {
      expect(computeReviewDiff('x', text)).toEqual({ skippedReason: 'too_large', hunks: [], changeCount: 0 });
    }
  });
});
