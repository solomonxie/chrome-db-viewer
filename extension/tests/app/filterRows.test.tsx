// The filter bar edits the row you touch, even when saved rows share an id: tabs are saved with
// their filters, and ids from an older build restarted at 1 on every page load
// (tests/fixtures/app/filter-rows-shared-ids.json is such a saved set).
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, test } from "vitest";
import type { Column } from "@core/types";
import type { FilterRow, Joiner } from "../../src/app/lib/filters";
import { FilterRows, newFilter } from "../../src/app/conn/FilterRows";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const SAVED: { columns: Column[]; rows: FilterRow[] } = JSON.parse(readFileSync(resolve(__dirname, "../fixtures/app/filter-rows-shared-ids.json"), "utf8"));
let root: ReturnType<typeof createRoot> | null = null;
let host: HTMLDivElement | null = null;

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
});

/** Renders the bar over `rows`, feeding each change back in like TableView does. */
async function mount(rows: FilterRow[]) {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  const state = { rows, joiner: "AND" as Joiner };
  const draw = () =>
    root!.render(
      <FilterRows
        columns={SAVED.columns}
        rows={state.rows}
        joiner={state.joiner}
        onChange={(r, j) => {
          state.rows = r;
          state.joiner = j;
          draw();
        }}
        onApply={() => {}}
        onShowSql={() => {}}
      />,
    );
  await act(async () => draw());
  return state;
}
const checkboxes = () => [...host!.querySelectorAll<HTMLInputElement>("input[aria-label=Enabled]")];
const columnBoxes = () => [...host!.querySelectorAll<HTMLSelectElement>("select[aria-label=Column]")];

test("rows that share a saved id change one at a time", async () => {
  const state = await mount(structuredClone(SAVED.rows));
  // The first and third rows share id 1. Ticking the first leaves the third as it was.
  await act(async () => checkboxes()[0]!.click());
  expect(state.rows.map((r) => r.enabled)).toEqual([true, false, true]);
  await act(async () => {
    columnBoxes()[2]!.value = "export_type";
    columnBoxes()[2]!.dispatchEvent(new Event("change", { bubbles: true }));
  });
  expect(state.rows.map((r) => r.column)).toEqual(["export_type", "export_type", "export_type"]);
  expect(state.rows[0]!.op).toBe("is_not_null");

  // + adds a row right after the one clicked; − removes only that one.
  await act(async () => host!.querySelectorAll<HTMLButtonElement>("button[aria-label='Add condition']")[0]!.click());
  expect(state.rows).toHaveLength(4);
  expect(state.rows[1]!.value).toBe("");
  await act(async () => host!.querySelectorAll<HTMLButtonElement>("button[aria-label='Remove condition']")[0]!.click());
  expect(state.rows.map((r) => [r.column, r.op, r.value])).toEqual([
    ["export_type", "=", ""],
    ["export_type", "=", "SCHEDULED"],
    ["export_type", "is_not_null", ""],
  ]);
});

test("new rows get ids no saved row has", () => {
  const ids = new Set(SAVED.rows.map((r) => r.id));
  expect(ids.has(newFilter("x").id)).toBe(false);
});
