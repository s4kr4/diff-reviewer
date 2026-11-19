import { describe, expect, it } from 'vitest';
import { annotationSlotsKey, annotationsFromSlotsKey } from './commentAnnotations';

describe('annotationSlotsKey', () => {
  it('コメントもフォームも無ければ空文字になる', () => {
    expect(annotationSlotsKey([], null)).toBe('');
  });

  it('side と行の組を、side・行番号の順に並べる', () => {
    const key = annotationSlotsKey(
      [
        { side: 'new', line: 10 },
        { side: 'old', line: 3 },
        { side: 'new', line: 2 },
      ],
      null,
    );
    expect(key).toBe('new:2,new:10,old:3');
  });

  it('同じ行のコメント（返信など）が増えてもキーは変わらない', () => {
    const before = annotationSlotsKey([{ side: 'new', line: 5 }], null);
    const after = annotationSlotsKey(
      [
        { side: 'new', line: 5 },
        { side: 'new', line: 5 },
      ],
      null,
    );
    expect(after).toBe(before);
  });

  it('コメントの並び順が変わってもキーは変わらない', () => {
    const a = annotationSlotsKey(
      [
        { side: 'old', line: 1 },
        { side: 'new', line: 7 },
      ],
      null,
    );
    const b = annotationSlotsKey(
      [
        { side: 'new', line: 7 },
        { side: 'old', line: 1 },
      ],
      null,
    );
    expect(b).toBe(a);
  });

  it('フォームを開いた行にコメントが付いても、フォームを閉じてもキーは変わらない', () => {
    const formOnly = annotationSlotsKey([], { side: 'new', line: 8 });
    const formAndComment = annotationSlotsKey([{ side: 'new', line: 8 }], { side: 'new', line: 8 });
    const commentOnly = annotationSlotsKey([{ side: 'new', line: 8 }], null);
    expect(formAndComment).toBe(formOnly);
    expect(commentOnly).toBe(formOnly);
  });

  it('コメントの無い行でフォームを開くとキーが変わる', () => {
    const before = annotationSlotsKey([{ side: 'new', line: 8 }], null);
    const after = annotationSlotsKey([{ side: 'new', line: 8 }], { side: 'new', line: 9 });
    expect(after).not.toBe(before);
  });

  it('同じ行番号でも side が違えば別の枠として扱う', () => {
    expect(
      annotationSlotsKey(
        [
          { side: 'old', line: 4 },
          { side: 'new', line: 4 },
        ],
        null,
      ),
    ).toBe('new:4,old:4');
  });
});

describe('annotationsFromSlotsKey', () => {
  it('空のキーからは空の配列を返す', () => {
    expect(annotationsFromSlotsKey('')).toEqual([]);
  });

  it('キーの各枠を @pierre/diffs の annotation に変換する', () => {
    expect(annotationsFromSlotsKey('new:2,old:3')).toEqual([
      { side: 'additions', lineNumber: 2, metadata: { side: 'new', line: 2 } },
      { side: 'deletions', lineNumber: 3, metadata: { side: 'old', line: 3 } },
    ]);
  });

  it('annotationSlotsKey で作ったキーを往復できる', () => {
    const key = annotationSlotsKey(
      [
        { side: 'new', line: 120 },
        { side: 'old', line: 15 },
      ],
      { side: 'new', line: 7 },
    );
    expect(annotationsFromSlotsKey(key).map((a) => a.metadata)).toEqual([
      { side: 'new', line: 7 },
      { side: 'new', line: 120 },
      { side: 'old', line: 15 },
    ]);
  });
});
