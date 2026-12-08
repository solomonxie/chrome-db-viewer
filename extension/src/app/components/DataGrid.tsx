// Virtualised DOM grid: renders only the visible rows. Sticky header whose click opens a column
// menu (sort A→Z / Z→A, filter this column, value counts, copy name; ⇧-click adds a sort), resizable
// columns (double-click a header edge to fit), row numbers, row selection, cell cursor,
// in-place editing, FK arrows and an open-link button on http(s) URLs. Arrow keys, Home/End and
// PageUp/PageDown move the cell cursor. When the cursor's value doesn't fit its cell, a peek
// (CellPeek) shows the whole value over the cell when an arrow key lands on it (not on a click);
// it takes no focus or clicks, so the keys keep moving. Space, Enter or a double-click opens
// the cell box (CellBox): the value in a scrollable text box with a caret and partial selection,
// pretty-printed JSON and Copy. In an editable grid, long or multi-line values are edited in the
// same box.

import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEvent as RMouseEvent } from "react";
import type { Cell, Column } from "@core/types";
import { cellText, linkOf } from "../lib/format";
import { isJsonType, isNumericType } from "../lib/coltypes";
import type { SortSpec } from "../lib/filters";
import { Icon } from "./Icon";
import { ContextMenu, type MenuItem } from "./ui";
import { ColumnStats, countValues, type ColumnCounts, type ColumnStatsSource } from "./ColumnStats";

// Keep in sync with --row-h / --head-h, which are set on .vgrid from these.
const ROW_H = 32;
const HEAD_H = 34;
const OVERSCAN = 12;

export interface GridCursor {
  row: number;
  col: number;
}

export interface DataGridProps {
  columns: Column[];
  rowCount: number;
  /** Cell value to display (pending edits already applied). */
  value: (row: number, col: number) => Cell;
  rowStatus?: (row: number) => "add" | "del" | null;
  cellEdited?: (row: number, col: number) => boolean;
  sort?: SortSpec[];
  /** ⇧-click on a header: add this column to the sort, or flip it. */
  onSort?: (column: string, additive: boolean) => void;
  /** Header menu Sort A→Z / Z→A / Clear sort: sort by this column only (null: no sort on it). */
  onSetSort?: (column: string, dir: "asc" | "desc" | null) => void;
  /** Header menu "Filter this column…": open the filter for it. */
  onFilterColumn?: (column: string) => void;
  /** A click on a value in the value counts: filter by it. */
  onFilterValue?: (column: string, value: Cell) => void;
  /** Counts a column in the database; without it the value counts cover the loaded rows. */
  columnStats?: ColumnStatsSource;
  selection: Set<number>;
  onSelection: (sel: Set<number>, cursor: GridCursor) => void;
  cursor: GridCursor | null;
  editable?: boolean;
  onEdit?: (row: number, col: number, text: string) => void;
  onOpenFk?: (row: number, col: number, newTab: boolean) => void;
  onContextMenu?: (e: RMouseEvent, row: number, col: number) => void;
  /** Highlights the cursor column (file sheets). */
  highlightColumn?: boolean;
  /** Changes when the data set changes, to reset widths. */
  resetKey?: string;
  onCopy?: (rows: number[]) => void;
}

function defaultWidth(c: Column): number {
  const t = c.type.toLowerCase();
  if (isNumericType(t)) return 130;
  if (/bool/.test(t)) return 96;
  if (/time|date/.test(t)) return 230;
  if (isJsonType(t)) return 300;
  return Math.min(320, Math.max(140, c.name.length * 10 + 70));
}

