// @vitest-environment jsdom
import { cleanup, fireEvent, render } from "@testing-library/react";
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
});
