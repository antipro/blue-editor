import { afterEach, expect, it, vi } from 'vitest';
import { createReviewAnnotation, createReviewStore, reviewDocKey } from '../../services/reviewStore';

afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
});

function record(path: string) {
  const store = createReviewStore();
  const state = { ...store.load(path), readOnly: true, baselineMarkdown: '原文', baselineAt: 123,
    annotations: [createReviewAnnotation('原文', 0, 2, `核对 ${path}`)] };
  expect(store.save(state)).toBe(true);
  return state;
}

it.each([
  ['C:\\NOTES\\', 'c:/notes', 'C:\\Archive'],
  ['\\\\Server\\Share\\Notes', '//server/share/notes', '//SERVER/share/archive/'],
  ['/notes', '/notes', '/archive'],
])('迁移 %s 的子目录、批注和基准，保留同名前缀的其他目录', (from, root, to) => {
  const store = createReviewStore();
  const records = ['/a.md', '/子目录/B.md'].map(file => record(root + file));
  const other = record(`${root}2/a.md`);
  const untitled = record('untitled:abc');
  expect(store.migrateFolder(from, to)).toBe(true);
  for (const state of records) {
    const docKey = reviewDocKey(to.replace(/\/$/, '') + state.docKey.slice(root.length));
    expect(store.load(docKey)).toEqual({ ...state, docKey });
    expect(localStorage.getItem(`blue_editor_review_v1:${state.docKey}`)).toBeNull();
  }
  expect(store.load(other.docKey)).toEqual(other);
  expect(store.load(untitled.docKey)).toEqual(untitled);
});

it('批量迁移第二条写入失败，旧目录和目标目录的原有记录均不变', () => {
  const store = createReviewStore();
  for (const file of ['/notes/1.md', '/notes/2.md', '/archive/1.md']) record(file);
  const before = { ...localStorage };
  const set = Storage.prototype.setItem;
  let writes = 0;
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key, value) {
    if (++writes === 2) throw new Error('空间不足');
    set.call(this, key, value);
  });
  expect(store.migrateFolder('/notes', '/archive')).toBe(false);
  expect({ ...localStorage }).toEqual(before);
});
