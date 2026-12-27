import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from 'react';

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

interface Drag {
  pointerId: number;
  position: number;
  ratio: number;
}

export interface SplitPaneProps {
  direction: 'horizontal' | 'vertical';
  defaultRatio: number;
  minFirstSize: number;
  minSecondSize: number;
  first: ReactNode;
  second: ReactNode;
  className?: string;
  firstPaneClassName?: string;
  secondPaneClassName?: string;
  /** 隐藏分隔条：第一面板占满剩余空间，第二面板按内容高度收缩（折叠态布局）。
   *  用于"折叠/展开"两种布局共用同一组件树，避免切换时子组件被卸载重建。 */
  hideSeparator?: boolean;
  separatorLabel?: string;
}

export function SplitPane({
  direction,
  defaultRatio,
  minFirstSize,
  minSecondSize,
  first,
  second,
  className = '',
  firstPaneClassName = '',
  secondPaneClassName = '',
  hideSeparator = false,
  separatorLabel,
}: SplitPaneProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const separatorRef = useRef<HTMLDivElement | null>(null);
  const isHorizontal = direction === 'horizontal';
  const [available, setAvailable] = useState(0);
  const [wanted, setWanted] = useState(defaultRatio);
  const [drag, setDrag] = useState<Drag | null>(null);

  // 切换折叠布局时保留子组件，仅在默认比例变化时重置拖动偏好。
  useEffect(() => { setWanted(defaultRatio); }, [defaultRatio]);
  useEffect(() => { setDrag(null); }, [direction, hideSeparator]);

  useLayoutEffect(() => {
    const container = containerRef.current;
    const separator = separatorRef.current;
    if (!container || !separator) return;
    const dimension = isHorizontal ? 'width' : 'height';
    const measure = () => {
      const total = container.getBoundingClientRect()[dimension];
      setAvailable(Math.max(0, total - separator.getBoundingClientRect()[dimension]));
    };
    measure();
    if (typeof ResizeObserver === 'undefined') {
      window.addEventListener('resize', measure);
      return () => window.removeEventListener('resize', measure);
    }
    const observer = new ResizeObserver(measure);
    observer.observe(container);
    observer.observe(separator);
    return () => observer.disconnect();
  }, [isHorizontal, hideSeparator]);

  // 嵌套分栏可能比两侧最小尺寸之和还小。这时按最小尺寸比例分配，
  // 视口变大后恢复用户拖动位置，不把临时限制记成用户偏好。
  const minimum = minFirstSize + minSecondSize;
  const min = available ? minFirstSize / Math.max(available, minimum) : 0;
  const max = available ? Math.max(min, 1 - minSecondSize / available) : 1;
  const ratio = clamp(wanted, min, max);

  useEffect(() => {
    if (!drag || !available || hideSeparator) return;
    const stop = (event?: PointerEvent) => {
      if (!event || event.pointerId === drag.pointerId) setDrag(null);
    };
    const blur = () => stop();
    const move = (event: PointerEvent) => {
      if (event.pointerId !== drag.pointerId) return;
      const position = isHorizontal ? event.clientX : event.clientY;
      setWanted(clamp(drag.ratio + (position - drag.position) / available, min, max));
    };
    const style = document.body.style;
    const { cursor, userSelect } = style;
    style.cursor = isHorizontal ? 'col-resize' : 'row-resize';
    style.userSelect = 'none';
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', stop);
    window.addEventListener('pointercancel', stop);
    window.addEventListener('blur', blur);
    return () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', stop);
      window.removeEventListener('pointercancel', stop);
      window.removeEventListener('blur', blur);
      style.cursor = cursor;
      style.userSelect = userSelect;
    };
  }, [drag, isHorizontal, available, min, max, hideSeparator]);

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!available || drag || event.nativeEvent.isComposing || event.altKey || event.ctrlKey || event.metaKey) return;
    const step = 16 / available;
    let next: number;
    if (event.key === 'Home') next = min;
    else if (event.key === 'End') next = max;
    else if (event.key === (isHorizontal ? 'ArrowLeft' : 'ArrowUp')) next = ratio - step;
    else if (event.key === (isHorizontal ? 'ArrowRight' : 'ArrowDown')) next = ratio + step;
    else return;
    event.preventDefault();
    setWanted(clamp(next, min, max));
  };

  const flexBasis = available ? `${ratio * available}px` : `${ratio * 100}%`;

  return (
    <div
      ref={containerRef}
      className={`flex min-h-0 min-w-0 ${isHorizontal ? 'flex-row' : 'flex-col'} ${className}`.trim()}
    >
      <div
        className={`min-h-0 min-w-0 ${
          hideSeparator ? 'flex-1' : 'shrink-0'
        } ${firstPaneClassName}`.trim()}
        style={hideSeparator ? undefined : { flexBasis }}
      >
        {first}
      </div>

      {!hideSeparator && (
        <div
          ref={separatorRef}
          role="separator"
          aria-label={separatorLabel}
          aria-keyshortcuts={isHorizontal ? 'ArrowLeft ArrowRight Home End' : 'ArrowUp ArrowDown Home End'}
          tabIndex={0}
          aria-orientation={isHorizontal ? 'vertical' : 'horizontal'}
          aria-valuemin={Math.round(min * 100)}
          aria-valuemax={Math.round(max * 100)}
          aria-valuenow={Math.round(ratio * 100)}
          onKeyDown={onKeyDown}
          onPointerDown={event => {
            if (event.button !== 0 || drag || !available) return;
            event.preventDefault();
            event.currentTarget.setPointerCapture?.(event.pointerId);
            setDrag({ pointerId: event.pointerId, position: isHorizontal ? event.clientX : event.clientY, ratio });
          }}
          className={`group touch-none flex-shrink-0 bg-base ${
            isHorizontal ? 'w-2 cursor-col-resize px-[3px]' : 'h-2 cursor-row-resize py-[3px]'
          }`}
        >
          <div
            className={`h-full w-full rounded-full transition-colors ${
              drag ? 'bg-accent-soft' : 'bg-control group-hover:bg-accent-soft'
            }`}
          />
        </div>
      )}

      <div
        className={`min-h-0 min-w-0 ${
          hideSeparator ? 'shrink-0' : 'flex-1'
        } ${secondPaneClassName}`.trim()}
      >
        {second}
      </div>
    </div>
  );
}
