// ファイルごとの変更要約。エージェント（Claude Code 等）が API で登録し、UI が表示する。
// コメントと同様に対象リポジトリの .git/ 配下の JSON に保存する
import crypto from 'node:crypto';
import { assertSafeRef, commitDetail, compare, workingDiff } from './git.js';
import { WatchedJsonStore } from './jsonStore.js';

// author 未指定で登録された要約に付けるラベル
export const DEFAULT_SUMMARY_AUTHOR = 'agent';

export interface SummaryItem {
  scope: string;
  file: string;
  body: string;
  author: string;
  // 登録時点の、そのファイルの diff 内容のハッシュ。diff が変わったことの検知に使う。
  // 登録時に diff に含まれていなかったファイルは null
  patchHash: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface SummaryInput {
  file: string;
  body: string;
  patchHash: string | null;
}

export class SummaryStore extends WatchedJsonStore {
  private load(): SummaryItem[] {
    const raw = this.readJson() as { summaries?: unknown } | null;
    if (!raw || !Array.isArray(raw.summaries)) return [];
    return raw.summaries as SummaryItem[];
  }

  private save(summaries: SummaryItem[]): void {
    this.writeJson({ summaries });
  }

  list(scope?: string): SummaryItem[] {
    const all = this.load();
    return scope ? all.filter((s) => s.scope === scope) : all;
  }

  // 同じ scope + file の要約は上書きする
  upsert(scope: string, inputs: SummaryInput[], author: string): SummaryItem[] {
    const all = this.load();
    const now = new Date().toISOString();
    const saved: SummaryItem[] = [];
    for (const input of inputs) {
      const existing = all.find((s) => s.scope === scope && s.file === input.file);
      if (existing) {
        existing.body = input.body;
        existing.author = author;
        existing.patchHash = input.patchHash;
        existing.updatedAt = now;
        saved.push(existing);
      } else {
        const item: SummaryItem = {
          scope,
          file: input.file,
          body: input.body,
          author,
          patchHash: input.patchHash,
          createdAt: now,
          updatedAt: now,
        };
        all.push(item);
        saved.push(item);
      }
    }
    this.save(all);
    return saved;
  }

