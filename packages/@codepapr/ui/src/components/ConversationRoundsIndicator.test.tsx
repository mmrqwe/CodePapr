// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { UIMessage } from '../store/agentStore';
import { computeRoundStartIndices } from '../utils/messageWindow';
import { ConversationRoundsIndicator } from './ConversationRoundsIndicator';

vi.mock('../store/agentStore', () => ({ useAgentStore: () => 'en' }));

describe('conversation rounds', () => {
  let container: HTMLDivElement;
  let root: Root;
  const jump = vi.fn();

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    jump.mockReset();
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  function render(count: number, current = count) {
    const messages = Array.from({ length: count }, (_, i): UIMessage => ({
      id: `turn"${i + 1}`, role: 'user', content: 'Question ' + (i + 1), timestamp: i,
    }));
    messages[0] = { ...messages[0], content: '', images: [{ mediaType: 'image/png', data: 'AQI=' }] };
    act(() => root.render(<ConversationRoundsIndicator
      messages={messages}
      roundStarts={computeRoundStartIndices(messages)}
      onScrollToMessage={jump}
      currentRoundIndex={current}
    />));
    return container.querySelector<HTMLButtonElement>('.rounds-indicator-bar')!;
  }

  function key(target: HTMLElement, key: string) {
    act(() => { target.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true })); });
  }

  it('bounds both the markers and the open menu and scrolls to any turn', () => {
    const bar = render(2400, 1852);
    expect(bar.children.length).toBeLessThanOrEqual(34);
    expect(bar.querySelectorAll('.current')).toHaveLength(1);
    act(() => { bar.dispatchEvent(new MouseEvent('mouseover', { bubbles: true })); });
    const list = container.querySelector<HTMLElement>('.rounds-panel-list')!;
    expect(list.querySelectorAll('.rounds-panel-item').length).toBeLessThan(32);
    expect(list.querySelector('.current')?.textContent).toContain('Question 1852');
    expect(list.scrollTop).toBeGreaterThan(0);
    act(() => {
      list.scrollTop = 12800;
      list.dispatchEvent(new Event('scroll'));
    });
    const option = list.querySelector<HTMLElement>('[aria-posinset="404"]')!;
    expect(option.getAttribute('aria-setsize')).toBe('2400');
    act(() => option.click());
    expect(jump).toHaveBeenCalledExactlyOnceWith('turn"404');
    expect(container.querySelector('.rounds-panel')).toBeNull();
  });

  it('supports keyboard-only navigation to image turns and back without losing focus', () => {
    const bar = render(1200);
    expect(bar.getAttribute('aria-label')).toContain('1200');
    act(() => bar.click());
    const list = container.querySelector<HTMLElement>('[role=listbox]')!;
    expect(document.activeElement).toBe(list);
    const active = () => document.getElementById(list.getAttribute('aria-activedescendant')!)!;
    expect(active().textContent).toContain('Question 1200');
    key(list, 'Home');
    expect(active().textContent).toContain('Image × 1');
    key(list, 'ArrowDown');
    expect(active().textContent).toContain('Question 2');
    key(list, 'End');
    key(list, 'ArrowUp');
    key(list, 'Enter');
    expect(jump).toHaveBeenCalledExactlyOnceWith('turn"1199');
    expect(document.activeElement).toBe(bar);
    expect(bar.getAttribute('aria-expanded')).toBe('false');
    key(bar, 'ArrowDown');
    key(document.activeElement as HTMLElement, 'Escape');
    expect(bar.getAttribute('aria-expanded')).toBe('false');
    expect(document.activeElement).toBe(bar);
    expect(jump).toHaveBeenCalledTimes(1);
  });

  it('keeps a keyboard-opened list open after pointer leave and closes when focus leaves', () => {
    vi.useFakeTimers();
    const bar = render(10, 3);
    expect(bar.children).toHaveLength(10);
    act(() => bar.click());
    act(() => {
      bar.dispatchEvent(new MouseEvent('mouseout', { bubbles: true }));
      vi.advanceTimersByTime(500);
    });
    expect(bar.getAttribute('aria-expanded')).toBe('true');
    act(() => (document.activeElement as HTMLElement).blur());
    expect(bar.getAttribute('aria-expanded')).toBe('false');
    expect(render(1)).toBeNull();
  });
});
