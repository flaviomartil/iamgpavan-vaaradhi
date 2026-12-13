import { useLayoutEffect, useRef, useState } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";

/** Collections up to this many rows render every row; above it only the rows in view. */
export const WINDOW_MIN = 300;

/**
 * Windowing for a long table inside the scrolling `.value-body`: put `bodyRef` on the
 * <tbody>, render `indices` (all rows when the table is short), each row with
 * `data-index` and `ref={measure}`, and spacer rows of `padTop` / `padBottom` px.
 */
export function useRowWindow(count: number) {
  const bodyRef = useRef<HTMLTableSectionElement>(null);
  const on = count > WINDOW_MIN;
  // Where the table body starts inside the scroll container.
  const [margin, setMargin] = useState(0);
  const scroller = () => bodyRef.current?.closest<HTMLElement>(".value-body") ?? null;
  const virt = useVirtualizer({ count: on ? count : 0, getScrollElement: scroller, estimateSize: () => 33, overscan: 20, scrollMargin: margin });
  useLayoutEffect(() => {
    const b = bodyRef.current;
    const s = scroller();
    if (!on || !b || !s) return;
    setMargin(b.getBoundingClientRect().top - s.getBoundingClientRect().top + s.scrollTop);
  }, [on, count]);
  if (!on) return { bodyRef, indices: null, padTop: 0, padBottom: 0, measure: undefined };
  const items = virt.getVirtualItems();
  const first = items[0];
  const last = items[items.length - 1];
  return {
    bodyRef,
    indices: items.map((i) => i.index),
    padTop: first ? Math.max(0, first.start - margin) : 0,
    padBottom: last ? Math.max(0, virt.getTotalSize() - (last.end - margin)) : 0,
    measure: virt.measureElement as (el: HTMLElement | null) => void,
  };
}

/** Empty space standing in for rows scrolled out of view. */
export function SpacerRow({ height, cols }: { height: number; cols: number }) {
  return (
    <tr className="vpad" aria-hidden style={{ height }}>
      <td colSpan={cols} />
    </tr>
  );
}
