// The search shapes people actually type, against names laid out like a real BigQuery account
// (one project with a dataset per client UUID). Each match comes back once, at the shallowest
// place that holds every word: a project, a dataset, or a table. tests/fixtures/app/search-scenarios.json.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { expect, test } from "vitest";
import type { ObjectNode } from "@core/types";
import { searchCatalog, termRanges } from "@core/search";
import { CatalogBuilder, packCatalog, searchPacked } from "@core/catalog";

const { catalog }: { catalog: ObjectNode[] } = JSON.parse(readFileSync(resolve(__dirname, "../fixtures/app/search-scenarios.json"), "utf8"));
const found = (q: string) => searchCatalog(catalog, q).map((n) => `${n.path.join(".")} (${n.type})`);
const U = "11111111_2222_4333_8444_555555555555";

test("a client UUID finds each dataset named with it once, and tables named with the hyphenated UUID", () => {
  expect(found(U)).toEqual([
    `events-prod.production__${U} (dataset)`,
    `events-prod.labels__${U} (dataset)`,
    "events-prod.client_wildcard_tables.snapshot__client_metrics__11111111-2222-4333-8444-555555555555 (table)",
  ]);
  expect(found("11111111-2222-4333-8444-555555555555")).toEqual(found(U));
  expect(found(`prod.${U}`)).toEqual(found(U));
});

test("dotted parts read left to right along the path: a part after the UUID never matches the project", () => {
  // ".pro" after the UUID: production__<uuid> (its own name holds "pro") and the labels table
  // named production__…; not labels__<uuid> itself, though its project "events-prod" holds "pro".
  expect(found(`events-prod.${U}.pro`)).toEqual([
    `events-prod.production__${U} (dataset)`,
    `events-prod.labels__${U}.production__labels_current (table)`,
  ]);
  expect(found(`production__${U}.agg_daily`)).toEqual([`events-prod.production__${U}.agg_daily__channel_metrics (table)`]);
});

test("a project's name finds the project once; a table name finds every copy across clients", () => {
  expect(found("events-prod")).toEqual(["events-prod (database)"]);
  expect(found("agg_daily__channel_metrics")).toEqual([
    `events-prod.production__${U}.agg_daily__channel_metrics (table)`,
    "events-prod.production__aaaaaaaa_bbbb_4ccc_8ddd_eeeeeeeeeeee.agg_daily__channel_metrics (table)",
  ]);
});

test("words in any order, any case, with spaces", () => {
  expect(found("ORDER_METRICS 11111111")).toEqual([`events-prod.production__${U}.agg__order_metrics (table)`]);
  expect(found("alex tmp")).toEqual(["acme-adhoc.alex_scratch.tmp_orders (table)"]);
  expect(found("alex")).toEqual(["acme-adhoc.alex_scratch (dataset)"]);
});

test("a shortened name with nothing exact falls back to its letters in order within one name", () => {
  // "acme-dhoc" isn't in any name as typed; its letters run through "acme-adhoc".
  expect(found("acme-dhoc")).toEqual(["acme-adhoc (database)"]);
  // Letters may not run across names: "hoc" (in acme-adhoc) + "scr" (in alex_scratch) don't count.
  expect(found("hocscr")).toEqual([]);
  expect(found("zzzzz")).toEqual([]);
});

test("highlight ranges: each word where it appears, hyphen or underscore, merged", () => {
  expect(termRanges(`production__${U}`, "11111111-2222-4333-8444-555555555555")).toEqual([[12, 48]]);
  expect(termRanges("agg__order_metrics", "order metrics")).toEqual([[5, 10], [11, 18]]);
  expect(termRanges("events-prod", "events_prod.x")).toEqual([[0, 11]]);
  expect(termRanges("tmp_orders", "zzz")).toEqual([]);
});

test("a listing in progress is searchable: a snapshot finds what the finished list finds so far", () => {
  const half = Math.floor(catalog.length / 2);
  const b = new CatalogBuilder();
  b.add(catalog.slice(0, half));
  const partial = b.snapshot();
  const sofar = packCatalog(catalog.slice(0, half));
  for (const q of [U, `production__${U}.agg_daily`, "alex tmp", "acme-dhoc"]) {
    expect(searchPacked(partial, q)).toEqual(searchPacked(sofar, q));
  }
  // Adding goes on after a snapshot, and the finished list matches one packed in one go.
  b.add(catalog.slice(half));
  const done = b.build();
  for (const q of [U, `production__${U}.agg_daily`, "alex tmp", "acme-dhoc"]) {
    expect(searchPacked(done, q)).toEqual(searchCatalog(catalog, q));
  }
  expect(partial.count).toBe(half);
});
