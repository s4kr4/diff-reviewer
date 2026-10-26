import { useCallback, useEffect, useMemo, useState } from 'react';
import { api } from './api';
import type { SummaryItem } from './types';
import { useServerEvents } from './useServerEvents';

// scope に登録された変更要約を、ファイルパスをキーにして返す。
// エージェントが API や JSON 経由で登録した分もリロード無しで反映する
export function useSummaries(scope: string): Map<string, SummaryItem> {
  const [items, setItems] = useState<SummaryItem[]>([]);

  const reload = useCallback(async () => {
    const { summaries } = await api.summaries(scope);
    setItems(summaries);
  }, [scope]);

  useEffect(() => {
    reload().catch(console.error);
  }, [reload]);

  useServerEvents('/api/summaries/events', () => {
    reload().catch(console.error);
  });

  return useMemo(() => new Map(items.map((s) => [s.file, s])), [items]);
}
