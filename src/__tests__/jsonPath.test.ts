import { describe, expect, it } from "vitest";
import { jsonPath, jsonPathSql } from "../grid/jsonPath";

describe("JSON path for a tree node", () => {
  it("Postgres: -> for steps, ->> on a leaf, numeric indexes bare, quotes doubled", () => {
    expect(jsonPathSql("postgres", "detail", ["request", "applicationId"], true)).toBe("detail->'request'->>'applicationId'");
    expect(jsonPathSql("postgres", "detail", ["request", "attempts"], false)).toBe("detail->'request'->'attempts'");
    expect(jsonPathSql("postgres", "detail", ["attempts", 0], true)).toBe("detail->'attempts'->>0");
    expect(jsonPathSql("postgres", "Detail", ["it's"], true)).toBe(`"Detail"->>'it''s'`);
  });

  it("MySQL and SQLite use JSON_EXTRACT with a $ path; Mongo a dotted path", () => {
    expect(jsonPathSql("mysql", "doc", ["a", 2, "b c"], true)).toBe("JSON_EXTRACT(`doc`, '$.a[2].\"b c\"')");
    expect(jsonPathSql("sqlite", "doc", ["a"], true)).toBe("json_extract(doc, '$.a')");
    expect(jsonPathSql("mongo", "profile", ["address", "city"], true)).toBe("profile.address.city");
  });

  it("generic $ path quotes keys that are not identifiers", () => {
    expect(jsonPath(["a", 0, "x-y", 'q"'])).toBe('$.a[0]."x-y"."q\\""');
    expect(jsonPathSql("", "d", ["a"], true)).toBe("$.a");
  });
});
