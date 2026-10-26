import { describe, expect, it } from 'vitest';
import { processPatch } from '@pierre/diffs';
import { changedLines, contextName, summarizeFileChange } from './changeSummary';

// 変更前後の内容から patch 文字列を組み立てて FileDiffMetadata にする
function fileDiff(
  name: string,
  before: string[] | null,
  after: string[] | null,
  options: { prevName?: string; context?: string } = {},
) {
  const oldName = options.prevName ?? name;
  const pureRename =
    before !== null && after !== null && before.join('\n') === after.join('\n');
  const header = [
    `diff --git a/${oldName} b/${name}`,
    ...(options.prevName
      ? [`similarity index ${pureRename ? 100 : 90}%`, `rename from ${oldName}`, `rename to ${name}`]
      : []),
    ...(before === null ? ['new file mode 100644'] : []),
    ...(after === null ? ['deleted file mode 100644'] : []),
    // 純粋なリネームでは git は --- / +++ とハンクを出力しない
    ...(pureRename
      ? []
      : [
          `--- ${before === null ? '/dev/null' : `a/${oldName}`}`,
          `+++ ${after === null ? '/dev/null' : `b/${name}`}`,
        ]),
  ];
  const body: string[] = [];
  if (!pureRename) {
    const oldLines = before ?? [];
    const newLines = after ?? [];
    body.push(
      `@@ -${oldLines.length ? 1 : 0},${oldLines.length} +${newLines.length ? 1 : 0},${newLines.length} @@${options.context ? ` ${options.context}` : ''}`,
    );
    // 共通の先頭行を文脈、残りを削除 → 追加として並べる
    let common = 0;
    while (common < oldLines.length && common < newLines.length && oldLines[common] === newLines[common]) {
      common++;
    }
    for (let i = 0; i < common; i++) body.push(` ${oldLines[i]}`);
    for (let i = common; i < oldLines.length; i++) body.push(`-${oldLines[i]}`);
    for (let i = common; i < newLines.length; i++) body.push(`+${newLines[i]}`);
  }
  const { files } = processPatch(`${[...header, ...body].join('\n')}\n`);
  return files[0];
}

describe('changedLines', () => {
  it('追加行と削除行だけを取り出し、文脈行は含めない', () => {
    const file = fileDiff('a.ts', ['keep', 'old'], ['keep', 'new1', 'new2']);
    expect(changedLines(file)).toEqual({ added: ['new1', 'new2'], removed: ['old'] });
  });
});

describe('contextName', () => {
  it('宣言行から識別子を取り出す', () => {
    expect(contextName('export function DiffPage({ patch }: Props) {')).toBe('DiffPage');
    expect(contextName('  const scrollToFile = useCallback(() => {')).toBe('scrollToFile');
    expect(contextName('export const api = {')).toBe('api');
    expect(contextName('  render() {')).toBe('render');
    expect(contextName('.dep-panel {')).toBe('.dep-panel');
    expect(contextName('   ')).toBeNull();
  });

  it('キーワードや括弧で始まる文脈は捨てる', () => {
    expect(contextName('import {')).toBeNull();
    expect(contextName('  return (')).toBeNull();
    expect(contextName('} else {')).toBeNull();
    expect(contextName('  if (files.length === 0) {')).toBeNull();
  });
});

describe('summarizeFileChange (TypeScript / JavaScript)', () => {
  it('import の追加・削除・変更を要約する', () => {
    const file = fileDiff(
      'src/a.ts',
      ["import { a } from './a';", "import { b } from './b';", "import { c } from './c';"],
      ["import { a } from './a';", "import { b, b2 } from './b';", "import { d } from './d';"],
    );
    const { items, headline } = summarizeFileChange(file);
    expect(items).toEqual([
      { label: 'import 追加', names: ['./d'] },
      { label: 'import 削除', names: ['./c'] },
      { label: 'import 変更', names: ['./b'] },
    ]);
    expect(headline).toBe('import 追加: ./d · import 削除: ./c · import 変更: ./b');
  });

  it('トップレベルの宣言の追加・削除・変更を種別ごとにまとめる', () => {
    const file = fileDiff(
      'src/a.ts',
      ['export function removed() {}', 'export const keep = 1;', 'interface Old {}'],
      [
        'export function added() {}',
        'export const keep = 2;',
        'export class Box {}',
        'type Alias = string;',
        'export default async function main() {}',
      ],
    );
    const { items } = summarizeFileChange(file);
    expect(items).toEqual([
      { label: '関数追加', names: ['added', 'main'] },
      { label: 'クラス追加', names: ['Box'] },
      { label: '型追加', names: ['Alias'] },
      { label: '関数削除', names: ['removed'] },
      { label: '型削除', names: ['Old'] },
      { label: '変数変更', names: ['keep'] },
    ]);
  });

  it('React の state と JSX 要素の追加を検出し、型引数は要素とみなさない', () => {
    const file = fileDiff(
      'src/App.tsx',
      ['  return <div />;'],
      [
        '  const [open, setOpen] = useState(false);',
        '  const [box, setBox] = useState<ViewBox | null>(null);',
        '  const map = new Map<string, Node>();',
        '  return <div>{open && <Panel />}<Foo.Bar /></div>;',
      ],
    );
    const { items } = summarizeFileChange(file);
    expect(items).toEqual([
      { label: 'state 追加', names: ['open', 'box'] },
      { label: '要素追加', names: ['Panel', 'Foo.Bar'] },
    ]);
  });

  it('ハンクの文脈から変更された関数を要約し、追加・削除した宣言は重複させない', () => {
    const file = fileDiff('src/a.ts', ['  const x = 1;'], ['  const x = 2;', '  const y = 3;'], {
      context: 'export function DiffPage({ patch }: Props) {',
    });
    const { items, headline } = summarizeFileChange(file);
    expect(items).toEqual([{ label: '変更', names: ['DiffPage'] }]);
    expect(headline).toBe('変更: DiffPage');
  });

  it('新規ファイルは行数と主な追加内容を見出しにする', () => {
    const file = fileDiff('src/new.ts', null, [
      "import x from './x';",
      'export function one() {}',
      'export function two() {}',
      'export function three() {}',
    ]);
    const { headline } = summarizeFileChange(file);
    expect(headline).toBe('新規追加（4 行）: import 追加: ./x');
  });

  it('削除ファイル・純粋な移動・移動 + 変更の見出し', () => {
    expect(summarizeFileChange(fileDiff('gone.ts', ['a', 'b'], null)).headline).toBe('削除（2 行）');
    expect(
      summarizeFileChange(fileDiff('b.ts', ['same'], ['same'], { prevName: 'a.ts' })).headline,
    ).toBe('移動のみ（内容の変更なし）');
    expect(
      summarizeFileChange(fileDiff('b.ts', ['const a = 1;'], ['const a = 2;'], { prevName: 'a.ts' }))
        .headline,
    ).toBe('移動 + 変数変更: a');
  });

  it('要約できる要素が無ければ増減行数を見出しにする', () => {
    const file = fileDiff('src/a.ts', ['  foo();'], ['  bar();', '  baz();']);
    expect(summarizeFileChange(file)).toEqual({ headline: '+2 −1 行', items: [] });
  });
});

