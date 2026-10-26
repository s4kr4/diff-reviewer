import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  SummaryStore,
  buildSummaryRequest,
  fileStats,
  hashPatch,
  isNoiseFile,
  markStale,
  planSummaryRequest,
  selectPrimaryFiles,
  splitPatchByFile,
} from './summaries.js';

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

describe('fileStats', () => {
  it('ハンク内の追加行・削除行だけを数える', () => {
    const chunk = [
      'diff --git a/x.ts b/x.ts',
      '--- a/x.ts',
      '+++ b/x.ts',
      '@@ -1,3 +1,3 @@',
      ' ctx',
      '-old',
      '--- not a header',
      '+new',
      '+++ not a header',
      '',
    ].join('\n');
    expect(fileStats(chunk)).toEqual({ additions: 2, deletions: 2, binary: false });
  });

  it('バイナリの差分を検出する', () => {
    const chunk = 'diff --git a/i.png b/i.png\nBinary files a/i.png and b/i.png differ\n';
    expect(fileStats(chunk)).toEqual({ additions: 0, deletions: 0, binary: true });
  });
});

describe('selectPrimaryFiles', () => {
  const f = (file: string, additions: number, deletions = 0, binary = false) => ({
    file,
    additions,
    deletions,
    binary,
  });

  it('ロックファイル・生成物・バイナリを除き、変更量の多い順に limit 件を選ぶ', () => {
    const files = [
      f('pnpm-lock.yaml', 500),
      f('src/small.ts', 1),
      f('src/big.ts', 10, 5),
      f('img.png', 0, 0, true),
      f('src/mid.ts', 8),
      f('test/__snapshots__/a.snap', 300),
      f('dist/app.min.js', 200),
    ];
    expect(selectPrimaryFiles(files, 2).map((x) => x.file)).toEqual(['src/big.ts', 'src/mid.ts']);
    expect(selectPrimaryFiles(files, 0).map((x) => x.file)).toEqual([
      'src/big.ts',
      'src/mid.ts',
      'src/small.ts',
    ]);
  });

  it('同じ変更量なら元の並びを保つ', () => {
    const files = [f('b.ts', 3), f('a.ts', 3), f('c.ts', 3)];
    expect(selectPrimaryFiles(files, 0).map((x) => x.file)).toEqual(['b.ts', 'a.ts', 'c.ts']);
  });

  it('isNoiseFile はパスの末尾で判定する', () => {
    expect(isNoiseFile('packages/app/yarn.lock')).toBe(true);
    expect(isNoiseFile('src/lockfile.ts')).toBe(false);
    expect(isNoiseFile('src/app.map.ts')).toBe(false);
    expect(isNoiseFile('dist/app.js.map')).toBe(true);
  });
});

describe('buildSummaryRequest', () => {
  const target = (file: string, status: 'missing' | 'stale' | 'fresh' = 'missing') => ({
    file,
    additions: 2,
    deletions: 1,
    binary: false,
    status,
  });

  it('scope・差分の確認方法・対象ファイル・登録用 curl を含む依頼文を作る', () => {
    const text = buildSummaryRequest({
      scope: 'compare:main...feature',
      origin: 'http://localhost:8080',
      targets: [target('src/a.ts'), target('src/b.ts', 'stale')],
      omitted: 0,
    });
    expect(text).toContain('scope: `compare:main...feature`');
    expect(text).toContain('git diff main...feature -- <file>');
    expect(text).toContain('対象ファイル（2 件。変更量の多い順）:\n- src/a.ts（+2 −1）\n- src/b.ts（+2 −1、diff 更新あり）');
    expect(text).toContain('curl -s -X PUT http://localhost:8080/api/summaries');
    expect(text).toContain('"scope":"compare:main...feature"');
    expect(text).toContain('「追加:」「変更:」「削除:」「移動:」');
    expect(text).not.toContain('主要なファイルのみ');
  });

  it('載せなかったファイルがあれば残りの取得方法を添える', () => {
    const text = buildSummaryRequest({
      scope: 'working',
      origin: 'http://x',
      targets: [target('a')],
      omitted: 3,
    });
    expect(text).toContain('残り 3 件');
    expect(text).toContain('http://x/api/summaries/request?scope=working&limit=0&format=text');
  });

  it('作業ツリーとコミットでは差分の確認方法が変わる', () => {
    const base = { origin: 'http://x', targets: [target('a')], omitted: 0 };
    expect(buildSummaryRequest({ ...base, scope: 'working' })).toContain('git diff HEAD -- <file>');
    expect(buildSummaryRequest({ ...base, scope: 'commit:abc123' })).toContain('git show abc123 -- <file>');
  });
});

describe('planSummaryRequest', () => {
  const item = (file: string, patchHash: string | null) => ({
    scope: 'working',
    file,
    body: 'x',
    author: 'agent',
    patchHash,
    createdAt: 't',
    updatedAt: 't',
  });

  it('未登録と古くなったファイルだけを変更量の多い順に依頼し、最新のものは除く', () => {
    const chunks = splitPatchByFile(PATCH);
    const plan = planSummaryRequest({
      scope: 'working',
      patch: PATCH,
      existing: [
        item('src/a.ts', hashPatch(chunks.get('src/a.ts')!)), // 最新
        item('src/gone.ts', hashPatch('old')), // 古い
      ],
      all: false,
      limit: 20,
      origin: 'http://x',
    });
    expect(plan.total).toBe(4);
    expect(plan.pending).toBe(3);
    expect(plan.targets.map((t) => [t.file, t.status])).toEqual([
      ['src/gone.ts', 'stale'],
      ['docs/new file.md', 'missing'],
      ['src/renamed.ts', 'missing'],
    ]);
    expect(plan.omitted).toBe(0);
    expect(plan.request).toContain('- src/gone.ts（+0 −1、diff 更新あり）');
    expect(plan.request).not.toContain('src/a.ts');
  });

  it('limit を超えた分は omitted に数え、all なら登録済みも含める', () => {
    const chunks = splitPatchByFile(PATCH);
    const plan = planSummaryRequest({
      scope: 'working',
      patch: PATCH,
      existing: [item('src/a.ts', hashPatch(chunks.get('src/a.ts')!))],
      all: true,
      limit: 1,
      origin: 'http://x',
    });
    expect(plan.total).toBe(4);
    expect(plan.targets.map((t) => t.file)).toEqual(['src/a.ts']);
    expect(plan.omitted).toBe(3);
    expect(plan.request).toContain('残り 3 件');
  });

  it('依頼するファイルが無ければ request は null', () => {
    const plan = planSummaryRequest({
      scope: 'working',
      patch: '',
      existing: [],
      all: false,
      limit: 20,
      origin: 'http://x',
    });
    expect(plan).toEqual({ scope: 'working', total: 0, pending: 0, targets: [], omitted: 0, request: null });
  });
});
