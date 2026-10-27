import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { PointerEvent as ReactPointerEvent } from 'react';
import dagre, { type EdgeLabel, type GraphLabel, type NodeLabel } from '@dagrejs/dagre';
import type { FileDiffMetadata } from '@pierre/diffs';
import { api } from '../api';
import type { DepsResult, SummaryItem } from '../types';
import { formatItem, summarizeFileChange, type ChangeSummary } from '../changeSummary';
import {
  DEFAULT_RELATED_SCOPE,
  RELATED_SCOPE_OPTIONS,
  selectVisibleRelated,
  type RelatedScope,
} from '../depsFilter';
import { useSummaries } from '../useSummaries';
import { ZOOM_STEP, wheelZoomFactor } from '../wheelZoom';
import { countChanges } from './DiffFileCard';

// サーバー側の上限（MAX_DEPS_FILES）と合わせる
const MAX_FILES = 500;
const NODE_HEIGHT = 38;
// ディレクトリ表示の最大文字数。超える場合は先頭を省略する
const MAX_DIR_CHARS = 36;
// 全体表示のときにグラフを拡大しすぎない上限倍率
const MAX_FIT_SCALE = 1.25;
const MIN_SCALE = 0.1;
const MAX_SCALE = 4;
// 概要パネルに列挙する変更箇所（ハンク）の上限
const MAX_DETAIL_HUNKS = 12;

type NodeKind = 'add' | 'delete' | 'modify' | 'rename' | 'related';

const KIND_LABEL: Record<NodeKind, string> = {
  add: '追加',
  modify: '変更',
  delete: '削除',
  rename: '移動',
  related: '関連ファイル',
};

const LEGEND_KINDS: NodeKind[] = ['add', 'modify', 'delete', 'rename', 'related'];

// 概要パネルのバッジ。diff カードのヘッダーと同じ表記・クラスを使う
const TYPE_BADGE: Record<string, { label: string; className: string }> = {
  new: { label: '追加', className: 'badge-add' },
  deleted: { label: '削除', className: 'badge-delete' },
  change: { label: '変更', className: 'badge-modify' },
  'rename-pure': { label: '移動', className: 'badge-rename' },
  'rename-changed': { label: '移動+変更', className: 'badge-rename' },
};

interface Props {
  // 依存関係を解決する ref（WORKING / ブランチ名 / コミット SHA）
  targetRef: string;
  // コメント・要約の保存単位（working / compare:<base>...<head> / commit:<sha>）
  scope: string;
  files: FileDiffMetadata[];
  // 変更ファイルのノードをクリックしたとき。index は files の添字（diff 本体のアンカーと対応）
  onSelectChangedFile: (index: number) => void;
  // 変更されていない関連ファイルのノードをクリックしたとき
  onOpenFile?: (path: string, line?: number) => void;
}

interface ChangedFile {
  kind: NodeKind;
  index: number;
  file: FileDiffMetadata;
  // 変更内容のルールベース要約
  summary: ChangeSummary;
}

interface LineStats {
  additions: number;
  deletions: number;
}

interface LayoutNode {
  id: string;
  kind: NodeKind;
  index: number | null;
  exists: boolean;
  base: string;
  dir: string;
  // 変更ファイルの増減行数。変更されていない関連ファイルや、行の増減が無い移動は null
  stats: LineStats | null;
  x: number;
  y: number;
  width: number;
  height: number;
}

interface LayoutEdge {
  id: string;
  from: string;
  to: string;
  d: string;
  toDeleted: boolean;
}

interface GraphLayout {
  nodes: LayoutNode[];
  edges: LayoutEdge[];
  width: number;
  height: number;
  changedCount: number;
  // 表示中の関連ファイル数と、絞り込む前の（サーバーが返した）関連ファイル数
  relatedCount: number;
  relatedTotal: number;
}

// 絞り込みでグラフから隠れている隣接ファイル
interface HiddenNeighbor {
  path: string;
  exists: boolean;
}

interface ViewBox {
  x: number;
  y: number;
  w: number;
  h: number;
}

function kindOf(type: FileDiffMetadata['type']): NodeKind {
  switch (type) {
    case 'new':
      return 'add';
    case 'deleted':
      return 'delete';
    case 'rename-pure':
    case 'rename-changed':
      return 'rename';
    default:
      return 'modify';
  }
}

function splitPath(p: string): { base: string; dir: string } {
  const i = p.lastIndexOf('/');
  return i === -1 ? { base: p, dir: '' } : { base: p.slice(i + 1), dir: p.slice(0, i) };
}

function shortenDir(dir: string): string {
  return dir.length > MAX_DIR_CHARS ? `…${dir.slice(dir.length - MAX_DIR_CHARS + 1)}` : dir;
}

