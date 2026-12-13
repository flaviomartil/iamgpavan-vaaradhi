/**
 * Footer total and "Next" for a page of rows. Planner estimates (Postgres
 * reltuples, MySQL table_rows, Mongo metadata) can be far off, so they never
 * hide Next and are never shown below what is already on screen. A page shorter
 * than the limit is the last one, which gives the exact total.
 */
export function pageTotals(offset: number, rows: number, limit: number, total: number | null | undefined, estimated: boolean) {
  const pageEnd = offset + rows;
  const last = rows < limit;
  if (last) return { pageEnd, total: pageEnd, approx: false, hasNext: false };
  if (total == null) return { pageEnd, total: null, approx: false, hasNext: true };
  if (estimated) return { pageEnd, total: Math.max(total, pageEnd), approx: true, hasNext: true };
  return { pageEnd, total, approx: false, hasNext: pageEnd < total };
}
