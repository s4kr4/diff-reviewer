export interface RepoInfo {
  root: string;
  gitDir: string;
  name: string;
  currentBranch: string;
  branches: string[];
  // 起動時に --base で指定されたブランチ比較の初期 base。未指定なら null
  defaultBase: string | null;
}

export interface CommitInfo {
  sha: string;
  parents: string[];
  author: string;
  email: string;
  date: string;
  subject: string;
  body: string;
}

export interface CommentItem {
  id: string;
  scope: string;
  file: string;
  side: 'old' | 'new';
  line: number;
  body: string;
  // スレッドのルートコメントの id。ルートコメント自身は null。返信も位置情報（scope 〜 line）をルートと同じ値で持つ
  parentId: string | null;
  // 投稿者。UI からの投稿は 'user'、エージェントからの返信は任意のラベル（例: 'Claude'）
  author: string;
  createdAt: string;
  updatedAt: string;
}

export interface FileTarget {
  ref: string;
  path: string;
  line?: number;
}

// POST /api/deps のレスポンス。edges の向きは「from が to を import している」
export interface DepsNode {
  path: string;
  // ref 上に存在するか。削除されたファイルは false
  exists: boolean;
}

export interface DepsEdge {
  from: string;
  to: string;
}

export interface DepsResult {
  nodes: DepsNode[];
  edges: DepsEdge[];
  // 相対パスやエイリアスとして解決を試みたが見つからなかった import
  unresolved: { from: string; specifier: string }[];
}

// エージェントが登録したファイルごとの変更要約（GET /api/summaries）
export interface SummaryItem {
  scope: string;
  file: string;
  body: string;
  author: string;
  patchHash: string | null;
  createdAt: string;
  updatedAt: string;
  // 登録後に diff が変わった（要約が古い可能性がある）
  stale: boolean;
}

// GET /api/summaries/request のレスポンス。エージェントに渡す依頼文と、その対象
export interface SummaryRequest {
  scope: string;
  total: number;
  pending: number;
  targets: {
    file: string;
    additions: number;
    deletions: number;
    binary: boolean;
    status: 'missing' | 'stale' | 'fresh';
  }[];
  omitted: number;
  request: string | null;
}
