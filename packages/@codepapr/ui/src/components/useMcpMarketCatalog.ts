import { useCallback, useEffect, useRef, useState } from 'react';
import { errorMessage } from '@codepapr/common';
import { dedupListings, fetchMarketServers } from '../tools/mcpMarketApi';
import type { MarketMCPListing } from '../utils/mcpMarketTypes';

/** 搜索、追加页、重试共用当前查询。旧请求不能替换新结果，出错也不能丢失游标。 */
export function useMcpMarketCatalog(searchQuery: string) {
  const query = searchQuery.trim();
  const [listings, setListings] = useState<MarketMCPListing[]>([]);
  const [cursor, setCursor] = useState<string>();
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState('');
  const active = useRef<AbortController | null>(null);
  const usedCursors = useRef(new Set<string>());

  const load = useCallback(async (next?: string) => {
    if (active.current) return;
    const request = new AbortController();
    active.current = request;
    setError('');
    setIsLoading(true);
    try {
      const result = await fetchMarketServers({ search: query || undefined, cursor: next, signal: request.signal });
      if (request.signal.aborted) return;
      if (next) usedCursors.current.add(next);
      setListings(current => next ? dedupListings([...current, ...result.listings]) : result.listings);
      const { nextCursor, hasMore } = result.pagination;
      setCursor(hasMore && nextCursor && !usedCursors.current.has(nextCursor) ? nextCursor : undefined);
    } catch (err) {
      if (!request.signal.aborted) setError(errorMessage(err) || 'MCP');
    } finally {
      if (active.current === request) {
        active.current = null;
        setIsLoading(false);
      }
    }
  }, [query]);

  useEffect(() => {
    setListings([]);
    setCursor(undefined);
    setError('');
    setIsLoading(true);
    usedCursors.current.clear();
    const timer = window.setTimeout(() => void load(), query ? 350 : 0);
    return () => {
      window.clearTimeout(timer);
      active.current?.abort();
      active.current = null;
    };
  }, [load, query]);

  return { listings, isLoading, error, hasMore: Boolean(cursor), loadPage: () => void load(cursor) };
}
