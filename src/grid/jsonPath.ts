/** A step into a JSON value: an object key or an array index. */
export type PathStep = string | number;

const sqlString = (s: string) => `'${s.replace(/'/g, "''")}'`;

/** `$.a.b[0]`, quoting keys that are not plain identifiers: `$."a b"`. */
export function jsonPath(path: PathStep[]): string {
  return (
    "$" +
    path
      .map((p) => (typeof p === "number" ? `[${p}]` : /^[A-Za-z_][A-Za-z0-9_]*$/.test(p) ? `.${p}` : `."${p.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`))
      .join("")
  );
}

/**
 * An SQL expression for the value at `path` inside `column`, for the engine's dialect.
 * Postgres: `col->'a'->>'b'` (`->>` on the last step of a leaf gives text, `->` keeps
 * JSON for objects and arrays). MySQL / SQLite: `JSON_EXTRACT(col, '$.a.b')`.
 */
export function jsonPathSql(engine: string, column: string, path: PathStep[], leaf: boolean): string {
  const col = engine === "mysql" ? "`" + column.replace(/`/g, "``") + "`" : /^[a-z_][a-z0-9_]*$/.test(column) ? column : `"${column.replace(/"/g, '""')}"`;
  if (engine === "postgres") {
    if (!path.length) return col;
    return (
      col +
      path
        .map((p, i) => `${leaf && i === path.length - 1 ? "->>" : "->"}${typeof p === "number" ? p : sqlString(p)}`)
        .join("")
    );
  }
  if (engine === "mongo") return [column, ...path].join(".");
  if (engine === "mysql") return `JSON_EXTRACT(${col}, ${sqlString(jsonPath(path))})`;
  if (engine === "sqlite") return `json_extract(${col}, ${sqlString(jsonPath(path))})`;
  return jsonPath(path);
}