function statsText(stats: LineStats | null): string {
  return stats ? `+${stats.additions} −${stats.deletions}` : '';
}

// ラベルの文字数から等幅フォント想定で幅を見積もる（ベース名 12px、増減行数 11px、ディレクトリ 10px）。
// 増減行数は tspan の dx（8 + 5）で間隔を空けるため、その分も加える
function nodeWidth(base: string, dir: string, stats: LineStats | null): number {
  const statsWidth = stats ? statsText(stats).length * 6.8 + 16 : 0;
  return Math.max(64, Math.ceil(Math.max(base.length * 7.6 + statsWidth, dir.length * 5.6) + 22));
}

// dagre が返す経由点をなめらかな曲線にする。2 点なら S 字、3 点以上は中点を通る 2 次ベジェでつなぐ
function edgePath(points: { x: number; y: number }[]): string {
  if (points.length < 2) return '';
  const first = points[0];
  const last = points[points.length - 1];
  if (points.length === 2) {
    const dx = Math.max((last.x - first.x) / 2, 20);
    return `M${first.x},${first.y} C${first.x + dx},${first.y} ${last.x - dx},${last.y} ${last.x},${last.y}`;
  }
  let d = `M${first.x},${first.y}`;
  for (let i = 1; i < points.length - 1; i++) {
    const p = points[i];
    const q = points[i + 1];
    d += ` Q${p.x},${p.y} ${(p.x + q.x) / 2},${(p.y + q.y) / 2}`;
  }
  return `${d} L${last.x},${last.y}`;
}

function buildLayout(
  result: DepsResult,
  changed: Map<string, ChangedFile>,
  relatedScope: RelatedScope,
): GraphLayout {
  // 変更ファイルは常に表示し、関連ファイルは変更ファイルとのディレクトリの近さで絞り込む
  const shownRelated = selectVisibleRelated(
    result.nodes.map((n) => n.path),
    result.edges,
    new Set(changed.keys()),
    relatedScope,
  );
  const visible = result.nodes.filter((n) => changed.has(n.path) || shownRelated.has(n.path));
  const ids = new Set(visible.map((n) => n.path));
  const edges = result.edges.filter((e) => ids.has(e.from) && ids.has(e.to));

  const g = new dagre.graphlib.Graph<GraphLabel, NodeLabel, EdgeLabel>();
  // import 元が左、import 先が右
  g.setGraph({ rankdir: 'LR', nodesep: 14, ranksep: 60, marginx: 16, marginy: 16 });
  g.setDefaultEdgeLabel(() => ({}));
  const labels = new Map<string, { base: string; dir: string; stats: LineStats | null }>();
  for (const n of visible) {
    const { base, dir } = splitPath(n.path);
    const info = changed.get(n.path);
    const counted = info ? countChanges(info.file) : null;
    // 行の増減が無い移動は増減行数を出さない（色で移動と分かる）
    const stats = counted && counted.additions + counted.deletions > 0 ? counted : null;
    const label = { base, dir: shortenDir(dir), stats };
    labels.set(n.path, label);
    g.setNode(n.path, { width: nodeWidth(label.base, label.dir, stats), height: NODE_HEIGHT });
  }
  for (const e of edges) g.setEdge(e.from, e.to);
  dagre.layout(g);

  const nodes: LayoutNode[] = visible.map((n) => {
    const pos = g.node(n.path);
    const info = changed.get(n.path);
    const label = labels.get(n.path) ?? { base: n.path, dir: '', stats: null };
    return {
      id: n.path,
      kind: info?.kind ?? 'related',
      index: info?.index ?? null,
      exists: n.exists,
      base: label.base,
      dir: label.dir,
      stats: label.stats,
      x: pos.x ?? 0,
      y: pos.y ?? 0,
      width: pos.width,
      height: pos.height,
    };
  });
  const nodeById = new Map(nodes.map((n) => [n.id, n]));
  const layoutEdges: LayoutEdge[] = edges.map((e) => {
    const target = nodeById.get(e.to);
    return {
      id: `${e.from}\0${e.to}`,
      from: e.from,
      to: e.to,
      d: edgePath(g.edge(e.from, e.to).points ?? []),
      toDeleted: target ? target.kind === 'delete' || !target.exists : false,
    };
  });
  const { width = 0, height = 0 } = g.graph();
  const changedCount = nodes.filter((n) => n.index !== null).length;
  return {
    nodes,
    edges: layoutEdges,
    width: Math.max(width, 1),
    height: Math.max(height, 1),
    changedCount,
    relatedCount: nodes.length - changedCount,
    relatedTotal: result.nodes.filter((n) => !changed.has(n.path)).length,
  };
}

