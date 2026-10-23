import { describe, expect, it } from 'vitest';
import {
  analyzeDependencies,
  extractJsImports,
  jsCandidates,
  parseJsonc,
  searchKey,
  stripComments,
  type DepsSource,
} from './deps.js';

// インメモリのファイル群から DepsSource を作る（git 非依存）
function fakeSource(files: Record<string, string>): DepsSource & { reads: string[] } {
  const reads: string[] = [];
  return {
    reads,
    listFiles: async () => Object.keys(files),
    readFile: async (p) => {
      reads.push(p);
      return files[p] ?? null;
    },
    findFilesContaining: async (keys, extensions) =>
      Object.entries(files)
        .filter(([p, content]) => extensions.some((ext) => p.endsWith(ext)))
        .filter(([, content]) => keys.some((key) => content.includes(key)))
        .map(([p]) => p),
  };
}

const edge = (from: string, to: string) => ({ from, to });

describe('stripComments', () => {
  it('行コメントとブロックコメントを除去し、文字列中の記号は残す', () => {
    const src = [
      "import a from './a'; // import b from './b'",
      "/* import c from './c' */",
      "const url = 'http://example.com/x'; import d from './d';",
    ].join('\n');
    const out = stripComments(src);
    expect(out).toContain("import a from './a'");
    expect(out).not.toContain("'./b'");
    expect(out).not.toContain("'./c'");
    expect(out).toContain("'http://example.com/x'");
    expect(out).toContain("import d from './d'");
  });
});

describe('extractJsImports', () => {
  it('各種 import / export / require / 動的 import を抽出する', () => {
    const src = `
      import def from './def';
      import { a, b } from "./named";
      import * as ns from './ns';
      import type { T } from './types';
      import './side-effect';
      import {
        multi,
        line,
      } from './multiline';
      export { x } from './reexport';
      export * from './star';
      export * as grouped from './grouped';
      export type { U } from './type-reexport';
      const r = require('./required');
      const lazy = () => import('./lazy');
      const tpl = import(\`./template\`);
      const dynamicName = import(\`./\${name}\`);
    `;
    expect(extractJsImports(src)).toEqual([
      './def',
      './named',
      './ns',
      './types',
      './multiline',
      './reexport',
      './star',
      './grouped',
      './type-reexport',
      './side-effect',
      './required',
      './lazy',
      './template',
    ]);
  });

  it('コメント内の import は無視し、重複は 1 件にまとめる', () => {
    const src = `
      // import x from './commented';
      import a from './a';
      import { b } from './a';
    `;
    expect(extractJsImports(src)).toEqual(['./a']);
  });
});

describe('parseJsonc', () => {
  it('コメントと末尾カンマを許容する', () => {
    const text = `{
      // コメント
      "compilerOptions": {
        /* ブロック */
        "baseUrl": ".",
        "paths": { "@/*": ["src/*",], },
      },
      "extends": "./base.json",
    }`;
    expect(parseJsonc(text)).toEqual({
      compilerOptions: { baseUrl: '.', paths: { '@/*': ['src/*'] } },
      extends: './base.json',
    });
  });

  it('文字列中のカンマや括弧は壊さない', () => {
    expect(parseJsonc('{"a": "x,}", "b": ["y,]"]}')).toEqual({ a: 'x,}', b: ['y,]'] });
  });
});

describe('jsCandidates', () => {
  it('そのまま → 拡張子付与 → .js を .ts に読み替え → index の順で候補を出す', () => {
    const cands = jsCandidates('src/foo.js');
    expect(cands[0]).toBe('src/foo.js');
    expect(cands).toContain('src/foo.js.ts');
    expect(cands.indexOf('src/foo.ts')).toBeGreaterThan(cands.indexOf('src/foo.js.d.cts'));
    expect(cands.indexOf('src/foo.js/index.ts')).toBeGreaterThan(cands.indexOf('src/foo.ts'));
  });

  it('.d.ts も候補に含める', () => {
    expect(jsCandidates('src/types')).toContain('src/types.d.ts');
  });
});

describe('searchKey', () => {
  it('拡張子を除いたベース名を返す', () => {
    expect(searchKey('src/components/DiffPage.tsx')).toBe('DiffPage');
    expect(searchKey('src/global.d.ts')).toBe('global');
    expect(searchKey('src/App.css')).toBe('App');
  });

  it('index の場合は親ディレクトリ名を返す', () => {
    expect(searchKey('src/utils/index.ts')).toBe('utils');
    expect(searchKey('index.ts')).toBe('index');
  });
});

