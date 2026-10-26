import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SummaryStore, hashPatch, markStale, splitPatchByFile } from './summaries.js';

const PATCH = [
  'diff --git a/src/a.ts b/src/a.ts',
  'index 1111111..2222222 100644',
  '--- a/src/a.ts',
  '+++ b/src/a.ts',
  '@@ -1 +1 @@',
  '-old',
  '+new',
  'diff --git a/src/gone.ts b/src/gone.ts',
  'deleted file mode 100644',
  '--- a/src/gone.ts',
  '+++ /dev/null',
  '@@ -1 +0,0 @@',
  '-bye',
  'diff --git a/src/old.ts b/src/renamed.ts',
  'similarity index 100%',
  'rename from src/old.ts',
  'rename to src/renamed.ts',
  'diff --git a/docs/new file.md b/docs/new file.md',
  'new file mode 100644',
  '--- /dev/null',
  '+++ b/docs/new file.md',
  '@@ -0,0 +1 @@',
  '+hello',
  '',
].join('\n');

describe('splitPatchByFile', () => {
  it('ファイルごとに分割し、変更後のパス（削除は変更前、リネームは新しい名前）をキーにする', () => {
    const files = splitPatchByFile(PATCH);
    expect([...files.keys()]).toEqual(['src/a.ts', 'src/gone.ts', 'src/renamed.ts', 'docs/new file.md']);
    expect(files.get('src/a.ts')).toContain('+new');
    expect(files.get('src/a.ts')).not.toContain('-bye');
    expect(files.get('src/renamed.ts')).toContain('rename to src/renamed.ts');
  });

  it('空の patch は空', () => {
    expect(splitPatchByFile('')).toEqual(new Map());
  });
});

describe('markStale', () => {
  const base = { author: 'agent', createdAt: 't', updatedAt: 't' };
  it('登録時と現在のハッシュが一致すれば stale ではない', () => {
    const hash = hashPatch('x');
    const items = [{ ...base, scope: 'working', file: 'a.ts', body: 'b', patchHash: hash }];
    const result = markStale(items, new Map([['working', new Map([['a.ts', hash]])]]));
    expect(result[0].stale).toBe(false);
  });

  it('diff が変わった・diff から消えた・登録時に diff に無かった場合は stale', () => {
    const items = [
      { ...base, scope: 'working', file: 'changed.ts', body: 'b', patchHash: hashPatch('old') },
      { ...base, scope: 'working', file: 'gone.ts', body: 'b', patchHash: hashPatch('x') },
      { ...base, scope: 'working', file: 'late.ts', body: 'b', patchHash: null },
    ];
    const current = new Map([
      ['changed.ts', hashPatch('new')],
      ['late.ts', hashPatch('y')],
    ]);
    const result = markStale(items, new Map([['working', current]]));
    expect(result.map((r) => r.stale)).toEqual([true, true, true]);
  });

  it('現在の diff を取得できない scope は判定しない', () => {
    const items = [{ ...base, scope: 'commit:abc', file: 'a.ts', body: 'b', patchHash: 'h' }];
    expect(markStale(items, new Map())[0].stale).toBe(false);
  });
});

describe('SummaryStore', () => {
  let dir: string;
  let store: SummaryStore;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'diff-reviewer-summaries-'));
    store = new SummaryStore(path.join(dir, 'summaries.json'));
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('登録・上書き・scope での絞り込み・削除ができる', () => {
    store.upsert('working', [{ file: 'a.ts', body: '追加: A', patchHash: 'h1' }], 'Claude');
    store.upsert('commit:abc', [{ file: 'b.ts', body: '変更: B', patchHash: null }], 'agent');
    expect(store.list('working').map((s) => [s.file, s.body, s.author])).toEqual([
      ['a.ts', '追加: A', 'Claude'],
    ]);
    expect(store.list()).toHaveLength(2);

    const [updated] = store.upsert('working', [{ file: 'a.ts', body: '追加: A2', patchHash: 'h2' }], 'agent');
    expect(updated.body).toBe('追加: A2');
    expect(updated.patchHash).toBe('h2');
    expect(store.list('working')).toHaveLength(1);

    store.remove('working', 'a.ts');
    expect(store.list('working')).toEqual([]);
    store.remove('commit:abc');
    expect(store.list()).toEqual([]);
  });

  it('JSON ファイルに保存され、壊れたファイルは空として扱う', () => {
    store.upsert('working', [{ file: 'a.ts', body: 'x', patchHash: null }], 'agent');
    const raw = JSON.parse(fs.readFileSync(path.join(dir, 'summaries.json'), 'utf8'));
    expect(raw.summaries[0].file).toBe('a.ts');
    fs.writeFileSync(path.join(dir, 'summaries.json'), '{ broken');
    expect(store.list()).toEqual([]);
  });
});
