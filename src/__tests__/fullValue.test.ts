import { describe, expect, it, vi } from "vitest";
import { CHUNK, PER_QUERY, fetchFullValue, fullValueSql } from "../grid/fullValue";
import type { ResultSet } from "../api";

const rs = (row: (string | null)[] | null): ResultSet => ({ columns: [], rows: row ? [row] : [], rowCount: row ? 1 : 0, truncated: false, affected: null, elapsedMs: 1 });

/** Fake engine: slices `value` the way SUBSTR does, reading the start offsets from the SQL. */
function fakeRun(value: string | null) {
  return vi.fn(async (sql: string) => {
    const starts = [...sql.matchAll(/SUBSTR\(.*?, (\d+), \d+\)/g)].map((m) => Number(m[1]));
    return rs(starts.map((s) => (value == null ? null : value.slice(s - 1, s - 1 + CHUNK))));
  });
}

describe("full value of a clipped cell", () => {
  it("builds one query of slices per engine, with quoted names and bound key values", () => {
    const pg = fullValueSql("postgres", "public", "fraud check", "detail", { id: "70", tenant: null }, 1);
    expect(pg.sql).toMatch(/^SELECT SUBSTR\(CAST\("detail" AS TEXT\), 1, 2400\) AS c0, SUBSTR\(CAST\("detail" AS TEXT\), 2401, 2400\) AS c1, /);
    expect(pg.sql).toContain(`FROM "public"."fraud check" WHERE "id" = :k0 AND "tenant" IS NULL`);
    expect(pg.sql.match(/SUBSTR/g)).toHaveLength(PER_QUERY);
    expect(pg.params).toEqual([{ name: "k0", value: "70" }]);

    const my = fullValueSql("mysql", "app", "t", "doc", { id: "1" }, 96_001);
    expect(my.sql).toContain("SUBSTR(CAST(`doc` AS CHAR), 96001, 2400)");
    expect(my.sql).toContain("FROM `app`.`t` WHERE `id` = :k0");
  });

  it("joins slices across round trips and stops at the first short slice", async () => {
    const big = "x".repeat(CHUNK * PER_QUERY + 10);
    const run = fakeRun(big);
    expect(await fetchFullValue(run, "postgres", "s", "t", "c", { id: "1" })).toBe(big);
    expect(run).toHaveBeenCalledTimes(2);

    const exact = "y".repeat(CHUNK * 3);
    expect(await fetchFullValue(fakeRun(exact), "sqlite", "main", "t", "c", { id: "1" })).toBe(exact);
  });

  it("returns null for NULL and fails when the row is gone", async () => {
    expect(await fetchFullValue(fakeRun(null), "postgres", "s", "t", "c", { id: "1" })).toBeNull();
    await expect(fetchFullValue(async () => rs(null), "postgres", "s", "t", "c", { id: "1" })).rejects.toThrow(/row is gone/);
  });
});
