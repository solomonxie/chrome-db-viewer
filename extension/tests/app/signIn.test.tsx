// A BigQuery connect that fails on its sign-in gets the "Sign in again" screen with the fix for
// its auth method; other failures don't. Cases: tests/fixtures/app/signin-errors.json.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { expect, test } from "vitest";
import { isSignInError, signInFix } from "../../src/app/lib/signIn";
import type { ConnectionConfig } from "../../src/core/types";

interface Case {
  case: string;
  method: string;
  error: { name: string; code?: string; message: string };
  signIn: boolean;
  fix?: unknown;
}
const CASES: Case[] = JSON.parse(readFileSync(resolve(__dirname, "../fixtures/app/signin-errors.json"), "utf8"));

const cfgFor = (method: string): ConnectionConfig =>
  ({ id: "bq", name: "BigQuery", driver: "bigquery", env: "production", readOnly: true, options: { projectId: "acme-prod", auth: { method, options: {} } } }) as ConnectionConfig;

test.each(CASES)("$case", (c) => {
  const err = Object.assign(new Error(c.error.message), { name: c.error.name, code: c.error.code });
  expect(isSignInError(err)).toBe(c.signIn);
  if (c.fix) expect(signInFix(cfgFor(c.method), c.error.message)).toEqual(c.fix);
});