export const DataGrid = memo(function DataGrid(p: DataGridProps) {
  const wrap = useRef<HTMLDivElement>(null);
  const [scroll, setScroll] = useState({ top: 0, height: 600 });
  const [widths, setWidths] = useState<number[]>(() => p.columns.map(defaultWidth));
  const [editing, setEditing] = useState<{ row: number; col: number; text: string } | null>(null);
  const [box, setBox] = useState<{ row: number; col: number; edit: boolean } | null>(null);
  const anchor = useRef<number | null>(null);
  const [focused, setFocused] = useState(false);
  // Esc, or a click on the cell, hides the peek until the cursor moves by key.
  const [peekOff, setPeekOff] = useState<string | null>(null);
  const [colMenu, setColMenu] = useState<{ x: number; y: number; items: MenuItem[] } | null>(null);
  const [stats, setStats] = useState<{ col: number; x: number; y: number } | null>(null);
  // Value counts by column, kept until the data set (resetKey), the counting source (a new
  // filter) or the table's reload changes.
  const countsCache = useRef(new Map<string, ColumnCounts>());
  useEffect(() => countsCache.current.clear(), [p.resetKey, p.columnStats]);

  const colKey = p.columns.map((c) => c.name).join("\u0000") + "|" + (p.resetKey ?? "");
  useEffect(() => {
    setWidths(p.columns.map(defaultWidth));
    setEditing(null);
    setBox(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [colKey]);

  useLayoutEffect(() => {
    const el = wrap.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setScroll((s) => ({ ...s, height: el.clientHeight })));
    ro.observe(el);
    setScroll({ top: el.scrollTop, height: el.clientHeight });
    return () => ro.disconnect();
  }, []);

  const rnWidth = Math.max(52, String(p.rowCount).length * 10 + 24);
  const lefts = useMemo(() => {
    const out: number[] = [];
    let x = rnWidth;
    for (const w of widths) {
      out.push(x);
      x += w;
    }
    out.push(x);
    return out;
  }, [widths, rnWidth]);
  const totalW = lefts[lefts.length - 1] ?? rnWidth;

  const first = Math.max(0, Math.floor(scroll.top / ROW_H) - OVERSCAN);
  const last = Math.min(p.rowCount, Math.ceil((scroll.top + scroll.height) / ROW_H) + OVERSCAN);

  const scrollIntoView = useCallback(
    (row: number, col: number) => {
      const el = wrap.current;
      if (!el) return;
      const top = HEAD_H + row * ROW_H;
      if (top < el.scrollTop + HEAD_H) el.scrollTop = top - HEAD_H;
      else if (top + ROW_H > el.scrollTop + el.clientHeight) el.scrollTop = top + ROW_H - el.clientHeight;
      const l = lefts[col] ?? 0;
      const r = lefts[col + 1] ?? l;
      if (l - rnWidth < el.scrollLeft) el.scrollLeft = l - rnWidth;
      else if (r > el.scrollLeft + el.clientWidth) el.scrollLeft = r - el.clientWidth;
    },
    [lefts, rnWidth],
  );

  const select = (row: number, col: number, e: { shiftKey: boolean; metaKey: boolean; ctrlKey: boolean }) => {
    let sel: Set<number>;
    if (e.shiftKey && anchor.current !== null) {
      sel = new Set();
      const [a, b] = [Math.min(anchor.current, row), Math.max(anchor.current, row)];
      for (let i = a; i <= b; i++) sel.add(i);
    } else if (e.metaKey || e.ctrlKey) {
      sel = new Set(p.selection);
      if (sel.has(row)) sel.delete(row);
      else sel.add(row);
      anchor.current = row;
    } else {
      sel = new Set([row]);
      anchor.current = row;
    }
    p.onSelection(sel, { row, col });
  };

  const canEdit = (row: number) => !!p.editable && !!p.onEdit && p.rowStatus?.(row) !== "del";
  const startEdit = (row: number, col: number) => {
    if (!canEdit(row)) return;
    const v = p.value(row, col);
    // Long, multi-line and JSON values are edited in the cell box, not the one-line input.
    if (isLong(v)) return setBox({ row, col, edit: true });
    setEditing({ row, col, text: v === null ? "" : typeof v === "object" ? JSON.stringify(v) : String(v) });
  };
  /** Enter / double-click: edit when the grid is editable, otherwise read the value in the box. */
  const activate = (row: number, col: number) => (canEdit(row) ? startEdit(row, col) : setBox({ row, col, edit: false }));
  const closeBox = () => {
    setBox(null);
    wrap.current?.focus();
  };

  const commitEdit = (move?: "down" | "right") => {
    if (!editing) return;
    const v = p.value(editing.row, editing.col);
    const before = v === null ? "" : typeof v === "object" ? JSON.stringify(v) : String(v);
    if (editing.text !== before) p.onEdit?.(editing.row, editing.col, editing.text === "" && v === null ? "NULL" : editing.text);
    const { row, col } = editing;
    setEditing(null);
    wrap.current?.focus();
    if (move === "down" && row + 1 < p.rowCount) select(row + 1, col, { shiftKey: false, metaKey: false, ctrlKey: false });
    if (move === "right" && col + 1 < p.columns.length) p.onSelection(p.selection, { row, col: col + 1 });
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (editing || box) return;
    const cur = p.cursor ?? { row: 0, col: 0 };
    if (e.key === "Escape" && p.cursor) {
      setPeekOff(`${cur.row}:${cur.col}`);
      return;
    }
    const mod = e.metaKey || e.ctrlKey;
    let next: GridCursor | null = null;
    const page = Math.max(1, Math.floor(scroll.height / ROW_H) - 1);
    switch (e.key) {
      case "ArrowDown":
        next = { row: Math.min(p.rowCount - 1, mod ? p.rowCount - 1 : cur.row + 1), col: cur.col };
        break;
      case "ArrowUp":
        next = { row: Math.max(0, mod ? 0 : cur.row - 1), col: cur.col };
        break;
      case "ArrowRight":
        if (mod) {
          const ref = p.columns[cur.col]?.references;
          if (ref && p.onOpenFk) {
            e.preventDefault();
            p.onOpenFk(cur.row, cur.col, e.altKey);
            return;
          }
        }
        next = { row: cur.row, col: Math.min(p.columns.length - 1, cur.col + 1) };
        break;
      case "ArrowLeft":
        next = { row: cur.row, col: Math.max(0, cur.col - 1) };
        break;
      case "PageDown":
        next = { row: Math.min(p.rowCount - 1, cur.row + page), col: cur.col };
        break;
      case "PageUp":
        next = { row: Math.max(0, cur.row - page), col: cur.col };
        break;
      case "Home":
        next = { row: mod ? 0 : cur.row, col: 0 };
        break;
      case "End":
        next = { row: mod ? p.rowCount - 1 : cur.row, col: p.columns.length - 1 };
        break;
      case "Enter":
        if (p.cursor) {
          e.preventDefault();
          activate(cur.row, cur.col);
        }
        return;
      case " ":
        if (p.cursor && !e.shiftKey) {
          e.preventDefault();
          scrollIntoView(cur.row, cur.col);
          setBox({ row: cur.row, col: cur.col, edit: false });
        }
        return;
      case "a":
        if (mod) {
          e.preventDefault();
          const all = new Set<number>();
          for (let i = 0; i < p.rowCount; i++) all.add(i);
          p.onSelection(all, cur);
        }
        return;
      case "c":
        if (mod && !e.shiftKey && p.onCopy) {
          e.preventDefault();
          p.onCopy([...p.selection].sort((a, b) => a - b));
        }
        return;
    }
    if (next && p.rowCount > 0) {
      e.preventDefault();
      setPeekOff(null);
      if (e.shiftKey && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
        select(next.row, next.col, { shiftKey: true, metaKey: false, ctrlKey: false });
      } else if (next.row !== cur.row || !p.cursor) {
        select(next.row, next.col, { shiftKey: false, metaKey: false, ctrlKey: false });
      } else {
        p.onSelection(p.selection, next);
      }
      scrollIntoView(next.row, next.col);
    }
  };

  const startResize = (e: RMouseEvent, col: number) => {
    e.preventDefault();
    e.stopPropagation();
    const startX = e.clientX;
    const startW = widths[col] ?? 100;
    const onMove = (ev: MouseEvent) => {
      const w = Math.max(48, startW + ev.clientX - startX);
      setWidths((ws) => ws.map((x, i) => (i === col ? w : x)));
    };
    const onUp = () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  };

  /** Widens (or narrows) a column to its longest value among the first rows, capped at 900px. */
  const fitColumn = (e: RMouseEvent | null, col: number) => {
    e?.stopPropagation();
    const c = p.columns[col]!;
    let longest = c.name.length + c.type.length + 2;
    for (let r = 0; r < Math.min(p.rowCount, 1000); r++) longest = Math.max(longest, Math.min(200, cellText(p.value(r, col)).length));
    const w = Math.min(900, Math.max(60, Math.round(longest * 7.6) + 34));
    setWidths((ws) => ws.map((x, i) => (i === col ? w : x)));
  };

  /** Sort labels that read naturally for the column's type. */
  const sortLabels = (type: string): [string, string] => {
    const t = type.toLowerCase();
    if (isNumericType(t)) return ["Sort 1 → 9", "Sort 9 → 1"];
    if (/time|date/.test(t)) return ["Sort oldest first", "Sort newest first"];
    if (/bool/.test(t)) return ["Sort false first", "Sort true first"];
    return ["Sort A → Z", "Sort Z → A"];
  };

  const headerItems = (i: number, r: DOMRect): MenuItem[] => {
    const c = p.columns[i]!;
    const cur = p.sort?.find((s) => s.column === c.name)?.dir;
    const [asc, desc] = sortLabels(c.type);
    const items: MenuItem[] = [];
    if (p.onSetSort) {
      items.push(
        { label: asc, hint: cur === "asc" ? "✓" : undefined, onClick: () => p.onSetSort!(c.name, "asc") },
        { label: desc, hint: cur === "desc" ? "✓" : undefined, onClick: () => p.onSetSort!(c.name, "desc") },
      );
      if (cur) items.push({ label: "Clear sort", onClick: () => p.onSetSort!(c.name, null) });
      items.push({ separator: true, label: "" });
    }
    if (p.onFilterColumn) items.push({ label: "Filter this column…", onClick: () => p.onFilterColumn!(c.name) });
    items.push(
      { label: "Value counts", hint: p.columnStats ? undefined : "loaded rows", onClick: () => setStats({ col: i, x: r.left, y: r.bottom + 2 }) },
      { separator: true, label: "" },
      { label: "Copy column name", onClick: () => void navigator.clipboard?.writeText(c.name) },
      { label: "Fit width", onClick: () => fitColumn(null, i) },
    );
    return items;
  };

  const closeStats = useCallback(() => setStats(null), []);
  const statsCol = stats ? p.columns[stats.col]?.name : undefined;
  const statsLoader = useCallback(
    (signal: AbortSignal) => {
      const col = p.columns.findIndex((c) => c.name === statsCol);
      if (p.columnStats && statsCol) return p.columnStats(statsCol, signal);
      return Promise.resolve(countValues(p.rowCount, (r) => p.value(r, col)));
    },
    // Counted once per opening; later row changes don't recount under the user's eyes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [statsCol],
  );

  const sortOf = (name: string) => {
    const i = p.sort?.findIndex((s) => s.column === name) ?? -1;
    if (i < 0) return null;
    const s = p.sort![i]!;
    return { dir: s.dir, n: p.sort!.length > 1 ? i + 1 : null };
  };

  const rows = [];
  for (let r = first; r < last; r++) {
    const status = p.rowStatus?.(r) ?? null;
    const selected = p.selection.has(r);
    const cells = [];
    for (let c = 0; c < p.columns.length; c++) {
      const col = p.columns[c]!;
      const v = p.value(r, c);
      const isCur = p.cursor?.row === r && p.cursor.col === c;
      const isEditing = editing?.row === r && editing.col === c;
      let cls = "c";
      if (v === null) cls += " null";
      else if (typeof v === "object") cls += " json";
      else if (typeof v === "number" || isNumericType(col.type)) cls += " num";
      if (p.cellEdited?.(r, c)) cls += " edit";
      if (isCur) cls += " cur";
      if (p.highlightColumn && p.cursor?.col === c) cls += " curcol";
      cells.push(
        <div
          key={c}
          className={cls}
          style={{ width: widths[c] }}
          onMouseDown={(e) => {
            if (e.button === 2 && selected) {
              p.onSelection(p.selection, { row: r, col: c });
              return;
            }
            if (isEditing) return;
            // A click only selects; the peek is for the keyboard, a double-click opens the box.
            setPeekOff(`${r}:${c}`);
            select(r, c, e);
          }}
          onDoubleClick={() => activate(r, c)}
          onContextMenu={(e) => {
            if (p.onContextMenu) {
              e.preventDefault();
              p.onContextMenu(e, r, c);
            }
          }}
          title={v !== null && typeof v === "object" ? JSON.stringify(v) : undefined}
        >
          {isEditing ? (
            <input
              autoFocus
              value={editing.text}
              onChange={(e) => setEditing({ ...editing, text: e.target.value })}
              onKeyDown={(e) => {
                e.stopPropagation();
                if (e.key === "Enter") commitEdit("down");
                else if (e.key === "Tab") {
                  e.preventDefault();
                  commitEdit("right");
                } else if (e.key === "Escape") {
                  setEditing(null);
                  wrap.current?.focus();
                }
              }}
              onBlur={() => commitEdit()}
            />
          ) : (
            <>
              <span>{cellText(v).slice(0, 500)}</span>
              {linkOf(v) && (
                <a
                  className="cell-link"
                  href={linkOf(v)!}
                  target="_blank"
                  rel="noopener noreferrer"
                  title={`Open ${linkOf(v)} in a new tab`}
                  onMouseDown={(e) => e.stopPropagation()}
                  onClick={(e) => e.stopPropagation()}
                >
                  <Icon name="external" className="ico sm" />
                </a>
              )}
              {col.references && v !== null && p.onOpenFk && (
                <button
                  className="fk"
                  title={`Open ${col.references} (⌥-click: new tab)`}
                  onMouseDown={(e) => e.stopPropagation()}
                  onClick={(e) => {
                    e.stopPropagation();
                    p.onOpenFk!(r, c, e.altKey);
                  }}
                >
                  <Icon name="arrow-right" className="ico sm" />
                </button>
              )}
            </>
          )}
        </div>,
      );
    }
    rows.push(
      <div
        key={r}
        className={"r" + (r % 2 ? " alt" : "") + (selected ? " sel" : "") + (status ? " " + status : "")}
        style={{ top: HEAD_H + r * ROW_H, width: totalW }}
        role="row"
        aria-rowindex={r + 1}
        aria-selected={selected}
      >
        <div className="c rn" style={{ width: rnWidth }} onMouseDown={(e) => select(r, p.cursor?.col ?? 0, e)}>
          {status === "add" ? "+" : r + 1}
        </div>
        {cells}
      </div>,
    );
  }

  return (
    <div
      className="gridwrap"
      ref={wrap}
      tabIndex={0}
      onScroll={(e) => setScroll({ top: e.currentTarget.scrollTop, height: e.currentTarget.clientHeight })}
      onKeyDown={onKeyDown}
      onFocus={() => setFocused(true)}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setFocused(false);
      }}
      role="grid"
      aria-rowcount={p.rowCount}
      aria-colcount={p.columns.length}
    >
      <div className="vgrid" style={{ width: totalW, height: HEAD_H + p.rowCount * ROW_H, ["--row-h" as string]: `${ROW_H}px`, ["--head-h" as string]: `${HEAD_H}px` }}>
        <div className="hdr" style={{ width: totalW }}>
          <div className="hc rn" style={{ width: rnWidth }} title="Reset column widths" onClick={() => setWidths(p.columns.map(defaultWidth))}>
            <Icon name="reset-width" className="ico sm" />
          </div>
          {p.columns.map((c, i) => {
            const s = sortOf(c.name);
            return (
              <div
                key={c.name + i}
                className={"hc" + (p.highlightColumn && p.cursor?.col === i ? " cur" : "")}
                style={{ width: widths[i] }}
                onClick={(e) => {
                  if (e.shiftKey && p.onSort) return p.onSort(c.name, true);
                  const r = e.currentTarget.getBoundingClientRect();
                  setColMenu({ x: r.left, y: r.bottom + 2, items: headerItems(i, r) });
                }}
                title={`${c.name} ${c.type}${c.primaryKey ? " · primary key" : ""}${c.references ? " → " + c.references : ""}\nClick for sort, filter and value counts${p.onSort ? "; ⇧-click to add a sort" : ""}`}
                aria-haspopup="menu"
                role="columnheader"
                aria-sort={s ? (s.dir === "asc" ? "ascending" : "descending") : undefined}
              >
                {c.primaryKey && <Icon name="key" className="ico sm pk" title="Primary key" />}
                <span>{c.name}</span>
                <small>{c.type}</small>
                {s && (
                  <span className="arrow">
                    {s.dir === "asc" ? "▲" : "▼"}
                    {s.n}
                  </span>
                )}
                <span className="rs" onMouseDown={(e) => startResize(e, i)} onClick={(e) => e.stopPropagation()} onDoubleClick={(e) => fitColumn(e, i)} title="Drag to resize, double-click to fit the content" />
              </div>
            );
          })}
        </div>
        {rows}
        {colMenu && <ContextMenu {...colMenu} onClose={() => setColMenu(null)} />}
        {stats && p.columns[stats.col] && (
          <ColumnStats
            key={stats.col}
            column={p.columns[stats.col]!.name}
            x={stats.x}
            y={stats.y}
            load={statsLoader}
            cached={countsCache.current.get(p.columns[stats.col]!.name)}
            onCounted={(c) => countsCache.current.set(p.columns[stats.col]!.name, c)}
            onFilterValue={p.onFilterValue ? (v) => p.onFilterValue!(p.columns[stats.col]!.name, v) : undefined}
            onClose={closeStats}
          />
        )}
        {focused && !box && !editing && p.cursor && p.cursor.row < p.rowCount && p.columns[p.cursor.col] && peekOff !== `${p.cursor.row}:${p.cursor.col}` && (() => {
          const { row, col } = p.cursor;
          const v = p.value(row, col);
          const w = widths[col] ?? 200;
          if (!overflows(v, w)) return null;
          return (
            <CellPeek
              key={`${row}:${col}`}
              value={v}
              left={lefts[col] ?? rnWidth}
              top={HEAD_H + row * ROW_H}
              cellWidth={w}
              view={wrap.current ? { left: wrap.current.scrollLeft + rnWidth, right: wrap.current.scrollLeft + wrap.current.clientWidth, top: wrap.current.scrollTop + HEAD_H, bottom: wrap.current.scrollTop + wrap.current.clientHeight } : null}
              hint={canEdit(row) ? "Space: select & copy · Enter: edit · Esc: hide" : "Space: select & copy · Esc: hide"}
            />
          );
        })()}
        {box && box.row < p.rowCount && p.columns[box.col] && (
          <CellBox
            key={`${box.row}:${box.col}:${box.edit}`}
            column={p.columns[box.col]!}
            value={p.value(box.row, box.col)}
            edit={box.edit}
            left={lefts[box.col] ?? rnWidth}
            top={HEAD_H + box.row * ROW_H}
            cellWidth={widths[box.col] ?? 200}
            view={wrap.current ? { left: wrap.current.scrollLeft + rnWidth, right: wrap.current.scrollLeft + wrap.current.clientWidth, top: wrap.current.scrollTop + HEAD_H, bottom: wrap.current.scrollTop + wrap.current.clientHeight } : null}
            onClose={closeBox}
            onSave={(text) => {
              const v = p.value(box.row, box.col);
              const before = v === null ? "" : typeof v === "object" ? JSON.stringify(v) : String(v);
              if (text !== before) p.onEdit?.(box.row, box.col, text);
              closeBox();
            }}
          />
        )}
      </div>
    </div>
  );
});

