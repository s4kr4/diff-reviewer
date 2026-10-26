import express from 'express';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import {
  assertSafePath,
  assertSafeRef,
  commitDetail,
  compare,
  fileContent,
  git,
  listTree,
  log,
  repoInfo,
  workingDiff,
} from './git.js';
import { CommentStore } from './comments.js';
import { analyzeDependencies, createGitDepsSource } from './deps.js';
import {
  DEFAULT_REQUEST_LIMIT,
  DEFAULT_SUMMARY_AUTHOR,
  planSummaryRequest,
  scopePatch,
  SummaryStore,
  markStale,
  scopePatchHashes,
} from './summaries.js';
import { openInBrowser } from './browser.js';

const usage = 'usage: pnpm start [repo-path] [--port <port>] [--base <ref>] [--open]';

function parseCli() {
  try {
    return parseArgs({
      options: {
        port: { type: 'string', short: 'p' },
        base: { type: 'string', short: 'b' },
        open: { type: 'boolean' },
      },
      allowPositionals: true,
    });
  } catch (err: any) {
    console.error(`error: ${err?.message || String(err)}`);
    console.error(usage);
    process.exit(1);
  }
}
const cli = parseCli();

const PORT = Number(cli.values.port ?? 8080);
if (!Number.isInteger(PORT) || PORT <= 0) {
  console.error(`error: --port の値が不正です: ${cli.values.port}`);
  console.error(usage);
  process.exit(1);
}
// pnpm 経由では cwd がパッケージディレクトリになるため、コマンド実行元（INIT_CWD）を基準に解決する
const invokeDir = process.env.INIT_CWD || process.cwd();
const repo = path.resolve(invokeDir, cli.positionals[0] || '.');
const openBrowser = cli.values.open === true;

// 起動時にリポジトリとして有効かを検証する
let gitDir: string;
try {
  gitDir = (await git(repo, ['rev-parse', '--absolute-git-dir'])).trim();
} catch {
  console.error(`error: ${repo} は git リポジトリではありません`);
  console.error(usage);
  process.exit(1);
}

// ブランチ比較の初期 base（--base）。指定があれば起動時に ref として解決できることを検証する
const defaultBase = cli.values.base ?? null;
if (defaultBase !== null) {
  try {
    assertSafeRef(defaultBase);
    await git(repo, ['rev-parse', '--verify', '--quiet', `${defaultBase}^{commit}`]);
  } catch {
    console.error(`error: --base の ref が見つかりません: ${defaultBase}`);
    console.error(usage);
    process.exit(1);
  }
}

const comments = new CommentStore(path.join(gitDir, 'diff-reviewer-comments.json'));
const summaries = new SummaryStore(path.join(gitDir, 'diff-reviewer-summaries.json'));

const app = express();
// /api/deps はファイル一覧を JSON ボディで受けるため、既定の 100kb より余裕を持たせる
app.use(express.json({ limit: '1mb' }));

type Handler = (req: express.Request, res: express.Response) => Promise<void>;
const wrap =
  (fn: Handler): express.RequestHandler =>
  async (req, res) => {
    try {
      await fn(req, res);
    } catch (err: any) {
      const status = Number.isInteger(err?.status) ? err.status : 500;
      res.status(status).json({ error: err?.message || String(err) });
    }
  };