// クライアント座標を SVG のユーザー座標へ変換する
function toUserPoint(svg: SVGSVGElement, clientX: number, clientY: number) {
  const ctm = svg.getScreenCTM();
  if (!ctm) return null;
  const p = new DOMPoint(clientX, clientY).matrixTransform(ctm.inverse());
  return { x: p.x, y: p.y };
}

export function DependencyGraph({
  targetRef,
  scope,
  files,
  onSelectChangedFile,
  onOpenFile,
}: Props) {
  const [result, setResult] = useState<DepsResult | null>(null);
  // エージェントが登録した変更要約（ファイルパス → 要約）
  const summaries = useSummaries(scope);
  const [requestState, setRequestState] = useState<'idle' | 'copied' | 'failed'>('idle');
  const copyTimer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(copyTimer.current), []);
  const [error, setError] = useState<string | null>(null);
  const [relatedScope, setRelatedScope] = useState<RelatedScope>(DEFAULT_RELATED_SCOPE);
  const [hovered, setHovered] = useState<string | null>(null);
  // クリックで固定した概要パネルの対象ノード
  const [selected, setSelected] = useState<string | null>(null);
  // 画面全体に広げて表示する（Esc で戻す）
  const [maximized, setMaximized] = useState(false);
  useEffect(() => {
    if (!maximized) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setMaximized(false);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [maximized]);

  const changed = useMemo(
    () =>
      new Map<string, ChangedFile>(
        files.map((f, index) => [
          f.name,
          { kind: kindOf(f.type), index, file: f, summary: summarizeFileChange(f) },
        ]),
      ),
    [files],
  );
  const paths = useMemo(() => files.map((f) => f.name), [files]);
  const truncated = paths.length > MAX_FILES;

  useEffect(() => {
    let cancelled = false;
    setResult(null);
    setError(null);
    api
      .deps(targetRef, paths.slice(0, MAX_FILES))
      .then((r) => {
        if (!cancelled) setResult(r);
      })
      .catch((err) => {
        if (!cancelled) setError(err.message);
      });
    return () => {
      cancelled = true;
    };
  }, [targetRef, paths]);

  const layout = useMemo(
    () => (result && result.edges.length > 0 ? buildLayout(result, changed, relatedScope) : null),
    [result, changed, relatedScope],
  );

  // --- 表示領域のサイズとズーム・パン（viewBox の操作） ---

  const graphRef = useRef<HTMLDivElement>(null);
  const svgRef = useRef<SVGSVGElement>(null);
  const [size, setSize] = useState({ width: 0, height: 0 });
  useEffect(() => {
    const el = graphRef.current;
    if (!el) return;
    const observer = new ResizeObserver((entries) => {
      const rect = entries[0]?.contentRect;
      if (rect) setSize({ width: rect.width, height: rect.height });
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  // null は「全体表示」（グラフ全体が収まる viewBox）。グラフや表示領域が変わったら全体表示に戻す。
  // レイアウトが動くとカーソル下の要素が入れ替わって mouseleave が届かないことがあるため、ホバー状態も戻す
  const [viewBox, setViewBox] = useState<ViewBox | null>(null);
  useEffect(() => {
    setViewBox(null);
    setHovered(null);
  }, [layout, maximized]);

  const fitBox = useMemo<ViewBox | null>(() => {
    if (!layout) return null;
    if (size.width === 0 || size.height === 0) {
      return { x: 0, y: 0, w: layout.width, h: layout.height };
    }
    const scale = Math.min(size.width / layout.width, size.height / layout.height, MAX_FIT_SCALE);
    const w = size.width / scale;
    const h = size.height / scale;
    return { x: layout.width / 2 - w / 2, y: layout.height / 2 - h / 2, w, h };
  }, [layout, size]);
  const vb = viewBox ?? fitBox;

  const zoomBy = useCallback(
    (factor: number, center?: { x: number; y: number }) => {
      setViewBox((prev) => {
        const cur = prev ?? fitBox;
        if (!cur || size.width === 0) return prev;
        const scale = size.width / cur.w;
        const next = Math.min(MAX_SCALE, Math.max(MIN_SCALE, scale * factor));
        const f = next / scale;
        const c = center ?? { x: cur.x + cur.w / 2, y: cur.y + cur.h / 2 };
        return {
          x: c.x - (c.x - cur.x) / f,
          y: c.y - (c.y - cur.y) / f,
          w: cur.w / f,
          h: cur.h / f,
        };
      });
    },
    [fitBox, size.width],
  );

  // SVG 上のホイールは修飾キーの有無にかかわらずカーソル位置を中心にしたズームにする
  // （グラフ上ではページをスクロールさせない）。macOS のトラックパッドのピンチは ctrlKey 付きの
  // wheel として届くので同じ経路で扱い、デバイスごとの deltaY の違いは wheelZoomFactor で吸収する。
  // preventDefault が必要なため React の onWheel（passive）ではなく直接登録する
  useEffect(() => {
    const svg = svgRef.current;
    if (!svg) return;
    const onWheel = (e: WheelEvent) => {
      // cancelable でないイベントは、ブラウザが既に別の要素のスクロール（ページスクロール）として
      // 処理を確定したもの。グラフの外で回し始めてページが動き、グラフがカーソルの下に入ってきた
      // ときに届くので、ズームせずスクロールを続けさせる（手を止めて回し直せば新しい操作としてズームになる）
      if (!e.cancelable) return;
      e.preventDefault();
      const center = toUserPoint(svg, e.clientX, e.clientY);
      if (center) zoomBy(wheelZoomFactor(e), center);
    };
    svg.addEventListener('wheel', onWheel, { passive: false });
    return () => svg.removeEventListener('wheel', onWheel);
  }, [zoomBy, layout]);

  const dragRef = useRef<{ x: number; y: number; box: ViewBox; sx: number; sy: number } | null>(
    null,
  );
  const [dragging, setDragging] = useState(false);
  const onPointerDown = (e: ReactPointerEvent<SVGSVGElement>) => {
    if (e.button !== 0 || !vb) return;
    const ctm = e.currentTarget.getScreenCTM();
    if (!ctm) return;
    dragRef.current = { x: e.clientX, y: e.clientY, box: vb, sx: ctm.a, sy: ctm.d };
    e.currentTarget.setPointerCapture(e.pointerId);
    setDragging(true);
  };
  const onPointerMove = (e: ReactPointerEvent<SVGSVGElement>) => {
    const drag = dragRef.current;
    if (!drag) return;
    setViewBox({
      ...drag.box,
      x: drag.box.x - (e.clientX - drag.x) / drag.sx,
      y: drag.box.y - (e.clientY - drag.y) / drag.sy,
    });
  };
  const onPointerUp = (e: ReactPointerEvent<SVGSVGElement>) => {
    if (!dragRef.current) return;
    dragRef.current = null;
    setDragging(false);
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
  };

  // --- ホバー時に接続する辺と隣接ノード以外を薄くする ---

  const highlight = useMemo(() => {
    if (!hovered || !layout) return null;
    const nodes = new Set([hovered]);
    const edges = new Set<string>();
    for (const e of layout.edges) {
      if (e.from === hovered || e.to === hovered) {
        edges.add(e.id);
        nodes.add(e.from);
        nodes.add(e.to);
      }
    }
    return { nodes, edges };
  }, [hovered, layout]);

  const jumpToNode = (node: LayoutNode) => {
    if (node.index !== null) {
      onSelectChangedFile(node.index);
    } else if (node.exists) {
      onOpenFile?.(node.id);
    }
  };

  const onNodeClick = (node: LayoutNode) => {
    setSelected(node.id);
    jumpToNode(node);
  };

  // 概要パネルの対象: ホバー中のノードを優先し、無ければクリックで固定したノード
  const detailId = hovered ?? selected;
  const detailNode = layout?.nodes.find((n) => n.id === detailId) ?? null;

  const unresolvedTitle = result?.unresolved
    .map((u) => `${u.from}: ${u.specifier}`)
    .join('\n');

  // 要約の依頼対象: 要約が無い、または diff が変わって古くなったファイル。すべて揃っていれば全件を再依頼する
  const changedPaths = files.map((f) => f.name);
  const needSummary = changedPaths.filter((p) => {
    const s = summaries.get(p);
    return !s || s.stale;
  });
  const requestTargets = needSummary.length > 0 ? needSummary : changedPaths;
  const freshCount = changedPaths.length - needSummary.length;
  // 依頼文はサーバーが組み立てる（起動元エージェントが起動時に取得するものと同じ）。
  // 未登録・古いものが無ければ、登録済みも含めた全件の再依頼にする
  const copySummaryRequest = async () => {
    try {
      const { request } = await api.summaryRequest(scope, {
        all: needSummary.length === 0,
        limit: 0,
      });
      if (!request) throw new Error('要約を依頼するファイルがありません');
      await navigator.clipboard.writeText(request);
      setRequestState('copied');
    } catch (err) {
      console.error(err);
      setRequestState('failed');
    }
    window.clearTimeout(copyTimer.current);
    copyTimer.current = window.setTimeout(() => setRequestState('idle'), 1500);
  };

  return (
    <div className={`dep-panel${maximized ? ' dep-panel-maximized' : ''}`}>
      <div className="dep-toolbar">
        {layout && (
          <span
            className="dep-counts"
            title={
              layout.relatedCount < layout.relatedTotal
                ? `範囲外の関連ファイル ${layout.relatedTotal - layout.relatedCount} 件を非表示`
                : undefined
            }
          >
            変更ファイル {layout.changedCount} · 関連ファイル {layout.relatedCount}
            {/* 絞り込みで隠れているものがあるときだけ「表示中 / 全体」にする */}
            {layout.relatedCount < layout.relatedTotal && ` / ${layout.relatedTotal}`} · 辺{' '}
            {layout.edges.length}
          </span>
        )}
        {truncated && <span className="hint">最初の {MAX_FILES} ファイルのみ対象</span>}
        {result && result.unresolved.length > 0 && (
          <span className="hint dep-unresolved" title={unresolvedTitle}>
            未解決の import {result.unresolved.length}
          </span>
        )}
        <label className="dep-scope" title="変更ファイルとのディレクトリの近さで関連ファイルを絞り込みます">
          関連ファイル
          <select
            value={relatedScope}
            onChange={(e) => setRelatedScope(e.target.value as RelatedScope)}
          >
            {RELATED_SCOPE_OPTIONS.map((o) => (
              <option key={o.value} value={o.value}>
                {o.label}
              </option>
            ))}
          </select>
        </label>
        <button
          className="btn btn-small dep-request-btn"
          onClick={copySummaryRequest}
          disabled={changedPaths.length === 0}
          title={
            'エージェント（Claude Code 等）に貼り付ける依頼文をコピーします。' +
            '登録された要約は各ノードの概要に表示されます。' +
            `現在 ${freshCount} / ${changedPaths.length} 件が登録済み`
          }
        >
          {requestState === 'copied'
            ? 'コピーしました'
            : requestState === 'failed'
              ? 'コピーできませんでした'
              : `要約を依頼（${requestTargets.length} 件）`}
        </button>
        <ul className="dep-legend">
          {LEGEND_KINDS.map((kind) => (
            <li key={kind} className={`dep-kind-${kind}`}>
              <span className="dep-legend-swatch" />
              {KIND_LABEL[kind]}
            </li>
          ))}
          <li>
            <span className="dep-legend-line" />
            削除ファイルへの参照
          </li>
        </ul>
        <span className="hint">背景ドラッグで移動、ホイールでズーム</span>
        <div className="view-toggle dep-zoom">
          <button onClick={() => zoomBy(ZOOM_STEP)} title="拡大" disabled={!layout}>
            ＋
          </button>
          <button onClick={() => zoomBy(1 / ZOOM_STEP)} title="縮小" disabled={!layout}>
            −
          </button>
          <button onClick={() => setViewBox(null)} title="全体表示" disabled={!layout}>
            全体表示
          </button>
          <button
            onClick={() => setMaximized((m) => !m)}
            title={maximized ? '元のサイズに戻す（Esc）' : '画面全体に表示'}
          >
            {maximized ? '元に戻す' : '最大化'}
          </button>
        </div>
      </div>
      <div className="dep-canvas">
        <div className="dep-graph" ref={graphRef}>
          {error ? (
            <div className="empty-state error">{error}</div>
          ) : result === null ? (
            <div className="empty-state">依存関係を解析中…</div>
          ) : layout === null || vb === null ? (
            <div className="empty-state">
              依存関係を検出できませんでした（対応言語: TypeScript / JavaScript）
            </div>
          ) : (
            <svg
              ref={svgRef}
              className={`dep-svg${dragging ? ' dragging' : ''}`}
              viewBox={`${vb.x} ${vb.y} ${vb.w} ${vb.h}`}
              preserveAspectRatio="xMidYMid meet"
              onPointerDown={onPointerDown}
              onPointerMove={onPointerMove}
              onPointerUp={onPointerUp}
              onPointerCancel={onPointerUp}
              onMouseLeave={() => setHovered(null)}
            >
              <defs>
                <marker
                  id="dep-arrow"
                  viewBox="0 0 10 10"
                  refX="9"
                  refY="5"
                  markerWidth="8"
                  markerHeight="8"
                  markerUnits="userSpaceOnUse"
                  orient="auto"
                >
                  <path className="dep-arrow" d="M0,0 L10,5 L0,10 Z" />
                </marker>
                <marker
                  id="dep-arrow-deleted"
                  viewBox="0 0 10 10"
                  refX="9"
                  refY="5"
                  markerWidth="8"
                  markerHeight="8"
                  markerUnits="userSpaceOnUse"
                  orient="auto"
                >
                  <path className="dep-arrow dep-arrow-deleted" d="M0,0 L10,5 L0,10 Z" />
                </marker>
              </defs>
              <g>
                {layout.edges.map((e) => (
                  <g
                    key={e.id}
                    className={[
                      'dep-edge',
                      e.toDeleted ? 'dep-edge-deleted' : '',
                      highlight && !highlight.edges.has(e.id) ? 'dim' : '',
                    ]
                      .filter(Boolean)
                      .join(' ')}
                  >
                    <title>
                      {e.toDeleted
                        ? `削除されたファイルを参照しています: ${e.from} → ${e.to}`
                        : `${e.from} → ${e.to}`}
                    </title>
                    <path
                      d={e.d}
                      markerEnd={`url(#${e.toDeleted ? 'dep-arrow-deleted' : 'dep-arrow'})`}
                    />
                  </g>
                ))}
              </g>
              <g>
                {layout.nodes.map((n) => {
                  const clickable = n.index !== null || (n.exists && onOpenFile !== undefined);
                  const titleStats = n.stats ? ` ${statsText(n.stats)}` : '';
                  const headline = changed.get(n.id)?.summary.headline;
                  return (
                    <g
                      key={n.id}
                      className={[
                        'dep-node',
                        `dep-kind-${n.kind}`,
                        n.index !== null ? 'dep-node-changed' : '',
                        n.id === selected ? 'dep-node-selected' : '',
                        clickable ? 'clickable' : '',
                        highlight && !highlight.nodes.has(n.id) ? 'dim' : '',
                      ]
                        .filter(Boolean)
                        .join(' ')}
                      transform={`translate(${n.x - n.width / 2},${n.y - n.height / 2})`}
                      // ノード上から背景ドラッグを始めない
                      onPointerDown={(e) => e.stopPropagation()}
                      onClick={() => onNodeClick(n)}
                      onMouseEnter={() => setHovered(n.id)}
                      onMouseLeave={() => setHovered(null)}
                    >
                      <title>
                        {`${n.id}\n${KIND_LABEL[n.kind]}${titleStats}${headline ? `\n${headline}` : ''}`}
                      </title>
                      <rect width={n.width} height={n.height} rx={6} ry={6} />
                      <text x={10} y={n.dir ? 16 : n.height / 2 + 4}>
                        <tspan className="dep-node-base">{n.base}</tspan>
                        {n.stats && (
                          <>
                            <tspan className="dep-node-stat-add" dx={8}>
                              +{n.stats.additions}
                            </tspan>
                            <tspan className="dep-node-stat-del" dx={5}>
                              −{n.stats.deletions}
                            </tspan>
                          </>
                        )}
                      </text>
                      {n.dir && (
                        <text className="dep-node-dir" x={10} y={30}>
                          {n.dir}
                        </text>
                      )}
                    </g>
                  );
                })}
              </g>
            </svg>
          )}
        </div>
        {layout && result && (
          <aside className="dep-detail">
            {detailNode ? (
              <NodeDetail
                node={detailNode}
                changed={changed.get(detailNode.id) ?? null}
                summary={summaries.get(detailNode.id) ?? null}
                result={result}
                layout={layout}
                onSelect={setSelected}
                onJump={jumpToNode}
                onOpenFile={onOpenFile}
              />
            ) : (
              <GraphOverview
                layout={layout}
                changed={changed}
                summaries={summaries}
                onSelect={setSelected}
              />
            )}
          </aside>
        )}
      </div>
    </div>
  );
}

// ---------- 概要パネル ----------

function NodeDetail({
  node,
  changed,
  summary,
  result,
  layout,
  onSelect,
  onJump,
  onOpenFile,
}: {
  node: LayoutNode;
  changed: ChangedFile | null;
  summary: SummaryItem | null;
  result: DepsResult;
  layout: GraphLayout;
  onSelect: (id: string) => void;
  onJump: (node: LayoutNode) => void;
  onOpenFile?: (path: string) => void;
}) {
  const nodeById = new Map(layout.nodes.map((n) => [n.id, n]));
  const existsByPath = new Map(result.nodes.map((n) => [n.path, n.exists]));
  // 隣接ファイルは表示中の辺ではなくサーバーの結果全体から拾い、
  // 絞り込みでグラフから隠れているものも「範囲外」として示せるようにする
  const neighbors = (paths: string[]) => {
    const shown: LayoutNode[] = [];
    const hidden: HiddenNeighbor[] = [];
    for (const p of paths) {
      const n = nodeById.get(p);
      if (n) shown.push(n);
      else hidden.push({ path: p, exists: existsByPath.get(p) ?? false });
    }
    return { shown, hidden };
  };
  const imports = neighbors(result.edges.filter((e) => e.from === node.id).map((e) => e.to));
  const importedBy = neighbors(result.edges.filter((e) => e.to === node.id).map((e) => e.from));
  const canOpenFile = onOpenFile !== undefined;
  const file = changed?.file ?? null;
  const badge = file ? (TYPE_BADGE[file.type] ?? TYPE_BADGE.change) : null;
  const stats = file ? countChanges(file) : null;
  const renamed = file && file.prevName && file.prevName !== file.name ? file.prevName : null;
  const hunks = file?.hunks ?? [];

  return (
    <div className="dep-detail-body">
      <div className="dep-detail-header">
        {badge ? (
          <span className={`badge ${badge.className}`}>{badge.label}</span>
        ) : (
          <span className="badge dep-badge-related">関連ファイル</span>
        )}
        {changed ? (
          <button className="btn btn-small" onClick={() => onJump(node)}>
            diff を開く
          </button>
        ) : (
          node.exists &&
          canOpenFile && (
            <button className="btn btn-small" onClick={() => onJump(node)}>
              ファイルを開く
            </button>
          )
        )}
      </div>
      <div className="dep-detail-path">
        {renamed && <span className="muted">{renamed} → </span>}
        {node.id}
      </div>
      {stats ? (
        <div className="dep-detail-stats">
          <span className="stat-add">+{stats.additions}</span>
          <span className="stat-del">−{stats.deletions}</span>
          <span className="muted">{hunks.length} ハンク</span>
        </div>
      ) : (
        <div className="muted">{node.exists ? 'この diff では変更されていません' : 'ref 上に存在しません'}</div>
      )}
      {changed && (
        <>
          <h4>要約</h4>
          {summary ? (
            <AgentSummary summary={summary} />
          ) : (
            <div className="muted">
              未登録です。ツールバーの「要約を依頼」で依頼文をコピーし、エージェントに登録してもらえます
            </div>
          )}
          {/* ルールベースの抽出結果。エージェントの要約があるときは折りたたむ */}
          <details className="dep-detail-auto" open={!summary}>
            <summary>変更要素（自動抽出）</summary>
            <div className="dep-detail-headline">{changed.summary.headline}</div>
            {changed.summary.items.length > 0 && (
              <ul className="dep-detail-items">
                {changed.summary.items.map((item) => (
                  <li key={item.label}>{formatItem(item)}</li>
                ))}
              </ul>
            )}
          </details>
        </>
      )}
      {hunks.length > 0 && (
        <>
          <h4>変更箇所</h4>
          <ul className="dep-detail-list">
            {hunks.slice(0, MAX_DETAIL_HUNKS).map((h, i) => {
              // 削除ファイルは新しい側の行が無いので、変更前の行番号で示す
              const start = file?.type === 'deleted' ? h.deletionStart : h.additionStart;
              const count = file?.type === 'deleted' ? h.deletionCount : h.additionCount;
              const end = Math.max(start, start + count - 1);
              return (
                <li key={i}>
                  <code className="dep-detail-lines">
                    L{start}
                    {end !== start && `–${end}`}
                  </code>
                  <span className="dep-detail-stat">
                    <span className="stat-add">+{h.additionLines}</span>
                    <span className="stat-del">−{h.deletionLines}</span>
                  </span>
                  {h.hunkContext && (
                    <span className="dep-detail-context" title={h.hunkContext}>
                      {h.hunkContext}
                    </span>
                  )}
                </li>
              );
            })}
          </ul>
          {hunks.length > MAX_DETAIL_HUNKS && (
            <div className="muted">ほか {hunks.length - MAX_DETAIL_HUNKS} 件</div>
          )}
        </>
      )}
      <NodeList title="import 先" {...imports} onSelect={onSelect} onOpenFile={onOpenFile} />
      <NodeList title="import 元" {...importedBy} onSelect={onSelect} onOpenFile={onOpenFile} />
    </div>
  );
}

// エージェントが登録した要約。登録後に diff が変わっていれば注意を添える
function AgentSummary({ summary }: { summary: SummaryItem }) {
  return (
    <div className="dep-summary">
      <div className="dep-summary-meta">
        <span className="badge badge-author">{summary.author}</span>
        {summary.stale && (
          <span className="badge badge-stale" title="登録後に diff が変わっています">
            diff 更新あり
          </span>
        )}
        <span className="muted">{new Date(summary.updatedAt).toLocaleString('ja-JP')}</span>
      </div>
      <div className="dep-summary-body">{summary.body}</div>
    </div>
  );
}

// 隣接ファイルの一覧。グラフ内のノードはクリックでその概要に切り替え、
// 絞り込みで隠れているものは「範囲外」にたたんで列挙する（ノードが無いので概要には切り替えられない）
function NodeList({
  title,
  shown,
  hidden,
  onSelect,
  onOpenFile,
}: {
  title: string;
  shown: LayoutNode[];
  hidden: HiddenNeighbor[];
  onSelect: (id: string) => void;
  onOpenFile?: (path: string) => void;
}) {
  return (
    <>
      <h4>
        {title} <span className="muted">{shown.length}</span>
      </h4>
      {shown.length === 0 ? (
        <div className="muted">なし（グラフ内）</div>
      ) : (
        <ul className="dep-detail-list">
          {shown.map((n) => (
            <li key={n.id} className={`dep-kind-${n.kind}`}>
              <span className="dep-legend-swatch" />
              <button className="link-btn dep-detail-link" onClick={() => onSelect(n.id)} title={n.id}>
                {n.base}
              </button>
              {n.dir && <span className="muted dep-detail-dir">{n.dir}</span>}
            </li>
          ))}
        </ul>
      )}
      {hidden.length > 0 && (
        <details className="dep-detail-hidden">
          <summary>範囲外 {hidden.length} 件</summary>
          <ul className="dep-detail-list">
            {hidden.map((h) => {
              const { base, dir } = splitPath(h.path);
              return (
                <li key={h.path} className="dep-kind-related">
                  <span className="dep-legend-swatch" />
                  {h.exists && onOpenFile ? (
                    <button
                      className="link-btn dep-detail-link"
                      onClick={() => onOpenFile(h.path)}
                      title={`${h.path}（ファイルを開く）`}
                    >
                      {base}
                    </button>
                  ) : (
                    <span className="dep-detail-link" title={h.path}>
                      {base}
                    </span>
                  )}
                  {dir && <span className="muted dep-detail-dir">{shortenDir(dir)}</span>}
                </li>
              );
            })}
          </ul>
        </details>
      )}
    </>
  );
}

// ノードが選ばれていないときの全体概要
function GraphOverview({
  layout,
  changed,
  summaries,
  onSelect,
}: {
  layout: GraphLayout;
  changed: Map<string, ChangedFile>;
  summaries: Map<string, SummaryItem>;
  onSelect: (id: string) => void;
}) {
  const changedNodes = layout.nodes.filter((n) => n.index !== null);
  const summarized = changedNodes.filter((n) => summaries.has(n.id)).length;
  const kindCounts = LEGEND_KINDS.filter((k) => k !== 'related').map((kind) => ({
    kind,
    count: changedNodes.filter((n) => n.kind === kind).length,
  }));
  const totals = changedNodes.reduce(
    (acc, n) => {
      const info = changed.get(n.id);
      const s = info ? countChanges(info.file) : { additions: 0, deletions: 0 };
      return { additions: acc.additions + s.additions, deletions: acc.deletions + s.deletions };
    },
    { additions: 0, deletions: 0 },
  );
  return (
    <div className="dep-detail-body">
      <div className="muted">ノードにカーソルを合わせるかクリックすると、そのファイルの変更の概要を表示します</div>
      <h4>
        変更ファイル{' '}
        <span className="muted">
          要約 {summarized} / {changedNodes.length} 件
        </span>
      </h4>
      <div className="dep-detail-stats">
        <span className="stat-add">+{totals.additions}</span>
        <span className="stat-del">−{totals.deletions}</span>
        {kindCounts
          .filter((k) => k.count > 0)
          .map((k) => (
            <span key={k.kind} className={`dep-kind-${k.kind} dep-detail-kind`}>
              <span className="dep-legend-swatch" />
              {KIND_LABEL[k.kind]} {k.count}
            </span>
          ))}
      </div>
      <ul className="dep-detail-list dep-detail-files">
        {changedNodes.map((n) => {
          const headline = changed.get(n.id)?.summary.headline;
          const summary = summaries.get(n.id);
          return (
            <li key={n.id} className={`dep-kind-${n.kind}`}>
              <span className="dep-legend-swatch" />
              <div className="dep-detail-entry">
                <div className="dep-detail-entry-row">
                  <button
                    className="link-btn dep-detail-link"
                    onClick={() => onSelect(n.id)}
                    title={n.id}
                  >
                    {n.base}
                  </button>
                  {n.stats && (
                    <span className="dep-detail-stat">
                      <span className="stat-add">+{n.stats.additions}</span>
                      <span className="stat-del">−{n.stats.deletions}</span>
                    </span>
                  )}
                </div>
                {summary ? (
                  <div className="dep-summary-body dep-summary-inline">
                    {summary.stale && (
                      <span className="badge badge-stale" title="登録後に diff が変わっています">
                        diff 更新あり
                      </span>
                    )}
                    {summary.body}
                  </div>
                ) : (
                  headline && (
                    <div className="dep-detail-headline muted" title={headline}>
                      {headline}
                    </div>
                  )
                )}
              </div>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