  // file を省略すると scope 全体を削除する
  remove(scope: string, file?: string): void {
    const all = this.load();
    this.save(all.filter((s) => s.scope !== scope || (file !== undefined && s.file !== file)));
  }
}

// ---------- scope と diff の対応 ----------

// scope（working / compare:<base>...<head> / commit:<sha>）に対応する patch を取得する
export async function scopePatch(repo: string, scope: string): Promise<string> {
  if (scope === 'working') return workingDiff(repo);
  if (scope.startsWith('compare:')) {
    const [base, head] = scope.slice('compare:'.length).split('...');
    if (!base || !head) throw invalidScope(scope);
    assertSafeRef(base);
    assertSafeRef(head);
    return (await compare(repo, base, head)).patch;
  }
  if (scope.startsWith('commit:')) {
    const sha = scope.slice('commit:'.length);
    if (!sha) throw invalidScope(scope);
    assertSafeRef(sha);
    return (await commitDetail(repo, sha)).patch;
  }
  throw invalidScope(scope);
}

function invalidScope(scope: string): Error {
  const err = new Error(`invalid scope: ${scope}`) as Error & { status: number };
  err.status = 400;
  return err;
}

// patch を `diff --git` 単位に分割し、ファイルパス（変更後。削除は変更前）→ そのファイル分の patch にする
export function splitPatchByFile(patch: string): Map<string, string> {
  const result = new Map<string, string>();
  const chunks = patch.split(/^(?=diff --git )/m).filter((c) => c.startsWith('diff --git '));
  for (const chunk of chunks) {
    const name = fileNameOf(chunk);
    if (name) result.set(name, chunk);
  }
  return result;
}

function fileNameOf(chunk: string): string | null {
  const lines = chunk.split('\n');
  // --- / +++ 行があれば確実（パスに空白が含まれる場合も区別できる）
  const plus = lines.find((l) => l.startsWith('+++ '));
  if (plus && plus !== '+++ /dev/null') return stripPrefix(plus.slice(4), 'b/');
  const minus = lines.find((l) => l.startsWith('--- '));
  if (minus && minus !== '--- /dev/null') return stripPrefix(minus.slice(4), 'a/');
  // 純粋なリネームなどハンクが無い場合は rename to、無ければヘッダーの b/ 側
  const renameTo = lines.find((l) => l.startsWith('rename to '));
  if (renameTo) return renameTo.slice('rename to '.length);
  const m = lines[0].match(/^diff --git a\/(.+) b\/(.+)$/);
  return m ? m[2] : null;
}

function stripPrefix(p: string, prefix: string): string {
  const unquoted = p.startsWith('"') && p.endsWith('"') ? p.slice(1, -1) : p;
  return unquoted.startsWith(prefix) ? unquoted.slice(prefix.length) : unquoted;
}

export function hashPatch(text: string): string {
  return crypto.createHash('sha1').update(text).digest('hex');
}

// scope の現在の diff から、ファイルごとの patch ハッシュを求める
export async function scopePatchHashes(repo: string, scope: string): Promise<Map<string, string>> {
  const patch = await scopePatch(repo, scope);
  const hashes = new Map<string, string>();
  for (const [file, text] of splitPatchByFile(patch)) hashes.set(file, hashPatch(text));
  return hashes;
}

// 登録時のハッシュと現在のハッシュを比べ、diff が変わった要約に stale を付ける。
// 現在の diff を取得できなかった scope（hashes に無い）は判定しない
export function markStale(
  items: SummaryItem[],
  hashesByScope: Map<string, Map<string, string>>,
): (SummaryItem & { stale: boolean })[] {
  return items.map((item) => {
    const current = hashesByScope.get(item.scope);
    const stale = current ? (current.get(item.file) ?? null) !== item.patchHash : false;
    return { ...item, stale };
  });
}

// ---------- 要約の依頼文（起動時の自動要約・UI の「要約を依頼」） ----------

// 主要なファイルとして依頼文に載せる既定の件数（変更量の多い順）
export const DEFAULT_REQUEST_LIMIT = 20;

export interface ChangedFile {
  file: string;
  additions: number;
  deletions: number;
  binary: boolean;
}

export type SummaryStatus = 'missing' | 'stale' | 'fresh';

export interface SummaryTarget extends ChangedFile {
  status: SummaryStatus;
}

export interface SummaryRequestInput {
  scope: string;
  // scope 全体の patch
  patch: string;
  // scope に登録済みの要約
  existing: SummaryItem[];
  // true なら登録済みのファイルも含めて全件を依頼する
  all: boolean;
  // 依頼するファイル数の上限。0 以下なら無制限
  limit: number;
  // 依頼文に書く登録先（例: http://localhost:8080）
  origin: string;
}

export interface SummaryRequest {
  scope: string;
  // scope の変更ファイル数
  total: number;
  // 要約が無い、または古くなったファイル数
  pending: number;
  // 依頼文に載せたファイル（変更量の多い順）
  targets: SummaryTarget[];
  // 上限やロックファイル等の除外により依頼文に載せなかったファイル数
  omitted: number;
  // 依頼文。依頼するファイルが無ければ null
  request: string | null;
}

// ファイル単位の patch から増減行数を数える。ハンク内の行だけを数えるため
// `--- a/` `+++ b/` のヘッダーや、`---` で始まる削除行の内容と混同しない
export function fileStats(chunk: string): Omit<ChangedFile, 'file'> {
  let additions = 0;
  let deletions = 0;
  let binary = false;
  let inHunk = false;
  for (const line of chunk.split('\n')) {
    if (line.startsWith('@@')) {
      inHunk = true;
      continue;
    }
    if (!inHunk) {
      if (line.startsWith('Binary files ') || line === 'GIT binary patch') binary = true;
      continue;
    }
    if (line.startsWith('+')) additions++;
    else if (line.startsWith('-')) deletions++;
  }
  return { additions, deletions, binary };
}

// 要約しても意味の薄い定型ファイル（ロックファイル・生成物）
const NOISE_PATTERNS = [
  /(^|\/)(pnpm-lock\.yaml|package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|bun\.lockb?|Cargo\.lock|Gemfile\.lock|poetry\.lock|composer\.lock|go\.sum|Podfile\.lock|flake\.lock)$/,
  /\.(snap|min\.js|min\.css|map)$/,
];

export function isNoiseFile(file: string): boolean {
  return NOISE_PATTERNS.some((re) => re.test(file));
}

// 主要なファイルを選ぶ: 定型ファイルとバイナリを除き、変更量（増減行数の合計）の多い順に limit 件。
// 同じ変更量なら patch の順（= パス順）を保つ
export function selectPrimaryFiles<T extends ChangedFile>(files: T[], limit: number): T[] {
  const churn = (f: ChangedFile) => f.additions + f.deletions;
  const sorted = files
    .filter((f) => !f.binary && !isNoiseFile(f.file))
    .sort((a, b) => churn(b) - churn(a));
  return limit > 0 ? sorted.slice(0, limit) : sorted;
}

// scope に応じた、ファイル単位の差分の確認方法
function diffCommandHint(scope: string): string {
  if (scope === 'working') {
    return '`git diff HEAD -- <file>`（未追跡ファイルは `git diff --no-index /dev/null <file>`）';
  }
  if (scope.startsWith('compare:')) {
    return `\`git diff ${scope.slice('compare:'.length)} -- <file>\``;
  }
  if (scope.startsWith('commit:')) {
    return `\`git show ${scope.slice('commit:'.length)} -- <file>\``;
  }
  return '';
}

// エージェント（Claude Code 等）に渡して、各ファイルの変更要約を API で登録してもらうための依頼文
export function buildSummaryRequest(input: {
  scope: string;
  origin: string;
  targets: SummaryTarget[];
  omitted: number;
}): string {
  const { scope, origin, targets, omitted } = input;
  const example = JSON.stringify({
    scope,
    author: 'Claude',
    summaries: [{ file: '<path>', body: '追加: …\n変更: …' }],
  });
  const moreUrl = `${origin}/api/summaries/request?scope=${encodeURIComponent(scope)}&limit=0&format=text`;
  return [
    'diff-reviewer に表示している差分について、各ファイルの変更内容を要約して登録してください。',
    '',
    `scope: \`${scope}\``,
    `差分の確認方法: ${diffCommandHint(scope)}`,
    '',
    '要約の方針:',
    '- 関数名や変数名の列挙ではなく、「何の機能・振る舞いが追加・変更・削除されたか」を、利用者やコードの動作の観点で書く',
    '- ファイルごとに 1〜4 行の箇条書き。各行は「追加:」「変更:」「削除:」「移動:」のいずれかで始める',
    '- diff から判断できないことは推測で書かない',
    '',
    `対象ファイル（${targets.length} 件。変更量の多い順）:`,
    ...targets.map(
      (t) =>
        `- ${t.file}（+${t.additions} −${t.deletions}${t.status === 'stale' ? '、diff 更新あり' : ''}）`,
    ),
    ...(omitted > 0
      ? [
          '',
          `※ 主要なファイルのみを載せています。残り ${omitted} 件（ロックファイル等の除外分を含む）の依頼文は次で取得できます:`,
          `curl -s "${moreUrl}"`,
        ]
      : []),
    '',
    '登録方法（1 回の PUT に複数ファイルをまとめてよい。数ファイルずつ分けて登録しても、その都度画面に反映される。author は任意、既定は "agent"）:',
    `curl -s -X PUT ${origin}/api/summaries -H 'Content-Type: application/json' -d '${example}'`,
    '',
    '登録すると diff-reviewer の画面にリロード無しで反映されます。',
    '',
  ].join('\n');
}

// scope の現在の diff と登録済みの要約から、依頼するファイルを決めて依頼文を組み立てる
export function planSummaryRequest(input: SummaryRequestInput): SummaryRequest {
  const existing = new Map(input.existing.map((s) => [s.file, s]));
  const changed: SummaryTarget[] = [];
  for (const [file, chunk] of splitPatchByFile(input.patch)) {
    const item = existing.get(file);
    const status: SummaryStatus = !item
      ? 'missing'
      : item.patchHash !== hashPatch(chunk)
        ? 'stale'
        : 'fresh';
    changed.push({ file, ...fileStats(chunk), status });
  }
  const pending = changed.filter((f) => f.status !== 'fresh');
  const candidates = input.all ? changed : pending;
  const targets = selectPrimaryFiles(candidates, input.limit);
  const omitted = candidates.length - targets.length;
  return {
    scope: input.scope,
    total: changed.length,
    pending: pending.length,
    targets,
    omitted,
    request:
      targets.length > 0
        ? buildSummaryRequest({ scope: input.scope, origin: input.origin, targets, omitted })
        : null,
  };
}
