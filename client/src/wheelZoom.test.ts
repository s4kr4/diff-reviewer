import { describe, expect, it } from 'vitest';
import {
  MAX_WHEEL_ZOOM_FACTOR,
  WHEEL_NOTCH_PIXELS,
  ZOOM_STEP,
  wheelDeltaPixels,
  wheelZoomFactor,
} from './wheelZoom';

const wheel = (deltaY: number, deltaMode = 0) => ({ deltaY, deltaMode, ctrlKey: false });
const pinch = (deltaY: number) => ({ deltaY, deltaMode: 0, ctrlKey: true });

describe('wheelDeltaPixels', () => {
  it('ピクセル単位はそのまま返す', () => {
    expect(wheelDeltaPixels(100, 0)).toBe(100);
    expect(wheelDeltaPixels(-7.5, 0)).toBe(-7.5);
  });

  it('行単位は 3 行で 1 ノッチ分のピクセルになる', () => {
    expect(wheelDeltaPixels(3, 1)).toBeCloseTo(WHEEL_NOTCH_PIXELS);
    expect(wheelDeltaPixels(-3, 1)).toBeCloseTo(-WHEEL_NOTCH_PIXELS);
  });

  it('ページ単位は 1 ノッチより大きいピクセルになる', () => {
    expect(wheelDeltaPixels(1, 2)).toBeGreaterThan(WHEEL_NOTCH_PIXELS);
  });
});

describe('wheelZoomFactor', () => {
  it('マウスホイール 1 ノッチ（100px）でボタンと同じ ZOOM_STEP 倍になる', () => {
    expect(wheelZoomFactor(wheel(-WHEEL_NOTCH_PIXELS))).toBeCloseTo(ZOOM_STEP);
    expect(wheelZoomFactor(wheel(WHEEL_NOTCH_PIXELS))).toBeCloseTo(1 / ZOOM_STEP);
  });

  it('手前に回すと縮小、奥に回すと拡大になる', () => {
    expect(wheelZoomFactor(wheel(40))).toBeLessThan(1);
    expect(wheelZoomFactor(wheel(-40))).toBeGreaterThan(1);
  });

  it('deltaY が 0 なら倍率は変わらない', () => {
    expect(wheelZoomFactor(wheel(0))).toBe(1);
    expect(wheelZoomFactor(pinch(0))).toBe(1);
  });

  it('トラックパッドの小さな deltaY は数 % の変化にとどまり、積み上げると 1 ノッチ分に一致する', () => {
    const step = wheelZoomFactor(wheel(-10));
    expect(step).toBeGreaterThan(1);
    expect(step).toBeLessThan(1.05);
    // -10px × 10 回 = -100px（1 ノッチ）
    expect(step ** 10).toBeCloseTo(ZOOM_STEP);
  });

  it('行単位（Firefox）の 1 ノッチ 3 行も ZOOM_STEP 倍になる', () => {
    expect(wheelZoomFactor(wheel(-3, 1))).toBeCloseTo(ZOOM_STEP);
  });

  it('1 イベントあたりの倍率は上限で丸められる', () => {
    expect(wheelZoomFactor(wheel(-5000))).toBe(MAX_WHEEL_ZOOM_FACTOR);
    expect(wheelZoomFactor(wheel(5000))).toBe(1 / MAX_WHEEL_ZOOM_FACTOR);
    expect(wheelZoomFactor(wheel(-1, 2))).toBe(MAX_WHEEL_ZOOM_FACTOR);
    expect(wheelZoomFactor(pinch(-1000))).toBe(MAX_WHEEL_ZOOM_FACTOR);
  });

  it('ピンチは Chrome の deltaY = -100 ln(s) をそのまま倍率 s に戻す', () => {
    expect(wheelZoomFactor(pinch(-100 * Math.log(1.1)))).toBeCloseTo(1.1);
    expect(wheelZoomFactor(pinch(100 * Math.log(1.1)))).toBeCloseTo(1 / 1.1);
  });

  it('同じ deltaY ならピンチの方が素のホイールより大きく変化する', () => {
    expect(wheelZoomFactor(pinch(-10))).toBeGreaterThan(wheelZoomFactor(wheel(-10)));
  });

  it('deltaY が数値でなければ倍率を変えない', () => {
    expect(wheelZoomFactor(wheel(Number.NaN))).toBe(1);
    expect(wheelZoomFactor(wheel(Number.POSITIVE_INFINITY))).toBe(1);
  });
});
