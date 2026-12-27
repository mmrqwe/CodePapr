import type { UIMessage } from '../../store/agentStore';
import {
  estimateMessageHeight,
  findMessageIndexAtOffset,
  findRoundIndexAtMessageIndex,
  windowMessageBounds,
  type RoundWindow,
} from '../../utils/messageWindow';

export function measureWindow(
  messages: UIMessage[],
  starts: number[],
  range: RoundWindow,
  heights: Map<string, number>,
) {
  const { start, end } = windowMessageBounds(messages, range, starts);
  const prefix = new Array<number>(messages.length + 1);
  prefix[0] = 0;
  for (let i = 0; i < messages.length; i++) {
    const message = messages[i];
    prefix[i + 1] = prefix[i] + (heights.get(message.id) ?? estimateMessageHeight(message));
  }
  return {
    start, end, prefix, starts, range,
    topSpacerHeight: prefix[start],
    bottomSpacerHeight: prefix[messages.length] - prefix[end],
    renderedMessages: messages.slice(start, end),
  };
}

type Geometry = ReturnType<typeof measureWindow>;

export interface Anchor {
  item: HTMLElement;
  offset: number;
}

/** The scroll container's parent is also the offset parent of each wrapper.
 *  Use real item positions in the live window, estimated offsets only inside
 *  its spacers. A long expanded tool response can dwarf its estimate. */
export function locateViewport(container: HTMLElement, view: Geometry) {
  const items = container.querySelectorAll<HTMLElement>('[data-window-item]');
  const first = items[0];
  const last = items[items.length - 1];
  const center = container.scrollTop + container.clientHeight / 2;
  let index: number;
  let item: HTMLElement | undefined;
  let nearTop = false;
  let nearBottom = false;
  if (!first || !last || !last.offsetHeight) {
    index = findMessageIndexAtOffset(view.prefix, center);
  } else {
    const top = first.offsetTop;
    const bottom = last.offsetTop + last.offsetHeight;
    nearTop = container.scrollTop < top + 32;
    nearBottom = container.scrollTop + container.clientHeight > bottom - 32;
    if (center < top) {
      index = findMessageIndexAtOffset(view.prefix, view.prefix[view.start] + center - top);
    } else if (center >= bottom) {
      index = findMessageIndexAtOffset(view.prefix, view.prefix[view.end] + center - bottom);
    } else {
      let lo = 0;
      let hi = items.length - 1;
      while (lo < hi) {
        const mid = (lo + hi + 1) >>> 1;
        if (items[mid].offsetTop <= center) lo = mid;
        else hi = mid - 1;
      }
      index = view.start + lo;
      item = items[lo];
    }
  }
  return {
    round: findRoundIndexAtMessageIndex(view.starts, index),
    anchor: item && { item, offset: item.offsetTop },
    nearTop, nearBottom,
  };
}

/** Preserve the reader's position as estimates above the viewport become
 *  real heights. Keep any user scroll that happened between frames. */
export function restoreAnchor(container: HTMLElement, anchor?: Anchor) {
  if (!anchor || !container.contains(anchor.item)) return;
  const offset = anchor.item.offsetTop;
  const delta = offset - anchor.offset;
  anchor.offset = offset;
  if (delta) container.scrollTop += delta;
}

export function observeMessageHeights(
  content: HTMLElement,
  heights: Map<string, number>,
  onResize: () => void,
) {
  const items = new Set<Element>();
  const observer = new ResizeObserver((entries) => {
    for (const entry of entries) {
      const item = entry.target as HTMLElement;
      const id = item.dataset.messageId;
      if (!id || !items.has(item)) continue;
      const height = entry.borderBoxSize?.[0]?.blockSize || item.getBoundingClientRect().height;
      if (height <= 0) continue;
      if (heights.size >= 5000 && !heights.has(id)) {
        const oldest = heights.keys().next().value;
        if (oldest) heights.delete(oldest);
      }
      heights.set(id, height);
    }
    onResize();
  });
  return {
    sync() {
      for (const item of items) {
        if (content.contains(item)) continue;
        items.delete(item);
        observer.unobserve(item);
      }
      content.querySelectorAll('[data-window-item]').forEach((item) => {
        if (items.has(item)) return;
        items.add(item);
        observer.observe(item);
      });
    },
    disconnect() {
      items.clear();
      observer.disconnect();
    },
  };
}