describe('summarizeFileChange (その他の形式)', () => {
  it('CSS はセレクタと CSS 変数の追加・削除を要約する', () => {
    const file = fileDiff(
      'App.css',
      [':root {', '  --old: 1px;', '}', '.gone {', '  color: red;', '}'],
      [':root {', '  --new: 2px;', '}', '.dep-panel,', '.dep-toolbar {', '  color: blue;', '}'],
      { context: 'button {' },
    );
    const { items } = summarizeFileChange(file);
    expect(items).toEqual([
      { label: 'セレクタ追加', names: ['.dep-toolbar'] },
      { label: 'セレクタ削除', names: ['.gone'] },
      { label: 'CSS 変数追加', names: ['--new'] },
      { label: 'CSS 変数削除', names: ['--old'] },
      { label: '変更', names: ['button'] },
    ]);
  });

  it('JSON はキーの追加・削除・値の変更を要約する', () => {
    const file = fileDiff(
      'package.json',
      ['{', '  "version": "1.0.0",', '  "old": true', '}'],
      ['{', '  "version": "1.1.0",', '  "dependencies": {', '    "@dagrejs/dagre": "^3.1.1"', '  }', '}'],
    );
    expect(summarizeFileChange(file).items).toEqual([
      { label: 'キー追加', names: ['dependencies', '@dagrejs/dagre'] },
      { label: 'キー削除', names: ['old'] },
      { label: '値変更', names: ['version'] },
    ]);
  });

  it('Markdown は見出しの追加と変更箇所を要約する', () => {
    const file = fileDiff(
      'README.md',
      ['# Title', '', '## 機能', '', '- a'],
      ['# Title', '', '## 機能', '', '- a', '- b', '', '### 依存関係', '', '表'],
      { context: '## 機能' },
    );
    expect(summarizeFileChange(file).items).toEqual([
      { label: '見出し追加', names: ['依存関係'] },
      { label: '変更', names: ['機能'] },
    ]);
  });

  it('未対応の形式は増減行数のみ', () => {
    const file = fileDiff('pnpm-lock.yaml', ['a: 1'], ['a: 1', 'b: 2']);
    expect(summarizeFileChange(file)).toEqual({ headline: '+1 −0 行', items: [] });
  });
});

describe('buildSummaryRequest', () => {
  it('scope・差分の確認方法・対象ファイル・登録用 curl を含む依頼文を作る', async () => {
    const { buildSummaryRequest } = await import('./components/DependencyGraph');
    const text = buildSummaryRequest(
      'compare:main...feature',
      ['src/a.ts', 'src/b.ts'],
      'http://localhost:8080',
    );
    expect(text).toContain('scope: `compare:main...feature`');
    expect(text).toContain('git diff main...feature -- <file>');
    expect(text).toContain('対象ファイル（2 件）:\n- src/a.ts\n- src/b.ts');
    expect(text).toContain("curl -s -X PUT http://localhost:8080/api/summaries");
    expect(text).toContain('"scope":"compare:main...feature"');
    expect(text).toContain('「追加:」「変更:」「削除:」「移動:」');
  });

  it('作業ツリーとコミットでは差分の確認方法が変わる', async () => {
    const { buildSummaryRequest } = await import('./components/DependencyGraph');
    expect(buildSummaryRequest('working', ['a'], 'http://x')).toContain('git diff HEAD -- <file>');
    expect(buildSummaryRequest('commit:abc123', ['a'], 'http://x')).toContain('git show abc123 -- <file>');
  });
});