describe('analyzeDependencies', () => {
  it('相対 import を拡張子補完・index 解決して辺にする', async () => {
    const source = fakeSource({
      'src/a.ts': "import { b } from './b';\nimport { u } from './utils';\nimport './styles.css';",
      'src/b.tsx': 'export const b = 1;',
      'src/utils/index.ts': 'export const u = 1;',
      'src/styles.css': '',
    });
    const result = await analyzeDependencies(source, ['src/a.ts']);
    expect(result.edges).toEqual([
      edge('src/a.ts', 'src/b.tsx'),
      edge('src/a.ts', 'src/utils/index.ts'),
      edge('src/a.ts', 'src/styles.css'),
    ]);
    expect(result.nodes).toEqual([
      { path: 'src/a.ts', exists: true },
      { path: 'src/b.tsx', exists: true },
      { path: 'src/styles.css', exists: true },
      { path: 'src/utils/index.ts', exists: true },
    ]);
    expect(result.unresolved).toEqual([]);
  });

  it('.js 拡張子の import を .ts に読み替える（TS の ESM 流儀）', async () => {
    const source = fakeSource({
      'src/a.ts': "import { b } from './b.js';\nimport { c } from '../lib/c.js';",
      'src/b.ts': '',
      'lib/c.tsx': '',
    });
    const result = await analyzeDependencies(source, ['src/a.ts']);
    expect(result.edges).toEqual([edge('src/a.ts', 'src/b.ts'), edge('src/a.ts', 'lib/c.tsx')]);
  });

  it('外部パッケージは無視し、見つからない相対 import は unresolved にする', async () => {
    const source = fakeSource({
      'src/a.ts': "import express from 'express';\nimport fs from 'node:fs';\nimport { gone } from './gone';",
    });
    const result = await analyzeDependencies(source, ['src/a.ts']);
    expect(result.edges).toEqual([]);
    expect(result.unresolved).toEqual([{ from: 'src/a.ts', specifier: './gone' }]);
  });

  it('リポジトリ外に出る相対 import は捨てる', async () => {
    const source = fakeSource({ 'a.ts': "import x from '../outside';" });
    const result = await analyzeDependencies(source, ['a.ts']);
    expect(result.edges).toEqual([]);
    expect(result.unresolved).toEqual([]);
  });

  it('tsconfig.json の paths / baseUrl で非相対 import を解決する', async () => {
    const source = fakeSource({
      'tsconfig.json': `{
        "compilerOptions": {
          "baseUrl": ".",
          "paths": { "@/*": ["src/*"], "~lib": ["lib/index.ts"] }
        }
      }`,
      'src/a.ts': [
        "import { b } from '@/b';",
        "import { lib } from '~lib';",
        "import { c } from 'src/c';",
        "import { missing } from '@/missing';",
        "import react from 'react';",
      ].join('\n'),
      'src/b.ts': '',
      'src/c.ts': '',
      'lib/index.ts': '',
    });
    const result = await analyzeDependencies(source, ['src/a.ts']);
    expect(result.edges).toEqual([
      edge('src/a.ts', 'src/b.ts'),
      edge('src/a.ts', 'lib/index.ts'),
      edge('src/a.ts', 'src/c.ts'),
    ]);
    // paths に一致したが見つからないものだけ unresolved。react は baseUrl でも見つからないので外部扱い
    expect(result.unresolved).toEqual([{ from: 'src/a.ts', specifier: '@/missing' }]);
  });

  it('最も近い tsconfig.json を使い、extends を辿って baseUrl / paths を継承する', async () => {
    const source = fakeSource({
      'tsconfig.base.json': `{ "compilerOptions": { "baseUrl": ".", "paths": { "@root/*": ["shared/*"] } } }`,
      'packages/app/tsconfig.json': `{ "extends": "../../tsconfig.base" }`,
      'packages/app/src/a.ts': "import { s } from '@root/s';\nimport { t } from 'shared/t';",
      'shared/s.ts': '',
      'shared/t.ts': '',
      // 別パッケージの tsconfig は使われない
      'packages/other/tsconfig.json': `{ "compilerOptions": { "paths": { "@root/*": ["./wrong/*"] } } }`,
      'packages/other/wrong/s.ts': '',
    });
    const result = await analyzeDependencies(source, ['packages/app/src/a.ts']);
    expect(result.edges).toEqual([
      edge('packages/app/src/a.ts', 'shared/s.ts'),
      edge('packages/app/src/a.ts', 'shared/t.ts'),
    ]);
    expect(result.unresolved).toEqual([]);
  });

  it('子 tsconfig の paths は親の paths を置き換え、継承した baseUrl を基準にする', async () => {
    const source = fakeSource({
      'tsconfig.base.json': `{ "compilerOptions": { "baseUrl": ".", "paths": { "@root/*": ["shared/*"] } } }`,
      'packages/app/tsconfig.json': `{
        "extends": "../../tsconfig.base.json",
        "compilerOptions": { "paths": { "@app/*": ["packages/app/src/*"] } }
      }`,
      'packages/app/src/a.ts': "import { b } from '@app/b';\nimport { s } from '@root/s';",
      'packages/app/src/b.ts': '',
      'shared/s.ts': '',
    });
    const result = await analyzeDependencies(source, ['packages/app/src/a.ts']);
    expect(result.edges).toEqual([edge('packages/app/src/a.ts', 'packages/app/src/b.ts')]);
    // 親の @root/* は置き換えられて使えない。baseUrl 起点の shared/s にも一致しないので外部扱い
    expect(result.unresolved).toEqual([]);
  });

  it('baseUrl の無い tsconfig の paths は tsconfig の場所を基準にする', async () => {
    const source = fakeSource({
      'packages/app/tsconfig.json': `{ "compilerOptions": { "paths": { "@app/*": ["./src/*"] } } }`,
      'packages/app/src/a.ts': "import { b } from '@app/b';",
      'packages/app/src/b.ts': '',
    });
    const result = await analyzeDependencies(source, ['packages/app/src/a.ts']);
    expect(result.edges).toEqual([edge('packages/app/src/a.ts', 'packages/app/src/b.ts')]);
  });

  it('pnpm workspace のパッケージ名で解決する', async () => {
    const source = fakeSource({
      'package.json': '{ "name": "root" }',
      'packages/ui/package.json': '{ "name": "@acme/ui", "exports": { ".": { "import": "./dist/index.js", "types": "./dist/index.d.ts" } } }',
      'packages/ui/src/index.ts': '',
      'packages/ui/src/button.tsx': '',
      'packages/core/package.json': '{ "name": "@acme/core", "main": "lib/main.ts" }',
      'packages/core/lib/main.ts': '',
      'node_modules/@acme/fake/package.json': '{ "name": "@acme/fake" }',
      'apps/web/src/a.ts': [
        "import { ui } from '@acme/ui';",
        "import { Button } from '@acme/ui/button';",
        "import { core } from '@acme/core';",
        "import { fake } from '@acme/fake';",
        "import { nothing } from '@acme/ui/nothing';",
      ].join('\n'),
    });
    const result = await analyzeDependencies(source, ['apps/web/src/a.ts']);
    expect(result.edges).toEqual([
      // exports の dist は存在しないので src/index.* にフォールバックする
      edge('apps/web/src/a.ts', 'packages/ui/src/index.ts'),
      edge('apps/web/src/a.ts', 'packages/ui/src/button.tsx'),
      edge('apps/web/src/a.ts', 'packages/core/lib/main.ts'),
    ]);
    // node_modules 配下の package.json は対象外、パッケージ名に一致したが見つからないサブパスは unresolved
    expect(result.unresolved).toEqual([{ from: 'apps/web/src/a.ts', specifier: '@acme/ui/nothing' }]);
  });

  it('依存元（リクエストされたファイルを import しているファイル）も辺にする', async () => {
    const source = fakeSource({
      'src/target.ts': "import { helper } from './helper';",
      'src/helper.ts': '',
      'src/user.ts': "import { t } from './target';\nimport { helper } from './helper';",
      'src/unrelated.ts': "// target という語を含むが import はしていない",
      'src/other.ts': "import { helper } from './helper';",
    });
    const result = await analyzeDependencies(source, ['src/target.ts']);
    expect(result.edges).toEqual([
      edge('src/target.ts', 'src/helper.ts'),
      edge('src/user.ts', 'src/target.ts'),
      // 依存元の import は解決済みなので、ノード集合内への辺も含める
      edge('src/user.ts', 'src/helper.ts'),
    ]);
    expect(result.nodes.map((n) => n.path)).toEqual(['src/target.ts', 'src/helper.ts', 'src/user.ts']);
  });

  it('削除されたファイルへの参照が残っている場合、削除ファイルへの辺を張る', async () => {
    const source = fakeSource({
      'src/user.ts': "import { gone } from './deleted';",
    });
    const result = await analyzeDependencies(source, ['src/deleted.ts', 'src/user.ts']);
    expect(result.nodes).toEqual([
      { path: 'src/deleted.ts', exists: false },
      { path: 'src/user.ts', exists: true },
    ]);
    expect(result.edges).toEqual([edge('src/user.ts', 'src/deleted.ts')]);
    expect(result.unresolved).toEqual([]);
  });

  it('同じファイルは 1 度しか読まず、自己 import と重複する辺は除く', async () => {
    const source = fakeSource({
      'src/a.ts': "import { a } from './a';\nimport { b } from './b';\nimport type { B } from './b';",
      'src/b.ts': "import { a } from './a';",
    });
    const result = await analyzeDependencies(source, ['src/a.ts', 'src/b.ts']);
    expect(result.edges).toEqual([edge('src/a.ts', 'src/b.ts'), edge('src/b.ts', 'src/a.ts')]);
    expect(source.reads.sort()).toEqual(['src/a.ts', 'src/b.ts']);
  });

  it('fileId が同じファイルは抽出結果を再利用する', async () => {
    const files = { 'src/a.ts': "import { b } from './b';", 'src/b.ts': '' };
    const make = () => {
      const base = fakeSource(files);
      return { ...base, reads: base.reads, fileId: (p: string) => `oid-${p}` };
    };
    const first = make();
    await analyzeDependencies(first, ['src/a.ts']);
    expect(first.reads).toContain('src/a.ts');
    const second = make();
    const result = await analyzeDependencies(second, ['src/a.ts']);
    expect(result.edges).toEqual([edge('src/a.ts', 'src/b.ts')]);
    expect(second.reads).not.toContain('src/a.ts');
  });
});