/** The value is cut off in a cell this wide (an estimate from its length; the font is ~7px a character). */
export function overflows(v: Cell, width: number): boolean {
  if (v === null) return false;
  if (typeof v === "object") return true;
  const s = cellText(v);
  return s.includes("\n") || s.length * 7.3 + 20 > width;
}

type View = { left: number; right: number; top: number; bottom: number } | null;

/** Where a box over a cell goes: at least BOX_W wide, kept inside the visible part of the grid. */
function placeBox(cellLeft: number, cellTop: number, cellWidth: number, estH: number, v: View) {
  const width = Math.max(cellWidth, BOX_W);
  let left = cellLeft;
  if (v) left = Math.max(v.left, Math.min(left, v.right - width - 8));
  let top = cellTop;
  if (v && top + estH > v.bottom) top = Math.max(v.top, cellTop + 32 - estH);
  return { left, top, width };
}

const PEEK_CHARS = 2000;

/** The whole value of the cursor's cell, over the cell. Clicks go through it to the cells under it. */
function CellPeek(props: { value: Cell; left: number; top: number; cellWidth: number; view: View; hint: string }) {
  const { text, json } = boxText(props.value);
  const shown = text.length > PEEK_CHARS ? text.slice(0, PEEK_CHARS) + "…" : text;
  const lines = Math.min(12, Math.max(1, shown.split("\n").length + Math.floor(shown.length / 60)));
  const pos = placeBox(props.left, props.top, props.cellWidth, Math.min(260, lines * 18 + 44), props.view);
  return (
    <div className="cellpeek" style={pos} role="tooltip" aria-label="Cell value">
      <div className="cellpeek-text mono">{shown}</div>
      <div className="cellpeek-foot faint">
        {text.length.toLocaleString()} chars{json ? " · JSON" : ""} · {props.hint}
      </div>
    </div>
  );
}

