// diff のメタデータから、ファイルごとの変更内容をルールベースで要約する。
// 言語ごとの簡易な構文判定（正規表現）に基づくため、厳密ではないが一覧で傾向を掴む用途に使う
import type { FileDiffMetadata } from '@pierre/diffs';

export interface SummaryItem {
  // 例: 'import 追加'、'関数追加'、'変更'
  label: string;
  names: string[];
}

export interface ChangeSummary {
  // 一覧向けの 1 行要約
  headline: string;
  // 概要パネル向けの箇条書き
  items: SummaryItem[];
}

export interface ChangedLines {
  added: string[];
  removed: string[];
}

// 追加行・削除行だけを取り出す（文脈行は除く）。末尾の改行は落とす
export function changedLines(file: FileDiffMetadata): ChangedLines {
  const added: string[] = [];
  const removed: string[] = [];
  for (const hunk of file.hunks) {
    for (const block of hunk.hunkContent) {
      if (block.type !== 'change') continue;
      for (let i = 0; i < block.additions; i++) {
        added.push(stripNewline(file.additionLines[block.additionLineIndex + i] ?? ''));
      }
      for (let i = 0; i < block.deletions; i++) {
        removed.push(stripNewline(file.deletionLines[block.deletionLineIndex + i] ?? ''));
      }
    }
  }
  return { added, removed };
}

function stripNewline(line: string): string {
  return line.replace(/\r?\n$/, '');
}

function unique(values: string[]): string[] {
  return [...new Set(values)];
}

function without(values: string[], exclude: string[]): string[] {
  const set = new Set(exclude);
  return values.filter((v) => !set.has(v));
}

function intersect(a: string[], b: string[]): string[] {
  const set = new Set(b);
  return a.filter((v) => set.has(v));
}

function collect(lines: string[], pattern: RegExp, group = 1): string[] {
  const names: string[] = [];
  for (const line of lines) {
    const m = line.match(pattern);
    if (m?.[group]) names.push(m[group]);
  }
  return unique(names);
}

function pushIf(items: SummaryItem[], label: string, names: string[]): void {
  if (names.length > 0) items.push({ label, names });
}

// ---------- TypeScript / JavaScript ----------

const JS_EXT = /\.(?:[cm]?[jt]sx?)$/;
// トップレベル（行頭）の宣言
const JS_DECL =
  /^(?:export\s+)?(?:default\s+)?(?:declare\s+)?(?:async\s+)?(function\*?|class|interface|type|enum|const|let|var)\s+([A-Za-z_$][\w$]*)/;
const JS_DECL_KIND: Record<string, string> = {
  function: '関数',
  'function*': '関数',
  class: 'クラス',
  interface: '型',
  type: '型',
  enum: 'enum',
  const: '変数',
  let: '変数',
  var: '変数',
};
const JS_IMPORT_PATTERNS = [
  /\bfrom\s*['"]([^'"]+)['"]/,
  /^\s*import\s*['"]([^'"]+)['"]/,
  /\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/,
];
// React の state（const [x, setX] = useState(...)）。関数内で宣言されるためインデントを許容する
const REACT_STATE = /^\s*const\s+\[\s*([A-Za-z_$][\w$]*)\s*,\s*set[A-Za-z_$][\w$]*\s*\]\s*=\s*useState\b/;
// JSX の独自コンポーネント要素。型引数（Map<Foo>）を拾わないよう直前の文字を限定する
const JSX_COMPONENT = /(?:^|[\s(){}>&?:,])<([A-Z][\w.]*)/g;

function importSpecs(lines: string[]): string[] {
  const specs: string[] = [];
  for (const line of lines) {
    for (const pattern of JS_IMPORT_PATTERNS) {
      const m = line.match(pattern);
      if (m) {
        specs.push(m[1]);
        break;
      }
    }
  }
  return unique(specs);
}

// 宣言名 → 種別ラベル
function declarations(lines: string[]): Map<string, string> {
  const result = new Map<string, string>();
  for (const line of lines) {
    const m = line.match(JS_DECL);
    if (m && !result.has(m[2])) result.set(m[2], JS_DECL_KIND[m[1]] ?? '宣言');
  }
  return result;
}

function jsxComponents(lines: string[]): string[] {
  const names: string[] = [];
  for (const line of lines) {
    for (const m of line.matchAll(JSX_COMPONENT)) names.push(m[1]);
  }
  return unique(names);
}

