import { useCallback, useRef, useState, type ReactNode } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";

/**
 * A scrolling list under a header that scrolls with it. Only the rows in view
 * are drawn, so it stays quick with many thousands.
 */
export function VirtualList({
  label,
  header,
  rows,
  empty,
}: {
  label: string;
  header: ReactNode;
  rows: { key: string; content: () => ReactNode }[];
  /** Shown when there are no rows. */
  empty: ReactNode;
}) {
  const scroller = useRef<HTMLDivElement>(null);
  /** How far down the rows start. */
  const [top, setTop] = useState(0);
  const measureTop = useCallback((list: HTMLUListElement | null) => {
    if (!list) return;
    const watch = new ResizeObserver(() => setTop(list.offsetTop));
    watch.observe(list.parentElement!.firstElementChild!);
    setTop(list.offsetTop);
    return () => watch.disconnect();
  }, []);
  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scroller.current,
    getItemKey: (index) => rows[index]!.key,
    estimateSize: () => 72,
    overscan: 8,
    scrollMargin: top,
  });
  return (
    // Focusable, so the keyboard can scroll it.
    <div
      ref={scroller}
      tabIndex={0}
      className="relative flex h-full flex-col overflow-y-auto"
    >
      <div className="shrink-0">{header}</div>
      {rows.length === 0 && empty}
      <ul
        ref={measureTop}
        aria-label={label}
        className="relative shrink-0"
        style={{ height: virtualizer.getTotalSize() }}
      >
        {virtualizer.getVirtualItems().map((item) => (
          <li
            key={item.key}
            data-index={item.index}
            ref={virtualizer.measureElement}
            aria-setsize={rows.length}
            aria-posinset={item.index + 1}
            className="absolute inset-x-0 top-0"
            style={{ transform: `translateY(${item.start - top}px)` }}
          >
            {rows[item.index]!.content()}
          </li>
        ))}
      </ul>
    </div>
  );
}
