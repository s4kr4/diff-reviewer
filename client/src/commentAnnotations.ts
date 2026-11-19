import type { DiffLineAnnotation } from '@pierre/diffs';

// annotation の metadata に載せる、コメント位置の識別子
export interface AnnotationMeta {
  side: 'old' | 'new';
  line: number;
}

const SLOT_SEPARATOR = ',';

function toPierreSide(side: 'old' | 'new'): 'deletions' | 'additions' {
  return side === 'old' ? 'deletions' : 'additions';
}

// コメントとフォームが占める枠（side と行の組）の集合を表すキー。
// 重複を除いて並び順を固定するので、枠の集合が同じなら常に同じ文字列になる
export function annotationSlotsKey(
  comments: readonly AnnotationMeta[],
  formTarget: AnnotationMeta | null,
): string {
  const slots = new Map<string, AnnotationMeta>();
  const add = ({ side, line }: AnnotationMeta) => {
    slots.set(`${side}:${line}`, { side, line });
  };
  for (const c of comments) add(c);
  if (formTarget) add(formTarget);
  return [...slots.values()]
    .sort((a, b) => (a.side === b.side ? a.line - b.line : a.side < b.side ? -1 : 1))
    .map((s) => `${s.side}:${s.line}`)
    .join(SLOT_SEPARATOR);
}

// annotationSlotsKey のキーから、@pierre/diffs に渡す annotation の配列を作る
export function annotationsFromSlotsKey(key: string): DiffLineAnnotation<AnnotationMeta>[] {
  if (key === '') return [];
  return key.split(SLOT_SEPARATOR).map((slot) => {
    const [sideText, lineText] = slot.split(':');
    const side = sideText === 'old' ? 'old' : 'new';
    const line = Number(lineText);
    return { side: toPierreSide(side), lineNumber: line, metadata: { side, line } };
  });
}
