# diff-reviewer

ローカル開発用の diff / 変更履歴レビューツール。GitHub の Pull Request 風の UI で、任意のローカル git リポジトリを閲覧できる。

## 機能

- **作業ツリー**: HEAD と作業ツリーの差分（staged / unstaged / 未追跡ファイルを含む）
- **ブランチ比較**: `git diff base...head`（GitHub PR と同じ 3 点ドット比較）とコミット一覧
- **履歴**: コミット一覧から選択して各コミットの差分を閲覧
- **ファイル**: 任意の ref（作業ツリー / ブランチ / コミット）のファイルツリーとシンタックスハイライト付きビューア。diff の「ファイルを開く」から該当行へジャンプ可能
- **行コメント**: diff の行番号クリックでコメントを追加。対象リポジトリの `.git/diff-reviewer-comments.json` にローカル保存（作業ツリーを汚さない）
- **スレッド**: コメントに返信できる。エージェント（Claude 等）が API から返信すると投稿者名付きで表示される。コメントタブでもスレッド単位で確認・返信できる
- **自動更新**: コメントの変更はサーバーから通知され（`GET /api/comments/events`、Server-Sent Events）、API 経由でも JSON の直接編集でもリロード無しで画面に反映される
- **依存関係グラフ**: diff 画面の「依存関係」ボタンで、変更ファイルとその import 先 / import 元をグラフ表示する（TypeScript / JavaScript）。ノードは変更種別で色分けされ、削除されたファイルへ残っている参照は赤い破線で示される。変更ファイルのノードをクリックすると diff 本体へ、関連ファイルのノードをクリックするとファイルビューへ移動する。ノードには増減行数を表示し、右側の概要パネルに各変更ファイルの要約を一覧する。要約はエージェント（Claude Code 等）が `PUT /api/summaries` で登録したもの（「何の機能が追加・変更・削除されたか」の文章）を優先し、無ければ変更要素の自動抽出（import の追加・削除、関数 / 型 / 変数の追加・削除・変更、React の state や要素の追加、CSS セレクタ、JSON のキー、Markdown の見出し）を表示する。ツールバーの「要約を依頼」で、対象ファイル一覧と登録方法を含む依頼文をコピーしてエージェントに貼り付けられる。エージェントから起動する場合は、起動直後に `GET /api/summaries/request` で主要なファイルの依頼文を取得して登録できるため、利用者が依頼しなくても要約が揃う（「起動時の自動要約」を参照）。ノードにカーソルを合わせる / クリックすると、そのファイルの変更種別・増減行数・要約・変更箇所（ハンクの行範囲と関数名）・グラフ内の import 先 / import 元を表示する。グラフはホイール（トラックパッドのスクロール・ピンチも可）でカーソル位置を中心に拡大・縮小し、背景のドラッグで移動できる。パネルは高さを変えられるほか、「最大化」で画面全体に表示できる（Esc で戻る）。関連ファイル（変更されていないファイル）はツールバーの「関連ファイル」で表示範囲を選べる（表示しない / 同じディレクトリ / 近いディレクトリ / すべて。既定は「近いディレクトリ」）。近さは変更ファイルとのディレクトリの距離（共通の親ディレクトリからそれぞれのディレクトリまで下る段数の和。同じディレクトリは 0、親子は 1、隣のディレクトリは 2）で測り、辺でつながっている変更ファイルのうち最も近いものとの距離が、同じディレクトリなら 0、近いディレクトリなら 2 以下のものだけを表示する。範囲外で隠れた隣接ファイルは概要パネルの「範囲外」に折りたたんで列挙する。tsconfig の `paths` / `baseUrl` と pnpm workspace のパッケージ名も解決する
- Unified / Split 表示切り替え、シンタックスハイライト付き diff
- ハンク間で折りたたまれた未変更行の展開（GitHub PR と同様の展開ボタン）
- 変更行数が多いファイル（追加 + 削除が 500 行以上）は既定で diff 本体を省略表示し、「差分を表示」で展開。ファイルごとの開閉状態はブラウザのタブを閉じるまで保持

## セットアップ

pnpm を使用する（未導入なら `corepack enable pnpm` で有効化できる）。

```sh
pnpm install
```

## 使い方

### 開発モード（このツール自体を開発するとき）

