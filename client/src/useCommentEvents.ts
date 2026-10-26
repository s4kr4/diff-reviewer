import { useServerEvents } from './useServerEvents';

// コメントの変更通知を購読する
export function useCommentEvents(onChange: () => void): void {
  useServerEvents('/api/comments/events', onChange);
}
