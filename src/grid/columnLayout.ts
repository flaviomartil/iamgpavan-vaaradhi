/** A table tab's column order and hidden columns, by name (memory only, like widths). */
export interface ColumnLayout {
  order: string[];
  hidden: string[];
}

export const DEFAULT_LAYOUT: ColumnLayout = { order: [], hidden: [] };

/**
 * Indices into `names` in display order, hidden ones left out. Columns the
 * layout doesn't know (added since) keep their table position after the known ones.
 */
export function arrange(names: string[], layout: ColumnLayout): number[] {
  const at = new Map(names.map((n, i) => [n, i]));
  const hidden = new Set(layout.hidden);
  const known = layout.order.filter((n) => at.has(n));
  const seen = new Set(known);
  const all = [...known, ...names.filter((n) => !seen.has(n))];
  const shown = all.filter((n) => !hidden.has(n)).map((n) => at.get(n)!);
  // Never hide everything.
  return shown.length ? shown : names.map((_, i) => i);
}

/** True when `arrange` is the identity (nothing hidden or moved). */
export const isDefault = (names: string[], shown: number[]) => shown.length === names.length && shown.every((v, i) => v === i);

/** The full order (hidden included) with `name` moved by `delta` places. */
export function move(names: string[], layout: ColumnLayout, name: string, delta: number): ColumnLayout {
  const order = arrange(names, { order: layout.order, hidden: [] }).map((i) => names[i]);
  const from = order.indexOf(name);
  const to = Math.max(0, Math.min(order.length - 1, from + delta));
  if (from < 0 || from === to) return layout;
  order.splice(to, 0, ...order.splice(from, 1));
  return { ...layout, order };
}

export function toggle(layout: ColumnLayout, name: string, show: boolean): ColumnLayout {
  const hidden = layout.hidden.filter((n) => n !== name);
  return { ...layout, hidden: show ? hidden : [...hidden, name] };
}
