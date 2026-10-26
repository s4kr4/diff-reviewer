import { describe, expect, it } from 'vitest';
import type { DepsEdge } from './types';
import {
  DEFAULT_RELATED_SCOPE,
  RELATED_SCOPE_OPTIONS,
  dirDistance,
  nearestChangedDistances,
  selectVisibleRelated,
  type RelatedScope,
} from './depsFilter';

describe('dirDistance', () => {
  const base = 'client/src/components/A.tsx';

  it('共通の親ディレクトリからそれぞれ下る段数の和になる', () => {
    expect(dirDistance(base, 'client/src/components/B.tsx')).toBe(0);
    expect(dirDistance(base, 'client/src/api.ts')).toBe(1);
    expect(dirDistance(base, 'client/src/components/sub/C.tsx')).toBe(1);
    expect(dirDistance(base, 'client/src/views/D.tsx')).toBe(2);
    expect(dirDistance(base, 'server/src/deps.ts')).toBe(5);
  });

  it('向きを入れ替えても同じ距離になる', () => {
    expect(dirDistance('client/src/api.ts', base)).toBe(1);
    expect(dirDistance('server/src/deps.ts', base)).toBe(5);
  });

  it('リポジトリ直下のファイルは段数 0 として扱う', () => {
    expect(dirDistance('README.md', 'package.json')).toBe(0);
    expect(dirDistance('README.md', 'client/src/api.ts')).toBe(2);
  });

  it('名前が前方一致するだけのディレクトリは共通とみなさない', () => {
    expect(dirDistance('client/a.ts', 'client-old/a.ts')).toBe(2);
  });
});

describe('selectVisibleRelated', () => {
  // 変更ファイル A と、A から見て距離 0 / 1 / 2 / 5 の関連ファイル
  const changedA = 'client/src/components/A.tsx';
  const near0 = 'client/src/components/B.tsx';
  const near1 = 'client/src/api.ts';
  const near2 = 'client/src/views/D.tsx';
  const far5 = 'server/src/deps.ts';
  const paths = [changedA, near0, near1, near2, far5];
  const edges: DepsEdge[] = [
    { from: changedA, to: near0 },
    { from: changedA, to: near1 },
    { from: near2, to: changedA },
    { from: far5, to: changedA },
  ];
  const changed = new Set([changedA]);
  const select = (scope: RelatedScope) =>
    [...selectVisibleRelated(paths, edges, changed, scope)].sort();

  it('「表示しない」では関連ファイルをすべて隠す', () => {
    expect(select('none')).toEqual([]);
  });

  it('「同じディレクトリ」では距離 0 の関連ファイルだけを表示する', () => {
    expect(select('same')).toEqual([near0]);
  });

  it('「近いディレクトリ」では距離 2 までの関連ファイルを表示する', () => {
    expect(select('near')).toEqual([near0, near1, near2].sort());
  });

  it('「すべて」では距離によらず全部の関連ファイルを表示する', () => {
    expect(select('all')).toEqual([near0, near1, near2, far5].sort());
  });

  it('変更ファイル自身は戻り値に含めない', () => {
    for (const o of RELATED_SCOPE_OPTIONS) {
      expect(selectVisibleRelated(paths, edges, changed, o.value).has(changedA)).toBe(false);
    }
  });

  it('複数の変更ファイルにつながる関連ファイルは最も近い変更ファイルで判定する', () => {
    // shared は A からは遠い（5）が、変更ファイル B と同じディレクトリ（0）
    const changedB = 'server/src/index.ts';
    const shared = 'server/src/git.ts';
    const edges2: DepsEdge[] = [
      { from: shared, to: changedA },
      { from: changedB, to: shared },
    ];
    const result = selectVisibleRelated(
      [changedA, changedB, shared],
      edges2,
      new Set([changedA, changedB]),
      'same',
    );
    expect(result).toEqual(new Set([shared]));
  });

  it('変更ファイルとつながっていない関連ファイルは「すべて」のときだけ表示する', () => {
    // 同じディレクトリにあっても辺が無ければ近さを決められない。関連ファイル同士の辺も基準にしない
    const isolated = 'client/src/components/Lonely.tsx';
    const other = 'client/src/components/Other.tsx';
    const paths3 = [changedA, isolated, other];
    const edges3: DepsEdge[] = [{ from: isolated, to: other }];
    for (const scope of ['none', 'same', 'near'] as const) {
      expect(selectVisibleRelated(paths3, edges3, changed, scope)).toEqual(new Set());
    }
    expect(selectVisibleRelated(paths3, edges3, changed, 'all')).toEqual(
      new Set([isolated, other]),
    );
  });
});

describe('nearestChangedDistances', () => {
  it('変更ファイル同士の辺と関連ファイル同士の辺は距離の基準にしない', () => {
    const a = 'client/src/a.ts';
    const b = 'client/src/b.ts';
    const r1 = 'client/src/r1.ts';
    const r2 = 'client/src/r2.ts';
    const edges: DepsEdge[] = [
      { from: a, to: b },
      { from: r1, to: r2 },
      { from: b, to: r1 },
    ];
    const nearest = nearestChangedDistances(edges, new Set([a, b]));
    expect([...nearest.keys()]).toEqual([r1]);
    expect(nearest.get(r1)).toBe(0);
  });

  it('辺の向きによらず近い方の変更ファイルとの距離になる', () => {
    const near = 'client/src/views/A.tsx';
    const far = 'server/src/index.ts';
    const related = 'client/src/views/util.ts';
    const edges: DepsEdge[] = [
      { from: far, to: related },
      { from: related, to: near },
    ];
    expect(nearestChangedDistances(edges, new Set([near, far])).get(related)).toBe(0);
  });
});

describe('RELATED_SCOPE_OPTIONS', () => {
  it('既定の範囲が選択肢に含まれている', () => {
    expect(RELATED_SCOPE_OPTIONS.some((o) => o.value === DEFAULT_RELATED_SCOPE)).toBe(true);
  });

  it('しきい値は非表示 → 同じディレクトリ → 近い → すべて の順に広がる', () => {
    const [none, same, near, all] = RELATED_SCOPE_OPTIONS;
    expect(none.maxDistance).toBeNull();
    expect(same.maxDistance).toBe(0);
    expect(near.maxDistance).toBeGreaterThan(same.maxDistance!);
    expect(all.maxDistance).toBe(Infinity);
  });
});
