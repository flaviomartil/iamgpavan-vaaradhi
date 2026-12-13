// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Inspector } from "../grid/Inspector";

const detail = '{"v": 1, "score": 0.0, "request": {"applicationId": "SAVII/PHL", "attempts": [1, 2]}}';
const columns = [
  { name: "id", type: "bigint" },
  { name: "detail", type: "jsonb" },
  { name: "note", type: "text" },
];
const row = ["70", detail, "short"];

function wide(n: number) {
  const cols = Array.from({ length: n }, (_, i) => ({ name: `col_${i}`, type: "text" }));
  return { cols, row: cols.map((_, i) => String(i)) };
}

describe("row panel", () => {
  beforeEach(() => {
    const store = new Map<string, string>();
    vi.stubGlobal("localStorage", { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v) });
  });
  afterEach(cleanup);

  it("shows editable JSON indented, with a size hint, and an expand button only on big fields", () => {
    const v = render(<Inspector columns={columns} row={row} onClose={() => {}} canEdit={() => true} onEdit={() => {}} />);
    const box = v.getByLabelText("Edit detail") as HTMLTextAreaElement;
    expect(box.value).toBe(JSON.stringify(JSON.parse(detail), null, 2));
    expect(v.getByText("{3 keys}")).toBeTruthy();
    expect(v.queryByLabelText("Expand detail")).toBeTruthy();
    expect(v.queryByLabelText("Expand note")).toBeNull();
  });

  it("expand sheet blocks invalid JSON, applies a valid edit once, and skips an unchanged one", () => {
    const onEdit = vi.fn();
    const v = render(<Inspector columns={columns} row={row} onClose={() => {}} canEdit={() => true} onEdit={onEdit} />);
    fireEvent.click(v.getByLabelText("Expand detail"));
    const dialog = v.getByRole("dialog", { name: "detail" });
    const editor = dialog.querySelector("textarea")!;
    const apply = v.getByRole("button", { name: "Apply" }) as HTMLButtonElement;
    expect(apply.disabled).toBe(true); // unchanged

    fireEvent.change(editor, { target: { value: "{ broken" } });
    fireEvent.click(apply);
    expect(v.getByText(/Not valid JSON/)).toBeTruthy();
    expect(onEdit).not.toHaveBeenCalled();

    fireEvent.change(editor, { target: { value: '{"v": 2}' } });
    fireEvent.click(v.getByRole("button", { name: "Apply" }));
    expect(onEdit).toHaveBeenCalledTimes(1);
    expect(onEdit).toHaveBeenCalledWith(1, '{"v": 2}');
    expect(v.queryByRole("dialog")).toBeNull();
  });

  it("read-only sheet opens as a tree, toggles to text, and expands all", () => {
    const v = render(<Inspector columns={columns} row={row} onClose={() => {}} />);
    fireEvent.doubleClick(v.container.querySelectorAll(".field-view-value")[1]);
    const dialog = v.getByRole("dialog", { name: "detail" });
    const rows = () => [...dialog.querySelectorAll(".jt-row")].map((r) => r.textContent);
    expect(rows()).toContain("v: 1");
    expect(rows()).toContain('applicationId: "SAVII/PHL"'); // top level and its children open
    expect(rows()).not.toContain("1: 2"); // deeper levels start closed
    fireEvent.click(v.getByLabelText("Expand all"));
    expect(rows()).toContain("1: 2");
    fireEvent.click(v.getByLabelText("Collapse all"));
    expect(rows()).not.toContain("1: 2");
    fireEvent.click(v.getByRole("button", { name: "Text" }));
    expect(dialog.querySelector(".field-sheet-value")!.textContent).toContain('"applicationId": "SAVII/PHL"');
    expect(localStorage.getItem("vaaradhi.inspector.jsonView")).toBe("text");
  });

  it("filters fields by name on wide rows", () => {
    const { cols, row: r } = wide(12);
    const v = render(<Inspector columns={cols} row={r} onClose={() => {}} />);
    fireEvent.change(v.getByLabelText("Filter fields"), { target: { value: "COL_1" } });
    const names = [...v.container.querySelectorAll(".field-view-name")].map((n) => n.textContent);
    expect(names).toEqual(["col_1", "col_10", "col_11"]);
    fireEvent.keyDown(v.getByLabelText("Filter fields"), { key: "Escape" });
    expect(v.container.querySelectorAll(".field-view").length).toBe(12);
  });

  it("hides the filter on narrow rows", () => {
    const v = render(<Inspector columns={columns} row={row} onClose={() => {}} />);
    expect(v.queryByLabelText("Filter fields")).toBeNull();
  });

  it("resizes from its left edge: dragging left widens it", () => {
    const v = render(<Inspector columns={columns} row={row} onClose={() => {}} />);
    const aside = v.container.querySelector("aside")!;
    expect(aside.style.width).toBe("340px");
    const sep = v.getByRole("separator", { name: "Resize row panel" });
    fireEvent.pointerDown(sep, { button: 0, clientX: 500, pointerId: 1 });
    fireEvent.pointerMove(sep, { clientX: 400, pointerId: 1 });
    fireEvent.pointerUp(sep, { clientX: 400, pointerId: 1 });
    expect(aside.style.width).toBe("440px");
    expect(localStorage.getItem("vaaradhi.pane.inspector")).toBe("440");
    fireEvent.keyDown(sep, { key: "ArrowLeft" });
    expect(aside.style.width).toBe("456px");
  });

  it("clipped value: offers Load full value when the caller can, a hint otherwise", async () => {
    const clipped = "x".repeat(10_000) + "…";
    let done!: () => void;
    const onLoadFull = vi.fn(() => new Promise<void>((r) => (done = r)));
    const v = render(<Inspector columns={columns} row={["70", clipped, "short"]} onClose={() => {}} onLoadFull={onLoadFull} />);
    const btn = v.getByRole("button", { name: "Load full value" }) as HTMLButtonElement;
    fireEvent.click(btn);
    expect(onLoadFull).toHaveBeenCalledWith(1);
    expect(btn.disabled).toBe(true);
    await act(async () => done());
    expect((v.getByRole("button", { name: "Load full value" }) as HTMLButtonElement).disabled).toBe(false);

    cleanup();
    const q = render(<Inspector columns={columns} row={["70", clipped, "short"]} onClose={() => {}} />);
    expect(q.queryByRole("button", { name: "Load full value" })).toBeNull();
    expect(q.getByText(/Open the table to load the whole value/)).toBeTruthy();
  });

  it("search in the sheet highlights hits, opens nested branches, counts and walks them", async () => {
    const v = render(<Inspector columns={columns} row={row} onClose={() => {}} />);
    fireEvent.click(v.getByLabelText("Expand detail"));
    const input = v.getByLabelText("Search in value");
    fireEvent.change(input, { target: { value: "1" } });
    // Hits: the value of "v", the value of attempts[0], and the key "1" of attempts[1].
    await waitFor(() => expect(v.getByText("1/3")).toBeTruthy());
    const dialog = v.getByRole("dialog", { name: "detail" });
    expect([...dialog.querySelectorAll(".jt-row")].map((r) => r.textContent)).toContain("1: 2"); // nested branch opened
    expect(dialog.querySelectorAll("mark.jt-hit")).toHaveLength(3);
    expect(dialog.querySelector("mark.jt-hit.current")!.textContent).toBe("1");
    fireEvent.keyDown(input, { key: "Enter" });
    expect(v.getByText("2/3")).toBeTruthy();
    fireEvent.keyDown(input, { key: "Enter", shiftKey: true });
    fireEvent.keyDown(input, { key: "Enter", shiftKey: true });
    expect(v.getByText("3/3")).toBeTruthy(); // wraps around
  });

  it("copies a node's path as SQL for the engine", async () => {
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    const v = render(<Inspector columns={columns} row={row} onClose={() => {}} engine="postgres" />);
    fireEvent.click(v.getByLabelText("Expand detail"));
    fireEvent.click(v.getByLabelText("Copy path to applicationId"));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith("detail->'request'->>'applicationId'"));
  });

  it("prev/next move rows, stop at the ends, keep the sheet open, and wait for unapplied edits", () => {
    const onPrev = vi.fn();
    const onNext = vi.fn();
    const props = { columns, onClose: () => {}, canEdit: () => true, onEdit: () => {} };
    const v = render(<Inspector {...props} row={row} onNext={onNext} />);
    expect((v.getAllByLabelText("Previous row")[0] as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(v.getAllByLabelText("Next row")[0]);
    expect(onNext).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(v.container.querySelector("aside")!, { key: "ArrowDown", altKey: true });
    expect(onNext).toHaveBeenCalledTimes(2);

    fireEvent.click(v.getByLabelText("Expand detail"));
    const other = ["71", '{"v": 9}', "x"];
    v.rerender(<Inspector {...props} row={other} onPrev={onPrev} onNext={onNext} />);
    const editor = v.getByRole("dialog", { name: "detail" }).querySelector("textarea")!;
    expect(editor.value).toBe('{\n  "v": 9\n}');

    fireEvent.change(editor, { target: { value: '{"v": 10}' } });
    const next = v.getAllByLabelText("Next row");
    expect(next.every((b) => (b as HTMLButtonElement).disabled)).toBe(true);
    fireEvent.keyDown(editor, { key: "ArrowUp", altKey: true });
    expect(onPrev).not.toHaveBeenCalled();
  });

  it("Expand all on a huge value opens a few levels and says so", () => {
    const huge = JSON.stringify({ a: { b: { c: { d: { deep: 1 } } } }, rows: Array.from({ length: 21_000 }, (_, i) => i) });
    const v = render(<Inspector columns={columns} row={["1", huge, "x"]} onClose={() => {}} />);
    fireEvent.click(v.getByLabelText("Expand detail"));
    fireEvent.click(v.getByRole("button", { name: "Tree" }));
    fireEvent.click(v.getByLabelText("Expand all"));
    const dialog = v.getByRole("dialog", { name: "detail" });
    expect(v.getByText(/Large value: opened 3 levels/)).toBeTruthy();
    const texts = [...dialog.querySelectorAll(".jt-row")].map((r) => r.textContent);
    expect(texts.some((t) => t?.startsWith("d"))).toBe(true); // level 4 row is listed
    expect(texts).not.toContain("deep: 1"); // ...but not opened
  });

  it("text search draws at most 1,000 highlights and says there are more", async () => {
    const many = JSON.stringify({ s: "ab ".repeat(1500) });
    const v = render(<Inspector columns={columns} row={["1", many, "x"]} onClose={() => {}} />);
    fireEvent.click(v.getByLabelText("Expand detail"));
    fireEvent.click(v.getByRole("button", { name: "Text" }));
    fireEvent.change(v.getByLabelText("Search in value"), { target: { value: "ab" } });
    await waitFor(() => expect(v.getByText("1/1000+")).toBeTruthy());
    expect(v.getByRole("dialog").querySelectorAll("mark.jt-hit")).toHaveLength(1000);
  });

  it("keeps the sheet open when the caller rebuilds an identical columns array (query results)", () => {
    const fresh = () => columns.map((c) => ({ ...c }));
    const onNext = vi.fn();
    const v = render(<Inspector columns={fresh()} row={row} onClose={() => {}} onNext={onNext} />);
    fireEvent.click(v.getByLabelText("Expand detail"));
    expect(v.getByRole("dialog", { name: "detail" })).toBeTruthy();
    v.rerender(<Inspector columns={fresh()} row={["71", '{"v": 9}', "x"]} onClose={() => {}} onNext={onNext} />);
    expect(v.getByRole("dialog", { name: "detail" })).toBeTruthy();
    // Different columns (a new result) do close it.
    v.rerender(<Inspector columns={[{ name: "other", type: "text" }]} row={["a"]} onClose={() => {}} />);
    expect(v.queryByRole("dialog")).toBeNull();
  });
});
