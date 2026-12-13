// @vitest-environment jsdom
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

const invoke = vi.fn();
vi.mock("@tauri-apps/api/core", () => ({ invoke: (...a: unknown[]) => invoke(...a) }));
vi.mock("@tanstack/react-virtual", () => ({
  useVirtualizer: ({ count }: { count: number }) => ({
    getVirtualItems: () => Array.from({ length: Math.min(count, 5) }, (_, i) => ({ key: i, index: i, start: i * 28 })),
    getTotalSize: () => count * 28,
  }),
}));

import { pageTotals } from "../grid/paging";
import { TableDoc } from "../pg/TableDoc";
import { SessionClient } from "../session";

afterEach(() => (cleanup(), invoke.mockReset()));

describe("page totals", () => {
  it("an estimate never hides Next and is never shown below the page", () => {
    expect(pageTotals(0, 200, 200, 150, true)).toEqual({ pageEnd: 200, total: 200, approx: true, hasNext: true });
    expect(pageTotals(0, 200, 200, 5000, true)).toEqual({ pageEnd: 200, total: 5000, approx: true, hasNext: true });
  });
  it("a short page is the last one and gives the exact total", () => {
    expect(pageTotals(400, 119, 200, 102, true)).toEqual({ pageEnd: 519, total: 519, approx: false, hasNext: false });
    expect(pageTotals(0, 0, 200, 7, true)).toEqual({ pageEnd: 0, total: 0, approx: false, hasNext: false });
  });
  it("exact totals decide Next; no total means Next while pages are full", () => {
    expect(pageTotals(0, 200, 200, 200, false).hasNext).toBe(false);
    expect(pageTotals(0, 200, 200, 201, false).hasNext).toBe(true);
    expect(pageTotals(0, 200, 200, null, false)).toEqual({ pageEnd: 200, total: null, approx: false, hasNext: true });
  });
});

describe("table footer", () => {
  it("keeps Next on a stale estimate and counts exactly on request", async () => {
    const rows = Array.from({ length: 200 }, (_, i) => [String(i)]);
    invoke.mockImplementation((cmd: string, a?: { op: { op: string; text?: string } }) => {
      if (cmd !== "session_call") return Promise.resolve(undefined);
      if (a!.op.op === "tableRows") return Promise.resolve({ columns: [{ name: "id", type: "integer" }], rows, total: 150, estimated: true, elapsedMs: 1 });
      if (a!.op.op === "tableStructure") return Promise.resolve({ columns: [{ name: "id", primaryKey: true }] });
      if (a!.op.op === "query") return Promise.resolve({ columns: ["count"], rows: [["1000"]], rowCount: 1, truncated: false, affected: null, elapsedMs: 1 });
      return Promise.resolve([]);
    });
    const client = new SessionClient({ sessionId: "s1", engine: "postgres", server: "PostgreSQL 16", database: "app", readOnly: true }, "p1", () => {});
    let v!: ReturnType<typeof render>;
    await act(async () => {
      v = render(<TableDoc client={client} schema="public" table="users" active />);
    });
    expect((v.getByLabelText("Next page") as HTMLButtonElement).disabled).toBe(false);
    const footer = () => v.container.querySelector(".statusbar")!.textContent;
    expect(footer()).toContain("1–200 of ~200 · count");

    await act(async () => fireEvent.click(v.getByRole("button", { name: /~200/ })));
    const q = invoke.mock.calls.find(([c, a]) => c === "session_call" && a.op.op === "query")![1].op;
    expect(q.text).toBe('SELECT count(*) FROM "public"."users"');
    expect(footer()).toContain("1–200 of 1,000");
    expect((v.getByLabelText("Next page") as HTMLButtonElement).disabled).toBe(false);
  });
});
