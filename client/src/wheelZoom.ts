// 依存関係グラフのホイールズーム。wheel イベント 1 回分を「表示倍率に掛ける係数」に換算する。
// 入力デバイス（マウスホイール / トラックパッドのスクロール / ピンチ）ごとに deltaY の
// 大きさと単位が違うため、その吸収をここにまとめ、ブラウザ無しでテストできるようにしている

// ＋ / − ボタン 1 回の倍率。マウスホイール 1 ノッチもこれに揃える
export const ZOOM_STEP = 1.25;

// マウスホイール 1 ノッチ分の deltaY（deltaMode 0 = ピクセル）。Chrome / Edge は 1 ノッチを 100px で届ける。
// macOS のマウスは OS の加速で回し方により小さい値も大きい値も来るが、その分だけ倍率が変わるので問題ない
export const WHEEL_NOTCH_PIXELS = 100;

// deltaMode 1（行）のとき 1 行をいくつのピクセル相当とみなすか。
// Firefox（Windows / Linux）は 1 ノッチを 3 行で届けるので、3 行 = 1 ノッチになるようにする
export const WHEEL_LINE_PIXELS = WHEEL_NOTCH_PIXELS / 3;

// deltaMode 2（ページ）のとき 1 ページをいくつのピクセル相当とみなすか。
// ほとんど届かないので大きめに見積もり、実際の倍率は MAX_WHEEL_ZOOM_FACTOR で丸められる
export const WHEEL_PAGE_PIXELS = WHEEL_NOTCH_PIXELS * 8;

// 1 イベントあたりの倍率は exp(-deltaPx * rate)。rate は deltaY 1px あたりの倍率の自然対数で、
// 加算で積み上がる deltaY を乗算で積み上がる倍率に対応づける。
// 素のホイール: 1 ノッチ（WHEEL_NOTCH_PIXELS）でちょうど ZOOM_STEP 倍になる。
//   トラックパッドの 2 本指スクロールは数 px の deltaY が連続して届くので、1 回あたり数 % ずつ滑らかに変わる
export const WHEEL_ZOOM_RATE = Math.log(ZOOM_STEP) / WHEEL_NOTCH_PIXELS;
// ピンチ（ctrlKey 付き wheel）: Chrome はピンチの倍率 s を deltaY = -100 * ln(s) で届けるため、
//   exp(-deltaY / 100) にすると指の開き具合と同じ倍率になる（以前からの係数）。
//   deltaY が数 px と小さいので、素のホイールと同じ rate では遅すぎる
export const PINCH_ZOOM_RATE = 1 / 100;

// 1 イベントあたりの倍率の上限（縮小側は逆数）。OS の加速で大きな deltaY が来ても一気に飛ばないようにする
export const MAX_WHEEL_ZOOM_FACTOR = 1.5;

// WheelEvent のうち換算に使うプロパティ
export interface WheelInput {
  deltaY: number;
  // WheelEvent.deltaMode: 0 = ピクセル、1 = 行、2 = ページ
  deltaMode: number;
  // macOS のトラックパッドのピンチは ctrlKey 付きの wheel として届く
  ctrlKey: boolean;
}

// deltaY を deltaMode にかかわらずピクセル相当にそろえる
export function wheelDeltaPixels(deltaY: number, deltaMode: number): number {
  switch (deltaMode) {
    case 1:
      return deltaY * WHEEL_LINE_PIXELS;
    case 2:
      return deltaY * WHEEL_PAGE_PIXELS;
    default:
      return deltaY;
  }
}

// wheel イベント 1 回分で表示倍率に掛ける係数（1 より大きければ拡大、小さければ縮小）
export function wheelZoomFactor(e: WheelInput): number {
  const deltaPx = wheelDeltaPixels(e.deltaY, e.deltaMode);
  if (!Number.isFinite(deltaPx)) return 1;
  const rate = e.ctrlKey ? PINCH_ZOOM_RATE : WHEEL_ZOOM_RATE;
  const factor = Math.exp(-deltaPx * rate);
  return Math.min(MAX_WHEEL_ZOOM_FACTOR, Math.max(1 / MAX_WHEEL_ZOOM_FACTOR, factor));
}