/** Worth the box when editing: long, multi-line or structured. */
function isLong(v: Cell): boolean {
  if (v === null) return false;
  if (typeof v === "object") return true;
  const s = String(v);
  return s.length > 60 || s.includes("\n");
}

/** The value as the box shows it: JSON (also JSON in a string) pretty-printed, everything else as is. */
export function boxText(v: Cell): { text: string; json: boolean } {
  if (v === null) return { text: "", json: false };
  if (typeof v === "object") return { text: JSON.stringify(v, null, 2), json: true };
  const s = String(v);
  const t = s.trim();
  if ((t.startsWith("{") && t.endsWith("}")) || (t.startsWith("[") && t.endsWith("]"))) {
    try {
      return { text: JSON.stringify(JSON.parse(t), null, 2), json: true };
    } catch {
      /* not JSON after all */
    }
  }
  return { text: s, json: false };
}

const BOX_W = 460;
const BOX_MAX_H = 320;

/**
 * The cell box: the value in a text box over its cell, wider than the column, scrolling when
 * long. Read-only boxes still have a caret, so arrows, ⇧-arrows and ⌘A work inside the value.
 * Esc closes (in an editor: cancels); ⌘↵ saves an edit; clicking elsewhere closes.
 */
function CellBox(props: {
  column: Column;
  value: Cell;
  edit: boolean;
  left: number;
  top: number;
  cellWidth: number;
  view: View;
  onClose: () => void;
  onSave: (text: string) => void;
}) {
  const { value, edit } = props;
  const shown = useMemo(() => (edit ? { text: value === null ? "" : typeof value === "object" ? JSON.stringify(value, null, 2) : String(value), json: typeof value === "object" && value !== null } : boxText(value)), [value, edit]);
  const [text, setText] = useState(shown.text);
  const [copied, setCopied] = useState(false);
  const ta = useRef<HTMLTextAreaElement>(null);
  const root = useRef<HTMLDivElement>(null);
  // Set once the box saves or closes, so the blur that follows doesn't save a second time.
  const done = useRef(false);

  useLayoutEffect(() => {
    const el = ta.current;
    if (!el) return;
    el.focus({ preventScroll: true });
    el.setSelectionRange(0, 0);
    el.scrollTop = 0;
  }, []);

  const lines = Math.min(16, Math.max(2, text.split("\n").length + Math.floor(text.length / 60)));
  const { left, top, width } = placeBox(props.left, props.top, props.cellWidth, Math.min(BOX_MAX_H, lines * 18 + 64), props.view);

  const finish = (saveIt: boolean) => {
    if (done.current) return;
    done.current = true;
    if (saveIt && edit) props.onSave(value === null && text === "" ? "NULL" : text);
    else props.onClose();
  };
  const save = () => finish(true);
  const raw = value === null ? "NULL" : typeof value === "object" ? JSON.stringify(value) : String(value);

  return (
    <div
      ref={root}
      className={"cellbox" + (edit ? " editing" : "")}
      style={{ left, top, width }}
      role="dialog"
      aria-label={`${props.column.name} value`}
      onMouseDown={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
      onBlur={(e) => {
        if (root.current?.contains(e.relatedTarget as Node | null)) return;
        finish(edit);
      }}
    >
      <div className="cellbox-head">
        <b>{props.column.name}</b>
        <small>{props.column.type}</small>
        <span className="spacer" />
        <small className="faint">{value === null ? "NULL" : `${raw.length.toLocaleString()} chars${shown.json ? " · JSON" : ""}`}</small>
      </div>
      <textarea
        ref={ta}
        className="cellbox-text mono"
        value={text}
        readOnly={!edit}
        spellCheck={false}
        rows={lines}
        placeholder={value === null ? "NULL" : undefined}
        aria-label={edit ? `Edit ${props.column.name}` : `${props.column.name} value`}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          e.stopPropagation();
          if (e.key === "Escape") {
            e.preventDefault();
            finish(false);
          } else if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
            e.preventDefault();
            save();
          } else if (!edit && e.key === " " && !e.shiftKey) {
            e.preventDefault();
            finish(false);
          }
        }}
      />
      <div className="cellbox-foot">
        <button
          className="btn sm"
          onClick={() =>
            void navigator.clipboard.writeText(edit ? text : raw).then(() => {
              setCopied(true);
              setTimeout(() => setCopied(false), 1200);
            })
          }
        >
          <Icon name="copy" className="ico sm" /> {copied ? "Copied" : "Copy"}
        </button>
        <span className="spacer" />
        <small className="faint">{edit ? "⌘↵ save · Esc cancel" : "Esc or Space to close"}</small>
        {edit && (
          <button className="btn sm primary" onClick={save}>
            Save
          </button>
        )}
      </div>
    </div>
  );
}
