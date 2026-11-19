import { useCallback, useMemo, useRef, useState } from 'react';
import { FileDiff } from '@pierre/diffs/react';
import type {
  DiffLineAnnotation,
  FileContents,
  FileDiffLoadedFiles,
  FileDiffMetadata,
  OnDiffLineClickProps,
} from '@pierre/diffs';
import { api } from '../api';
import {
  annotationSlotsKey,
  annotationsFromSlotsKey,
  type AnnotationMeta,
} from '../commentAnnotations';
import { hashString } from '../contentHash';
import { countThreads } from '../threads';
import { useResolvedTheme } from '../useTheme';
import type { CommentActions } from '../useComments';
import { CommentWidget } from './CommentWidget';
import { CopyButton } from './CopyButton';
import {
  RebuildScrollGuard,
  useRestoreScrollAfterRebuild,
  type ScrollSnapshot,
} from './RebuildScrollGuard';

export type DiffViewType = 'unified' | 'split';

// 未変更行の展開に使う、old / new 各側の完全なファイル内容を取得できる ref
export interface FileRefs {
  old: string;
  new: string;
}

export const DIFF_THEMES = { light: 'github-light', dark: 'github-dark' } as const;

interface Props {
  file: FileDiffMetadata;
  viewType: DiffViewType;
  wrap: boolean;
  collapsed: boolean;
  onToggleCollapsed: () => void;
  commentActions: CommentActions;
  onOpenFile?: (path: string, line?: number) => void;
  anchorId: string;
  fileRefs?: FileRefs;
}

export function displayPath(file: FileDiffMetadata): string {
  if (file.prevName && file.prevName !== file.name) {
    return `${file.prevName} → ${file.name}`;
  }
  return file.name;
}

// コメントの保存キーになるファイルパス
export function commentPath(file: FileDiffMetadata): string {
  return file.name;
}

export function countChanges(file: FileDiffMetadata): {
  additions: number;
  deletions: number;
} {
  return file.hunks.reduce(
    (acc, hunk) => ({
      additions: acc.additions + hunk.additionLines,
      deletions: acc.deletions + hunk.deletionLines,
    }),
    { additions: 0, deletions: 0 },
  );
}

// 変更行数（追加 + 削除）がこの値以上のファイルは、既定で diff 本体を省略表示する
export const LARGE_DIFF_LINES = 500;

export function isLargeDiff(file: FileDiffMetadata): boolean {
  const { additions, deletions } = countChanges(file);
  return additions + deletions >= LARGE_DIFF_LINES;
}

const TYPE_LABEL: Record<string, { label: string; className: string }> = {
  new: { label: '追加', className: 'badge-add' },
  deleted: { label: '削除', className: 'badge-delete' },
  change: { label: '変更', className: 'badge-modify' },
  'rename-pure': { label: '移動', className: 'badge-rename' },
  'rename-changed': { label: '移動+変更', className: 'badge-rename' },
};

