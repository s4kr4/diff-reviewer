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

// コメントの変更通知（Server-Sent Events）。変更のたびに data イベントを送り、
// クライアントは受信時に一覧を再取得する（差分は送らない）
app.get('/api/comments/events', (req, res) => {
  res.set({
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
  });
  res.flushHeaders();
  const unsubscribe = comments.subscribe(() => res.write('data: change\n\n'));
  // 無通信による接続切断を防ぐ keep-alive（コメント行はクライアントに届かない）
  const ping = setInterval(() => res.write(': ping\n\n'), 30_000);
  req.on('close', () => {
    clearInterval(ping);
    unsubscribe();
  });
});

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
