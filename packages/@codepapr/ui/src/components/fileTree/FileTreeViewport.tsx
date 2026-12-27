import { useCallback, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import type { VisibleFileTreeRow } from '../../utils/fileTree';
import type { PreviewLocation } from '../../utils/projectDiagnosticLocations';
import { FileTreeRow, TREE_ROW_HEIGHT } from './FileTreeRow';

const OVERSCAN = 8;
interface Props {
  rows: VisibleFileTreeRow[];
  selectedPath: string | null;
  selection?: PreviewLocation | null;
  pageJump?: { parent: string };
  expanded: ReadonlySet<string>;
  onSelectPath: (path: string) => void;
  onToggleDirectory: (path: string) => void;
  label: string;
  children?: ReactNode;
}

export function FileTreeViewport({
  rows, selectedPath, expanded, onSelectPath, onToggleDirectory, label, children, pageJump, selection,
}: Props) {
  const viewport = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const activeRow = useRef<HTMLButtonElement>(null);
  const pendingFocus = useRef<string | null>(null);
  const lastPageJump = useRef(pageJump);
  const [cursor, setCursor] = useState(selectedPath);
  const [range, setRange] = useState({ first: 0, count: 32 });
  const { byPath, position, sizes } = useMemo(() => {
    const byPath = new Map<string, number>();
    const sizes = new Map<string | null, number>();
    const position = new Uint32Array(rows.length);
    rows.forEach((row, index) => {
      byPath.set(row.path, index);
      position[index] = (sizes.get(row.parentPath) ?? 0) + 1;
      sizes.set(row.parentPath, position[index]);
    });
    return { byPath, position, sizes };
  }, [rows]);

  const measure = useCallback(() => {
    const el = viewport.current;
    if (!el || !list.current) return;
    const first = Math.max(0, Math.floor((el.scrollTop - list.current.offsetTop) / TREE_ROW_HEIGHT));
    const count = Math.ceil((el.clientHeight || 640) / TREE_ROW_HEIGHT) + 1;
    setRange(prev => prev.first === first && prev.count === count ? prev : { first, count });
  }, []);

  useLayoutEffect(() => {
    measure();
    if (!viewport.current || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(viewport.current);
    return () => observer.disconnect();
  }, [measure, rows.length]);

  useLayoutEffect(() => {
    if (!pageJump || pageJump === lastPageJump.current) return;
    lastPageJump.current = pageJump;
    const index = pageJump.parent ? (byPath.get(pageJump.parent) ?? -2) + 1 : 0;
    const row = rows[index];
    if (!row || row.parentPath !== (pageJump.parent || null) || !viewport.current || !list.current) return;
    // Keep focus on the navigation button. The next Tab moves to the new page.
    setCursor(row.path);
    viewport.current.scrollTop = list.current.offsetTop + index * TREE_ROW_HEIGHT;
    measure();
  }, [pageJump, byPath, rows, measure]);

  const selected = selectedPath ? byPath.get(selectedPath) : undefined;
  const active = (cursor ? byPath.get(cursor) : undefined) ?? selected ?? 0;
  const activePath = rows[active]?.path;
  useLayoutEffect(() => {
    if (selectedPath) setCursor(selectedPath);
  }, [selectedPath, selection]);

  useLayoutEffect(() => {
    const row = activeRow.current;
    if (!row || !activePath) return;
    if (pendingFocus.current === activePath) {
      pendingFocus.current = null;
      row.focus({ preventScroll: true });
    } else if (activePath !== selectedPath) {
      return;
    }
    row.scrollIntoView?.({ block: 'nearest', inline: 'nearest', behavior: 'auto' });
    measure();
  }, [active, activePath, selectedPath, selection, measure]);

  const onKeyDown = useCallback((event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    const row = rows[index];
    if (!row) return;
    let target: VisibleFileTreeRow | undefined;
    switch (event.key) {
      case 'ArrowDown': target = rows[index + 1]; break;
      case 'ArrowUp': target = rows[index - 1]; break;
      case 'Home': target = rows[0]; break;
      case 'End': target = rows.at(-1); break;
      case 'ArrowRight':
        if (!row.isDir) return;
        if (!expanded.has(row.path) && row.hasChildren) onToggleDirectory(row.path);
        else if (rows[index + 1]?.parentPath === row.path) target = rows[index + 1];
        break;
      case 'ArrowLeft':
        if (row.isDir && expanded.has(row.path)) onToggleDirectory(row.path);
        else if (row.parentPath) target = rows[byPath.get(row.parentPath) ?? -1];
        break;
      case 'Enter':
      case ' ':
        if (row.isDir) onToggleDirectory(row.path);
        else onSelectPath(row.path);
        break;
      default: return;
    }
    event.preventDefault();
    if (target === row) {
      // The user may have scrolled away from a focused first/last row.
      event.currentTarget.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
      measure();
    } else if (target) {
      pendingFocus.current = target.path;
      setCursor(target.path);
    }
  }, [byPath, expanded, measure, onSelectPath, onToggleDirectory, rows]);

  const first = Math.max(0, Math.min(rows.length - range.count, range.first) - OVERSCAN);
  const end = Math.min(rows.length, range.first + range.count + OVERSCAN);
  const indexes: number[] = [];
  // 保留唯一的 Tab 入口，即使鼠标滚动到远处，或 Home / End 跨过当前视区。
  if (active < first) indexes.push(active);
  for (let i = first; i < end; i++) indexes.push(i);
  if (active >= end && activePath) indexes.push(active);

  return (
    <div ref={viewport} role="tree" aria-label={label} onScroll={measure}
      className="relative h-full min-h-0 overflow-y-auto overscroll-contain scrollbar-thin scrollbar-stable px-2 py-2">
      {children}
      <div ref={list} className="relative" style={{ height: rows.length * TREE_ROW_HEIGHT }}>
        {indexes.map(index => {
          const row = rows[index];
          return (
            <FileTreeRow key={row.path} row={row} index={index} activeRef={activeRow}
              position={position[index]} size={sizes.get(row.parentPath)!}
              isSelected={!row.isDir && selectedPath === row.path} isActive={active === index}
              isExpanded={row.isDir && expanded.has(row.path)}
              onFocusPath={setCursor} onKeyDown={onKeyDown}
              onSelectPath={onSelectPath} onToggleDirectory={onToggleDirectory}
            />
          );
        })}
      </div>
    </div>
  );
}
