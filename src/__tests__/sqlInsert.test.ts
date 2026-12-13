import { describe, expect, it } from "vitest";
import { INSERT_BATCH, toSqlInsert } from "../grid/copy";

describe("toSqlInsert", () => {
  it("quotes names and values per dialect; NULL stays bare", () => {
    const rows = [["1", `O'Brien \\ "x"`, null]];
    expect(toSqlInsert("postgres", ["public", 'my "t"'], ["id", "name", "note"], rows)).toBe(
      `INSERT INTO "public"."my ""t""" ("id", "name", "note") VALUES\n('1', 'O''Brien \\ "x"', NULL);\n`,
    );
    expect(toSqlInsert("mysql", ["shop", "a`b"], ["id", "name", "note"], rows)).toBe(
      "INSERT INTO `shop`.`a``b` (`id`, `name`, `note`) VALUES\n('1', 'O''Brien \\\\ \"x\"', NULL);\n",
    );
  });
  it("splits into statements of 100 rows; nothing for no rows", () => {
    const text = toSqlInsert("sqlite", ["t"], ["c"], Array.from({ length: INSERT_BATCH + 1 }, () => ["v"]));
    expect(text.match(/INSERT INTO "t" \("c"\) VALUES\n/g)).toHaveLength(2);
    expect(text.match(/;/g)).toHaveLength(2);
    expect(toSqlInsert("sqlite", ["t"], ["c"], [])).toBe("");
  });
  it("leaves out skipped columns so defaults apply, grouping rows with the same columns", () => {
    const rows = [
      [null, "a", "x"],
      [null, "b", "y"],
      ["7", "c", null],
      [null, null, null],
    ];
    // Rows 0-1: id unset; row 3: nothing set.
    const skip = (r: number, c: number) => (r < 2 && c === 0) || r === 3;
    expect(toSqlInsert("postgres", ["t"], ["id", "name", "note"], rows, skip)).toBe(
      'INSERT INTO "t" ("name", "note") VALUES\n(\'a\', \'x\'),\n(\'b\', \'y\');\n\n' +
        'INSERT INTO "t" ("id", "name", "note") VALUES\n(\'7\', \'c\', NULL);\n\n' +
        'INSERT INTO "t" DEFAULT VALUES;\n',
    );
    expect(toSqlInsert("mysql", ["t"], ["id"], [[null]], () => true)).toBe("INSERT INTO `t` () VALUES ();\n");
  });
});
