// Schema search over every object name in the connection (Driver.listAllObjects), saved per
// connection: typing filters the saved list at once, with no database round trip; the list is
// refreshed in the background when old, and by the Refresh button. Hits not in the loaded tree
// show under "In the database" with where they live. tests/fixtures/app/schema-search.json has
// the loaded tree and the catalogs the driver answers.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, test } from "vitest";
import type { ObjectCatalog, ObjectNode, ObjectPath } from "@core/types";
import { CatalogBuilder, packCatalog, unpackCatalog, type PackedCatalog } from "@core/catalog";
import { LeftPane } from "../../src/app/conn/LeftPane";
import type { ConnCtx } from "../../src/app/conn/model";
import { CATALOG_MAX_AGE_MS, readSchemaCatalog, writeSchemaCatalog } from "../../src/app/store/schemaCatalog";

const FIX: { tree: Record<string, ObjectNode[]>; catalog: ObjectNode[]; catalogAfterRefresh: ObjectNode[] } = JSON.parse(
  readFileSync(resolve(__dirname, "../fixtures/app/schema-search.json"), "utf8"),
);

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: ReturnType<typeof createRoot> | null = null;
let host: HTMLDivElement | null = null;
afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
});

const wait = (ms: number) => act(() => new Promise((r) => setTimeout(r, ms)));
let seq = 0;

async function mount(listAll?: (signal?: AbortSignal, onProgress?: (p: PackedCatalog) => void) => Promise<ObjectCatalog>, id = `bq_search_${++seq}`) {
  const opened: ObjectPath[] = [];
  let listings = 0;
  const driver = {
    dialect: { name: "bigquery" },
    listObjects: async (parent: ObjectPath) => FIX.tree[JSON.stringify(parent)] ?? [],
    ...(listAll
      ? {
          listAllObjects: (signal?: AbortSignal, onProgress?: (p: PackedCatalog) => void) => {
            listings++;
            return listAll(signal, onProgress);
          },
        }
      : {}),
  };
  const ctx = { cfg: { id, driver: "bigquery", name: "BQ", options: {} }, driver, nodeTypes: new Map(), caps: {}, readOnly: true, toast: () => {} } as unknown as ConnCtx;
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => root!.render(<LeftPane ctx={ctx} activePath={null} onOpen={(p) => opened.push(p)} onOpenSql={() => {}} historyVersion={0} refreshKey={0} />));
  await wait(20);
  return { opened, ctx, listings: () => listings };
}

