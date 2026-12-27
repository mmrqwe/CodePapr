import { useState, useRef, useCallback, useMemo, useEffect, useDeferredValue, useId, memo } from 'react';
import { getTranslation, normalizeLang } from '../utils/i18n';
import { useSearchPopup } from './useSearchPopup';
import type { ChangeEvent, KeyboardEvent, MouseEvent as ReactMouseEvent } from 'react';
import { useAgentStore, type UIMessage } from '../store/agentStore';
import { MAX_RESULTS, useWorkspaceSearch, type FileMode, type FileResult } from './useWorkspaceSearch';
import type { PreviewLocation } from '../utils/projectDiagnosticLocations';
import { literalSearch, searchMessages, searchSnippet, type MsgResult, type MsgScope } from './conversationSearchResults';

const EMPTY_MESSAGES: readonly UIMessage[] = [];
const EMPTY_FILE_RESULTS: readonly FileResult[] = [];
type SearchTab = 'conversation' | 'files';

function formatRelativeTime(ts: number, t: ReturnType<typeof getTranslation>, dateFormat: Intl.DateTimeFormat): string {
  const diff = Date.now() - ts;
  if (diff < 0) return '';
  const mins = Math.floor(diff / 60000);
  if (mins < 1) return t.justNow;
  if (mins < 60) return `${mins}${t.minutesAgo}`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}${t.hoursAgo}`;
  return Number.isNaN(new Date(ts).getTime()) ? '' : dateFormat.format(ts);
}

function renderSnippet(ctx: ReturnType<typeof searchSnippet>) {
  return <>
    {ctx.before}
    {ctx.match && <span className="font-semibold text-warn bg-warn-bg rounded-sm px-0.5">{ctx.match}</span>}
    {ctx.after}
  </>;
}

interface ConversationSearchProps { onNavigateToFile: (location: PreviewLocation) => void; }

export const ConversationSearch = memo(function ConversationSearch({ onNavigateToFile }: ConversationSearchProps) {
  const lang = useAgentStore((s) => normalizeLang(s.settings.lang));
  const t = getTranslation(lang);
  const hasMessages = useAgentStore((s) => s.messages.length > 0);
  const activeSessionId = useAgentStore(state => state.activeSessionId);

  const [query, setQuery] = useState('');
  const trimmedQuery = query.trim();
  const deferredQuery = useDeferredValue(trimmedQuery);
  const [open, setOpen] = useState(false);
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [tab, setTab] = useState<SearchTab>('conversation');
  const [msgScope, setMsgScope] = useState<MsgScope>('all');
  const [fileMode, setFileMode] = useState<FileMode>('content');
  const [composing, setComposing] = useState(false);
  const ready = !composing && deferredQuery === trimmedQuery;
  const messages = useAgentStore((s) => open && tab === 'conversation' && ready && deferredQuery ? s.messages : EMPTY_MESSAGES);
  const { current: currentFileResult, workspacePath, canNavigate, retry } =
    useWorkspaceSearch(open && tab === 'files' && ready ? trimmedQuery : '', fileMode);

  const listId = useId();
  const selectedRef = useRef<HTMLButtonElement | null>(null);
  const find = useMemo(() => literalSearch(deferredQuery), [deferredQuery]);
  const dateFormat = useMemo(() => new Intl.DateTimeFormat(lang === 'en' ? 'en-US' : lang, {
    month: 'short', day: 'numeric',
  }), [lang]);
  const { results: msgResults, total: msgTotal } = useMemo(
    () => searchMessages(messages, find, msgScope, MAX_RESULTS), [messages, find, msgScope],
  );

  const fileLoading = tab === 'files' && Boolean(workspacePath && trimmedQuery) && !currentFileResult;
  const results = tab === 'conversation' ? msgResults : currentFileResult?.results ?? EMPTY_FILE_RESULTS;
  const totalCount = tab === 'conversation' ? msgTotal : results.length;
  const skippedFiles = currentFileResult?.skippedFiles ?? 0;
  const isTruncated = tab === 'conversation' ? msgTotal > MAX_RESULTS : currentFileResult?.truncated;
  const hasQuery = trimmedQuery.length > 0;
  const hasResults = results.length > 0;
  const showPanel = open && hasQuery;
  const { root, input: inputRef, panel: panelRef, style: panelStyle } = useSearchPopup(showPanel, setOpen);

  useEffect(() => {
    const findFile = () => {
      setTab('files');
      setFileMode('filename');
      setOpen(true);
      inputRef.current?.focus();
      inputRef.current?.select();
    };
    window.addEventListener('codepapr:find-project-file', findFile);
    return () => window.removeEventListener('codepapr:find-project-file', findFile);
  }, [inputRef]);

  useEffect(() => { setSelectedIndex(0); }, [trimmedQuery, activeSessionId, tab, msgScope, fileMode]);
  useEffect(() => { setSelectedIndex(index => index < results.length ? index : 0); }, [results.length]);
  useEffect(() => {
    selectedRef.current?.scrollIntoView?.({ block: 'nearest' });
  }, [selectedIndex, deferredQuery, activeSessionId, hasResults]);

  const scrollToMessage = (id: string) => {
    const state = useAgentStore.getState();
    if (state.activeSessionId !== activeSessionId || !state.messages.some(message => message.id === id)) return;
    // 聊天区统一处理已渲染、折叠和窗口外的消息，并暂停自动跟随滚动。
    state.requestChatScrollToMessage(id);
    setOpen(false);
  };
  const navigateToFile = (f: FileResult) => {
    if (!canNavigate()) return;
    // Hand off keyboard focus. If search is reopened during the read, the
    // incoming editor must not steal focus back from that new search.
    inputRef.current?.blur();
    onNavigateToFile({
      path: f.path, line: f.line, column: f.column ?? 1,
      ...(f.column != null ? { columnEncoding: 'codepoint' } : {}),
    });
    setOpen(false);
  };

  const handleFocus = useCallback(() => { if (query.trim()) setOpen(true); }, [query]);
  const handleChange = useCallback((e: ChangeEvent<HTMLInputElement>) => { setQuery(e.target.value); setOpen(true); }, []);
  const handleClear = () => { setQuery(''); inputRef.current?.focus(); setOpen(false); };
  const handleResultMouseMove = (event: ReactMouseEvent, index: number) => {
    // 键盘翻页时列表会从静止的指针下滑过，不能让 mouseenter 覆盖键盘选择。
    if (event.movementX || event.movementY) setSelectedIndex(index);
  };
  const handleKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.defaultPrevented || composing || e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (e.key === 'Escape' && showPanel) {
      e.preventDefault();
      e.stopPropagation();
      inputRef.current?.focus();
      setOpen(false);
      return;
    }
    if (e.target !== inputRef.current || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
    if (!showPanel && hasQuery && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
      e.preventDefault();
      setOpen(true);
      return;
    }
    if (!showPanel || !hasResults) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const step = e.key === 'ArrowDown' ? 1 : -1;
      setSelectedIndex(index => (index + step + results.length) % results.length);
    } else if (e.key === 'Enter') {
      e.preventDefault();
      const item = results[selectedIndex];
      if (!item) return;
      if ('id' in item) scrollToMessage(item.id);
      else navigateToFile(item);
    }
  };

  const tabs: { key: SearchTab; label: string }[] = [{ key: 'conversation', label: t.searchChat }, { key: 'files', label: t.searchFiles }];
  const scopeOpts = [{ value: 'all' as MsgScope, label: t.searchAll }, { value: 'user' as MsgScope, label: t.searchYou }, { value: 'assistant' as MsgScope, label: t.searchAI }];
  const modeOpts = [{ value: 'content' as FileMode, label: t.searchByContent }, { value: 'filename' as FileMode, label: t.searchByName }];

  const status = tab === 'conversation' && !hasMessages ? t.searchNoMessages
    : tab === 'files' && !workspacePath ? t.searchNoWorkspace
    : currentFileResult?.error ? t.searchFailed
    : !ready || fileLoading ? t.searchInProgress
    : !hasResults ? t.searchNoResults
    : totalCount === 1 ? t.searchOneResult : t.searchResultsCount.replace('{count}', String(totalCount));
  const panel = showPanel ? (
    <div ref={panelRef} className="search-panel fixed left-1/2 z-40 w-[min(440px,calc(100vw-16px))] -translate-x-1/2" style={panelStyle}>
      <div className="search-panel-header">
        <span role="status" className="text-[11px] font-medium text-fg-muted">{status}</span>
        {hasResults && <span className="text-[10px] text-fg-dim tabular-nums">{selectedIndex + 1}/{results.length}</span>}
      </div>
      <div className="flex items-center border-b border-[var(--border)]">
        {tabs.map((t) => <button key={t.key} type="button" aria-pressed={tab === t.key} onClick={() => { setTab(t.key); inputRef.current?.focus(); }} className={`search-panel-tab ${tab === t.key ? 'active' : ''}`}>{t.label}</button>)}
      </div>
      {tab === 'conversation' && hasMessages && (
        <div className="flex items-center gap-1 border-b border-[var(--border)] px-2 py-1.5">
          {scopeOpts.map((o) => <button key={o.value} type="button" aria-pressed={msgScope === o.value} onClick={() => { setMsgScope(o.value); inputRef.current?.focus(); }} className={`search-filter-btn ${msgScope === o.value ? 'active' : ''}`}>{o.label}</button>)}
        </div>
      )}
      {tab === 'files' && workspacePath && (
        <div className="flex items-center gap-1 border-b border-[var(--border)] px-2 py-1.5">
          {modeOpts.map((o) => <button key={o.value} type="button" aria-pressed={fileMode === o.value} onClick={() => { setFileMode(o.value); inputRef.current?.focus(); }} className={`search-filter-btn ${fileMode === o.value ? 'active' : ''}`}>{o.label}</button>)}
        </div>
      )}
      {currentFileResult?.error && (
        <div role="alert" className="flex items-center gap-2 px-3 py-2 text-xs text-danger">
          <span className="min-w-0 flex-1 break-words">{currentFileResult.error}</span>
          <button type="button" className="shrink-0 underline" onClick={() => { retry(); inputRef.current?.focus(); }}>{t.searchRetry}</button>
        </div>
      )}
      {hasResults && (
        <div className="search-panel-list" id={listId} role="listbox" tabIndex={-1}
          aria-label={tab === 'files' ? t.searchFiles : t.searchChat}>
          {results.map((item: MsgResult | FileResult, idx: number) => {
            const selected = idx === selectedIndex;
            const option = {
              id: `${listId}-${idx}`, ref: selected ? selectedRef : undefined,
              type: 'button' as const, role: 'option', 'aria-selected': selected, tabIndex: -1,
              className: `search-panel-item ${selected ? 'selected' : ''}`,
              onMouseDown: (event: ReactMouseEvent) => event.preventDefault(),
              onMouseMove: (event: ReactMouseEvent) => handleResultMouseMove(event, idx),
            };
            if ('id' in item) {
              const user = item.role === 'user';
              return (
                <button key={item.id} {...option} onClick={() => scrollToMessage(item.id)}>
                  <span className={`search-role-badge ${user ? 'user' : 'assistant'}`}>{user ? t.searchYou : t.searchAI}</span>
                  <div className="min-w-0 flex-1">
                    <div className="mb-0.5 flex items-center gap-2 text-[10px]">
                      <span className="font-mono tabular-nums text-fg-muted">#{item.roundIndex}</span>
                      <span className="text-fg-dim">{formatRelativeTime(item.timestamp, t, dateFormat)}</span>
                    </div>
                    <p className="line-clamp-1 text-xs leading-relaxed text-fg-muted">{renderSnippet(item.snippet)}</p>
                  </div>
                </button>
              );
            }
            const separator = Math.max(item.path.lastIndexOf('/'), item.path.lastIndexOf('\\'));
            const name = item.path.slice(separator + 1);
            return (
              <button key={`${item.path}:${item.line}:${idx}`} {...option}
                title={`${item.path}:${item.line}`} onClick={() => navigateToFile(item)}>
                <span className="search-role-badge file" aria-hidden="true">📄</span>
                <div className="min-w-0 flex-1">
                  <div className="mb-0.5 flex items-center gap-2 font-mono text-[10px] text-fg-muted">
                    <span className="truncate text-[11px] text-fg-soft">{name}</span>
                    <span className="shrink-0">:{item.line}</span>
                    {fileMode === 'content' && separator > 0 && (
                      <span className="min-w-0 flex-1 truncate text-right" dir="rtl"><bdi>{item.path.slice(0, separator)}</bdi></span>
                    )}
                  </div>
                  <p className="line-clamp-1 text-xs leading-relaxed text-fg-muted">
                    {fileMode === 'filename' ? item.path : renderSnippet(searchSnippet(item.preview, find(item.preview)))}
                  </p>
                </div>
              </button>
            );
          })}
        </div>
      )}
      {(isTruncated || skippedFiles > 0) && (
        <div className="border-t border-warn-bg bg-warn-bg px-3 py-2 text-[11px] leading-relaxed text-warn">
          {isTruncated && <p>{tab === 'files' ? t.searchPartial : t.searchTruncated.replace('{shown}', String(results.length)).replace('{total}', String(totalCount))}</p>}
          {skippedFiles > 0 && <p>{t.searchSkipped.replace('{count}', String(skippedFiles))}</p>}
        </div>
      )}
      {(hasResults || tab === 'files' || (tab === 'conversation' && !hasMessages)) && (
        <div className="border-t border-[var(--border)] px-3 py-1.5"><span id={`${listId}-keys`} className="text-[10px] text-fg-dim">{t.searchKeyboardHint}</span></div>
      )}
    </div>
  ) : null;

  return (
    <div ref={root} className="conversation-search relative flex min-w-[112px] max-w-[160px] flex-1 items-center" onKeyDown={handleKeyDown}>
      <svg className="absolute left-2.5 h-3.5 w-3.5 text-fg-muted pointer-events-none" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><circle cx="11" cy="11" r="8" /><line x1="21" y1="21" x2="16.65" y2="16.65" /></svg>
      <input ref={inputRef} type="text" role="searchbox" aria-label={t.searchPlaceholder} aria-autocomplete="list"
        aria-controls={showPanel && hasResults ? listId : undefined}
        aria-describedby={showPanel && hasResults ? `${listId}-keys` : undefined}
        aria-activedescendant={showPanel && results[selectedIndex] ? `${listId}-${selectedIndex}` : undefined}
        onCompositionStart={() => setComposing(true)} onCompositionEnd={() => setComposing(false)}
        value={query} onFocus={handleFocus} onClick={handleFocus} onChange={handleChange}
        placeholder={tab === 'files' && fileMode === 'filename' ? t.fileTreeFind : t.searchPlaceholder}
        className="h-[2.125rem] min-h-[34px] w-full min-w-0 rounded-lg border border-[var(--border)] bg-[var(--bg-base)] pl-8 pr-7 placeholder-shown:pr-2 text-xs text-fg-soft placeholder:text-fg-muted outline-none transition-colors hover:border-accent-soft focus:border-accent-soft focus:bg-[var(--bg-deep)]" />
      {hasQuery && (<button type="button" onClick={handleClear} aria-label={t.searchClear} tabIndex={-1} className="absolute right-1.5 flex h-5 w-5 items-center justify-center rounded text-fg-muted transition-colors hover:text-fg-soft"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" className="h-3 w-3"><line x1="18" y1="6" x2="6" y2="18" /><line x1="6" y1="6" x2="18" y2="18" /></svg></button>)}
      {panel}
    </div>
  );
});