export function DiffFileCard({
  file,
  viewType,
  wrap,
  collapsed,
  onToggleCollapsed,
  commentActions,
  onOpenFile,
  anchorId,
  fileRefs,
}: Props) {
  const theme = useResolvedTheme();
  const [formTarget, setFormTarget] = useState<AnnotationMeta | null>(null);

  const filePath = commentPath(file);
  const { comments } = commentActions;
  const fileComments = useMemo(
    () => comments.filter((c) => c.file === filePath),
    [comments, filePath],
  );

  // @pierre/diffs は lineAnnotations の参照が変わると diff 全体の DOM を作り直す。
  // 枠（side と行の組）の集合が変わったときだけ配列を作り直し、返信・編集・削除や
  // コメントの再取得では同じ参照を渡す。枠の中身は renderAnnotation 経由で React が描き直す
  const slotsKey = annotationSlotsKey(fileComments, formTarget);
  const annotations = useMemo(() => annotationsFromSlotsKey(slotsKey), [slotsKey]);

  // 枠の集合が変わると再構築は避けられないので、その前後でスクロール位置を守る
  const cardRef = useRef<HTMLElement>(null);
  const scrollSnapshotRef = useRef<ScrollSnapshot | null>(null);
  useRestoreScrollAfterRebuild(annotations, cardRef, scrollSnapshotRef);

  // 送信中の枠。フォームは送信が終わるまで開いたままなので、二重送信を防ぐ
  const submittingRef = useRef<string | null>(null);

  const renderAnnotation = useCallback(
    (annotation: DiffLineAnnotation<AnnotationMeta>) => {
      const meta = annotation.metadata;
      if (!meta) return null;
      const matched = fileComments.filter(
        (c) => c.side === meta.side && c.line === meta.line,
      );
      const formOpen = formTarget?.side === meta.side && formTarget?.line === meta.line;
      return (
        <CommentWidget
          comments={matched}
          formOpen={formOpen}
          onSubmit={(body) => {
            const slot = `${meta.side}:${meta.line}`;
            if (submittingRef.current === slot) return;
            submittingRef.current = slot;
            // 追加が終わってからフォームを閉じる。先に閉じると、枠が消える再構築と
            // コメントが現れる再構築の 2 回が走る。失敗したときは入力を残すため閉じない
            commentActions
              .add({ file: filePath, side: meta.side, line: meta.line, body })
              .then(() => {
                // 送信中に別の行のフォームへ移っていた場合は、そちらを閉じない
                setFormTarget((prev) =>
                  prev && prev.side === meta.side && prev.line === meta.line ? null : prev,
                );
              })
              .catch(console.error)
              .finally(() => {
                if (submittingRef.current === slot) submittingRef.current = null;
              });
          }}
          onReply={(parentId, body) => commentActions.reply(parentId, body)}
          onUpdate={(id, body) => commentActions.update(id, body)}
          onDelete={(id) => commentActions.remove(id)}
          onCloseForm={() => setFormTarget(null)}
        />
      );
    },
    [fileComments, formTarget, filePath, commentActions],
  );

  const onLineNumberClick = useCallback((props: OnDiffLineClickProps) => {
    const side: 'old' | 'new' = props.annotationSide === 'deletions' ? 'old' : 'new';
    const target = { side, line: props.lineNumber };
    setFormTarget((prev) =>
      prev && prev.side === target.side && prev.line === target.line ? null : target,
    );
  }, []);

  // 未変更行の展開: 完全なファイル内容を返すと、ハンク間のセパレーターに展開ボタンが表示される
  const loadDiffFiles = useMemo(() => {
    if (!fileRefs) return undefined;
    const load = async (ref: string, p: string): Promise<FileContents> => {
      const res = await api.file(ref, p);
      if (res.binary) throw new Error(`バイナリファイルのため展開できません: ${p}`);
      // WORKING や HEAD のような可変 ref では同じ ref とパスでも内容が変わるため、
      // Worker Pool のキャッシュキーに内容ハッシュを含める
      return {
        name: p,
        contents: res.content,
        cacheKey: `${ref}:${p}#${hashString(res.content)}`,
      };
    };
    return async (fd: FileDiffMetadata): Promise<FileDiffLoadedFiles> => {
      if (fd.type === 'rename-pure') {
        return { oldFile: null, newFile: await load(fileRefs.new, fd.name) };
      }
      const [oldFile, newFile] = await Promise.all([
        load(fileRefs.old, fd.prevName ?? fd.name),
        load(fileRefs.new, fd.name),
      ]);
      return { oldFile, newFile };
    };
  }, [fileRefs]);

  const options = useMemo(
    () => ({
      diffStyle: viewType,
      overflow: wrap ? ('wrap' as const) : ('scroll' as const),
      theme: DIFF_THEMES,
      themeType: theme,
      disableFileHeader: true,
      onLineNumberClick,
      loadDiffFiles,
    }),
    [viewType, wrap, theme, onLineNumberClick, loadDiffFiles],
  );

  const { additions, deletions } = countChanges(file);
  const large = additions + deletions >= LARGE_DIFF_LINES;
  const typeInfo = TYPE_LABEL[file.type] ?? TYPE_LABEL.change;
  // バッジにはスレッド数（返信を除く指摘の件数）を出す
  const commentCount = countThreads(fileComments);

  return (
    <section className="diff-card" id={anchorId} ref={cardRef}>
      <header className="diff-card-header">
        <button
          className="collapse-btn"
          onClick={onToggleCollapsed}
          title={collapsed ? '展開' : '折りたたみ'}
        >
          {collapsed ? '▸' : '▾'}
        </button>
        <span className={`badge ${typeInfo.className}`}>{typeInfo.label}</span>
        <span className="diff-card-path">{displayPath(file)}</span>
        <CopyButton text={filePath} />
        {commentCount > 0 && <span className="badge badge-comment">💬 {commentCount}</span>}
        <span className="diff-card-stats">
          <span className="stat-add">+{additions}</span>
          <span className="stat-del">−{deletions}</span>
        </span>
        {onOpenFile && file.type !== 'deleted' && (
          <button
            className="btn btn-small"
            onClick={() => {
              const firstHunk = file.hunks[0];
              onOpenFile(file.name, firstHunk?.additionStart);
            }}
          >
            ファイルを開く
          </button>
        )}
      </header>
      {collapsed ? (
        // 変更行数が多いファイルは既定で省略されるため、その旨と展開手段を本文位置に示す。
        // 小さいファイルを手動で折りたたんだ場合はヘッダーのみにする
        large && (
          <div className="diff-collapsed-notice">
            <span>変更行数が多いため省略しています</span>
            <button className="btn btn-small" onClick={onToggleCollapsed}>
              差分を表示
            </button>
          </div>
        )
      ) : file.hunks.length > 0 ? (
        <>
          <RebuildScrollGuard
            trigger={annotations}
            cardRef={cardRef}
            snapshotRef={scrollSnapshotRef}
          />
          <FileDiff<AnnotationMeta>
            fileDiff={file}
            options={options}
            lineAnnotations={annotations}
            renderAnnotation={renderAnnotation}
          />
        </>
      ) : (
        <div className="diff-empty">差分を表示できません（バイナリファイル等）</div>
      )}
    </section>
  );
}
