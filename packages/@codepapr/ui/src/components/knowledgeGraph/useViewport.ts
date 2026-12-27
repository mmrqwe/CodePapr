import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import type { PointerEvent } from 'react';
import type { Point } from './layout';
import type { Geometry } from './drawing';

interface View extends Point { scale: number }
interface Size { width: number; height: number }

export function fitView(scene: Geometry, { width, height }: Size): View {
  const xs = scene.nodes.map(({ point }) => point.x);
  const ys = scene.nodes.map(({ point }) => point.y);
  const left = Math.min(...xs), right = Math.max(...xs);
  const top = Math.min(...ys), bottom = Math.max(...ys);
  const scale = Math.min(1.6, width / (right - left + 174), height / (bottom - top + 122));
  return {
    x: width / 2 - (left + right) * scale / 2,
    y: height / 2 - (top + bottom + 16) * scale / 2,
    scale,
  };
}

export function zoomAt(view: View, factor: number, origin: Point): View {
  const scale = Math.max(0.025, Math.min(6, view.scale * factor));
  return {
    x: origin.x + (view.x - origin.x) * (scale / view.scale),
    y: origin.y + (view.y - origin.y) * (scale / view.scale),
    scale,
  };
}

export function useViewport(scene: Geometry, selected?: string) {
  const ref = useRef<SVGSVGElement>(null);
  const [size, setSize] = useState({ width: 800, height: 600 });
  const [manual, setManual] = useState<{ view: View; selected?: string; size: Size }>();
  const drag = useRef<{ id: number; start: Point; view: View }>();
  const fit = fitView(scene, size);
  const target = selected && fit.scale < 0.8 && scene.nodes.find(({ node }) => node.id === selected);
  const initial = target
    ? { scale: 1, x: size.width / 2 - target.point.x, y: size.height / 2 - target.point.y }
    : fit;
  const view = manual && manual.selected === selected && manual.size === size ? manual.view : initial;
  const zoom = useCallback((factor: number, origin?: Point) => {
    setManual((previous) => ({
      size, selected, view: zoomAt(
        previous && previous.size === size && previous.selected === selected ? previous.view : view,
        factor, origin ?? { x: size.width / 2, y: size.height / 2 },
      ),
    }));
  }, [selected, size, view]);

  useLayoutEffect(() => {
    const svg = ref.current!;
    const observer = new ResizeObserver(([entry]) => {
      const { width, height } = entry.contentRect;
      if (width && height) setSize({ width, height });
    });
    observer.observe(svg);
    return () => observer.disconnect();
  }, []);

  useLayoutEffect(() => {
    const svg = ref.current!;
    const listener = (event: WheelEvent) => {
      event.preventDefault();
      const rect = svg.getBoundingClientRect();
      zoom(Math.exp(-Math.max(-300, Math.min(300, event.deltaY)) * 0.002),
        { x: event.clientX - rect.left, y: event.clientY - rect.top });
    };
    svg.addEventListener('wheel', listener, { passive: false });
    return () => svg.removeEventListener('wheel', listener);
  }, [zoom]);

  return {
    view, zoom, reset: () => setManual({ selected, view: fit, size }),
    pan: {
      ref,
      onPointerDown(event: PointerEvent<SVGSVGElement>) {
        if (event.button !== 0 || event.target !== event.currentTarget) return;
        event.currentTarget.setPointerCapture(event.pointerId);
        drag.current = { id: event.pointerId, view, start: { x: event.clientX, y: event.clientY } };
      },
      onPointerMove(event: PointerEvent<SVGSVGElement>) {
        const origin = drag.current;
        if (origin?.id !== event.pointerId) return;
        setManual({ size, selected, view: {
          scale: origin.view.scale,
          x: origin.view.x + event.clientX - origin.start.x,
          y: origin.view.y + event.clientY - origin.start.y,
        } });
      },
      onLostPointerCapture() { drag.current = undefined; },
    },
  };
}