```sh
pnpm dev /path/to/target-repo
```

- Vite dev サーバー: http://localhost:5173 （こちらを開く）
- API サーバー: http://localhost:8080

### 通常利用

```sh
pnpm build   # 初回とクライアント更新時のみ
pnpm start /path/to/target-repo --open
```

`--open` を付けると起動時にブラウザが自動で開く（Chromium 系 / Firefox が既定ブラウザなら新規ウィンドウ、それ以外はブラウザ既定の挙動）。付けない場合は http://localhost:8080 を手動で開く。

コマンドライン引数（`pnpm dev` / `pnpm start` 共通）:

| 引数 | 既定値 | 説明 |
| --- | --- | --- |
| `[repo-path]` | カレントディレクトリ | 対象リポジトリのパス |
| `--port <port>`（`-p`） | 8080 | API サーバーのポート |
| `--base <ref>`（`-b`） | main / master / origin/main / origin/master のうち最初に存在するもの | ブランチ比較の初期 base。URL に `?base=` がある場合はそちらを優先 |
| `--open` | （無効） | 起動時にブラウザで開いてアクティブにする |

注意: 開発モードで `--port` を変える場合は、Vite の API プロキシ先（`client/vite.config.ts`）も合わせて変更が必要。

## 構成

```
diff-reviewer/
├── server/   Express + git CLI ラッパー（API とビルド済みクライアントの配信）
└── client/   Vite + React + @pierre/diffs（Shiki ベースの diff レンダリング）
```

サーバーは git コマンドの薄い HTTP ラッパーで、リポジトリの状態は一切変更しない（読み取り専用）。コメントの書き込み先も `.git/` 配下の JSON のみ。

## コメントデータ

行コメントは対象リポジトリの `<git dir>/diff-reviewer-comments.json` に保存される（`git rev-parse --absolute-git-dir` で場所を特定できる）。エージェント等が機械的に読む場合はこのファイルを直接読むか、サーバー起動中なら `GET /api/comments` を使う。

各コメントは `scope`（`working` / `compare:<base>...<head>` / `commit:<sha>`）・`file`・`side`（`new`=変更後 / `old`=変更前）・`line`・`body` に加えて、スレッド用の `parentId`（ルートコメントは `null`、返信はルートの `id`）と `author`（UI からの投稿は `user`、エージェントの返信は任意のラベル）を持つ。返信の位置情報（`scope` 〜 `line`）はルートと同じ値になる。スレッド対応前の JSON（`parentId` / `author` が無い）も読み込み時に補われる。

| メソッド | パス | 説明 |
| --- | --- | --- |
| GET | `/api/comments?scope=<scope>` | 一覧（返信を含む）。`scope` は省略可 |
| POST | `/api/comments` | ルートコメントを追加。`scope, file, side, line, body`（`author` は省略時 `user`） |
| POST | `/api/comments/:id/replies` | スレッドに返信。`body`（`author` は省略時 `user`）。位置情報はルートから引き継ぎ、返信への返信も同じスレッドに入る |
| PUT | `/api/comments/:id` | 本文を更新。`body` |
| DELETE | `/api/comments/:id` | 削除。ルートを削除するとその返信もまとめて削除される |
| GET | `/api/comments/events` | 変更通知（Server-Sent Events）。変更のたびに `data: change` を送る |

### 依存関係

| メソッド | パス | 説明 |
| --- | --- | --- |
| POST | `/api/deps` | `{ ref, files }` を受け取り、`files` の import 先・import 元を `{ nodes, edges, unresolved }` で返す。`ref` は `WORKING` またはブランチ名 / コミット SHA、`files` はリポジトリ相対パス（500 件まで）。`edges` の向きは「`from` が `to` を import している」。読み取り専用だが、ファイル一覧が長くなるため POST で受ける |

## 変更要約データ

依存関係グラフに表示するファイルごとの変更要約は、対象リポジトリの `<git dir>/diff-reviewer-summaries.json` に保存される。サーバー自身は LLM を呼ばず、エージェント（Claude Code 等）が diff を読んで API で登録する。依頼文（scope・対象ファイル一覧・差分の確認方法・登録用の `curl`）はサーバーが `GET /api/summaries/request` で組み立て、UI の「要約を依頼」ボタンはそれをコピーする。