// 文脈として意味を持たない行頭のキーワード（`import {`、`return (` など）
const CONTEXT_NOISE =
  /^(?:import|export|return|if|else|for|while|switch|case|default|try|catch|finally|throw|new|await|yield|this|super|typeof|void|delete|do|break|continue|with|debugger)\b/;

// ハンクヘッダーの文脈（関数名など）から識別子を取り出す
export function contextName(context: string): string | null {
  const trimmed = context.trim();
  if (!trimmed) return null;
  const decl = trimmed.match(JS_DECL);
  if (decl) return decl[2];
  // `  const foo = () => {` のようなインデント付き宣言
  const indented = trimmed.match(
    /^(?:export\s+)?(?:async\s+)?(?:function\*?|class|const|let|var)\s+([A-Za-z_$][\w$]*)/,
  );
  if (indented) return indented[1];
  // メソッド定義（`  render() {`）や CSS セレクタ（`.foo {`）等は `{` `(` `=` の手前まで。
  // キーワードや括弧で始まる行は文脈として役に立たないので捨てる
  const head = trimmed.split(/[{(=]/)[0].trim();
  if (!head || CONTEXT_NOISE.test(head) || !/^[A-Za-z_$.#@:[]/.test(head)) return null;
  return head.slice(0, 40);
}

// 宣言を種別ごとにまとめて items に加える（例: 関数追加: a, b / 型追加: X）
function pushDeclarations(items: SummaryItem[], decls: Map<string, string>, suffix: string): void {
  const byKind = new Map<string, string[]>();
  for (const [name, kind] of decls) {
    const list = byKind.get(kind) ?? [];
    list.push(name);
    byKind.set(kind, list);
  }
  for (const [kind, names] of byKind) items.push({ label: `${kind}${suffix}`, names });
}

function summarizeJs(lines: ChangedLines, contexts: string[]): SummaryItem[] {
  const items: SummaryItem[] = [];
  const addedImports = importSpecs(lines.added);
  const removedImports = importSpecs(lines.removed);
  pushIf(items, 'import 追加', without(addedImports, removedImports));
  pushIf(items, 'import 削除', without(removedImports, addedImports));
  pushIf(items, 'import 変更', intersect(addedImports, removedImports));

  const addedDecls = declarations(lines.added);
  const removedDecls = declarations(lines.removed);
  const onlyAdded = new Map([...addedDecls].filter(([name]) => !removedDecls.has(name)));
  const onlyRemoved = new Map([...removedDecls].filter(([name]) => !addedDecls.has(name)));
  const both = new Map([...addedDecls].filter(([name]) => removedDecls.has(name)));
  pushDeclarations(items, onlyAdded, '追加');
  pushDeclarations(items, onlyRemoved, '削除');
  pushDeclarations(items, both, '変更');

  const addedState = collect(lines.added, REACT_STATE);
  const removedState = collect(lines.removed, REACT_STATE);
  pushIf(items, 'state 追加', without(addedState, removedState));
  pushIf(items, 'state 削除', without(removedState, addedState));

  const addedJsx = jsxComponents(lines.added);
  const removedJsx = jsxComponents(lines.removed);
  pushIf(items, '要素追加', without(addedJsx, removedJsx));
  pushIf(items, '要素削除', without(removedJsx, addedJsx));

  // 変更箇所の文脈（追加・削除した宣言そのものは除く）
  const mentioned = new Set([...addedDecls.keys(), ...removedDecls.keys()]);
  const changedIn = unique(
    contexts.map(contextName).filter((n): n is string => n !== null && !mentioned.has(n)),
  );
  pushIf(items, '変更', changedIn);
  return items;
}

// ---------- CSS ----------

const CSS_EXT = /\.(?:css|scss|less)$/;
// トップレベルのセレクタ行（`.foo, .bar {`）
const CSS_SELECTOR = /^([^\s{}@/][^{}]*?)\s*\{\s*$/;
const CSS_VARIABLE = /^\s*(--[\w-]+)\s*:/;

function summarizeCss(lines: ChangedLines, contexts: string[]): SummaryItem[] {
  const items: SummaryItem[] = [];
  const addedSel = collect(lines.added, CSS_SELECTOR);
  const removedSel = collect(lines.removed, CSS_SELECTOR);
  pushIf(items, 'セレクタ追加', without(addedSel, removedSel));
  pushIf(items, 'セレクタ削除', without(removedSel, addedSel));
  const addedVars = collect(lines.added, CSS_VARIABLE);
  const removedVars = collect(lines.removed, CSS_VARIABLE);
  pushIf(items, 'CSS 変数追加', without(addedVars, removedVars));
  pushIf(items, 'CSS 変数削除', without(removedVars, addedVars));
  pushIf(items, 'CSS 変数変更', intersect(addedVars, removedVars));
  const mentioned = new Set([...addedSel, ...removedSel]);
  const changedIn = unique(
    contexts
      .map((c) => c.replace(/\s*\{\s*$/, '').trim())
      .filter((c) => c && !mentioned.has(c)),
  );
  pushIf(items, '変更', changedIn);
  return items;
}

// ---------- JSON ----------

const JSON_KEY = /^\s*"([^"]+)"\s*:/;

function summarizeJson(lines: ChangedLines): SummaryItem[] {
  const items: SummaryItem[] = [];
  const addedKeys = collect(lines.added, JSON_KEY);
  const removedKeys = collect(lines.removed, JSON_KEY);
  pushIf(items, 'キー追加', without(addedKeys, removedKeys));
  pushIf(items, 'キー削除', without(removedKeys, addedKeys));
  pushIf(items, '値変更', intersect(addedKeys, removedKeys));
  return items;
}

// ---------- Markdown ----------

const MD_HEADING = /^#{1,6}\s+(.+?)\s*#*\s*$/;

function summarizeMarkdown(lines: ChangedLines, contexts: string[]): SummaryItem[] {
  const items: SummaryItem[] = [];
  const added = collect(lines.added, MD_HEADING);
  const removed = collect(lines.removed, MD_HEADING);
  pushIf(items, '見出し追加', without(added, removed));
  pushIf(items, '見出し削除', without(removed, added));
  // git のハンクヘッダーは直前の見出し行になることが多い
  const changedIn = unique(
    contexts
      .map((c) => c.match(MD_HEADING)?.[1] ?? '')
      .filter((c) => c && !added.includes(c) && !removed.includes(c)),
  );
  pushIf(items, '変更', changedIn);
  return items;
}

// ---------- 共通 ----------

const MAX_HEADLINE_ITEMS = 3;
const MAX_HEADLINE_NAMES = 2;

export function formatItem(item: SummaryItem, maxNames = 6): string {
  const shown = item.names.slice(0, maxNames).join(', ');
  const rest = item.names.length - maxNames;
  return `${item.label}: ${shown}${rest > 0 ? ` ほか ${rest} 件` : ''}`;
}

export function summarizeFileChange(file: FileDiffMetadata): ChangeSummary {
  const lines = changedLines(file);
  const contexts = file.hunks
    .map((h) => h.hunkContext ?? '')
    .filter((c) => c.trim() !== '');
  const additions = lines.added.length;
  const deletions = lines.removed.length;

  let items: SummaryItem[];
  if (JS_EXT.test(file.name)) items = summarizeJs(lines, contexts);
  else if (CSS_EXT.test(file.name)) items = summarizeCss(lines, contexts);
  else if (/\.json$/.test(file.name)) items = summarizeJson(lines);
  else if (/\.mdx?$/.test(file.name)) items = summarizeMarkdown(lines, contexts);
  else items = [];

  const lineSummary = `+${additions} −${deletions} 行`;
  let headline: string;
  if (file.type === 'new') {
    headline = `新規追加（${additions} 行）`;
    const first = items.find((i) => i.label.endsWith('追加'));
    if (first) headline += `: ${formatItem(first, MAX_HEADLINE_NAMES)}`;
  } else if (file.type === 'deleted') {
    headline = `削除（${deletions} 行）`;
  } else if (file.type === 'rename-pure') {
    headline = '移動のみ（内容の変更なし）';
  } else {
    const parts = items.slice(0, MAX_HEADLINE_ITEMS).map((i) => formatItem(i, MAX_HEADLINE_NAMES));
    headline = parts.length > 0 ? parts.join(' · ') : lineSummary;
    if (file.type === 'rename-changed') headline = `移動 + ${headline}`;
  }
  return { headline, items };
}
