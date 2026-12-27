// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SplitPane } from './SplitPane';

describe('SplitPane', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    document.body.style.userSelect = '';
    document.body.style.cursor = '';
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  async function renderMeasuredPane(hideSeparator = false) {
    await act(async () => root.render(
      <SplitPane direction="horizontal" minFirstSize={200} minSecondSize={300}
        defaultRatio={0.65} hideSeparator={hideSeparator} first="first" second="second" />,
    ));
  }

  function mockMeasurement(width = 810) {
    const layout = { width };
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      return new DOMRect(0, 0, this.getAttribute('role') === 'separator' ? 10 : layout.width, 500);
    });
    return layout;
  }

  function pointer(target: EventTarget, type: string, x: number, pointerId = 1, button = 0) {
    const event = new MouseEvent(type, { clientX: x, button, bubbles: true });
    Object.defineProperty(event, 'pointerId', { value: pointerId });
    act(() => { target.dispatchEvent(event); });
  }

  it('reserves the measured divider and scales minimums down only while necessary', async () => {
    const layout = mockMeasurement();
    await renderMeasuredPane();
    const divider = container.querySelector<HTMLElement>('[role="separator"]')!;
    const first = divider.previousElementSibling as HTMLElement;
    // 810 - 10 - 300 = 500
    expect(first.style.flexBasis).toBe('500px');
    layout.width = 410;
    act(() => { window.dispatchEvent(new Event('resize')); });
    expect(first.style.flexBasis).toBe('160px');
    layout.width = 1010;
    act(() => { window.dispatchEvent(new Event('resize')); });
    expect(first.style.flexBasis).toBe('650px');
  });

  it('does not resize for IME candidates and accepts the same arrow key after composition', async () => {
    mockMeasurement();
    await renderMeasuredPane();
    const divider = container.querySelector<HTMLElement>('[role="separator"]')!;
    const first = divider.previousElementSibling as HTMLElement;
    const left = (isComposing: boolean) => act(() => {
      divider.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true, isComposing }));
    });
    left(true);
    expect(first.style.flexBasis).toBe('500px');
    left(false);
    expect(first.style.flexBasis).toBe('484px');
  });

  it('handles only the active drag pointer and restores previous body styles on blur or collapse', async () => {
    mockMeasurement();
    await renderMeasuredPane();
    const divider = container.querySelector<HTMLElement>('[role="separator"]')!;
    document.body.style.cursor = 'crosshair';
    document.body.style.userSelect = 'text';
    pointer(divider, 'pointerdown', 500, 1, 2);
    expect(document.body.style.cursor).toBe('crosshair');
    pointer(divider, 'pointerdown', 500);
    expect(document.body.style.cursor).toBe('col-resize');
    pointer(window, 'pointermove', 20, 2);
    const first = divider.previousElementSibling as HTMLElement;
    expect(first.style.flexBasis).toBe('500px');
    pointer(window, 'pointerup', 20, 2);
    pointer(window, 'pointermove', 440);
    expect(parseFloat(first.style.flexBasis)).toBeCloseTo(440);
    act(() => { window.dispatchEvent(new Event('blur')); });
    expect(document.body.style.cursor).toBe('crosshair');
    expect(document.body.style.userSelect).toBe('text');
    pointer(window, 'pointermove', 20);
    expect(parseFloat(first.style.flexBasis)).toBeCloseTo(440);
    pointer(divider, 'pointerdown', 440);
    await renderMeasuredPane(true);
    expect(document.body.style.cursor).toBe('crosshair');
    expect(first.style.minHeight).toBe('');
    await renderMeasuredPane();
    expect(document.body.style.userSelect).toBe('text');
  });

  it('resets the pane ratio when defaultRatio changes (no remount needed)', async () => {
    const render = async (defaultRatio: number) => {
      await act(async () => {
        root.render(
          <SplitPane
            direction="vertical"
            defaultRatio={defaultRatio}
            minFirstSize={100}
            minSecondSize={100}
            first={<div data-testid="first" />}
            second={<div data-testid="second" />}
          />
        );
      });
    };

    await render(0.7);
    const firstPane = container.querySelector('[data-testid="first"]')?.parentElement;
    expect(firstPane).toBeTruthy();
    expect(firstPane?.style.flexBasis).toContain('70');

    // defaultRatio 改变：比例必须重置（旧实现靠改 key 重挂载实现同样效果）
    await render(0.4);
    const firstPaneAfter = container.querySelector('[data-testid="first"]')?.parentElement;
    expect(firstPaneAfter?.style.flexBasis).toContain('40');
  });

  it('hides the separator and lets the second pane shrink to content when hideSeparator is true', async () => {
    await act(async () => {
      root.render(
        <SplitPane
          direction="vertical"
          defaultRatio={0.5}
          minFirstSize={100}
          minSecondSize={100}
          hideSeparator
          first={<div data-testid="first" />}
          second={<div data-testid="second" />}
        />
      );
    });

    expect(container.querySelector('[role="separator"]')).toBeNull();
    const firstPane = container.querySelector('[data-testid="first"]')?.parentElement;
    const secondPane = container.querySelector('[data-testid="second"]')?.parentElement;
    expect(firstPane?.className).toContain('flex-1');
    expect(secondPane?.className).toContain('shrink-0');

    await act(async () => {
      root.render(
        <SplitPane
          direction="vertical"
          defaultRatio={0.5}
          minFirstSize={100}
          minSecondSize={100}
          first={<div data-testid="first" />}
          second={<div data-testid="second" />}
        />
      );
    });

    expect(container.querySelector('[role="separator"]')).not.toBeNull();
    const secondPaneVisible = container.querySelector('[data-testid="second"]')?.parentElement;
    expect(secondPaneVisible?.className).toContain('flex-1');
  });
});