async function type(value: string) {
  const input = host!.querySelector<HTMLInputElement>("input[aria-label='Search schema']")!;
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  await act(async () => {
    setter.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

const found = () => host!.querySelector("[aria-label='In the database']");
const foot = () => found()!.querySelector(".catalog-foot")!.textContent;
/** [dataset heading, table name] for each table hit, in order. */
const hitRows = () =>
  [...found()!.querySelectorAll<HTMLButtonElement>(".found-group .node")].map((r) => [
    r.closest(".found-group")!.querySelector(".found-head")!.textContent,
    r.querySelector(".nm")!.textContent,
  ]);
const heads = () => [...found()!.querySelectorAll(".found-head")].map((h) => h.textContent);

test("typing filters the saved names at once, finding tables in unloaded datasets, which open", async () => {
  const { opened, ctx } = await mount(async () => ({ objects: FIX.catalog }));
  await type("annotated_visits");
  // No debounce, no round trip: the hits are there in the same render.
  // Both hits sit under one heading for their dataset.
  expect(heads()).toEqual(["acme-warehouse.web_v2__attribution"]);
  expect(hitRows()).toEqual([
    ["acme-warehouse.web_v2__attribution", "mart__fact__annotated_visits"],
    ["acme-warehouse.web_v2__attribution", "annotated_visits_v"],
  ]);
  await act(async () => found()!.querySelector<HTMLButtonElement>(".node")!.click());
  expect(opened).toEqual([["acme-warehouse", "web_v2__attribution", "mart__fact__annotated_visits"]]);
  expect(ctx.nodeTypes.get(JSON.stringify(opened[0]))).toBe("table");
});

test("a pasted dataset id with hyphens finds the dataset whose name has underscores", async () => {
  await mount(async () => ({ objects: FIX.catalog }));
  await type("3f2b8c1d-9e4a-4b7f-a1c2-d5e6f7a8b9c0.agg_daily__channel_metrics");
  expect(hitRows()).toEqual([["acme-warehouse.3f2b8c1d_9e4a_4b7f_a1c2_d5e6f7a8b9c0", "agg_daily__channel_metrics"]]);
});

test("a fresh saved list is used as is; an old one answers at once and is refreshed in the background", async () => {
  await writeSchemaCatalog({ id: "fresh", packed: packCatalog(FIX.catalog), notes: [], at: Date.now() });
  const fresh = await mount(async () => ({ objects: FIX.catalogAfterRefresh }), "fresh");
  expect(fresh.listings()).toBe(0);
  act(() => root?.unmount());
  host?.remove();

  await writeSchemaCatalog({ id: "stale", packed: packCatalog(FIX.catalog), notes: [], at: Date.now() - CATALOG_MAX_AGE_MS - 1 });
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const stale = await mount(async () => {
    await gate;
    return { objects: FIX.catalogAfterRefresh };
  }, "stale");
  expect(stale.listings()).toBe(1);
  await type("annotated_visits");
  // The old list answers while the new one loads.
  expect(hitRows().map((r) => r[1])).toEqual(["mart__fact__annotated_visits", "annotated_visits_v"]);
  expect(foot()).toContain("Refreshing names…");
  await type("zzz_nothing");
  expect(found()!.textContent).toContain("No match in the saved names. Still refreshing…");
  await type("annotated_visits");
  release();
  await wait(20);
  expect(hitRows().map((r) => r[1])).toEqual(["mart__fact__annotated_visits_new"]);
  // Saved packed; the same objects come back out.
  expect(unpackCatalog((await readSchemaCatalog("stale"))!.packed).map((n) => n.path)).toEqual(FIX.catalogAfterRefresh.map((n) => n.path));
});

test("Refresh lists the names again", async () => {
  let answer = FIX.catalog;
  const m = await mount(async () => ({ objects: answer }));
  await type("annotated_visits");
  expect(foot()).toMatch(/5 names · listed just now/);
  answer = FIX.catalogAfterRefresh;
  const refresh = [...found()!.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "Refresh")!;
  await act(async () => refresh.click());
  await wait(20);
  expect(m.listings()).toBe(2);
  expect(hitRows().map((r) => r[1])).toEqual(["mart__fact__annotated_visits_new"]);
});

test("no match says so, without listing places it couldn't read; a failed refresh shows its error", async () => {
  await mount(async () => ({ objects: FIX.catalog, notes: ["locked-proj: couldn't list datasets (Access Denied)"] }));
  await type("zzz_nothing");
  expect(found()!.textContent).toContain("No tables, views or datasets match.");
  expect(found()!.textContent).not.toContain("locked-proj");
  act(() => root?.unmount());
  host?.remove();

  await mount(async () => {
    throw new Error("Access Denied: projects.list");
  });
  await type("annotated");
  expect(found()!.textContent).toContain("Refresh failed: Access Denied");
});

test("results are grouped under their dataset, whose heading is a plain label, not a button", async () => {
  await mount(async () => ({ objects: FIX.catalog }));
  await type("3f2b8c1d");
  expect(heads()).toEqual(["acme-warehouse.3f2b8c1d_9e4a_4b7f_a1c2_d5e6f7a8b9c0"]);
  expect(found()!.querySelector(".found-head")!.tagName).toBe("DIV");
  // The dataset matches, so what's in it is listed under it.
  expect(hitRows().map((r) => r[1])).toEqual(["agg_daily__channel_metrics"]);
});

test("drivers without listAllObjects keep the loaded-tree filter only", async () => {
  await mount();
  await type("annotated");
  expect(found()).toBeNull();
});

test("a search shows the saved list's results alone: project + dataset terms find datasets the tree's filter would hide", async () => {
  await mount(async () => ({ objects: FIX.catalog }));
  const treeRows = () => [...host!.querySelectorAll(".tree > .node .nm")].map((n) => n.textContent);
  // "warehouse.3f2b" spans the project and the dataset: no single name holds both.
  await type("warehouse.3f2b");
  expect(treeRows()).toEqual([]);
  expect(heads()).toEqual(["acme-warehouse.3f2b8c1d_9e4a_4b7f_a1c2_d5e6f7a8b9c0"]);
  expect(hitRows().map((r) => r[1])).toEqual(["agg_daily__channel_metrics"]);
  // A project's name is one result: the project, listing its datasets, which expand in place.
  await type("acme-warehouse");
  expect(heads()).toEqual(["acme-warehouse"]);
  // Every dataset, including one known only from its tables.
  expect(hitRows().map((r) => r[1])).toEqual(["3f2b8c1d_9e4a_4b7f_a1c2_d5e6f7a8b9c0", "web_v2__attribution"]);
  const ds = found()!.querySelector<HTMLButtonElement>(".found-group .node")!;
  expect(ds.getAttribute("aria-expanded")).toBe("false");
  await act(async () => ds.click());
  expect(hitRows().map((r) => r[1])).toEqual(["3f2b8c1d_9e4a_4b7f_a1c2_d5e6f7a8b9c0", "agg_daily__channel_metrics", "web_v2__attribution"]);
  // Clearing the search brings the tree back.
  await type("");
  expect(treeRows()).toEqual(["acme-adhoc", "acme-warehouse"]);
});

test("projects, datasets and tables can be starred, in the tree and in search results", async () => {
  await mount(async () => ({ objects: FIX.catalog }));
  const starBtn = (name: string) => host!.querySelector<HTMLElement>(`[aria-label='Add ${name} to favorites']`);
  const favNames = () => [...host!.querySelectorAll("[aria-label='Favorites'] .nm")].map((n) => n.textContent);
  // A project in the tree.
  await act(async () => starBtn("acme-adhoc")!.click());
  // A dataset heading and a table in the search results.
  await type("annotated_visits");
  await type("3f2b8c1d");
  await act(async () => starBtn("3f2b8c1d_9e4a_4b7f_a1c2_d5e6f7a8b9c0")!.click());
  await act(async () => starBtn("agg_daily__channel_metrics")!.click());
  await type("");
  expect([...favNames()].sort()).toEqual(["3f2b8c1d_9e4a_4b7f_a1c2_d5e6f7a8b9c0", "acme-adhoc", "agg_daily__channel_metrics"]);
});

test("favorites leave the tree for the top and expand in place; any search hides them", async () => {
  const m = await mount(async () => ({ objects: FIX.catalog }));
  await type("3f2b8c1d");
  await act(async () => host!.querySelector<HTMLElement>("[aria-label='Add 3f2b8c1d_9e4a_4b7f_a1c2_d5e6f7a8b9c0 to favorites']")!.click());
  await act(async () => host!.querySelector<HTMLElement>("[aria-label='Add agg_daily__channel_metrics to favorites']")!.click());
  await type("");
  const favs = () => host!.querySelector("[aria-label='Favorites']");
  const favRow = (name: string) => [...favs()!.querySelectorAll<HTMLButtonElement>(".node")].find((b) => b.querySelector(".nm")!.textContent === name);
  const rest = () => [...host!.querySelectorAll(".tree > .node .nm")].map((n) => n.textContent);
  // The starred dataset is in Favorites, not under its project.
  await act(async () => [...host!.querySelectorAll<HTMLButtonElement>(".tree > .node")].find((b) => b.querySelector(".nm")?.textContent === "acme-warehouse")!.click());
  await wait(20);
  expect(rest()).not.toContain("3f2b8c1d_9e4a_4b7f_a1c2_d5e6f7a8b9c0");
  // Clicking it expands it right there, loading its tables.
  await act(async () => favRow("3f2b8c1d_9e4a_4b7f_a1c2_d5e6f7a8b9c0")!.click());
  await wait(20);
  expect(favRow("3f2b8c1d_9e4a_4b7f_a1c2_d5e6f7a8b9c0")!.getAttribute("aria-expanded")).toBe("true");
  expect(m.opened).toEqual([]);
  // A starred table opens.
  await act(async () => favRow("agg_daily__channel_metrics")!.click());
  expect(m.opened).toEqual([["acme-warehouse", "3f2b8c1d_9e4a_4b7f_a1c2_d5e6f7a8b9c0", "agg_daily__channel_metrics"]]);
  // Any search: no Favorites block; the starred dataset is among the results like anything else.
  await type("3f2b");
  expect(favs()).toBeNull();
  expect(heads()).toEqual(["acme-warehouse.3f2b8c1d_9e4a_4b7f_a1c2_d5e6f7a8b9c0"]);
});

test("while the first listing runs, a search looks in the names listed so far, then in the full list", async () => {
  let finish!: () => void;
  const half = FIX.catalog.filter((n) => !n.path.join(".").includes("3f2b8c1d"));
  await mount(async (_signal, onProgress) => {
    const b = new CatalogBuilder();
    b.add(half);
    onProgress?.(b.snapshot());
    await new Promise<void>((r) => (finish = r));
    b.add(FIX.catalog.filter((n) => !half.includes(n)));
    return { packed: b.build() };
  });
  await wait(20);
  await type("annotated_visits");
  await wait(20);
  expect(heads()).toEqual(["acme-warehouse.web_v2__attribution"]);
  expect(foot()).toContain(`Still listing · ${half.length} names so far`);
  // Not listed yet: says so, rather than "nothing matches".
  await type("3f2b8c1d.agg_daily__channel_metrics");
  await wait(20);
  expect(found()!.textContent).toContain(`No match in the ${half.length} names listed so far. Still listing…`);
  await act(async () => finish());
  await wait(30);
  expect(hitRows()).toEqual([["acme-warehouse.3f2b8c1d_9e4a_4b7f_a1c2_d5e6f7a8b9c0", "agg_daily__channel_metrics"]]);
  expect(foot()).toContain(`${FIX.catalog.length} names`);
});
