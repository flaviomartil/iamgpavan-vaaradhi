import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ChevronDown, ChevronsDownUp, ChevronsUpDown, ChevronUp, Loader2, Maximize2, Search, X } from "lucide-react";
import { CopyButton } from "../CopyButton";
import { countNodes, Hl, JsonTree } from "../mongo/JsonTree";
import { looksClipped } from "./edits";
import { jsonPathSql, type PathStep } from "./jsonPath";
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

/** What the panel shows for one field, from a single parse of its value. */
interface Described {
  /** Indented JSON, or the value as-is; null for NULL. */
  shown: string | null;
  big: boolean;
  /** "{12 keys}" / "[40]" for JSON objects and arrays. */
  size: string | null;
}
function describe(v: string | null, type?: string): Described {
  if (v == null) return { shown: null, big: false, size: null };
  const big = isBig(v, type);
  if (!isJson(type)) return { shown: v, big, size: null };
  try {
    const p: unknown = JSON.parse(v);
    let size: string | null = null;
    if (Array.isArray(p)) size = `[${p.length}]`;
    else if (p !== null && typeof p === "object") {
      const n = Object.keys(p).length;
      size = `{${n} key${n === 1 ? "" : "s"}}`;
    }
    return { shown: JSON.stringify(p, null, 2), big, size };
  } catch {
    return { shown: v, big, size: null };
  }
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
  const shown = useMemo(() => pretty(value, type) ?? "", [value, type]);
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

/** "Cut at 10 KB" notice, with a button to read the whole value when the caller can. */
function ClipNotice({ load }: { load?: { busy: boolean; error?: string; run: () => void } }) {
  return (
    <div className="clip-notice small">
      {load ? (
        <>
          <span>Shown up to 10 KB.</span>
          <button className="btn ghost sm" onClick={load.run} disabled={load.busy}>
            {load.busy && <Loader2 size={12} className="spin" />}
            Load full value
          </button>
          {load.error && <span className="clip-error">{load.error}</span>}
        </>
      ) : (
        <span>Shown up to 10 KB. Open the table to load the whole value.</span>
      )}
    </div>
  );
}

/** Row navigation for the panel and the sheet. */
interface Nav {
  onPrev?: () => void;
  onNext?: () => void;
  /** Why the buttons are off, if they are. */
  blocked?: string;
}

function NavButtons({ nav }: { nav: Nav }) {
  if (!nav.onPrev && !nav.onNext && !nav.blocked) return null;
  const tip = (dir: string, key: string) => nav.blocked ?? `${dir} row (⌥${key})`;
  return (
    <>
      <button className="icon-btn sm" onClick={nav.onPrev} disabled={!nav.onPrev || !!nav.blocked} aria-label="Previous row" title={tip("Previous", "↑")}>
        <ChevronUp size={13} />
      </button>
      <button className="icon-btn sm" onClick={nav.onNext} disabled={!nav.onNext || !!nav.blocked} aria-label="Next row" title={tip("Next", "↓")}>
        <ChevronDown size={13} />
      </button>
    </>
  );
}

/** Above this many nodes, "Expand all" opens `HUGE_DEPTH` levels instead of all. */
const HUGE_NODES = 20_000;
const HUGE_DEPTH = 3;
/** Search highlights drawn in the text view. */
const MAX_MARKS = 1000;
/** Case-insensitive occurrences of `q` (already lower case) in `text`, counting no further than one past MAX_MARKS. */
function countIn(text: string, q: string): number {
  const low = text.toLowerCase();
  let n = 0;
  for (let i = low.indexOf(q); i >= 0 && n <= MAX_MARKS; i = low.indexOf(q, i + q.length)) n++;
  return n;
}

/** One field in a large sheet, for JSON and long text the side panel is too narrow for. */
function FieldSheet({
  name,
  type,
  value,
  engine,
  load,
  nav,
  onDirty,
  onCommit,
  onClose,
}: {
  name: string;
  type?: string;
  value: string | null;
  engine?: string;
  /** Set when the value is clipped. */
  load?: { busy: boolean; error?: string; run: () => void } | null;
  nav: Nav;
  onDirty: (dirty: boolean) => void;
  onCommit?: (v: string | null) => void;
  onClose: () => void;
}) {
  const shown = useMemo(() => pretty(value, type) ?? "", [value, type]);
  const [text, setText] = useState(shown);
  const [error, setError] = useState<string | null>(null);
  // A new row (or a loaded full value) replaces the text.
  useEffect(() => {
    setText(shown);
    setError(null);
  }, [shown]);
  const dirty = text !== shown;
  useEffect(() => onDirty(dirty), [dirty, onDirty]);
  useEffect(() => () => onDirty(false), [onDirty]);
  const tree = useMemo(() => (isJson(type) ? parseTree(text) : undefined), [type, text]);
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
  // Remount the tree to apply expand/collapse all. A huge value opens a few levels only.
  const [depth, setDepth] = useState({ n: 1, gen: 0 });
  const huge = useMemo(() => tree !== undefined && countNodes(tree, HUGE_NODES + 1) > HUGE_NODES, [tree]);
  const expandAll = () => setDepth((d) => ({ n: huge ? HUGE_DEPTH : Infinity, gen: d.gen + 1 }));
  const showTree = view === "tree" && tree !== undefined;

  // Search: debounced, highlights in both views; Enter / Shift+Enter walk the hits.
  const [search, setSearch] = useState("");
  const [q, setQ] = useState("");
  useEffect(() => {
    const t = setTimeout(() => setQ(search.trim().toLowerCase()), 150);
    return () => clearTimeout(t);
  }, [search]);
  const bodyRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const [hits, setHits] = useState({ n: 0, at: -1 });
  const marks = () => [...(bodyRef.current?.querySelectorAll<HTMLElement>("mark.jt-hit") ?? [])];
  const goTo = (i: number) => {
    const all = marks();
    all.forEach((m) => m.classList.remove("current"));
    if (!all.length) return setHits({ n: 0, at: -1 });
    const at = ((i % all.length) + all.length) % all.length;
    all[at].classList.add("current");
    all[at].scrollIntoView?.({ block: "center" });
    setHits({ n: all.length, at });
  };
  // After each render that can change the marks, recount and show the first.
  useEffect(() => {
    if (!q) return setHits({ n: 0, at: -1 });
    goTo(0);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [q, showTree, text, depth.gen]);

  const textHits = useMemo(() => (q && !showTree ? countIn(text, q) : 0), [q, showTree, text]);
  const copyPath = useCallback((path: PathStep[], leaf: boolean) => jsonPathSql(engine ?? "", name, path, leaf), [engine, name]);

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
          else if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && onCommit) (e.preventDefault(), save());
          else if (e.key === "f" && (e.metaKey || e.ctrlKey)) (e.preventDefault(), e.stopPropagation(), searchRef.current?.focus(), searchRef.current?.select());
        }}
      >
        <div className="sheet-head">
          <div className="field-sheet-title">
            <h2>{name}</h2>
            {type && <p className="muted mono">{type}</p>}
          </div>
          <div className="field-sheet-search">
            <Search size={12} className="muted" />
            <input
              ref={searchRef}
              value={search}
              placeholder="Search keys and values"
              aria-label="Search in value"
              spellCheck={false}
              onChange={(e) => setSearch(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") (e.preventDefault(), goTo(hits.at + (e.shiftKey ? -1 : 1)));
                else if (e.key === "Escape" && search) (e.stopPropagation(), setSearch(""));
              }}
            />
            {q && (
              <span className="muted small" aria-live="polite">
                {hits.n ? `${hits.at + 1}/${hits.n}${textHits > hits.n ? "+" : ""}` : "0"}
              </span>
            )}
          </div>
          <span className="spacer" />
          <NavButtons nav={nav} />
          {showTree && (
            <>
              <button className="icon-btn sm" onClick={expandAll} aria-label="Expand all" title="Expand all">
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
        <div className="sheet-body" ref={bodyRef}>
          {load && <ClipNotice load={load} />}
          {showTree && huge && depth.n === HUGE_DEPTH && (
            <div className="muted small">Large value: opened {HUGE_DEPTH} levels. Open deeper branches one at a time.</div>
          )}
          {showTree ? (
            <div className="field-sheet-tree">
              <JsonTree key={`${depth.gen}|${q}`} doc={tree} openDepth={depth.n} search={q} copyPath={copyPath} />
            </div>
          ) : onCommit && !q ? (
            <textarea
              autoFocus
              aria-label={`Edit ${name}`}
              value={text}
              spellCheck={false}
              onChange={(e) => (setText(e.target.value), setError(null))}
            />
          ) : (
            <pre className="field-sheet-value">
              <Hl text={text} q={q} limit={MAX_MARKS} />
            </pre>
          )}
          {onCommit && q && !showTree && <div className="muted small">Clear the search to edit.</div>}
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
  /** SQL dialect for "copy path" ("postgres", "mysql", "sqlite"; "mongo" or none: a generic path). */
  engine?: string;
  /** Read the whole of a clipped value into the row (offered only when given). */
  onLoadFull?: (col: number) => Promise<void>;
  /** Move the selection; undefined at the ends. */
  onPrev?: () => void;
  onNext?: () => void;
}

/** Selected row as a vertical form. */
export function Inspector({ columns: columnsProp, row, onClose, canEdit, onEdit, engine, onLoadFull, onPrev, onNext }: Props) {
  // Callers may build `columns` afresh on every render (query results do): key on
  // the names and types, so a re-render neither closes the sheet nor re-parses fields.
  const colSig = columnsProp.map((c) => `${c.name}\u0000${c.type ?? ""}`).join("\u0001");
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const columns = useMemo(() => columnsProp, [colSig]);
  // The sheet stays open while moving between rows of the same result.
  const [expanded, setExpanded] = useState<number | null>(null);
  useEffect(() => setExpanded(null), [colSig]);
  const [sheetDirty, setSheetDirty] = useState(false);
  const nav: Nav = { onPrev, onNext, blocked: sheetDirty ? "Apply or cancel the change first" : undefined };
  // Per-field "load full value" state, for the current row.
  const [loads, setLoads] = useState<Record<number, { busy: boolean; error?: string }>>({});
  useEffect(() => setLoads({}), [row]);
  // Parse each field once per row, not on every render (the field filter re-renders per keystroke).
  const described = useMemo(() => (row ? columns.map((c, i) => describe(row[i], c.type)) : []), [columns, row]);
  const loadFor = (i: number) => {
    if (!row || !looksClipped(row[i])) return null;
    if (!onLoadFull) return undefined;
    const st = loads[i] ?? { busy: false };
    return {
      ...st,
      run: () => {
        setLoads((l) => ({ ...l, [i]: { busy: true } }));
        onLoadFull(i).then(
          () => setLoads((l) => ({ ...l, [i]: { busy: false } })),
          (e: unknown) => setLoads((l) => ({ ...l, [i]: { busy: false, error: (e as { message?: string })?.message ?? String(e) } })),
        );
      },
    };
  };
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
        else if (e.altKey && (e.key === "ArrowUp" || e.key === "ArrowDown") && !nav.blocked) {
          const go = e.key === "ArrowUp" ? onPrev : onNext;
          if (go) (e.preventDefault(), go());
        }
      }}
    >
      {splitter}
      <header className="inspector-head">
        <span className="result-title">Row</span>
        <span className="spacer" />
        <NavButtons nav={nav} />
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
          const { shown: v, big, size } = described[i];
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
              {looksClipped(row[i]) && <ClipNotice load={loadFor(i) ?? undefined} />}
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
          engine={engine}
          load={loadFor(expanded)}
          nav={nav}
          onDirty={setSheetDirty}
          onCommit={onEdit && canEdit?.(expanded) ? (nv) => onEdit(expanded, nv) : undefined}
          onClose={() => setExpanded(null)}
        />
      )}
    </aside>
  );
}