// リクエストの author（投稿者ラベル）。未指定や空文字ならサーバー側の既定値（user）に任せる
function parseAuthor(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

app.get(
  '/api/repo',
  wrap(async (_req, res) => {
    res.json({ ...(await repoInfo(repo)), defaultBase });
  }),
);

app.get(
  '/api/working-diff',
  wrap(async (_req, res) => {
    res.json({ patch: await workingDiff(repo) });
  }),
);

app.get(
  '/api/compare',
  wrap(async (req, res) => {
    const base = String(req.query.base || '');
    const head = String(req.query.head || '');
    res.json(await compare(repo, base, head));
  }),
);

app.get(
  '/api/commits',
  wrap(async (req, res) => {
    const ref = String(req.query.ref || 'HEAD');
    const skip = Number(req.query.skip || 0);
    const limit = Math.min(Number(req.query.limit || 50), 200);
    res.json({ commits: await log(repo, ref, skip, limit) });
  }),
);

app.get(
  '/api/commit/:sha',
  wrap(async (req, res) => {
    res.json(await commitDetail(repo, req.params.sha));
  }),
);

app.get(
  '/api/tree',
  wrap(async (req, res) => {
    const ref = String(req.query.ref || 'WORKING');
    res.json({ files: await listTree(repo, ref) });
  }),
);

app.get(
  '/api/file',
  wrap(async (req, res) => {
    const ref = String(req.query.ref || 'WORKING');
    const p = String(req.query.path || '');
    res.json(await fileContent(repo, ref, p));
  }),
);

// diff に出てくるファイルの import 依存関係。
// 読み取り専用だが、ファイル一覧が長くなるため POST の JSON ボディで受ける
const MAX_DEPS_FILES = 500;
app.post(
  '/api/deps',
  wrap(async (req, res) => {
    const { ref, files } = req.body ?? {};
    if (typeof ref !== 'string' || !Array.isArray(files)) {
      res.status(400).json({ error: 'ref, files は必須です' });
      return;
    }
    if (files.length > MAX_DEPS_FILES) {
      res.status(400).json({ error: `files は ${MAX_DEPS_FILES} 件以下にしてください` });
      return;
    }
    if (ref !== 'WORKING') assertSafeRef(ref);
    for (const file of files) {
      if (typeof file !== 'string') {
        res.status(400).json({ error: 'files の要素は文字列である必要があります' });
        return;
      }
      assertSafePath(file);
    }
    res.json(await analyzeDependencies(createGitDepsSource(repo, ref), files));
  }),
);

// 変更通知（Server-Sent Events）。変更のたびに data イベントを送り、
// クライアントは受信時に一覧を再取得する（差分は送らない）
function changeEvents(subscribe: (listener: () => void) => () => void): express.RequestHandler {
  return (req, res) => {
    res.set({
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    });
    res.flushHeaders();
    const unsubscribe = subscribe(() => res.write('data: change\n\n'));
    // 無通信による接続切断を防ぐ keep-alive（コメント行はクライアントに届かない）
    const ping = setInterval(() => res.write(': ping\n\n'), 30_000);
    req.on('close', () => {
      clearInterval(ping);
      unsubscribe();
    });
  };
}

app.get('/api/comments/events', changeEvents((listener) => comments.subscribe(listener)));
app.get('/api/summaries/events', changeEvents((listener) => summaries.subscribe(listener)));

// 起動時の既定 scope。--base があればそのブランチ比較、無ければ UI と同じ候補から base を選ぶ。
// 比較が成り立たない（detached HEAD、base と head が同じ）場合は作業ツリー
async function defaultScope(): Promise<string> {
  const info = await repoInfo(repo);
  const base =
    defaultBase ??
    ['main', 'master', 'origin/main', 'origin/master'].find((b) => info.branches.includes(b));
  if (!base || info.currentBranch === 'HEAD' || info.currentBranch === base) return 'working';
  return `compare:${base}...${info.currentBranch}`;
}

// 変更要約の依頼文。起動元のエージェントが起動直後に取得し、ユーザーの依頼を待たずに主要なファイルの要約を登録する。
// UI の「要約を依頼」ボタンも同じ依頼文を使う。
//   scope:  省略時は起動時の既定 scope
//   limit:  依頼するファイル数の上限（変更量の多い順）。0 で無制限。既定 20
//   all=1:  登録済み（最新）のファイルも含めて依頼する
//   format=text: 依頼文だけをテキストで返す（curl からそのまま読める）
app.get(
  '/api/summaries/request',
  wrap(async (req, res) => {
    const scope = req.query.scope ? String(req.query.scope) : await defaultScope();
    const limit = req.query.limit === undefined ? DEFAULT_REQUEST_LIMIT : Number(req.query.limit);
    if (!Number.isInteger(limit) || limit < 0) {
      res.status(400).json({ error: 'limit は 0 以上の整数で指定してください' });
      return;
    }
    const all = req.query.all === '1' || req.query.all === 'true';
    const plan = planSummaryRequest({
      scope,
      patch: await scopePatch(repo, scope),
      existing: summaries.list(scope),
      all,
      limit,
      origin: `${req.protocol}://${req.get('host')}`,
    });
    if (req.query.format === 'text') {
      res.type('text/plain').send(plan.request ?? `${scope} に要約が必要なファイルはありません\n`);
      return;
    }
    res.json(plan);
  }),
);

// ファイルごとの変更要約。エージェントが登録し、UI の依存関係グラフに表示する。
// 一覧には、登録後に diff が変わったかどうか（stale）を付けて返す
app.get(
  '/api/summaries',
  wrap(async (req, res) => {
    const scope = req.query.scope ? String(req.query.scope) : undefined;
    const items = summaries.list(scope);
    const hashesByScope = new Map<string, Map<string, string>>();
    for (const s of new Set(items.map((item) => item.scope))) {
      try {
        hashesByScope.set(s, await scopePatchHashes(repo, s));
      } catch {
        // 解決できない scope（削除されたブランチ等）は stale 判定を省く
      }
    }
    res.json({ summaries: markStale(items, hashesByScope) });
  }),
);

// 登録・上書き。同じ scope + file は置き換える
app.put(
  '/api/summaries',
  wrap(async (req, res) => {
    const { scope, author, summaries: entries } = req.body ?? {};
    if (typeof scope !== 'string' || !scope || !Array.isArray(entries) || entries.length === 0) {
      res.status(400).json({ error: 'scope, summaries（1 件以上）は必須です' });
      return;
    }
    for (const entry of entries) {
      if (
        typeof entry?.file !== 'string' ||
        typeof entry?.body !== 'string' ||
        !entry.body.trim()
      ) {
        res.status(400).json({ error: 'summaries の各要素には file と body（空でない文字列）が必要です' });
        return;
      }
      assertSafePath(entry.file);
    }
    // scope を検証しつつ、登録時点の diff のハッシュを控える
    const hashes = await scopePatchHashes(repo, scope);
    const saved = summaries.upsert(
      scope,
      entries.map((entry: { file: string; body: string }) => ({
        file: entry.file,
        body: entry.body.trim(),
        patchHash: hashes.get(entry.file) ?? null,
      })),
      parseAuthor(author) ?? DEFAULT_SUMMARY_AUTHOR,
    );
    res.json({ summaries: saved });
  }),
);

// 削除。file を省略すると scope 全体
app.delete(
  '/api/summaries',
  wrap(async (req, res) => {
    const scope = String(req.query.scope || '');
    if (!scope) {
      res.status(400).json({ error: 'scope は必須です' });
      return;
    }
    const file = req.query.file ? String(req.query.file) : undefined;
    if (file) assertSafePath(file);
    summaries.remove(scope, file);
    res.json({ ok: true });
  }),
);

app.get(
  '/api/comments',
  wrap(async (req, res) => {
    const scope = req.query.scope ? String(req.query.scope) : undefined;
    res.json({ comments: comments.list(scope) });
  }),
);

app.post(
  '/api/comments',
  wrap(async (req, res) => {
    const { scope, file, side, line, body, author } = req.body ?? {};
    if (!scope || !file || !side || typeof line !== 'number' || !body) {
      res.status(400).json({ error: 'scope, file, side, line, body は必須です' });
      return;
    }
    res.json(comments.add({ scope, file, side, line, body, author: parseAuthor(author) }));
  }),
);

// スレッドへの返信。位置情報（scope / file / side / line）は親コメントから引き継ぐ
app.post(
  '/api/comments/:id/replies',
  wrap(async (req, res) => {
    const { body, author } = req.body ?? {};
    if (!body) {
      res.status(400).json({ error: 'body は必須です' });
      return;
    }
    res.json(comments.reply(req.params.id, body, parseAuthor(author)));
  }),
);

app.put(
  '/api/comments/:id',
  wrap(async (req, res) => {
    const { body } = req.body ?? {};
    if (!body) {
      res.status(400).json({ error: 'body は必須です' });
      return;
    }
    res.json(comments.update(req.params.id, body));
  }),
);

app.delete(
  '/api/comments/:id',
  wrap(async (req, res) => {
    comments.remove(req.params.id);
    res.json({ ok: true });
  }),
);

// ビルド済みクライアントがあれば配信する（本番モード）
const clientDist = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../client/dist',
);
if (fs.existsSync(clientDist)) {
  app.use(express.static(clientDist));
  app.get('*', (req, res, next) => {
    if (req.path.startsWith('/api/')) return next();
    res.sendFile(path.join(clientDist, 'index.html'));
  });
}

app.listen(PORT, () => {
  const url = `http://localhost:${PORT}`;
  console.log(`diff-reviewer: repo=${repo}`);
  console.log(`diff-reviewer: ${url}`);
  console.log(
    `diff-reviewer: 変更要約の依頼文（エージェント向け）: curl -s "${url}/api/summaries/request?format=text"`,
  );
  if (!fs.existsSync(clientDist)) {
    console.log('diff-reviewer: client/dist が無いため API のみ提供中（開発時は Vite 側 http://localhost:5173 を開く）');
  }
  // --open のときブラウザの新規ウィンドウで開いてアクティブにする
  // （dev モードは tsx watch が再起動のたびに実行するため既定では開かない）
  if (openBrowser) {
    openInBrowser(url).catch((err) => {
      console.log(`diff-reviewer: ブラウザを開けませんでした（${err?.message ?? err}）`);
    });
  }
});
