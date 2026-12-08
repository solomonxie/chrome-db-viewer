// collect() with a row cap: a query without a LIMIT stops at the cap, the driver's stream is
// closed (which stops the query), and the summary says why. Pages from tests/fixtures/app/result-pages.json.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { expect, test } from "vitest";
import { collect, rowLimitMessage, type Cell, type Column, type ExecuteSummary, type ResultPage } from "@core/types";

const FIX: { columns: Column[]; pages: Cell[][][] } = JSON.parse(readFileSync(resolve(__dirname, "../fixtures/app/result-pages.json"), "utf8"));

function stream() {
  const seen = { pages: 0, closed: false };
  async function* gen(): AsyncGenerator<ResultPage, ExecuteSummary, void> {
    try {
      for (const [seq, rows] of FIX.pages.entries()) {
        seen.pages++;
        yield seq === 0 ? { columns: FIX.columns, rows, seq } : { rows, seq };
      }
      return { rowCount: 12, ms: 1 };
    } finally {
      seen.closed = true;
    }
  }
  return { gen: gen(), seen };
}

test("without a cap every page is read", async () => {
  const { gen, seen } = stream();
  const r = await collect(gen);
  expect(r.rows).toHaveLength(12);
  expect(r.truncated).toBeUndefined();
  expect(seen.pages).toBe(4);
});

test("a cap stops reading, closes the stream and says so", async () => {
  const { gen, seen } = stream();
  const r = await collect(gen, 5);
  expect(r.rows.map((row) => row[0])).toEqual([1, 2, 3, 4, 5]);
  expect(r.columns.map((c) => c.name)).toEqual(["id", "name"]);
  expect(r.truncated).toBe(true);
  expect(r.summary.rowCount).toBe(5);
  expect(r.summary.message).toBe(rowLimitMessage(5));
  expect(seen.pages).toBe(2);
  expect(seen.closed).toBe(true);
});
