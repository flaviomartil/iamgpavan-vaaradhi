import type { ResultSet } from "../api";
import { quoteIdent } from "../pg/sql";
import type { Cell } from "./edits";

/**
 * The backend cuts every cell at 10,000 bytes. A clipped value is read back
 * whole in slices that each stay under that limit: 2,400 characters is at most
 * 9,600 bytes even when every character takes 4 bytes in UTF-8.
 */
export const CHUNK = 2400;
/** Slices per round trip. */
export const PER_QUERY = 40;
/** Refuse to pull more than this many characters into the panel. */
export const MAX_FULL = 20_000_000;

/** One round trip: `PER_QUERY` slices of `column` starting at character `from` (1-based), for the row whose key is `key`. */
export function fullValueSql(engine: string, schema: string, table: string, column: string, key: Record<string, Cell>, from: number) {
  const q = (n: string) => quoteIdent(engine, n);
  const text = `CAST(${q(column)} AS ${engine === "mysql" ? "CHAR" : "TEXT"})`;
  const cols = Array.from({ length: PER_QUERY }, (_, i) => `SUBSTR(${text}, ${from + i * CHUNK}, ${CHUNK}) AS c${i}`);
  const params: { name: string; value: string | null }[] = [];
  const where = Object.entries(key).map(([k, v], i) => {
    if (v == null) return `${q(k)} IS NULL`;
    params.push({ name: `k${i}`, value: v });
    return `${q(k)} = :k${i}`;
  });
  const sql = `SELECT ${cols.join(", ")} FROM ${q(schema)}.${q(table)} WHERE ${where.join(" AND ")}`;
  return { sql, params };
}

type Run = (sql: string, params: { name: string; value: string | null }[]) => Promise<ResultSet>;

/** The whole text of one cell, or null when the stored value is NULL. */
export async function fetchFullValue(
  run: Run,
  engine: string,
  schema: string,
  table: string,
  column: string,
  key: Record<string, Cell>,
): Promise<string | null> {
  let out = "";
  for (let from = 1; ; from += CHUNK * PER_QUERY) {
    const { sql, params } = fullValueSql(engine, schema, table, column, key, from);
    const r = await run(sql, params);
    if (r.rows.length !== 1) throw new Error(r.rows.length ? "More than one row has this key." : "The row is gone; reload the table.");
    const parts = r.rows[0];
    if (from === 1 && parts[0] == null) return null;
    for (const p of parts) {
      const s = p ?? "";
      out += s;
      if (s.length < CHUNK) return out;
    }
    if (out.length > MAX_FULL) throw new Error(`Value is over ${MAX_FULL / 1_000_000}M characters; export the row instead.`);
  }
}
