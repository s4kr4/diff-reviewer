import { useLayoutEffect, useRef, type MutableRefObject, type RefObject } from 'react';

// 再構築の直前に記録した、スクロールコンテナとその位置
export interface ScrollSnapshot {
  scroller: HTMLElement;
  scrollTop: number;
}

// 要素から最も近い、縦にスクロールする祖先を探す
function findScrollContainer(el: HTMLElement): HTMLElement | null {
  for (let node = el.parentElement; node; node = node.parentElement) {
    const { overflowY } = getComputedStyle(node);
    if (overflowY === 'auto' || overflowY === 'scroll') return node;
  }
  return null;
}

interface GuardProps {
  // 再構築のきっかけになる値。参照が変わるたびに記録し直す
  trigger: unknown;
  cardRef: RefObject<HTMLElement>;
  snapshotRef: MutableRefObject<ScrollSnapshot | null>;
}

// FileDiff の直前に置く。FileDiff は自身のレイアウト効果の中で diff の DOM を同期的に作り直すため、
// 兄弟のうち先に並べたこのコンポーネントの効果が、その直前に走る。
// WebKit は container-type: inline-size の配下を一括で書き換えると、祖先のスクロール位置を
// 切り詰めることがある（bugs.webkit.org 308027）。カードの高さを固定してスクロール領域が
// 一時的に縮まないようにし、位置も記録しておく
export function RebuildScrollGuard({ trigger, cardRef, snapshotRef }: GuardProps) {
  const mounted = useRef(false);
  useLayoutEffect(() => {
    // 初回は diff を新しく描くだけで、守るべきスクロール位置が無い
    if (!mounted.current) {
      mounted.current = true;
      return;
    }
    const card = cardRef.current;
    if (!card) return;
    const scroller = findScrollContainer(card);
    if (!scroller) return;
    snapshotRef.current = { scroller, scrollTop: scroller.scrollTop };
    card.style.minHeight = `${card.offsetHeight}px`;
  }, [trigger, cardRef, snapshotRef]);
  return null;
}

// RebuildScrollGuard を置いたカード側で呼ぶ。親のレイアウト効果は子の効果の後、
// つまり FileDiff の再構築の直後に走るので、そこでスクロール位置を戻す
export function useRestoreScrollAfterRebuild(
  trigger: unknown,
  cardRef: RefObject<HTMLElement>,
  snapshotRef: MutableRefObject<ScrollSnapshot | null>,
): void {
  useLayoutEffect(() => {
    const snapshot = snapshotRef.current;
    if (!snapshot) return;
    snapshotRef.current = null;
    // scrollTop の読み取りでレイアウトが確定する。高さを固定している間に確定させる必要がある
    if (snapshot.scroller.scrollTop !== snapshot.scrollTop) {
      snapshot.scroller.scrollTop = snapshot.scrollTop;
    }
    const card = cardRef.current;
    // 高さの固定は描画後に外す。内容が短くなった場合は 1 フレームだけ高さが残る
    const frame = requestAnimationFrame(() => {
      if (card) card.style.minHeight = '';
    });
    return () => {
      cancelAnimationFrame(frame);
      if (card) card.style.minHeight = '';
    };
  }, [trigger, cardRef, snapshotRef]);
}
