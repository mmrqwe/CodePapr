// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type VisibleFileTreeRow } from '../../utils/fileTree';
import { TREE_ROW_HEIGHT } from './FileTreeRow';
import { FileTreeViewport } from './FileTreeViewport';

Reflect.set(globalThis, 'IS_REACT_ACT_ENVIRONMENT', true);

function file(path: string, parentPath: string | null = null): VisibleFileTreeRow {
  return { path, name: path.split('/').at(-1)!, depth: parentPath ? 1 : 0, parentPath, isDir: false, hasChildren: false };
}

describe('FileTreeViewport', () => {
  let container: HTMLElement;
  let root: Root;
  const onSelect = vi.fn();
  const onToggle = vi.fn();

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    vi.clearAllMocks();
  });
  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  function render(rows: VisibleFileTreeRow[], selectedPath: string | null = null, expanded: string[] = []) {
    act(() => root.render(
      <FileTreeViewport rows={rows} label="files" expanded={new Set(expanded)}
        selectedPath={selectedPath} onSelectPath={onSelect} onToggleDirectory={onToggle} />
    ));
  }
  function active() {
    const buttons = container.querySelectorAll<HTMLButtonElement>('[role="treeitem"][tabindex="0"]');
    expect(buttons).toHaveLength(1);
    return buttons[0];
  }
  function press(key: string) {
    const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
    act(() => { document.activeElement?.dispatchEvent(event); });
    expect(event.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(active());
  }

  it('retains one focusable row across a long scroll and End, Home, Arrow and activation shortcuts', () => {
    const rows = Array.from({ length: 10_000 }, (_, i) => file('item' + i));
    render(rows);
    const tree = container.querySelector<HTMLElement>('[role="tree"]')!;
    expect(container.querySelectorAll('[role="treeitem"]').length).toBeLessThan(60);
    act(() => active().focus());
    act(() => {
      tree.scrollTop = TREE_ROW_HEIGHT * 5000;
      tree.dispatchEvent(new Event('scroll'));
    });
    expect(container.querySelector('[title="item5000"]')).toBeTruthy();
    expect(container.querySelector('[title="item10"]')).toBeNull();
    expect(document.activeElement).toBe(active());
    expect(active().title).toBe('item0');
    press('End');
    expect(active().getAttribute('aria-posinset')).toBe('10000');
    expect(active().getAttribute('aria-setsize')).toBe('10000');
    press('ArrowUp');
    press('Enter');
    expect(onSelect).toHaveBeenLastCalledWith('item9998');
    press('Home');
    press('ArrowDown');
    press(' ');
    expect(onSelect).toHaveBeenLastCalledWith('item1');
    expect(onSelect).toHaveBeenCalledTimes(2);
  });

  it('reveals an externally selected path without taking focus from the editor', () => {
    const rows = Array.from({ length: 2_000 }, (_, i) => file('item' + i));
    const editor = document.createElement('input');
    document.body.appendChild(editor);
    try {
      render(rows);
      editor.focus();
      render(rows, 'item999');
      expect(active().title).toBe('item999');
      expect(active().getAttribute('aria-selected')).toBe('true');
      expect(document.activeElement).toBe(editor);
    } finally {
      editor.remove();
    }
  });

  it('expands a directory, navigates to its child and back, and reports sibling positions', () => {
    const dir = { ...file('src'), isDir: true, hasChildren: true };
    render([dir, file('README')]);
    act(() => active().focus());
    press('ArrowRight');
    expect(onToggle).toHaveBeenCalledWith('src');
    render([dir, file('src/a', 'src'), file('src/b', 'src'), file('README')], null, ['src']);
    press('ArrowRight');
    expect(active().title).toBe('src/a');
    expect(active().getAttribute('aria-level')).toBe('2');
    expect(active().getAttribute('aria-posinset')).toBe('1');
    expect(active().getAttribute('aria-setsize')).toBe('2');
    press('ArrowLeft');
    expect(active().title).toBe('src');
    press('ArrowLeft');
    expect(onToggle).toHaveBeenCalledTimes(2);
    expect(onSelect).not.toHaveBeenCalled();
  });
});
