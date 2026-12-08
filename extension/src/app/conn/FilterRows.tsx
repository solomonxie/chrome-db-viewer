// Filter rows above the grid (DESIGN.md §4.2): ☑ [column ▾] [operator ▾] [value] [−][+].

import type { Column } from "@core/types";
import { FILTER_OPS, opNeedsValue, RAW_SQL, type FilterOp, type FilterRow, type Joiner } from "../lib/filters";
import { MOD } from "../lib/keys";
import { Icon } from "../components/Icon";

// Ids must not repeat across page loads: tabs are saved with their filters, and a counter that
// restarted at 1 handed a new row the id of a restored one, so editing one changed both.
let nextId = Date.now();
export const newFilter = (column = "", op: FilterOp = "=", value = ""): FilterRow => ({ id: nextId++, enabled: true, column, op, value });

export function FilterRows(props: {
  columns: Column[];
  rows: FilterRow[];
  joiner: Joiner;
  onChange: (rows: FilterRow[], joiner: Joiner) => void;
  onApply: (rows: FilterRow[], joiner: Joiner) => void;
  onShowSql: () => void;
  /** Hides the bar (✕, or Esc inside it); conditions already applied stay applied. */
  onClose?: () => void;
}) {
  const { rows, joiner } = props;
  // Rows are changed by position, not id: rows saved before ids were unique can share one.
  const update = (at: number, patch: Partial<FilterRow>) => props.onChange(rows.map((r, i) => (i === at ? { ...r, ...patch } : r)), joiner);
  const remove = (at: number) => {
    const left = rows.filter((_, i) => i !== at);
    props.onChange(left.length ? left : [newFilter(props.columns[0]?.name)], joiner);
  };
  const add = (i: number) => {
    const next = rows.slice();
    next.splice(i + 1, 0, newFilter(props.columns[0]?.name));
    props.onChange(next, joiner);
  };

  return (
    <div
      className="frows"
      onKeyDown={(e) => {
        if (e.key === "Escape" && props.onClose) {
          e.stopPropagation();
          props.onClose();
        }
      }}
    >
      {rows.map((r, i) => {
        const raw = r.column === RAW_SQL;
        return (
          <div className="frow-f" key={`${i}:${r.id}`}>
            <input type="checkbox" checked={r.enabled} onChange={(e) => update(i, { enabled: e.target.checked })} title="Turn this condition on or off" aria-label="Enabled" />
            {i > 0 ? <span className="faint" style={{ width: 34, fontSize: 13 }}>{joiner}</span> : <span style={{ width: 34 }} />}
            <select className="input" value={r.column} onChange={(e) => update(i, { column: e.target.value })} aria-label="Column">
              <option value={RAW_SQL}>Raw SQL</option>
              {props.columns.map((c) => (
                <option key={c.name} value={c.name}>
                  {c.name}
                </option>
              ))}
            </select>
            {!raw && (
              <select className="input" value={r.op} onChange={(e) => update(i, { op: e.target.value as FilterOp })} aria-label="Operator">
                {FILTER_OPS.map((o) => (
                  <option key={o.op} value={o.op}>
                    {o.label}
                  </option>
                ))}
              </select>
            )}
            {(raw || opNeedsValue(r.op)) && (
              <input
                className="input mono val"
                value={r.value}
                placeholder={raw ? "WHERE expression, e.g. total > 100 OR paid" : r.op === "in" ? "a, b, c" : r.op === "between" ? "from" : "value"}
                onChange={(e) => update(i, { value: e.target.value })}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !(e.metaKey || e.ctrlKey)) {
                    e.preventDefault();
                    props.onApply([{ ...r, enabled: true }], joiner);
                  }
                }}
                aria-label="Value"
              />
            )}
            {!raw && r.op === "between" && (
              <input className="input mono val" value={r.value2 ?? ""} placeholder="to" onChange={(e) => update(i, { value2: e.target.value })} aria-label="Upper bound" />
            )}
            {!raw && !opNeedsValue(r.op) && <span className="val" />}
            <button className="btn" onClick={() => props.onApply([{ ...r, enabled: true }], joiner)} title="Apply only this condition">
              Apply
            </button>
            <button className="btn icon" onClick={() => remove(i)} title="Remove condition" aria-label="Remove condition">
              <Icon name="minus" />
            </button>
            <button className="btn icon" onClick={() => add(i)} title="Add condition" aria-label="Add condition">
              <Icon name="plus" />
            </button>
          </div>
        );
      })}
      <div className="frow-f">
        <span className="hint">
          <span>
            Apply all: <kbd>{MOD}↵</kbd>
          </span>
          <span>
            Hide: <kbd>Esc</kbd> <kbd>{MOD}F</kbd>
          </span>
        </span>
        <span className="spacer" />
        <button className="btn" onClick={props.onShowSql} title="Open the generated query in a query tab">
          SQL
        </button>
        <button className="btn" onClick={() => props.onApply([], joiner)}>
          Clear
        </button>
        <span className="seg" role="group" aria-label="Join conditions with">
          {(["AND", "OR"] as const).map((j) => (
            <button key={j} aria-pressed={joiner === j} onClick={() => props.onChange(rows, j)}>
              {j}
            </button>
          ))}
        </span>
        <button className="btn primary" onClick={() => props.onApply(rows, joiner)}>
          Apply All
        </button>
        {props.onClose && (
          <button className="btn icon ghost" onClick={props.onClose} title={`Hide the filter bar (Esc or ${MOD}F); applied conditions stay`} aria-label="Hide filters">
            <Icon name="close" className="ico" />
          </button>
        )}
      </div>
    </div>
  );
}
