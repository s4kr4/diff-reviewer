import fs from 'node:fs';
import path from 'node:path';

// `.git/` 配下の JSON ファイルを保存先にするストアの共通部分。
// 自身の save に加えて、エージェント等が JSON を直接編集した場合も fs.watch で検知して購読者に通知する
export abstract class WatchedJsonStore {
  private listeners = new Set<() => void>();
  private watcher: fs.FSWatcher | null = null;
  private notifyTimer: NodeJS.Timeout | null = null;

  constructor(protected readonly filePath: string) {}

  // 変更通知を購読する。戻り値の関数で解除する
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    if (!this.watcher) this.startWatching();
    return () => {
      this.listeners.delete(listener);
      if (this.listeners.size === 0) this.stopWatching();
    };
  }

  private startWatching(): void {
    // ファイルは最初の保存まで存在しないため、ディレクトリを監視してファイル名で絞る
    const dir = path.dirname(this.filePath);
    const name = path.basename(this.filePath);
    try {
      this.watcher = fs.watch(dir, (_event, filename) => {
        if (filename === name) this.notify();
      });
    } catch {
      // 監視できない環境では save 時の通知だけになる
      this.watcher = null;
    }
  }

  private stopWatching(): void {
    this.watcher?.close();
    this.watcher = null;
  }

  // 連続した書き込み（save と fs.watch の二重検知を含む）をまとめて 1 回の通知にする
  protected notify(): void {
    if (this.notifyTimer) return;
    this.notifyTimer = setTimeout(() => {
      this.notifyTimer = null;
      for (const listener of this.listeners) listener();
    }, 100);
  }

  protected readJson(): unknown {
    try {
      return JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
    } catch {
      return null;
    }
  }

  protected writeJson(data: unknown): void {
    fs.writeFileSync(this.filePath, JSON.stringify(data, null, 2) + '\n');
    this.notify();
  }
}
