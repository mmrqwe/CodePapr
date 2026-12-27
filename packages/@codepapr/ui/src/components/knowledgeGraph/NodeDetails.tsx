import { useState } from 'react';
import type { ProjectGraphEdge, ProjectGraphNode } from '@codepapr/core';
import { EDGE_COLORS, nodeName, nodePath } from './drawing';
import type { GraphIndex } from './model';
import type { Labels } from './labels';

interface Props {
  node: ProjectGraphNode;
  index: GraphIndex;
  text: Labels;
  edgeNames: Record<string, string>;
  focusLabel: string;
  onSelect: (id: string) => void;
  onClose: () => void;
  onOpen: (path: string, line?: number) => void;
  onFocus: () => void;
}

type LinkProps = Pick<Props, 'text' | 'index' | 'onSelect' | 'edgeNames'>;

function Connections({ edges = [], direction, text, index, onSelect, edgeNames }: LinkProps & {
  edges?: ProjectGraphEdge[];
  direction: 'incoming' | 'outgoing';
}) {
  const [count, setCount] = useState(40);
  const incoming = direction === 'incoming';
  return (
    <section className="mt-5">
      <h4 className="mb-1 font-medium text-fg-muted">{text[direction]} · {edges.length}</h4>
      {edges.slice(0, count).map((edge) => {
        const node = index.nodes.get(incoming ? edge.from : edge.to)!;
        return (
          <button type="button" key={edge.id} title={nodeName(node)} onClick={() => onSelect(node.id)}
            className="flex w-full items-start gap-2 rounded-lg px-1.5 py-2 text-left hover:bg-hover">
            <span aria-hidden="true" style={{ color: EDGE_COLORS[edge.kind] }}>{incoming ? '←' : '→'}</span>
            <span className="min-w-0 flex-1">
              <span className="block truncate font-medium">{node.label}</span>
              <span className="block truncate text-[11px] text-fg-muted">{nodePath(node)}</span>
            </span>
            <span className="text-[11px] text-fg-muted">{edgeNames[edge.kind]}</span>
          </button>
        );
      })}
      {edges.length > count && (
        <button type="button" className="px-1.5 py-2 text-accent-text" onClick={() => setCount(count + 40)}>
          {text.more}
        </button>
      )}
    </section>
  );
}

export function NodeDetails({ node, focusLabel, onClose, onOpen, onFocus, ...props }: Props) {
  const { text, index } = props;
  const fileType = node.fileType === 'test' ? text.tests : node.fileType === 'config' ? text.config
    : node.fileType === 'source' ? undefined : node.fileType;
  const tags = [
    node.symbol?.kind || (node.kind === 'file' ? text.file : text.symbol), fileType, node.language,
    node.entryPoint && text.entry, node.symbol?.exported && text.exported, node.symbol?.async && 'async',
  ].filter(Boolean);
  return (
    <section aria-label={text.details} className="flex w-[min(320px,45%)] shrink-0 flex-col border-l border-line bg-raised text-xs text-fg">
      <div className="flex items-center justify-between border-b border-line px-4 py-2">
        <h3 className="font-medium">{text.details}</h3>
        <button type="button" aria-label={text.close} className="h-7 w-7 rounded-lg text-lg text-fg-muted hover:bg-hover"
          onClick={onClose}>×</button>
      </div>
      <div className="min-h-0 flex-1 overflow-auto px-4 pb-4">
        <h4 data-node-heading tabIndex={-1} className="mt-4 break-all text-sm font-semibold">{node.label}</h4>
        <p className="mt-1 break-all font-mono text-[11px] text-fg-muted">{nodePath(node)}</p>
        <div className="mt-3 flex flex-wrap gap-1.5">
          {tags.map((tag, i) => <span key={i} className="rounded bg-control px-1.5 py-0.5 text-[10px] text-fg-soft">{tag}</span>)}
        </div>
        {node.symbol?.signature && (
          <code className="mt-3 block whitespace-pre-wrap break-all rounded-lg bg-base p-2 text-[11px]">{node.symbol.signature}</code>
        )}
        <Connections {...props} direction="incoming" edges={index.incoming.get(node.id)} />
        <Connections {...props} direction="outgoing" edges={index.outgoing.get(node.id)} />
      </div>
      <div className="flex flex-wrap items-center gap-2 border-t border-line p-3">
        <button type="button" onClick={onFocus} className="flex-1 rounded-lg border border-line px-2 py-2 hover:bg-hover">
          {focusLabel}
        </button>
        <button type="button" onClick={() => onOpen(node.path, node.symbol?.line)}
          className="flex-1 rounded-lg bg-accent px-2 py-2 font-medium text-on-accent hover:opacity-90">{text.openFile}</button>
      </div>
    </section>
  );
}
