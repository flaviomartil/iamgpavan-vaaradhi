import { createContext, useContext, useMemo, useState, type ReactNode } from "react";
import { ChevronRight, Code } from "lucide-react";
import type { PathStep } from "../grid/jsonPath";
import { CopyButton } from "../CopyButton";
import { cellText } from "./mongoFilter";
import { Visible } from "../Visible";

/** Text to copy for a value: strings as-is, everything else as JSON. */
const copyText = (v: unknown) => (typeof v === "string" ? v : JSON.stringify(v, null, 2));

/** A string that holds JSON (double-encoded payloads): its parsed object or array, else undefined. */
export function jsonText(v: unknown): Record<string, unknown> | unknown[] | undefined {
  if (typeof v !== "string" || v.length > 200_000) return undefined;
  const t = v.trimStart();
  if (t[0] !== "{" && t[0] !== "[") return undefined;
  try {
    const p: unknown = JSON.parse(v);
    return p !== null && typeof p === "object" ? (p as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

const isLeafObject = (v: Record<string, unknown>) => "$oid" in v || "$date" in v || "$numberDecimal" in v || "$numberLong" in v;

export function Value({ v }: { v: unknown }) {
  if (v === null) return <span className="jt-null">null</span>;
  if (typeof v === "string") return <span className="jt-str">"<Visible text={v} />"</span>;
  if (typeof v === "number") return <span className="jt-num">{v}</span>;
  if (typeof v === "boolean") return <span className="jt-bool">{String(v)}</span>;
  const o = v as Record<string, unknown>;
  if ("$oid" in o) return <span className="jt-oid">ObjectId("{cellText(o)}")</span>;
  if ("$date" in o) return <span className="jt-date">{cellText(o)}</span>;
  return <span>{cellText(o)}</span>;
}

/** Tree-wide options: search highlighting and a "copy path" action. */
interface TreeCtx {
  /** Lower-cased search text; empty for none. */
  q: string;
  /** Paths (as keys) of branches holding a match; they open on mount. */
  hits: Set<string>;
  /** Text for the "copy path" button of a node; none when unset. */
  copyPath?: (path: PathStep[], leaf: boolean) => string;
}
const Ctx = createContext<TreeCtx>({ q: "", hits: new Set() });
const pathKey = (path: PathStep[]) => JSON.stringify(path);

/** `text` with each case-insensitive occurrence of `q` (the first `limit`) wrapped in <mark class="jt-hit">. */
export function Hl({ text, q, limit = Infinity }: { text: string; q: string; limit?: number }): ReactNode {
  if (!q) return text;
  const low = text.toLowerCase();
  const out: ReactNode[] = [];
  let at = 0;
  let n = 0;
  for (let i = low.indexOf(q); i >= 0 && n < limit; i = low.indexOf(q, i + q.length), n++) {
    if (i > at) out.push(text.slice(at, i));
    out.push(
      <mark key={i} className="jt-hit">
        {text.slice(i, i + q.length)}
      </mark>,
    );
    at = i + q.length;
  }
  if (!out.length) return text;
  if (at < text.length) out.push(text.slice(at));
  return out;
}

/** Leaf text a search looks at (what the row shows). */
const leafText = (v: unknown): string => (typeof v === "string" ? v : v === null ? "null" : typeof v === "object" ? (cellText(v as Record<string, unknown>) ?? "") : String(v));

/** Keys of every branch whose subtree holds a key or value containing `q`. */
function findHits(doc: unknown, q: string): Set<string> {
  const hits = new Set<string>();
  if (!q) return hits;
  const walk = (v: unknown, path: PathStep[]): boolean => {
    const shown = jsonText(v) ?? v;
    const container = shown !== null && typeof shown === "object" && !isLeafObject(shown as Record<string, unknown>);
    if (!container) return leafText(v).toLowerCase().includes(q);
    let any = false;
    const entries: [PathStep, unknown][] = Array.isArray(shown) ? shown.map((x, i) => [i, x]) : Object.entries(shown as Record<string, unknown>);
    for (const [k, x] of entries) {
      const keyHit = String(k).toLowerCase().includes(q);
      if (walk(x, [...path, k]) || keyHit) any = true;
    }
    if (any) hits.add(pathKey(path));
    return any;
  };
  walk(doc, []);
  return hits;
}

/** Children rendered per branch before a "Show more" row. */
export const CHILD_LIMIT = 500;

/** Whether a child row itself shows a hit (its key, or its value when it is a leaf). */
function childMatches(k: PathStep, x: unknown, q: string): boolean {
  if (String(k).toLowerCase().includes(q)) return true;
  const shown = jsonText(x) ?? x;
  const container = shown !== null && typeof shown === "object" && !isLeafObject(shown as Record<string, unknown>);
  return !container && leafText(x).toLowerCase().includes(q);
}

function Node({ name, v, depth, openDepth = 1, path }: { name: string; v: unknown; depth: number; openDepth?: number; path: PathStep[] }) {
  const { q, hits, copyPath } = useContext(Ctx);
  const [limit, setLimit] = useState(CHILD_LIMIT);
  // JSON stored as text opens like an object; it stays text (copy gives the original string).
  const inner = jsonText(v);
  const shown = inner ?? v;
  const container = shown !== null && typeof shown === "object" && !isLeafObject(shown as Record<string, unknown>);
  const [open, setOpen] = useState(depth < openDepth || hits.has(pathKey(path)));
  const pathBtn = copyPath && (
    <CopyButton text={() => copyPath(path, !container)} title={`Copy path to ${name}`} className="jt-copy" size={11} icon={<Code size={11} />} />
  );
  if (!container)
    return (
      <div className="jt-row" style={{ paddingLeft: depth * 16 + 18 }} title={typeof v === "string" && v.length > 80 ? v.slice(0, 2000) : undefined}>
        <span className="jt-key">
          <Hl text={name} q={q} />
        </span>
        <span className="jt-colon">: </span>
        {q && leafText(v).toLowerCase().includes(q) ? (
          <span className={typeof v === "string" ? "jt-str" : "jt-num"}>
            {typeof v === "string" ? '"' : ""}
            <Hl text={leafText(v)} q={q} />
            {typeof v === "string" ? '"' : ""}
          </span>
        ) : (
          <Value v={v} />
        )}
        <CopyButton text={() => copyText(v)} title={`Copy ${name}`} className="jt-copy" size={11} />
        {pathBtn}
      </div>
    );
  const entries = Array.isArray(shown) ? shown.map((x, i) => [i, x] as const) : Object.entries(shown as Record<string, unknown>);
  return (
    <>
      <div className="jt-row jt-branch" style={{ paddingLeft: depth * 16 }} onClick={() => setOpen((o) => !o)}>
        <ChevronRight size={12} className={`chev ${open ? "open" : ""}`} />
        <span className="jt-key">
          <Hl text={name} q={q} />
        </span>
        <span className="jt-meta"> {Array.isArray(shown) ? `[${entries.length}]` : `{${entries.length}}`}</span>
        {inner && (
          <span className="jt-tag" title="Stored as a string that contains JSON">
            JSON text
          </span>
        )}
        <CopyButton text={() => copyText(v)} title={`Copy ${name}`} className="jt-copy" size={11} />
        {pathBtn}
      </div>
      {open && <Children entries={entries} limit={limit} onMore={() => setLimit((l) => l + CHILD_LIMIT)} depth={depth + 1} openDepth={openDepth} path={path} />}
    </>
  );
}

/**
 * The first `limit` children, then (while searching) later children that show or
 * hold a hit, so no match is hidden behind "Show more"; then a "Show more" row.
 */
function Children({
  entries,
  limit,
  onMore,
  depth,
  openDepth,
  path,
}: {
  entries: (readonly [PathStep, unknown])[];
  limit: number;
  onMore: () => void;
  depth: number;
  openDepth: number;
  path: PathStep[];
}) {
  const { q, hits } = useContext(Ctx);
  const head = entries.length > limit ? entries.slice(0, limit) : entries;
  const extra = q && entries.length > limit ? entries.slice(limit).filter(([k, x]) => hits.has(pathKey([...path, k])) || childMatches(k, x, q)).slice(0, CHILD_LIMIT) : [];
  const rest = entries.length - limit;
  return (
    <>
      {[...head, ...extra].map(([k, x]) => (
        <Node key={k} name={String(k)} v={x} depth={depth} openDepth={openDepth} path={[...path, k]} />
      ))}
      {rest > 0 && (
        <div className="jt-row jt-more" style={{ paddingLeft: depth * 16 + 18 }}>
          <button className="btn ghost sm" onClick={onMore}>
            Show {Math.min(CHILD_LIMIT, rest)} more ({rest} left)
          </button>
        </div>
      )}
    </>
  );
}

/** Nodes in a JSON value, counting no further than `cap`. */
export function countNodes(doc: unknown, cap: number): number {
  let n = 0;
  const stack: unknown[] = [doc];
  while (stack.length && n < cap) {
    const v = stack.pop();
    n++;
    if (v !== null && typeof v === "object") for (const x of Array.isArray(v) ? v : Object.values(v)) stack.push(x);
  }
  return n;
}

/** `openDepth`: levels open on mount (1 = top level only; Infinity = everything). */
/**
 * `search`: highlight keys and values containing it and open the branches that hold
 * a match (applied on mount: remount the tree when it changes).
 * `copyPath`: adds a "copy path" button to every node.
 */
export function JsonTree({
  doc,
  openDepth = 1,
  search = "",
  copyPath,
}: {
  doc: Record<string, unknown> | unknown[];
  openDepth?: number;
  search?: string;
  copyPath?: (path: PathStep[], leaf: boolean) => string;
}) {
  const q = search.trim().toLowerCase();
  const hits = useMemo(() => findHits(doc, q), [doc, q]);
  const ctx = useMemo(() => ({ q, hits, copyPath }), [q, hits, copyPath]);
  const entries = useMemo(() => (Array.isArray(doc) ? doc.map((x, i) => [i, x] as const) : Object.entries(doc)), [doc]);
  const [limit, setLimit] = useState(CHILD_LIMIT);
  return (
    <Ctx.Provider value={ctx}>
      <div className="jt">
        <Children entries={entries} limit={limit} onMore={() => setLimit((l) => l + CHILD_LIMIT)} depth={0} openDepth={openDepth} path={[]} />
      </div>
    </Ctx.Provider>
  );
}

/** One document as a card: a header with its _id, field count and a Copy button; collapsible. */
export interface CardAction {
  label: string;
  icon: React.ReactNode;
  onClick: () => void;
}

export function DocCard({
  doc,
  index,
  mode = "tree",
  state,
  label,
  actions,
  open: openProp,
  onToggle,
}: {
  doc: Record<string, unknown>;
  index: number;
  mode?: "tree" | "json";
  /** Staged change on this document. */
  state?: "edited" | "deleted" | "inserted";
  /** Header label instead of "#n". */
  label?: string;
  actions?: CardAction[];
  /** Controlled open state (a virtualised list keeps it while the card is off screen). */
  open?: boolean;
  onToggle?: () => void;
}) {
  const [ownOpen, setOwnOpen] = useState(true);
  const open = openProp ?? ownOpen;
  const setOpen = (f: (o: boolean) => boolean) => (onToggle ? onToggle() : setOwnOpen(f));
  const fields = Object.keys(doc).length;
  return (
    <div className={`doc-card tree-card${open ? "" : " closed"}${state ? ` ${state}` : ""}`}>
      <div className="tree-card-head">
        <button className="tree-card-toggle" onClick={() => setOpen((o) => !o)} aria-expanded={open} aria-label={`Document ${index + 1}`}>
          <ChevronRight size={12} className={`chev ${open ? "open" : ""}`} />
          <span className="tree-card-n">{label ?? `#${index + 1}`}</span>
          {"_id" in doc && <Value v={doc._id} />}
          <span className="spacer" />
          <span className="jt-meta">
            {fields} field{fields === 1 ? "" : "s"}
          </span>
        </button>
        {actions?.map((a) => (
          <button key={a.label} className="btn ghost sm card-copy" onClick={a.onClick} title={a.label} aria-label={a.label}>
            {a.icon}
            {a.label}
          </button>
        ))}
        <CopyButton text={() => JSON.stringify(doc, null, 2)} label="Copy" title="Copy document as JSON" className="btn ghost sm card-copy" />
      </div>
      {open && (mode === "json" ? <pre className="json-body">{JSON.stringify(doc, null, 2)}</pre> : <JsonTree doc={doc} />)}
    </div>
  );
}
