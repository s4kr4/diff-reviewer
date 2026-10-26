import type { DepsEdge } from './types';

// 依存関係グラフに表示する関連ファイル（変更されていないノード）の範囲。
// サーバー（POST /api/deps）が返すのは変更ファイルから 1 ホップまでなので、
// ホップ数ではなく「変更ファイルとのディレクトリの近さ」で絞り込む
export type RelatedScope = 'none' | 'same' | 'near' | 'all';

export interface RelatedScopeOption {
  value: RelatedScope;
  label: string;
  // 表示する関連ファイルの、最も近い変更ファイルとのディレクトリ距離の上限。
  // null は関連ファイルをすべて隠す
  maxDistance: number | null;
}

// ツールバーの選択肢の並び順と、各選択肢のしきい値。範囲を調整するときはここだけ変える
export const RELATED_SCOPE_OPTIONS: readonly RelatedScopeOption[] = [
  { value: 'none', label: '表示しない', maxDistance: null },
  { value: 'same', label: '同じディレクトリ', maxDistance: 0 },
  { value: 'near', label: '近いディレクトリ', maxDistance: 2 },
  { value: 'all', label: 'すべて', maxDistance: Infinity },
];

export const DEFAULT_RELATED_SCOPE: RelatedScope = 'near';

function maxDistanceOf(scope: RelatedScope): number | null {
  return RELATED_SCOPE_OPTIONS.find((o) => o.value === scope)?.maxDistance ?? null;
}

// ファイルのディレクトリを「/」区切りの段の列にする。リポジトリ直下のファイルは空
function dirSegments(path: string): string[] {
  const i = path.lastIndexOf('/');
  return i === -1 ? [] : path.slice(0, i).split('/');
}

// 2 つのファイルのディレクトリのツリー距離。
// 共通の親ディレクトリから、それぞれのディレクトリまで下る段数の和
// （同じディレクトリ: 0、親子: 1、隣のディレクトリ: 2）
export function dirDistance(a: string, b: string): number {
  const sa = dirSegments(a);
  const sb = dirSegments(b);
  let common = 0;
  while (common < sa.length && common < sb.length && sa[common] === sb[common]) common++;
  return sa.length - common + (sb.length - common);
}

// 関連ファイルごとに、辺でつながっている変更ファイルのうち最も近いものとの距離を返す。
// 変更ファイルと直接つながっていない関連ファイルは含めない（距離を決められない）
export function nearestChangedDistances(
  edges: readonly DepsEdge[],
  changed: ReadonlySet<string>,
): Map<string, number> {
  const nearest = new Map<string, number>();
  const consider = (related: string, changedPath: string) => {
    const d = dirDistance(related, changedPath);
    const cur = nearest.get(related);
    if (cur === undefined || d < cur) nearest.set(related, d);
  };
  for (const e of edges) {
    const fromChanged = changed.has(e.from);
    const toChanged = changed.has(e.to);
    // 変更ファイル同士・関連ファイル同士の辺は近さの基準にしない
    if (fromChanged === toChanged) continue;
    if (fromChanged) consider(e.to, e.from);
    else consider(e.from, e.to);
  }
  return nearest;
}

// 表示する関連ファイルのパス集合を返す（変更ファイルは含めない）。
// 変更ファイルとつながっていない関連ファイルは距離を決められないため、「すべて」のときだけ表示する
export function selectVisibleRelated(
  paths: readonly string[],
  edges: readonly DepsEdge[],
  changed: ReadonlySet<string>,
  scope: RelatedScope,
): Set<string> {
  const visible = new Set<string>();
  const max = maxDistanceOf(scope);
  if (max === null) return visible;
  const nearest = nearestChangedDistances(edges, changed);
  for (const p of paths) {
    if (changed.has(p)) continue;
    if ((nearest.get(p) ?? Infinity) <= max) visible.add(p);
  }
  return visible;
}
