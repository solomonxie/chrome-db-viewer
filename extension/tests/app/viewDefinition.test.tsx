// A view's Definition tab: its SQL (TableSchema.ddl) with Copy and Open in a query tab.
// Schemas from tests/fixtures/app/view-schema.json.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, test } from "vitest";
import type { TableSchema } from "@core/types";
import { Definition } from "../../src/app/conn/TableView";

const FIX: { view: TableSchema; noDdl: TableSchema } = JSON.parse(readFileSync(resolve(__dirname, "../fixtures/app/view-schema.json"), "utf8"));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: ReturnType<typeof createRoot> | null = null;
let host: HTMLDivElement | null = null;
afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
});

function mount(schema: TableSchema | null, error: string | null = null) {
  const copied: string[] = [];
  const opened: string[] = [];
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => root!.render(<Definition schema={schema} error={error} onCopy={(s) => copied.push(s)} onOpen={(s) => opened.push(s)} />));
  const button = (label: string) => [...host!.querySelectorAll("button")].find((b) => b.textContent === label)!;
  return { copied, opened, button };
}

test("shows the view's SQL, which Copy and Open in query tab pass on", () => {
  const m = mount(FIX.view);
  expect(host!.querySelector("[aria-label='View definition']")!.textContent).toBe(FIX.view.ddl);
  act(() => m.button("Copy").click());
  act(() => m.button("Open in query tab").click());
  expect(m.copied).toEqual([FIX.view.ddl]);
  expect(m.opened).toEqual([FIX.view.ddl]);
});

test("says so when the database gives no definition, and shows errors and loading", () => {
  mount(FIX.noDdl);
  expect(host!.textContent).toContain("didn't return the view's definition");
  act(() => root!.unmount());
  host!.remove();
  mount(null, "Access Denied");
  expect(host!.textContent).toBe("Access Denied");
  act(() => root!.unmount());
  host!.remove();
  mount(null);
  expect(host!.textContent).toBe("Loading…");
});
