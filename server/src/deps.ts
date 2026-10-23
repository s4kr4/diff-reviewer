// diff に出てくるファイルの import 依存関係を抽出する。
// git への問い合わせは DepsSource として注入し、解析ロジック自体は git に依存しない（テスト容易性のため）。
// 言語ごとの抽出・解決規則は LANGUAGES テーブルで差し替えられる（現状は TypeScript / JavaScript のみ）
import fs from 'node:fs/promises';
import path from 'node:path';
import { assertSafeRef, git, listTree } from './git.js';

export interface DepsNode {
  path: string;
  // ref 上に存在するか。リクエストで指定された削除済みファイルは false になる
  exists: boolean;
}

// from が to を import している
export interface DepsEdge {
  from: string;
  to: string;
}

// 相対パスやエイリアスとして解決を試みたが、対応するファイルが見つからなかった import
export interface DepsUnresolved {
  from: string;
  specifier: string;
}

export interface DepsResult {
  nodes: DepsNode[];
  edges: DepsEdge[];
  unresolved: DepsUnresolved[];
}

// 解析対象のファイル群へのアクセス手段。git 実装は createGitDepsSource を参照
export interface DepsSource {
  // ref に存在するファイルのリポジトリ相対パス一覧
  listFiles(): Promise<string[]>;
  // ファイル内容。存在しない・バイナリの場合は null
  readFile(filePath: string): Promise<string | null>;
  // keys のいずれかを含み、拡張子が extensions のいずれかであるファイルを列挙する（候補の絞り込み用）
  findFilesContaining(keys: string[], extensions: string[]): Promise<string[]>;
  // 内容を一意に識別する ID（blob OID 等）。同じ ID の抽出結果はプロセス内で再利用される
  fileId?(filePath: string): string | undefined;
}

export type Resolution =
  | { kind: 'file'; path: string }
  // 解決を試みたが見つからなかった（unresolved として報告する）
  | { kind: 'unresolved' }
  // 外部パッケージ・リポジトリ外など、グラフの対象外として無視する
  | { kind: 'external' };

export type Resolver = (fromPath: string, specifier: string) => Promise<Resolution>;

export interface ResolveContext {
  // ref 上のファイル一覧（tsconfig.json / package.json の探索に使う）
  allFiles: readonly string[];
  // 解決候補の存在判定。リクエストで指定された削除済みファイルも true を返す
  exists(filePath: string): boolean;
  readFile(filePath: string): Promise<string | null>;
}

export interface Language {
  extensions: string[];
  extract(content: string): string[];
  createResolver(ctx: ResolveContext): Resolver;
}

// ---------- 共通ユーティリティ ----------

const posix = path.posix;

// 文字列リテラルとコメントを識別する簡易スキャナーでコメントを除去する。
// 正規表現リテラル中の "//" 等は誤認するが、import 抽出の用途では許容する
export function stripComments(src: string): string {
  const chunks: string[] = [];
  const n = src.length;
  let start = 0;
  let i = 0;
  while (i < n) {
    const c = src[i];
    const d = src[i + 1];
    if (c === '/' && d === '/') {
      chunks.push(src.slice(start, i));
      while (i < n && src[i] !== '\n') i++;
      start = i;
      continue;
    }
    if (c === '/' && d === '*') {
      chunks.push(src.slice(start, i), ' ');
      const end = src.indexOf('*/', i + 2);
      i = end === -1 ? n : end + 2;
      start = i;
      continue;
    }
    if (c === '"' || c === "'" || c === '`') {
      let j = i + 1;
      while (j < n) {
        if (src[j] === '\\') {
          j += 2;
          continue;
        }
        if (src[j] === c) break;
        // 通常の文字列リテラルは行をまたがない（閉じ忘れで以降を全て文字列扱いしないため）
        if (c !== '`' && src[j] === '\n') break;
        j++;
      }
      i = Math.min(j + 1, n);
      continue;
    }
    i++;
  }
  chunks.push(src.slice(start));
  return chunks.join('');
}

