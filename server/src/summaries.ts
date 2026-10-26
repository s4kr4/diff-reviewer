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
