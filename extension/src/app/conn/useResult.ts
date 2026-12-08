// Runs a statement through driver.execute, collecting streamed pages, with AbortController.
// Stops at RESULT_ROW_LIMIT rows (closing the driver's stream stops the query), so a query
// without a LIMIT can't fill the tab's memory.

import { useCallback, useEffect, useRef, useState } from "react";
import { RESULT_ROW_LIMIT, rowLimitMessage, type Cell, type Column, type Driver, type ExecuteSummary } from "@core/types";

export interface ResultState {
  columns: Column[];
  rows: Cell[][];
  running: boolean;
  error: string | null;
  summary: ExecuteSummary | null;
  sql: string | null;
  /** Bumped on each new run, so grids reset scroll/selection. */
  runId: number;
}

const initial: ResultState = { columns: [], rows: [], running: false, error: null, summary: null, sql: null, runId: 0 };

export function useResult(driver: Driver, onDone?: (r: { sql: string; ms?: number; rows?: number; error?: string }) => void) {
  const [state, setState] = useState<ResultState>(initial);
  const ac = useRef<AbortController | null>(null);
  const doneRef = useRef(onDone);
  doneRef.current = onDone;

  const run = useCallback(
    async (sql: string, opts: { pageSize?: number; keepRows?: boolean; params?: Cell[]; maxRows?: number } = {}) => {
      const maxRows = opts.maxRows ?? RESULT_ROW_LIMIT;
      ac.current?.abort();
      const ctrl = new AbortController();
      ac.current = ctrl;
      const started = performance.now();
      setState((s) => ({
        ...s,
        running: true,
        error: null,
        summary: null,
        sql,
        runId: s.runId + 1,
        ...(opts.keepRows ? {} : { rows: [], columns: [] }),
      }));
      let columns: Column[] = [];
      const rows: Cell[][] = [];
      let lastFlush = 0;
      try {
        const gen = driver.execute({ sql, pageSize: opts.pageSize ?? 2000, ...(opts.params?.length ? { params: opts.params } : {}) }, ctrl.signal);
        for (;;) {
          const next = await gen.next();
          if (ctrl.signal.aborted) throw new Error("aborted");
          if (next.done) {
            setState((s) => ({ ...s, columns, rows, running: false, summary: next.value }));
            doneRef.current?.({ sql, ms: next.value.ms, rows: next.value.rowCount });
            return;
          }
          if (next.value.columns) columns = next.value.columns;
          // push, not concat: concat copied every row on each page.
          for (const r of next.value.rows) rows.push(r);
          if (rows.length >= maxRows) {
            rows.length = maxRows;
            await gen.return(undefined as never).catch(() => undefined);
            const summary: ExecuteSummary = { rowCount: maxRows, ms: performance.now() - started, message: rowLimitMessage(maxRows) };
            setState((s) => ({ ...s, columns, rows, running: false, summary }));
            doneRef.current?.({ sql, ms: summary.ms, rows: maxRows });
            return;
          }
          // Repaint at most every 100 ms while streaming.
          const now = performance.now();
          if (now - lastFlush > 100) {
            lastFlush = now;
            const snapshot = rows.slice();
            const cols = columns;
            setState((s) => ({ ...s, columns: cols, rows: snapshot }));
          }
        }
      } catch (e) {
        // Replaced by a newer run: that run owns the state now.
        if (ac.current !== ctrl) return;
        if (ctrl.signal.aborted) {
          setState((s) => ({ ...s, columns, rows, running: false, error: "Query cancelled" }));
          doneRef.current?.({ sql, ms: performance.now() - started, error: "cancelled" });
          return;
        }
        const msg = (e as Error).message || String(e);
        setState((s) => ({ ...s, columns, rows, running: false, error: msg }));
        doneRef.current?.({ sql, ms: performance.now() - started, error: msg });
      } finally {
        if (ac.current === ctrl) ac.current = null;
      }
    },
    [driver],
  );

  const abort = useCallback(() => {
    ac.current?.abort();
  }, []);

  useEffect(() => () => ac.current?.abort(), []);

  const patchRows = useCallback((fn: (rows: Cell[][]) => Cell[][]) => setState((s) => ({ ...s, rows: fn(s.rows) })), []);

  return { state, run, abort, patchRows };
}