各要約は `scope`（コメントと同じ `working` / `compare:<base>...<head>` / `commit:<sha>`）・`file`・`body`（「追加:」「変更:」「削除:」「移動:」で始まる 1〜4 行の箇条書きを想定）・`author`・`patchHash`（登録時点のそのファイルの diff のハッシュ）を持つ。一覧 API は現在の diff と比べて `stale`（登録後に diff が変わった）を付けて返し、UI では「diff 更新あり」と表示する。

| メソッド | パス | 説明 |
| --- | --- | --- |
| GET | `/api/summaries?scope=<scope>` | 一覧（`stale` 付き）。`scope` は省略可 |
| GET | `/api/summaries/request?scope=<scope>&limit=<n>&all=1&format=text` | 要約の依頼文。`scope` 省略時は起動時の既定 scope。`limit` は主要なファイルの件数（既定 20、`0` で無制限）、`all=1` で登録済み（最新）のファイルも含める、`format=text` で依頼文だけをテキストで返す。JSON では `{ scope, total, pending, targets, omitted, request }`（`request` は対象が無ければ `null`） |
| PUT | `/api/summaries` | 登録・上書き。`{ scope, author?, summaries: [{ file, body }] }`。同じ `scope` + `file` は置き換える。`author` 省略時は `agent` |
| DELETE | `/api/summaries?scope=<scope>&file=<path>` | 削除。`file` を省略すると `scope` 全体 |
| GET | `/api/summaries/events` | 変更通知（Server-Sent Events）。変更のたびに `data: change` を送る |

### 起動時の自動要約

利用者が「要約を依頼」を押さなくても要約が見られるように、サーバーは `GET /api/summaries/request` で「いま要約が必要な主要なファイル」の依頼文を返す（起動ログにも取得コマンドを出す）。エージェント（Claude Code 等）から diff-reviewer を起動する場合は、起動確認の直後にこれを取得し、利用者の操作を待たずに要約を作って `PUT /api/summaries` で登録する。要約の作成は別のサブエージェント等に任せて非同期に進めてよく、数ファイルずつ登録してもその都度画面に反映される。

```sh
pnpm start /path/to/target-repo --port 8080 --base main            # バックグラウンドで起動
curl -s "http://localhost:8080/api/summaries/request?format=text"   # 依頼文（対象が無ければその旨の 1 行）
# → 依頼文に従って各ファイルの要約を作り、PUT /api/summaries で登録する
```

- `scope` を省略すると起動時の既定 scope になる。`--base` があればそのブランチ比較（`compare:<base>...<現在のブランチ>`）、無ければ main / master / origin/main / origin/master との比較、比較が成り立たない（detached HEAD、base と現在のブランチが同じ）場合は `working`
- 「主要なファイル」は、ロックファイル（`pnpm-lock.yaml` など）・生成物（`*.snap` / `*.min.js` / `*.min.css` / `*.map`）・バイナリを除き、変更量（増減行数の合計）の多い順に `limit` 件（既定 20）。載せなかった分の件数と、残りを取得する URL（`limit=0`）を依頼文に添える
- 既定では要約が無い・古くなった（`stale`）ファイルだけを対象にするため、起動のたびに呼んでも、登録済みの要約が最新なら「要約が必要なファイルはありません」と返るだけで済む
- UI の「要約を依頼」ボタンも同じ API の依頼文（`limit=0`。未登録・古いものが無ければ `all=1` で全件）をコピーする

## 既知の制限

- マージコミットの差分は表示されない（`git diff-tree` の既定挙動）
- シンボル定義へのジャンプ（LSP 相当）は未対応。ファイル名絞り込みと行ジャンプのみ
- コメントは「ファイル + 行番号 + スコープ」に紐づくため、その後の編集で行がずれると diff 上に表示されなくなる（コメントタブには残る）
- 依存関係の抽出は TypeScript / JavaScript のみ。正規表現ベースのため文字列中の import 風の記述を誤検知することがある
- 依存関係グラフの「変更要素（自動抽出）」はルールベース（正規表現）で、宣言の検出はトップレベルの行に限る。変更箇所の関数名は git のハンクヘッダーに依存するため、関数の直後の変更が直前の関数に帰属することがある。文章としての要約はエージェントの登録が必要
