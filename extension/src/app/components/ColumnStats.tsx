// Value counts for one column, opened from its header menu: each value with its count and share,
// most common first. A grid can count in the database (ColumnStatsSource); otherwise the loaded
// rows are counted. Clicking a value filters by it when the grid allows that. The grid keeps the
// counts per column until its data changes, so reopening shows them at once; Refresh counts again.

import { useEffect, useRef, useState } from "react";
import type { Cell } from "@core/types";
import { cellText } from "../lib/format";
import { Icon } from "./Icon";

/** "just now", "3 min ago", "2 h ago". */
function ago(at: number): string {
  const s = Math.round((Date.now() - at) / 1000);
  if (s < 45) return "just now";
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  return `${Math.round(s / 3600)} h ago`;
}

export interface ValueCount {
  value: Cell;
  count: number;
}

export interface ColumnCounts {
  values: ValueCount[];
  /** Rows counted. */
  total: number;
  /** Distinct values, when known (the list may show only the top ones). */
  distinct?: number;
  /** Where the numbers come from, e.g. "all 1,204 rows matching the filter" or "the 200 loaded rows". */
  scope: string;
  /** When they were counted (set by the panel). */
  at?: number;
}

/** Counts a column in the database; undefined means "count the loaded rows". */
export type ColumnStatsSource = (column: string, signal: AbortSignal) => Promise<ColumnCounts>;

/** Shown values; the rest are summed into "N other values". */
export const STATS_TOP = 100;

/** Counts a column over rows already in memory. */
export function countValues(rowCount: number, value: (row: number) => Cell, top = STATS_TOP): ColumnCounts {
  const counts = new Map<string, ValueCount>();
  for (let r = 0; r < rowCount; r++) {
    const v = value(r);
    const key = v === null ? "\u0000null" : cellText(v);
    const hit = counts.get(key);
    if (hit) hit.count++;
    else counts.set(key, { value: v, count: 1 });
  }
  const values = [...counts.values()].sort((a, b) => b.count - a.count || cellText(a.value).localeCompare(cellText(b.value)));
  return { values: values.slice(0, top), total: rowCount, distinct: values.length, scope: `the ${rowCount.toLocaleString("en-US")} loaded rows` };
}

export function ColumnStats(props: {
  column: string;
  x: number;
  y: number;
  load: (signal: AbortSignal) => Promise<ColumnCounts>;
  /** Counts from an earlier opening, shown instead of counting again; Refresh counts anew. */
  cached?: ColumnCounts;
  onCounted?: (counts: ColumnCounts) => void;
  onFilterValue?: (value: Cell) => void;
  onClose: () => void;
}) {
  const [data, setData] = useState<ColumnCounts | null>(props.cached ?? null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(!props.cached);
  /** Bumped by Refresh; 0 with cached counts means "show those". */
  const [run, setRun] = useState(props.cached ? 0 : 1);
  const ref = useRef<HTMLDivElement>(null);
  const { load, onClose } = props;
  const counted = useRef(props.onCounted);
  counted.current = props.onCounted;

  useEffect(() => {
    if (run === 0) return;
    const ac = new AbortController();
    setError(null);
    setBusy(true);
    load(ac.signal).then(
      (d) => {
        if (ac.signal.aborted) return;
        setBusy(false);
        const withAt = { ...d, at: Date.now() };
        setData(withAt);
        counted.current?.(withAt);
      },
      (e) => {
        if (ac.signal.aborted) return;
        setBusy(false);
        setError((e as Error).message);
      },
    );
    return () => ac.abort();
  }, [load, run]);


  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      if (!ref.current?.contains(e.target as Node)) onClose();
    };
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    const t = setTimeout(() => window.addEventListener("mousedown", onDown), 0);
    window.addEventListener("keydown", onKey);
    return () => {
      clearTimeout(t);
      window.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [onClose]);

  const left = Math.max(8, Math.min(props.x, window.innerWidth - 348));
  const top = Math.max(8, Math.min(props.y, window.innerHeight - 420));
  const max = data?.values[0]?.count ?? 1;
  const shown = data?.values.reduce((s, v) => s + v.count, 0) ?? 0;
  const others = data && data.distinct !== undefined ? data.distinct - data.values.length : 0;

  return (
    <div className="colstats" ref={ref} style={{ left, top }} role="dialog" aria-label={`Value counts for ${props.column}`}>
      <div className="colstats-head">
        <b>{props.column}</b>
        <span className="colstats-actions">
          {data?.at !== undefined && !busy && <small className="faint">{ago(data.at)}</small>}
          <button className="btn sm ghost" onClick={() => setRun((r) => r + 1)} disabled={busy} title="Count again" aria-label="Refresh counts">
            <Icon name="refresh" className={"ico sm" + (busy ? " spin" : "")} />
          </button>
          <button className="btn sm ghost" onClick={onClose} aria-label="Close">
            <Icon name="close" className="ico sm" />
          </button>
        </span>
      </div>
      {error ? (
        <p className="colstats-note err">{error}</p>
      ) : !data || (busy && !props.cached) ? (
        <p className="colstats-note muted">Counting…</p>
      ) : (
        <>
          <p className="colstats-note muted">
            {data.distinct !== undefined ? `${data.distinct.toLocaleString("en-US")} distinct in ` : "In "}
            {data.scope}
          </p>
          <div className="colstats-list" role="list">
            {data.values.map((v, i) => {
              const text = v.value === null ? "NULL" : cellText(v.value) === "" ? "(empty)" : cellText(v.value);
              const pct = data.total ? (v.count / data.total) * 100 : 0;
              const row = (
                <>
                  <span className="colstats-bar" style={{ width: `${(v.count / max) * 100}%` }} aria-hidden />
                  <span className={"colstats-val" + (v.value === null || text === "(empty)" ? " faint" : "")} title={text}>
                    {text}
                  </span>
                  <span className="colstats-n">{v.count.toLocaleString("en-US")}</span>
                  <span className="colstats-pct">{pct >= 10 ? pct.toFixed(0) : pct.toFixed(1)}%</span>
                </>
              );
              return props.onFilterValue ? (
                <button
                  key={i}
                  role="listitem"
                  className="colstats-row"
                  title={`Filter by ${text}`}
                  onClick={() => {
                    props.onFilterValue!(v.value);
                    onClose();
                  }}
                >
                  {row}
                </button>
              ) : (
                <div key={i} role="listitem" className="colstats-row">
                  {row}
                </div>
              );
            })}
          </div>
          {others > 0 && (
            <p className="colstats-note muted">
              and {others.toLocaleString("en-US")} other values ({(data.total - shown).toLocaleString("en-US")} rows)
            </p>
          )}
          {props.onFilterValue && <p className="colstats-note faint">Click a value to filter by it.</p>}
        </>
      )}
    </div>
  );
}
