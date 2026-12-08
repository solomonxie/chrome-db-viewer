// Connections are listed in the order set in Settings › Connections, not by last use. Rows from
// tests/fixtures/app/connection-order.json, served by an in-memory stand-in for IndexedDB.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, test, vi } from "vitest";
import type { SavedConnection } from "../../src/app/store/db";

const FIXTURE: SavedConnection[] = JSON.parse(readFileSync(resolve(__dirname, "../fixtures/app/connection-order.json"), "utf8"));
const store = new Map<string, SavedConnection>();

vi.mock("../../src/app/store/db", async (importOriginal) => {
  const orig = await importOriginal<typeof import("../../src/app/store/db")>();
  return {
    ...orig,
    getAll: async (name: string) => (name === "connections" ? [...store.values()] : []),
    get: async (name: string, id: string) => (name === "connections" ? store.get(id) : undefined),
    put: async (name: string, row: SavedConnection) => {
      if (name === "connections") store.set(row.id, row);
    },
  };
});

const { groupConnections } = await import("../../src/app/components/ConnectionPicker");
const { moveConnection } = await import("../../src/app/lib/connections");
const { ConnectionsSection } = await import("../../src/app/settings/ConnectionsSection");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: ReturnType<typeof createRoot> | null = null;
let host: HTMLDivElement | null = null;
afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  store.clear();
});

const names = (cs: SavedConnection[]) => groupConnections(cs).map((g) => `${g.group || "-"}: ${g.conns.map((c) => c.name).join(", ")}`);

test("each group follows the set order; never-ordered ones come after, oldest first; last use doesn't matter", () => {
  expect(names(FIXTURE)).toEqual(["PostgreSQL: Local", "Shop: Orders, Events, Billing, Added later"]);
});

test("moving a connection saves a place for every connection in its group", async () => {
  for (const c of FIXTURE) store.set(c.id, structuredClone(c));
  const next = await moveConnection(FIXTURE, "pg_new", 0);
  expect(names(next!)).toEqual(["PostgreSQL: Local", "Shop: Added later, Orders, Events, Billing"]);
  expect(["pg_new", "pg_orders", "ch_events", "pg_billing"].map((id) => store.get(id)!.order)).toEqual([0, 1, 2, 3]);
  expect(store.get("pg_local")!.order).toBeUndefined();
  expect(await moveConnection(next!, "pg_new", 0)).toBeNull();
});

test("Settings › Connections lists them in order; the arrows move one and save it", async () => {
  for (const c of FIXTURE) store.set(c.id, structuredClone(c));
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => root!.render(<ConnectionsSection />));
  const shop = () => [...host!.querySelectorAll("[role=list][aria-label=Shop] .conn-order-name b")].map((b) => b.textContent);
  expect(shop()).toEqual(["Orders", "Events", "Billing", "Added later"]);
  expect(host.querySelector<HTMLButtonElement>("button[aria-label='Move Orders up']")!.disabled).toBe(true);

  await act(async () => host!.querySelector<HTMLButtonElement>("button[aria-label='Move Orders down']")!.click());
  expect(shop()).toEqual(["Events", "Orders", "Billing", "Added later"]);
  expect(store.get("pg_orders")!.order).toBe(1);
  expect(store.get("ch_events")!.order).toBe(0);
});

const MIXED: SavedConnection[] = JSON.parse(readFileSync(resolve(__dirname, "../fixtures/app/connections-mixed-engines.json"), "utf8"));

test("a connection with no group of its own is listed under its engine; its own group wins", () => {
  const groups = groupConnections(MIXED);
  expect(groups.map((g) => [g.group, g.driver, g.conns.map((c) => c.id)])).toEqual([
    ["BigQuery", "bigquery", ["bq_prod", "bq_adhoc"]],
    ["PostgreSQL", "postgres", ["pg_ops", "pg_auth"]],
    ["Shop", "postgres", ["pg_shop"]],
  ]);
});

test("a BigQuery connection's second line shows its project", async () => {
  const { subtitleOf } = await import("../../src/app/components/ConnectionPicker");
  expect(subtitleOf(MIXED[1]!)).toBe("acme-prod");
  expect(subtitleOf(MIXED[2]!)).toBe("No project set");
});