// JSONC（コメント・末尾カンマ付き JSON）を読む。tsconfig.json 用
export function parseJsonc(text: string): unknown {
  const stripped = stripComments(text.replace(/^﻿/, ''));
  // 文字列リテラルの外にある末尾カンマ（`,` の後に空白を挟んで `}` / `]`）を取り除く
  let out = '';
  let i = 0;
  const n = stripped.length;
  while (i < n) {
    const c = stripped[i];
    if (c === '"') {
      let j = i + 1;
      while (j < n && stripped[j] !== '"') {
        if (stripped[j] === '\\') j++;
        j++;
      }
      out += stripped.slice(i, j + 1);
      i = j + 1;
      continue;
    }
    if (c === ',') {
      let j = i + 1;
      while (j < n && /\s/.test(stripped[j])) j++;
      if (stripped[j] === '}' || stripped[j] === ']') {
        i++;
        continue;
      }
    }
    out += c;
    i++;
  }
  return JSON.parse(out);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function memoize<T>(fn: (key: string) => Promise<T>): (key: string) => Promise<T> {
  const cache = new Map<string, Promise<T>>();
  return (key) => {
    let p = cache.get(key);
    if (!p) {
      p = fn(key);
      cache.set(key, p);
    }
    return p;
  };
}

// 同時実行数を制限する
function createLimiter(max: number): <T>(fn: () => Promise<T>) => Promise<T> {
  let active = 0;
  const queue: (() => void)[] = [];
  return async (fn) => {
    if (active >= max) await new Promise<void>((resolve) => queue.push(resolve));
    active++;
    try {
      return await fn();
    } finally {
      active--;
      queue.shift()?.();
    }
  };
}

// リポジトリ相対の正規化。リポジトリ外に出る場合は null
function normalizeRepoPath(p: string): string | null {
  const normalized = posix.normalize(p).replace(/^\.\//, '');
  if (normalized === '..' || normalized.startsWith('../') || posix.isAbsolute(normalized)) {
    return null;
  }
  return normalized === '.' ? '' : normalized;
}

// ---------- TypeScript / JavaScript ----------

const JS_EXTENSIONS = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'];
// 解決候補に付与する拡張子。型定義ファイルも含める
const JS_RESOLVE_EXTENSIONS = [...JS_EXTENSIONS, '.d.ts', '.d.mts', '.d.cts'];
// TS の ESM 流儀（`./foo.js` と書いて foo.ts を指す）の読み替え
const JS_TO_TS: Record<string, string[]> = {
  '.js': ['.ts', '.tsx', '.d.ts'],
  '.jsx': ['.tsx'],
  '.mjs': ['.mts', '.d.mts'],
  '.cjs': ['.cts', '.d.cts'],
};

const JS_IMPORT_PATTERNS: RegExp[] = [
  // import ... from '...' / import type ... from '...'
  /\bimport\s*(?:type\s+)?[^'"`;]*?\bfrom\s*(['"`])([^'"`\n]+)\1/g,
  // export ... from '...' / export * as ns from '...' / export type ... from '...'
  /\bexport\s*(?:type\s+)?[^'"`;]*?\bfrom\s*(['"`])([^'"`\n]+)\1/g,
  // import '...'（副作用 import）
  /\bimport\s*(['"`])([^'"`\n]+)\1/g,
  // require('...')
  /\brequire\s*\(\s*(['"`])([^'"`\n]+)\1\s*\)/g,
  // import('...')（動的 import）
  /\bimport\s*\(\s*(['"`])([^'"`\n]+)\1\s*\)/g,
];

export function extractJsImports(content: string): string[] {
  const src = stripComments(content);
  const found = new Set<string>();
  for (const pattern of JS_IMPORT_PATTERNS) {
    pattern.lastIndex = 0;
    for (const m of src.matchAll(pattern)) {
      const spec = m[2];
      // テンプレートリテラルの埋め込みは静的に解決できない
      if (spec.includes('${')) continue;
      found.add(spec);
    }
  }
  return [...found];
}

// 拡張子補完・.js → .ts 読み替え・index 解決の候補を優先順に列挙する
export function jsCandidates(base: string): string[] {
  const candidates = [base, ...JS_RESOLVE_EXTENSIONS.map((ext) => base + ext)];
  const ext = posix.extname(base);
  const swapped = JS_TO_TS[ext];
  if (swapped) {
    const stem = base.slice(0, -ext.length);
    candidates.push(...swapped.map((e) => stem + e));
  }
  candidates.push(...JS_RESOLVE_EXTENSIONS.map((e) => `${base}/index${e}`));
  return candidates;
}

interface TsPathsConfig {
  // リポジトリ相対ディレクトリ。未指定なら null
  baseUrl: string | null;
  paths: { pattern: string; targets: string[] }[];
  // paths の各 target を解決する基準ディレクトリ（baseUrl があれば baseUrl、無ければ tsconfig の場所）
  pathsBase: string;
}

interface WorkspacePackage {
  name: string;
  dir: string;
}

function createJsResolver(ctx: ResolveContext): Resolver {
  const fileSet = new Set(ctx.allFiles);

  const firstExisting = (base: string): string | null => {
    for (const cand of jsCandidates(base)) {
      if (ctx.exists(cand)) return cand;
    }
    return null;
  };

  // --- tsconfig.json ---

  const loadTsconfig = memoize(async (configPath: string): Promise<TsPathsConfig | null> => {
    return loadTsconfigChain(configPath, new Set());
  });

  async function loadTsconfigChain(
    configPath: string,
    visited: Set<string>,
  ): Promise<TsPathsConfig | null> {
    if (visited.has(configPath)) return null;
    visited.add(configPath);
    const text = await ctx.readFile(configPath);
    if (text === null) return null;
    let json: unknown;
    try {
      json = parseJsonc(text);
    } catch {
      return null;
    }
    if (!isRecord(json)) return null;
    const dir = posix.dirname(configPath) === '.' ? '' : posix.dirname(configPath);

    // extends は相対パスの範囲で辿る（パッケージ名指定は無視）
    let parent: TsPathsConfig | null = null;
    const extendsList = Array.isArray(json.extends) ? json.extends : [json.extends];
    for (const ext of extendsList) {
      if (typeof ext !== 'string' || !ext.startsWith('.')) continue;
      let target = normalizeRepoPath(posix.join(dir, ext));
      if (target === null) continue;
      if (!fileSet.has(target) && fileSet.has(`${target}.json`)) target = `${target}.json`;
      if (!fileSet.has(target)) continue;
      const loaded = await loadTsconfigChain(target, visited);
      if (loaded) parent = mergeTsconfig(parent, loaded);
    }

    const options = isRecord(json.compilerOptions) ? json.compilerOptions : {};
    let baseUrl = parent?.baseUrl ?? null;
    if (typeof options.baseUrl === 'string') {
      baseUrl = normalizeRepoPath(posix.join(dir, options.baseUrl));
    }
    let paths = parent?.paths ?? [];
    let pathsBase = parent?.pathsBase ?? dir;
    if (isRecord(options.paths)) {
      paths = Object.entries(options.paths)
        .filter((entry): entry is [string, string[]] => Array.isArray(entry[1]))
        .map(([pattern, targets]) => ({
          pattern,
          targets: targets.filter((t): t is string => typeof t === 'string'),
        }));
      pathsBase = baseUrl ?? dir;
    } else if (typeof options.baseUrl === 'string' && baseUrl !== null) {
      // paths を継承しつつ baseUrl だけ上書きした場合、継承した paths も新しい baseUrl 起点になる
      pathsBase = baseUrl;
    }
    return { baseUrl, paths, pathsBase };
  }

  function mergeTsconfig(base: TsPathsConfig | null, override: TsPathsConfig): TsPathsConfig {
    if (!base) return override;
    return {
      baseUrl: override.baseUrl ?? base.baseUrl,
      paths: override.paths.length > 0 ? override.paths : base.paths,
      pathsBase: override.paths.length > 0 ? override.pathsBase : base.pathsBase,
    };
  }

  // import 元から上位に向かって最も近い tsconfig.json
  const nearestTsconfig = memoize(async (dir: string): Promise<TsPathsConfig | null> => {
    let current = dir;
    for (;;) {
      const candidate = current ? `${current}/tsconfig.json` : 'tsconfig.json';
      if (fileSet.has(candidate)) return loadTsconfig(candidate);
      if (!current) return null;
      const parentDir = posix.dirname(current);
      current = parentDir === '.' ? '' : parentDir;
    }
  });

  // tsconfig の paths / baseUrl で解決する。
  // 戻り値: 見つかったパス、パターンに一致したが見つからなければ 'unresolved'、該当パターン無しなら null
  function resolveWithTsconfig(
    config: TsPathsConfig,
    specifier: string,
  ): string | 'unresolved' | null {
    // TS と同様、プレフィックスが最も長いパターンを優先する
    let best: { star: string | null; targets: string[]; catchAll: boolean; prefixLength: number } | null =
      null;
    for (const { pattern, targets } of config.paths) {
      const starIndex = pattern.indexOf('*');
      if (starIndex === -1) {
        if (pattern === specifier && (best === null || best.prefixLength < pattern.length)) {
          best = { star: null, targets, catchAll: false, prefixLength: pattern.length };
        }
        continue;
      }
      const prefix = pattern.slice(0, starIndex);
      const suffix = pattern.slice(starIndex + 1);
      if (
        specifier.length >= prefix.length + suffix.length &&
        specifier.startsWith(prefix) &&
        specifier.endsWith(suffix) &&
        (best === null || best.prefixLength < prefix.length)
      ) {
        best = {
          star: specifier.slice(prefix.length, specifier.length - suffix.length),
          targets,
          catchAll: pattern === '*',
          prefixLength: prefix.length,
        };
      }
    }
    if (best) {
      for (const target of best.targets) {
        const substituted = best.star === null ? target : target.replace('*', best.star);
        const base = normalizeRepoPath(posix.join(config.pathsBase, substituted));
        if (base === null) continue;
        const found = firstExisting(base);
        if (found) return found;
      }
      // "*" のような全件一致パターンは外部パッケージも拾うため、見つからなくても未解決扱いにしない
      if (!best.catchAll) return 'unresolved';
    }
    if (config.baseUrl !== null) {
      const base = normalizeRepoPath(posix.join(config.baseUrl, specifier));
      if (base !== null) {
        const found = firstExisting(base);
        if (found) return found;
      }
    }
    return null;
  }

  // --- pnpm workspace のパッケージ名 ---

  let packagesPromise: Promise<WorkspacePackage[]> | null = null;
  const loadPackages = (): Promise<WorkspacePackage[]> => {
    if (!packagesPromise) {
      packagesPromise = (async () => {
        const manifests = ctx.allFiles.filter(
          (p) =>
            (p === 'package.json' || p.endsWith('/package.json')) &&
            !p.split('/').includes('node_modules'),
        );
        const packages: WorkspacePackage[] = [];
        await Promise.all(
          manifests.map(async (manifest) => {
            const json = await readJson(manifest);
            if (isRecord(json) && typeof json.name === 'string' && json.name) {
              const dir = posix.dirname(manifest);
              packages.push({ name: json.name, dir: dir === '.' ? '' : dir });
            }
          }),
        );
        // 最長一致を優先する
        packages.sort((a, b) => b.name.length - a.name.length);
        return packages;
      })();
    }
    return packagesPromise;
  };

  const readJson = memoize(async (filePath: string): Promise<unknown> => {
    const text = await ctx.readFile(filePath);
    if (text === null) return null;
    try {
      return parseJsonc(text);
    } catch {
      return null;
    }
  });

  // exports["."] / main / module / types から、パッケージルートのエントリ候補（パッケージ相対）を列挙する
  function packageEntryCandidates(manifest: unknown): string[] {
    const entries: string[] = [];
    if (isRecord(manifest)) {
      const exportsField = manifest.exports;
      if (typeof exportsField === 'string') {
        entries.push(exportsField);
      } else if (isRecord(exportsField)) {
        // サブパスのキー（"." や "./x"）があればルートの "." を、無ければ条件オブジェクトそのものを使う
        const hasSubpathKeys = Object.keys(exportsField).some((k) => k.startsWith('.'));
        collectExportStrings(hasSubpathKeys ? exportsField['.'] : exportsField, entries);
      }
      for (const field of ['main', 'module', 'types', 'typings']) {
        if (typeof manifest[field] === 'string') entries.push(manifest[field] as string);
      }
    }
    return entries;
  }

  function collectExportStrings(value: unknown, out: string[]): void {
    if (typeof value === 'string') {
      out.push(value);
    } else if (Array.isArray(value)) {
      for (const v of value) collectExportStrings(v, out);
    } else if (isRecord(value)) {
      for (const v of Object.values(value)) collectExportStrings(v, out);
    }
  }

  async function resolveWorkspace(specifier: string): Promise<Resolution | null> {
    const packages = await loadPackages();
    const pkg = packages.find((p) => specifier === p.name || specifier.startsWith(`${p.name}/`));
    if (!pkg) return null;
    const join = (rel: string) => normalizeRepoPath(posix.join(pkg.dir, rel));
    const tryBases = (bases: (string | null)[]): Resolution | null => {
      for (const base of bases) {
        if (base === null) continue;
        const found = firstExisting(base);
        if (found) return { kind: 'file', path: found };
      }
      return null;
    };
    if (specifier === pkg.name) {
      const manifestPath = pkg.dir ? `${pkg.dir}/package.json` : 'package.json';
      const entries = packageEntryCandidates(await readJson(manifestPath));
      return (
        tryBases([...entries.map(join), join('index'), join('src/index')]) ?? {
          kind: 'unresolved',
        }
      );
    }
    const subpath = specifier.slice(pkg.name.length + 1);
    return tryBases([join(subpath), join(`src/${subpath}`)]) ?? { kind: 'unresolved' };
  }

  // --- 解決本体 ---

  return async (fromPath, rawSpecifier) => {
    // `?raw` のようなクエリは落とす。`#internal` は package.json の imports 指定で外部扱い
    const specifier = rawSpecifier.split('?')[0];
    if (!specifier || specifier.startsWith('#')) return { kind: 'external' };
    if (specifier.startsWith('./') || specifier.startsWith('../') || specifier === '.' || specifier === '..') {
      const fromDir = posix.dirname(fromPath);
      const base = normalizeRepoPath(posix.join(fromDir === '.' ? '' : fromDir, specifier));
      if (base === null) return { kind: 'external' };
      const found = firstExisting(base);
      return found ? { kind: 'file', path: found } : { kind: 'unresolved' };
    }
    if (posix.isAbsolute(specifier) || specifier.startsWith('node:')) return { kind: 'external' };

    const fromDir = posix.dirname(fromPath);
    const tsconfig = await nearestTsconfig(fromDir === '.' ? '' : fromDir);
    if (tsconfig) {
      const result = resolveWithTsconfig(tsconfig, specifier);
      if (result === 'unresolved') return { kind: 'unresolved' };
      if (result !== null) return { kind: 'file', path: result };
    }
    const workspace = await resolveWorkspace(specifier);
    if (workspace) return workspace;
    return { kind: 'external' };
  };
}

export const JS_LANGUAGE: Language = {
  extensions: JS_EXTENSIONS,
  extract: extractJsImports,
  createResolver: createJsResolver,
};

// 対応言語のテーブル。追加する場合はここに並べる
export const LANGUAGES: Language[] = [JS_LANGUAGE];

const LANGUAGE_BY_EXTENSION = new Map<string, Language>(
  LANGUAGES.flatMap((lang) => lang.extensions.map((ext) => [ext, lang] as const)),
);

export function languageFor(filePath: string): Language | null {
  const base = posix.basename(filePath);
  // `.d.ts` のような複合拡張子は後ろから順に試す
  for (let i = base.indexOf('.'); i !== -1 && i < base.length; i = base.indexOf('.', i + 1)) {
    const lang = LANGUAGE_BY_EXTENSION.get(base.slice(i));
    if (lang) return lang;
  }
  return null;
}

// 依存元を探すときの grep キー。拡張子を除いたベース名、index なら親ディレクトリ名
export function searchKey(filePath: string): string {
  const base = posix.basename(filePath);
  let stem = base;
  for (const ext of ['.d.ts', '.d.mts', '.d.cts']) {
    if (base.endsWith(ext) && base.length > ext.length) {
      stem = base.slice(0, -ext.length);
      break;
    }
  }
  if (stem === base) {
    const dot = base.lastIndexOf('.');
    if (dot > 0) stem = base.slice(0, dot);
  }
  if (stem === 'index') {
    const dir = posix.basename(posix.dirname(filePath));
    if (dir && dir !== '.') return dir;
  }
  return stem;
}

// ---------- 解析 ----------

// blob OID → 抽出した specifier。コミット / ブランチ ref ではファイル内容が不変なので、プロセス内で使い回す
const extractionCache = new Map<string, string[]>();
const EXTRACTION_CACHE_MAX = 50_000;

export const MAX_FILE_READ_CONCURRENCY = 8;

interface ResolvedImport {
  specifier: string;
  resolution: Resolution;
}

export async function analyzeDependencies(
  source: DepsSource,
  files: string[],
): Promise<DepsResult> {
  const requested = [...new Set(files)];
  const requestedSet = new Set(requested);
  const allFiles = await source.listFiles();
  const existing = new Set(allFiles);
  const limit = createLimiter(MAX_FILE_READ_CONCURRENCY);
  const readFile = memoize((p: string) => limit(() => source.readFile(p)));
  const ctx: ResolveContext = {
    allFiles,
    // リクエストで指定された削除済みファイルも「存在する」扱いにして、削除ファイルへの参照を辺にする
    exists: (p) => existing.has(p) || requestedSet.has(p),
    readFile,
  };
  const resolvers = new Map<Language, Resolver>();
  const resolverFor = (lang: Language): Resolver => {
    let resolver = resolvers.get(lang);
    if (!resolver) {
      resolver = lang.createResolver(ctx);
      resolvers.set(lang, resolver);
    }
    return resolver;
  };

  const specifiersOf = async (p: string, lang: Language): Promise<string[]> => {
    const id = source.fileId?.(p);
    if (id !== undefined) {
      const cached = extractionCache.get(id);
      if (cached) return cached;
    }
    const content = await readFile(p);
    const specifiers = content === null ? [] : lang.extract(content);
    if (id !== undefined) {
      if (extractionCache.size >= EXTRACTION_CACHE_MAX) extractionCache.clear();
      extractionCache.set(id, specifiers);
    }
    return specifiers;
  };

  const importsOf = memoize(async (p: string): Promise<ResolvedImport[]> => {
    const lang = languageFor(p);
    if (!lang) return [];
    const specifiers = await specifiersOf(p, lang);
    const resolve = resolverFor(lang);
    return Promise.all(
      specifiers.map(async (specifier) => ({ specifier, resolution: await resolve(p, specifier) })),
    );
  });

  // 1. リクエストされたファイルの import 先
  const requestedImports = new Map<string, ResolvedImport[]>();
  await Promise.all(
    requested.map(async (p) => {
      requestedImports.set(p, await importsOf(p));
    }),
  );

  // 2. リクエストされたファイルを import しているファイル（依存元）
  const keys = [...new Set(requested.map(searchKey))];
  const extensions = LANGUAGES.flatMap((lang) => lang.extensions);
  const candidates = keys.length === 0 ? [] : await source.findFilesContaining(keys, extensions);
  const dependentCandidates = [...new Set(candidates)].filter(
    (p) => !requestedSet.has(p) && !p.split('/').includes('node_modules'),
  );
  const dependentImports = new Map<string, ResolvedImport[]>();
  await Promise.all(
    dependentCandidates.map(async (p) => {
      const imports = await importsOf(p);
      const importsRequested = imports.some(
        (imp) => imp.resolution.kind === 'file' && requestedSet.has(imp.resolution.path),
      );
      if (importsRequested) dependentImports.set(p, imports);
    }),
  );

  // 3. ノード集合: リクエスト + その import 先 + 依存元
  const nodeSet = new Set<string>(requested);
  for (const imports of requestedImports.values()) {
    for (const imp of imports) {
      if (imp.resolution.kind === 'file') nodeSet.add(imp.resolution.path);
    }
  }
  for (const p of dependentImports.keys()) nodeSet.add(p);

  // 4. 辺: import を解決済みのファイル（リクエスト + 依存元）から、ノード集合内への辺
  const edges: DepsEdge[] = [];
  const edgeKeys = new Set<string>();
  const unresolved: DepsUnresolved[] = [];
  for (const [from, imports] of [...requestedImports, ...dependentImports]) {
    for (const imp of imports) {
      if (imp.resolution.kind === 'unresolved') {
        unresolved.push({ from, specifier: imp.specifier });
        continue;
      }
      if (imp.resolution.kind !== 'file') continue;
      const to = imp.resolution.path;
      if (to === from || !nodeSet.has(to)) continue;
      const key = `${from}\0${to}`;
      if (edgeKeys.has(key)) continue;
      edgeKeys.add(key);
      edges.push({ from, to });
    }
  }

  const related = [...nodeSet].filter((p) => !requestedSet.has(p)).sort();
  const nodes: DepsNode[] = [...requested, ...related].map((p) => ({
    path: p,
    exists: existing.has(p),
  }));
  return { nodes, edges, unresolved };
}

// ---------- git 実装 ----------

export function createGitDepsSource(repo: string, ref: string): DepsSource {
  const working = ref === 'WORKING';
  if (!working) assertSafeRef(ref);
  // コミット / ブランチ ref では ls-tree の blob OID を抽出結果のキャッシュキーに使う
  let blobIds: Map<string, string> | null = null;
  let rootPromise: Promise<string> | null = null;
  const repoRoot = () => {
    if (!rootPromise) {
      rootPromise = git(repo, ['rev-parse', '--show-toplevel']).then((out) => out.trim());
    }
    return rootPromise;
  };

  return {
    async listFiles() {
      if (working) {
        // 作業ツリーから削除済み（git rm していない）ファイルは index に残るため除く
        const files = await listTree(repo, 'WORKING');
        const deletedOut = await git(repo, ['ls-files', '--deleted', '-z']);
        const deleted = new Set(deletedOut.split('\0').filter(Boolean));
        return deleted.size === 0 ? files : files.filter((p) => !deleted.has(p));
      }
      const out = await git(repo, ['ls-tree', '-r', '-z', ref]);
      const files: string[] = [];
      blobIds = new Map();
      for (const record of out.split('\0')) {
        if (!record) continue;
        // 形式: <mode> SP <type> SP <oid> TAB <path>
        const tab = record.indexOf('\t');
        if (tab === -1) continue;
        const [, type, oid] = record.slice(0, tab).split(' ');
        if (type !== 'blob') continue;
        const p = record.slice(tab + 1);
        files.push(p);
        blobIds.set(p, oid);
      }
      return files;
    },

    fileId(filePath) {
      return blobIds?.get(filePath);
    },

    async readFile(filePath) {
      try {
        let content: string;
        if (working) {
          const root = await repoRoot();
          const abs = path.resolve(root, filePath);
          if (!abs.startsWith(root + path.sep)) return null;
          const buf = await fs.readFile(abs);
          if (buf.subarray(0, 8192).includes(0)) return null;
          content = buf.toString('utf8');
        } else {
          content = await git(repo, ['show', `${ref}:${filePath}`]);
          if (content.slice(0, 8192).includes('\0')) return null;
        }
        return content;
      } catch {
        return null;
      }
    },

    async findFilesContaining(keys, extensions) {
      const args = ['grep', '-l', '-I', '-F', '-z'];
      if (working) args.push('--untracked');
      for (const key of keys) args.push('-e', key);
      if (!working) args.push(ref);
      args.push('--', ...extensions.map((ext) => `*${ext}`));
      // 一致なしは exit code 1
      const out = await git(repo, args, [1]);
      const prefix = working ? '' : `${ref}:`;
      return out
        .split('\0')
        .filter(Boolean)
        .map((line) => (prefix && line.startsWith(prefix) ? line.slice(prefix.length) : line));
    },
  };
}
