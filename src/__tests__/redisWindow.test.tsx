// @vitest-environment jsdom
import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
// A window of 40 rows starting at row 100, 30 px each.
vi.mock("@tanstack/react-virtual", () => ({
  useVirtualizer: ({ count, scrollMargin = 0 }: { count: number; scrollMargin?: number }) => ({
    getVirtualItems: () =>
      count ? Array.from({ length: 40 }, (_, k) => ({ key: 100 + k, index: 100 + k, start: scrollMargin + (100 + k) * 30, end: scrollMargin + (101 + k) * 30, size: 30 })) : [],
    getTotalSize: () => count * 30,
    measureElement: () => {},
  }),
}));

import { CollectionTable } from "../workspace/RedisValue";
import { CollectionEdit } from "../workspace/RedisEdit";
import type { SessionClient } from "../session";

afterEach(cleanup);

const bodyRows = (c: HTMLElement) => [...c.querySelectorAll("tbody tr:not(.vpad)")];
const spacers = (c: HTMLElement) => [...c.querySelectorAll<HTMLElement>("tbody tr.vpad")].map((r) => r.style.height);

describe("long Redis collections", () => {
  it("render only the rows in view, with spacers for the rest", () => {
    const hash = Array.from({ length: 1000 }, (_, i) => [`f${i}`, `v${i}`]);
    const v = render(<CollectionTable type="hash" value={hash} />);
    const rows = bodyRows(v.container);
    expect(rows).toHaveLength(40);
    expect(rows[0].textContent).toBe("f100v100");
    expect(spacers(v.container)).toEqual(["3000px", `${(1000 - 140) * 30}px`]);
  });

  it("short ones render every row, as before", () => {
    const list = Array.from({ length: 300 }, (_, i) => `item${i}`);
    const v = render(<CollectionTable type="list" value={list} />);
    expect(bodyRows(v.container)).toHaveLength(300);
    expect(spacers(v.container)).toEqual([]);
  });

  it("the editable table is windowed too and keeps each row's real index", () => {
    const client = { call: vi.fn(), readOnly: false, engine: "redis" } as unknown as SessionClient;
    const list = Array.from({ length: 800 }, (_, i) => `item${i}`);
    const v = render(<CollectionEdit client={client} keyName="l" type="list" value={list} onChanged={() => {}} />);
    const rows = bodyRows(v.container);
    expect(rows).toHaveLength(40);
    expect(rows[0].querySelector("td")!.textContent).toBe("100");
    expect(rows[0].textContent).toContain("item100");
  });
});
