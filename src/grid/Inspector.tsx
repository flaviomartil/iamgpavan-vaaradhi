import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { ChevronsDownUp, ChevronsUpDown, Maximize2, Search, X } from "lucide-react";
import { CopyButton } from "../CopyButton";
import { JsonTree } from "../mongo/JsonTree";
import { PANES, usePaneWidth } from "../pane";
import { Splitter } from "../Splitter";
import type { GridColumn } from "./DataGrid";

function pretty(v: string | null, type?: string) {
  if (v == null) return null;
  if (type && /json/i.test(type)) {
    try {
      return JSON.stringify(JSON.parse(v), null, 2);
    } catch {
      /* not valid JSON: show as-is */
    }
  }
  return v;
}

const isJson = (type?: string) => !!type && /json/i.test(type);

/** Values worth opening in the large view: JSON, or text too long for the panel. */
const isBig = (v: string | null, type?: string) => v != null && (isJson(type) || v.length > 200 || v.includes("\n"));

/** "{12 keys}" / "[40]" for a JSON object or array, so the panel says what is inside before expanding. */
function jsonSize(v: string | null, type?: string): string | null {
  if (v == null || !isJson(type)) return null;
  try {
    const p: unknown = JSON.parse(v);
    if (Array.isArray(p)) return `[${p.length}]`;
    if (p !== null && typeof p === "object") {
      const n = Object.keys(p).length;
      return `{${n} key${n === 1 ? "" : "s"}}`;
    }
  } catch {
    /* not valid JSON */
  }
  return null;
}

