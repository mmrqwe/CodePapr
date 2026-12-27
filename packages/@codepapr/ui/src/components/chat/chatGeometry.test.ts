// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import type { UIMessage } from '../../store/agentStore';
import { locateViewport, measureWindow, restoreAnchor } from './chatGeometry';

function setup() {
  const messages = Array.from({ length: 8 }, (_, i): UIMessage => ({
    id: String(i), timestamp: i, role: 'user', content: 'Message',
  }));
  const view = measureWindow(messages, messages.map((_, i) => i), { lo: 2, hi: 5 },
    new Map(messages.map((m) => [m.id, 100])));
  const container = document.createElement('div');
  Object.defineProperty(container, 'clientHeight', { value: 100 });
  // Third turn is a long expanded reply, 800px taller than estimated.
  for (const [top, height] of [[250, 900], [1150, 100], [1250, 100]]) {
    const item = document.createElement('div');
    item.dataset.windowItem = '';
    Object.defineProperty(item, 'offsetTop', { value: top, configurable: true });
    Object.defineProperty(item, 'offsetHeight', { value: height });
    container.append(item);
  }
  return { view, container };
}

describe('chat viewport geometry', () => {
  it('uses measured layout inside the window and the correct edge for either spacer', () => {
    const { view, container } = setup();
    expect(view.bottomSpacerHeight).toBe(300);
    expect(view.topSpacerHeight).toBe(200);
    for (const [top, round] of [[100, 1], [900, 2], [1110, 3], [1210, 4], [1320, 5], [1490, 6]]) {
      container.scrollTop = top;
      expect(locateViewport(container, view).round).toBe(round);
    }
  });

  it('compensates once for inserts above the visible message without losing simultaneous scroll input', () => {
    const { view, container } = setup();
    container.scrollTop = 1130;
    const { anchor } = locateViewport(container, view);
    expect(anchor!.item).toBe(container.children[1]);
    Object.defineProperty(anchor!.item, 'offsetTop', { value: 1500 });
    container.scrollTop += 20;
    restoreAnchor(container, anchor);
    restoreAnchor(container, anchor);
    expect(container.scrollTop).toBe(1500);
    anchor!.item.remove();
    restoreAnchor(container, anchor);
    expect(container.scrollTop).toBe(1500);
  });
});
