// @vitest-environment node
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { expect, test } from "vitest";
import { createTokenProvider, DEV_GCLOUD_TOKEN_URL } from "../../src/auth/google";
import { isLocalRequest } from "../../dev/devServer";

const answers = JSON.parse(readFileSync(resolve(__dirname, "fixtures", "dev-gcloud-token.json"), "utf8"));

function server(body: unknown, status = 200) {
  const urls: string[] = [];
  const fetch = (async (url: string) => {
    urls.push(url);
    return new Response(JSON.stringify(body), { status });
  }) as unknown as typeof globalThis.fetch;
  return { fetch, urls };
}

test("dev-gcloud gets the token from the dev server and caches it", async () => {
  const s = server(answers.ok);
  const p = createTokenProvider("dev-gcloud", {}, { fetch: s.fetch, now: () => 1_800_000_000_000 });
  expect(await p.getToken()).toEqual(answers.ok);
  await p.getToken();
  expect(s.urls).toEqual([DEV_GCLOUD_TOKEN_URL]);
});

test("dev-gcloud passes the dev server's gcloud error on", async () => {
  const s = server(answers.fail, 500);
  const p = createTokenProvider("dev-gcloud", {}, { fetch: s.fetch });
  await expect(p.getToken()).rejects.toThrow(/gcloud auth login/);
});

test("the dev endpoints answer only localhost, same-origin requests", () => {
  expect(isLocalRequest({ headers: { host: "localhost:5199", "sec-fetch-site": "same-origin" } })).toBe(true);
  expect(isLocalRequest({ headers: { host: "127.0.0.1:5173" } })).toBe(true);
  expect(isLocalRequest({ headers: { host: "localhost:5199", "sec-fetch-site": "cross-site" } })).toBe(false);
  expect(isLocalRequest({ headers: { host: "evil.example:5199", "sec-fetch-site": "same-origin" } })).toBe(false);
});
