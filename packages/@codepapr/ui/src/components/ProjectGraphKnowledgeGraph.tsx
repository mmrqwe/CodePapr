import { useCallback, useLayoutEffect, useMemo, useState } from 'react';
import type { WorkspaceProjectGraphResult } from '@codepapr/core';
import type { Lang } from '../utils/i18n';
import type { Translation } from './settings/types';
import { useSettingsDialog } from './settings/useSettingsDialog';
import { GraphViewport } from './knowledgeGraph/GraphViewport';
import { NodeDetails } from './knowledgeGraph/NodeDetails';
import { EDGE_COLORS } from './knowledgeGraph/drawing';
import { graphStrings, edgeLabels } from './knowledgeGraph/labels';
import { indexGraph, overview, searchNodes, selectLayers, type Focus, type Layer } from './knowledgeGraph/model';

interface Props {
  projectGraph: WorkspaceProjectGraphResult;
  t: Translation;
  lang: Lang;
  onClose: () => void;
  onOpen: (path: string, line?: number) => void;
}

const icon = 'h-7 w-7 shrink-0 rounded-md text-base text-fg-muted hover:bg-hover hover:text-fg disabled:opacity-40';

export default function ProjectGraphKnowledgeGraph({ projectGraph, t, lang, onClose, onOpen }: Props) {
  const { titleId, dialogProps } = useSettingsDialog(onClose);
  const text = graphStrings[lang];
  const edgeNames = edgeLabels(t, text);
  const [layers, setLayers] = useState<Set<Layer>>(() => new Set(['deps', 'hierarchy', 'calls']));
  const [focus, setFocus] = useState<Focus | null>(null);
  const [selectedId, setSelected] = useState<string>();
  const [query, setQuery] = useState('');
  const source = useMemo(() => indexGraph(projectGraph), [projectGraph]);
  const data = useMemo(() => selectLayers(source, layers), [source, layers]);
  const index = useMemo(() => indexGraph(data), [data]);
  const graph = useMemo(() => overview(data, index, focus), [data, index, focus]);
  const kinds = useMemo(() => Array.from(new Set(graph.edges.map((e) => e.kind))), [graph]);
  const matches = useMemo(() => searchNodes(data.nodes, query), [data, query]);
  const hits = useMemo(() => new Set(matches.map((node) => node.id)), [matches]);
  const selected = selectedId ? index.nodes.get(selectedId) : undefined;
  const position = matches.findIndex((node) => node.id === selectedId);

  useLayoutEffect(() => {
    // A neighbor link or the focused detail panel may disappear during navigation.
    // Keep Tab and Escape in this dialog without interrupting keyboard search.
    if (document.activeElement !== document.body) return;
    const dialog = dialogProps.ref.current;
    const target = dialog?.querySelector<HTMLElement>('[data-node-heading]')
      ?? dialog?.querySelector<HTMLElement>('[data-dialog-focus]');
    target?.focus({ preventScroll: true });
  }, [selected, focus, dialogProps.ref]);

  const select = useCallback((id: string) => {
    // An off-screen search result may be outside the current neighborhood or
    // the overview limit. Give it its own neighborhood so it is always visible.
    if (!graph.nodes.some((node) => node.id === id)) setFocus({ id, depth: 1 });
    setSelected(id);
  }, [graph]);

  function step(direction: number) {
    const n = matches.length;
    if (!n) return;
    const start = position === -1 && direction === -1 ? 0 : position;
    select(matches[(start + direction + n) % n].id);
  }

  function toggleLayer(layer: Layer) {
    const next = new Set(layers);
    if (next.has(layer)) next.delete(layer);
    else next.add(layer);
    if (!next.size) return;
    setLayers(next);
    setFocus(null);
    setSelected(undefined);
  }

  return (
    <div className="fixed inset-0 z-[60] flex bg-overlay p-3 backdrop-blur-sm" onClick={onClose}>
      <div {...dialogProps} onClick={(event) => event.stopPropagation()}
        className="flex min-w-0 flex-1 flex-col overflow-hidden rounded-2xl border border-line bg-base text-fg shadow-2xl outline-none">
        <header className="flex items-center gap-3 border-b border-line px-4 py-3">
          <h2 id={titleId} className="shrink-0 text-sm font-semibold">{t.workspaceProjectGraphKnowledgeGraph}</h2>
          <span className="hidden truncate text-xs text-fg-muted md:block">
            {graph.nodes.length} {text.nodes} · {graph.edges.length} {text.edges}
          </span>
          <div className="ml-auto flex min-w-0 items-center rounded-lg border border-line bg-raised px-1.5 focus-within:border-accent">
            <input type="search" data-dialog-focus placeholder={t.settingsLspGraphSearch} aria-label={t.settingsLspGraphSearch}
              value={query} className="min-w-0 bg-transparent px-1.5 py-2 text-xs outline-none md:w-56"
              onChange={(event) => { setQuery(event.target.value); setSelected(undefined); }}
              onKeyDown={(event) => {
                if (event.nativeEvent.isComposing || event.keyCode === 229 || event.altKey || event.ctrlKey || event.metaKey) return;
                if (event.key === 'Enter' || event.key === 'ArrowDown' || event.key === 'ArrowUp') {
                  event.preventDefault();
                  step(event.key === 'ArrowUp' || event.shiftKey ? -1 : 1);
                }
              }} />
            {query.trim() && (
              <span role="status" className="shrink-0 px-1.5 text-[11px] tabular-nums text-fg-muted">
                {matches.length ? (position + 1) + ' / ' + matches.length : text.none}
              </span>
            )}
            <button type="button" className={icon} aria-label={text.previous} title={text.previous}
              disabled={!matches.length} onClick={() => step(-1)}>↑</button>
            <button type="button" className={icon} aria-label={text.next} title={text.next}
              disabled={!matches.length} onClick={() => step(1)}>↓</button>
          </div>
          <button type="button" className={icon} aria-label={text.close} title={text.close} onClick={onClose}>×</button>
        </header>
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2 border-b border-line px-4 py-2.5 text-xs text-fg-muted">
          {([['deps', t.settingsLspGraphModeDeps], ['hierarchy', t.settingsLspGraphModeHierarchy],
            ['calls', t.settingsLspGraphModeCalls]] as const).map(([layer, label]) => (
            <label key={layer} className="flex cursor-pointer items-center gap-1.5">
              <input type="checkbox" checked={layers.has(layer)} className="accent-[var(--accent)]"
                disabled={layers.size === 1 && layers.has(layer)} onChange={() => toggleLayer(layer)} />
              {label}
            </label>
          ))}
          {focus && (
            <div className="ml-auto flex min-w-0 items-center gap-1.5">
              <span className="max-w-40 truncate font-medium text-fg">{t.graphFocusLabel} · {index.nodes.get(focus.id)?.label}</span>
              {[1, 2].map((depth) => (
                <button type="button" key={depth} aria-pressed={depth === focus.depth}
                  className="shrink-0 rounded px-2 py-1 hover:bg-hover aria-pressed:bg-accent-soft aria-pressed:text-accent-text"
                  onClick={() => setFocus({ ...focus, depth })}>{depth} {t.graphFocusHop}</button>
              ))}
              <button type="button" className="shrink-0 rounded px-2 py-1 text-accent-text hover:bg-hover"
                onClick={() => { setFocus(null); setSelected(undefined); }}>{t.graphFocusBack}</button>
            </div>
          )}
        </div>
        {(projectGraph.truncated || graph.truncated) && (
          <p role="status" className="border-b border-line px-4 py-1.5 text-[11px] text-fg-muted">
            {projectGraph.truncated && t.workspaceProjectGraphTruncated} {graph.truncated && text.limit}
          </p>
        )}
        <div className="flex min-h-0 flex-1">
          <GraphViewport graph={graph} index={index} text={text} selected={selectedId} matches={hits} onSelect={select} />
          {selected && (
            <NodeDetails key={selected.id} node={selected} index={index} text={text} edgeNames={edgeNames}
              focusLabel={t.graphNodeFocus} onSelect={select} onClose={() => setSelected(undefined)} onOpen={onOpen}
              onFocus={() => { setQuery(''); setSelected(undefined); setFocus({ id: selected.id, depth: 1 }); }} />
          )}
        </div>
        <footer className="flex flex-wrap items-center gap-x-4 gap-y-1 border-t border-line px-4 py-2.5 text-[11px] text-fg-muted">
          <span title={t.graphLegendNodeColor}>● {text.file} · ○ {text.symbol}</span>
          {kinds.map((kind) => (
            <span key={kind} className="flex items-center gap-1.5">
              <span className="h-0.5 w-3 rounded" style={{ backgroundColor: EDGE_COLORS[kind] }} />{edgeNames[kind]}
            </span>
          ))}
          <span className="ml-auto hidden lg:block">{text.help}</span>
        </footer>
      </div>
    </div>
  );
}
