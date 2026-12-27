import { memo, type KeyboardEvent, type Ref } from 'react';
import type { VisibleFileTreeRow } from '../../utils/fileTree';

export const TREE_ROW_HEIGHT = 24;

function TreeChevronIcon({ isExpanded }: { isExpanded: boolean }) {
  return (
    <svg
      viewBox="0 0 16 16"
      aria-hidden="true"
      className={`h-3.5 w-3.5 flex-shrink-0 text-fg-muted transition-transform ${
        isExpanded ? 'rotate-90 text-fg-soft' : ''
      }`}
    >
      <path d="M6 3.5 10.5 8 6 12.5" fill="none" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.5" />
    </svg>
  );
}

function FolderIcon({ isExpanded }: { isExpanded: boolean }) {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true" className="h-4 w-4 flex-shrink-0">
      <path
        d="M1.75 4.75A1.75 1.75 0 0 1 3.5 3h2.15c.46 0 .9.183 1.226.51l.764.764c.14.14.33.219.528.219h4.327A1.75 1.75 0 0 1 14.25 6.25v.6H1.75z"
        fill={isExpanded ? '#cda56a' : '#b8894d'}
      />
      <path
        d="M1.75 6.1h12.5v5.15A1.75 1.75 0 0 1 12.5 13H3.5a1.75 1.75 0 0 1-1.75-1.75z"
        fill={isExpanded ? '#e5c48a' : '#d2a96b'}
      />
    </svg>
  );
}

function FileIcon() {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true" className="h-4 w-4 flex-shrink-0">
      <path d="M4 1.75h5.2l2.8 2.8v9.7H4z" fill="#c7d0de" opacity="0.24" />
      <path d="M4 1.75h5.2l2.8 2.8v9.7H4z" fill="none" stroke="#c7d0de" strokeWidth="1" />
      <path d="M9.2 1.75v2.8H12" fill="none" stroke="#c7d0de" strokeWidth="1" />
    </svg>
  );
}

interface Props {
  row: VisibleFileTreeRow;
  index: number;
  position: number;
  size: number;
  isSelected: boolean;
  isActive: boolean;
  isExpanded: boolean;
  activeRef: Ref<HTMLButtonElement>;
  onFocusPath: (path: string) => void;
  onKeyDown: (event: KeyboardEvent<HTMLButtonElement>, index: number) => void;
  onSelectPath: (path: string) => void;
  onToggleDirectory: (path: string) => void;
}

export const FileTreeRow = memo(function FileTreeRow({
  row, index, position, size, isSelected, isActive, isExpanded, activeRef, onFocusPath, onKeyDown, onSelectPath, onToggleDirectory,
}: Props) {
  return (
    <button
      type="button"
      ref={isActive ? activeRef : undefined}
      onClick={() => {
        onFocusPath(row.path);

        if (row.isDir) {
          onToggleDirectory(row.path);
          return;
        }

        onSelectPath(row.path);
      }}
      onFocus={() => onFocusPath(row.path)}
      onKeyDown={(event) => onKeyDown(event, index)}
      role="treeitem"
      aria-level={row.depth + 1}
      aria-posinset={position}
      aria-setsize={size}
      aria-expanded={row.isDir ? isExpanded : undefined}
      aria-selected={!row.isDir ? isSelected : undefined}
      tabIndex={isActive ? 0 : -1}
      title={row.path}
      className={`group absolute left-0 flex w-full items-center gap-1.5 rounded-md pr-2 text-left text-[12px] leading-none transition-colors focus:outline-none ${
        isSelected
          ? 'bg-accent-soft text-fg shadow-[inset_2px_0_0_0_rgba(191,219,254,0.95),inset_0_0_0_1px_rgba(96,165,250,0.42)]'
          : isActive
          ? 'bg-base text-fg shadow-[inset_2px_0_0_0_rgba(148,163,184,0.45)]'
          : row.isDir
          ? 'text-fg hover:bg-base'
          : 'text-fg-soft hover:bg-base hover:text-fg'
      } ${isActive ? 'ring-1 ring-info-bg ring-inset' : ''} focus-visible:ring-1 focus-visible:ring-info-bg focus-visible:ring-inset`}
      style={{ top: index * TREE_ROW_HEIGHT, height: TREE_ROW_HEIGHT, paddingLeft: 8 + row.depth * 14 }}
    >
      <span className="flex h-4 w-4 flex-shrink-0 items-center justify-center">
        {row.isDir && row.hasChildren ? (
          <TreeChevronIcon isExpanded={isExpanded} />
        ) : (
          <span className="h-3.5 w-3.5" />
        )}
      </span>
      {row.isDir ? <FolderIcon isExpanded={isExpanded} /> : <FileIcon />}
      <span className={`min-w-0 truncate ${row.isDir ? 'font-medium text-fg' : ''}`}>
        {row.name}
      </span>
    </button>
  );
});
