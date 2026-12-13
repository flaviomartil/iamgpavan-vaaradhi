// Plain-text formats for copying and exporting grid data. Values are strings or
// NULL exactly as the grid shows them (clipped cells keep their "…").

export type Cell = string | null;

const tsvCell = (v: Cell) => (v == null ? "" : v.replace(/[\t\n\r]/g, " "));
const csvCell = (v: Cell) => (v == null ? "" : /[",\n\r]/.test(v) || /^\s|\s$/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);
const mdCell = (v: Cell) => (v == null ? "NULL" : v.replace(/\|/g, "\\|").replace(/\r?\n/g, "<br>"));

export function toTsv(columns: string[], rows: Cell[][], header = true): string {
  const lines = rows.map((r) => r.map(tsvCell).join("\t"));
  return (header ? [columns.map(tsvCell).join("\t"), ...lines] : lines).join("\n");
}

export function toCsv(columns: string[], rows: Cell[][]): string {
  return [columns, ...rows].map((r) => r.map(csvCell).join(",")).join("\r\n") + "\r\n";
}

export function toJson(columns: string[], rows: Cell[][]): string {
  const objs = rows.map((r) => Object.fromEntries(columns.map((c, i) => [c, r[i] ?? null])));
  return JSON.stringify(objs, null, 2);
}

export function toMarkdown(columns: string[], rows: Cell[][]): string {
  const head = `| ${columns.map(mdCell).join(" | ")} |`;
  const rule = `| ${columns.map(() => "---").join(" | ")} |`;
  return [head, rule, ...rows.map((r) => `| ${r.map(mdCell).join(" | ")} |`)].join("\n");
}

/** Rows per INSERT statement (the backend export uses the same). */
export const INSERT_BATCH = 100;

const sqlIdent = (engine: string, s: string) => (engine === "mysql" ? "`" + s.replace(/`/g, "``") + "`" : '"' + s.replace(/"/g, '""') + '"');
const sqlLiteral = (engine: string, v: Cell) => {
  if (v == null) return "NULL";
  const s = v.replace(/'/g, "''");
  // MySQL reads a backslash as an escape by default.
  return `'${engine === "mysql" ? s.replace(/\\/g, "\\\\") : s}'`;
};

/** INSERT statements for `rows`, values as string literals, NULL bare. */
export function toSqlInsert(engine: string, table: string[], columns: string[], rows: Cell[][]): string {
  if (!rows.length) return "";
  const head = `INSERT INTO ${table.map((p) => sqlIdent(engine, p)).join(".")} (${columns.map((c) => sqlIdent(engine, c)).join(", ")}) VALUES\n`;
  const out: string[] = [];
  for (let i = 0; i < rows.length; i += INSERT_BATCH)
    out.push(head + rows.slice(i, i + INSERT_BATCH).map((r) => `(${r.map((v) => sqlLiteral(engine, v)).join(", ")})`).join(",\n") + ";");
  return out.join("\n\n") + "\n";
}

export async function copyText(text: string): Promise<void> {
  await navigator.clipboard.writeText(text);
}