/** Parsed object or array for the tree view, else undefined. */
function parseTree(text: string): Record<string, unknown> | unknown[] | undefined {
  try {
    const p: unknown = JSON.parse(text);
    return p !== null && typeof p === "object" ? (p as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

const VIEW_KEY = "vaaradhi.inspector.jsonView";
type SheetView = "tree" | "text";
function loadView(): SheetView | null {
  try {
    const v = localStorage.getItem(VIEW_KEY);
    return v === "tree" || v === "text" ? v : null;
  } catch {
    return null;
  }
}

/** Text editor for one field; commits on blur when the text changed. JSON is shown indented. */
function FieldEditor({ value, type, onCommit, label }: { value: string | null; type?: string; onCommit: (v: string | null) => void; label: string }) {
  const shown = pretty(value, type) ?? "";
  const [text, setText] = useState(shown);
  const [dirty, setDirty] = useState(false);
  const ref = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    setText(shown);
    setDirty(false);
  }, [shown]);
  // Grow with the content (wrapped lines included) up to the CSS max-height, then scroll.
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${el.scrollHeight + 2}px`;
  }, [text]);
  return (
    <div className="field-edit">
      <textarea
        ref={ref}
        className={isJson(type) ? "json" : undefined}
        aria-label={`Edit ${label}`}
        value={text}
        placeholder={value == null ? "NULL" : undefined}
        rows={1}
        spellCheck={false}
        onChange={(e) => (setText(e.target.value), setDirty(true))}
        onBlur={() => dirty && onCommit(text)}
        onKeyDown={(e) => {
          if (e.key === "Escape") (e.stopPropagation(), setText(shown), setDirty(false));
        }}
      />
    </div>
  );
}

/** One field in a large sheet, for JSON and long text the side panel is too narrow for. */
function FieldSheet({
  name,
  type,
  value,
  onCommit,
  onClose,
}: {
  name: string;
  type?: string;
  value: string | null;
  onCommit?: (v: string | null) => void;
  onClose: () => void;
}) {
  const shown = pretty(value, type) ?? "";
  const [text, setText] = useState(shown);
  const [error, setError] = useState<string | null>(null);
  const dirty = text !== shown;
  const tree = isJson(type) ? parseTree(text) : undefined;
  // Read-only opens as a tree; editing opens as text. A remembered choice wins.
  const [view, setViewState] = useState<SheetView>(() => loadView() ?? (onCommit ? "text" : "tree"));
  const setView = (v: SheetView) => {
    setViewState(v);
    try {
      localStorage.setItem(VIEW_KEY, v);
    } catch {
      /* only a convenience */
    }
  };
  // Remount the tree to apply expand/collapse all.
  const [depth, setDepth] = useState({ n: 1, gen: 0 });
  const showTree = view === "tree" && tree !== undefined;
  const save = () => {
    if (isJson(type)) {
      try {
        JSON.parse(text);
      } catch (e) {
        setError(`Not valid JSON: ${(e as Error).message}`);
        return;
      }
    }
    if (dirty) onCommit?.(text);
    onClose();
  };
  const format = () => {
    try {
      setText(JSON.stringify(JSON.parse(text), null, 2));
      setError(null);
    } catch (e) {
      setError(`Not valid JSON: ${(e as Error).message}`);
    }
  };
  return (
    <div className="overlay" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div
        className="sheet field-sheet"
        role="dialog"
        aria-label={name}
        onKeyDown={(e) => {
          if (e.key === "Escape") (e.stopPropagation(), onClose());
          if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && onCommit) (e.preventDefault(), save());
        }}
      >
        <div className="sheet-head">
          <div>
            <h2>{name}</h2>
            {type && <p className="muted mono">{type}</p>}
          </div>
          <span className="spacer" />
          {showTree && (
            <>
              <button className="icon-btn sm" onClick={() => setDepth((d) => ({ n: Infinity, gen: d.gen + 1 }))} aria-label="Expand all" title="Expand all">
                <ChevronsUpDown size={13} />
              </button>
              <button className="icon-btn sm" onClick={() => setDepth((d) => ({ n: 1, gen: d.gen + 1 }))} aria-label="Collapse all" title="Collapse all">
                <ChevronsDownUp size={13} />
              </button>
            </>
          )}
          {tree !== undefined && (
            <div className="seg icon-seg" role="group" aria-label="View">
              <button className={view === "tree" ? "on" : ""} onClick={() => setView("tree")} aria-pressed={view === "tree"}>
                Tree
              </button>
              <button className={view === "text" ? "on" : ""} onClick={() => setView("text")} aria-pressed={view === "text"}>
                Text
              </button>
            </div>
          )}
          <CopyButton text={text} />
          <button className="icon-btn sm" onClick={onClose} aria-label="Close">
            <X size={13} />
          </button>
        </div>
        <div className="sheet-body">
          {showTree ? (
            <div className="field-sheet-tree">
              <JsonTree key={depth.gen} doc={tree} openDepth={depth.n} />
            </div>
          ) : onCommit ? (
            <textarea
              autoFocus
              aria-label={`Edit ${name}`}
              value={text}
              spellCheck={false}
              onChange={(e) => (setText(e.target.value), setError(null))}
            />
          ) : (
            <pre className="field-sheet-value">{text}</pre>
          )}
          {error && <div className="small" style={{ color: "var(--danger)" }}>{error}</div>}
        </div>
        {onCommit && (
          <div className="sheet-foot">
            {isJson(type) && (
              <button className="btn ghost sm" onClick={format}>
                Format
              </button>
            )}
            <span className="spacer" />
            <button className="btn ghost sm" onClick={onClose}>
              Cancel
            </button>
            <button className="btn primary sm" disabled={!dirty} onClick={save}>
              Apply
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

const PREF_KEY = "vaaradhi.inspector";

/**
 * Whether the row panel is shown. It is opened on purpose (button or ⌘I) and
 * then stays put, so selecting rows never resizes the grid under the pointer.
 */
export function useInspectorPref(): [boolean, (open: boolean) => void] {
  const [open, setOpen] = useState(() => {
    try {
      return localStorage.getItem(PREF_KEY) === "1";
    } catch {
      return false;
    }
  });
  const set = useCallback((v: boolean) => {
    setOpen(v);
    try {
      localStorage.setItem(PREF_KEY, v ? "1" : "0");
    } catch {
      /* only a convenience */
    }
  }, []);
  return [open, set];
}

interface Props {
  columns: GridColumn[];
  /** Selected row; the panel stays open with a hint when none is selected. */
  row?: (string | null)[];
  onClose: () => void;
  /** Editable fields; edits are staged by the caller. */
  canEdit?: (col: number) => boolean;
  onEdit?: (col: number, value: string | null) => void;
}

/** Selected row as a vertical form. */
export function Inspector({ columns, row, onClose, canEdit, onEdit }: Props) {
  const [expanded, setExpanded] = useState<number | null>(null);
  useEffect(() => setExpanded(null), [row]);
  const pane = usePaneWidth(PANES.inspector);
  const [filter, setFilter] = useState("");
  const filterRef = useRef<HTMLInputElement>(null);
  const splitter = <Splitter state={pane} label="Resize row panel" side="right" />;
  if (!row)
    return (
      <aside className="inspector" style={{ width: pane.width }}>
        {splitter}
        <header className="inspector-head">
          <span className="result-title">Row</span>
          <span className="spacer" />
          <button className="icon-btn sm" onClick={onClose} aria-label="Close inspector">
            <X size={13} />
          </button>
        </header>
        <div className="inspector-empty muted">Select a row to see its fields.</div>
      </aside>
    );
  const asJson = JSON.stringify(Object.fromEntries(columns.map((c, i) => [c.name, row[i]])), null, 2);
  const q = filter.trim().toLowerCase();
  const showFilter = columns.length > 8;
  const shownCols = columns.map((c, i) => [c, i] as const).filter(([c]) => !q || c.name.toLowerCase().includes(q));
  return (
    <aside
      className="inspector"
      style={{ width: pane.width }}
      onKeyDown={(e) => {
        if (showFilter && e.key === "f" && (e.metaKey || e.ctrlKey)) (e.preventDefault(), e.stopPropagation(), filterRef.current?.focus());
      }}
    >
      {splitter}
      <header className="inspector-head">
        <span className="result-title">Row</span>
        <span className="spacer" />
        <CopyButton text={asJson} label="JSON" />
        <button className="icon-btn sm" onClick={onClose} aria-label="Close inspector">
          <X size={13} />
        </button>
      </header>
      {showFilter && (
        <div className="inspector-filter">
          <Search size={12} className="muted" />
          <input
            ref={filterRef}
            value={filter}
            placeholder="Filter fields…"
            aria-label="Filter fields"
            spellCheck={false}
            onChange={(e) => setFilter(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape" && filter) (e.stopPropagation(), setFilter(""));
            }}
          />
          {q && (
            <span className="muted small">
              {shownCols.length}/{columns.length}
            </span>
          )}
        </div>
      )}
      <div className="inspector-body">
        {shownCols.length === 0 && <div className="inspector-empty muted">No field matches “{filter.trim()}”.</div>}
        {shownCols.map(([c, i]) => {
          const v = pretty(row[i], c.type);
          const big = isBig(row[i], c.type);
          const size = jsonSize(row[i], c.type);
          return (
            <div key={c.name + i} className="field-view">
              <div className="field-view-head" onDoubleClick={big ? () => setExpanded(i) : undefined}>
                <span className="field-view-name">{c.name}</span>
                {c.type && <span className="field-view-type">{c.type}</span>}
                {size && <span className="field-view-size">{size}</span>}
                <span className="spacer" />
                {big && (
                  <button className="icon-btn sm" onClick={() => setExpanded(i)} aria-label={`Expand ${c.name}`} title="Expand">
                    <Maximize2 size={12} />
                  </button>
                )}
                {v != null && <CopyButton text={row[i]!} />}
              </div>
              {onEdit && canEdit?.(i) ? (
                <FieldEditor value={row[i]} type={c.type} label={c.name} onCommit={(nv) => onEdit(i, nv)} />
              ) : v == null ? (
                <div className="field-view-null">NULL</div>
              ) : (
                <pre className="field-view-value" onDoubleClick={big ? () => setExpanded(i) : undefined}>
                  {v}
                </pre>
              )}
            </div>
          );
        })}
      </div>
      {expanded != null && expanded < columns.length && (
        <FieldSheet
          name={columns[expanded].name}
          type={columns[expanded].type}
          value={row[expanded]}
          onCommit={onEdit && canEdit?.(expanded) ? (nv) => onEdit(expanded, nv) : undefined}
          onClose={() => setExpanded(null)}
        />
      )}
    </aside>
  );
}
