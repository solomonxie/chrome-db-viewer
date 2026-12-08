// Vite plugin for the local dev page (`npx vite`, then http://localhost:5173/app.html).
// It is not part of the extension build (apply: "serve").
//
//   GET /__dev/connections   the connections in extension/.dev/connections.json (untracked), [] if none
//   GET /__dev/gcloud-token  { token, expiresAt } from `gcloud auth print-access-token`
//
// Requests are answered only for a localhost Host from a same-origin page, so another site
// open in the browser can't fetch a token from it. Nothing is written to disk.

import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Plugin } from "vite";

const here = dirname(fileURLToPath(import.meta.url));
const CONNECTIONS_FILE = resolve(here, "../.dev/connections.json");
/** gcloud tokens last an hour; claim less so the page asks again in good time. */
const TOKEN_LIFETIME_MS = 50 * 60_000;

export function isLocalRequest(req: Pick<IncomingMessage, "headers">): boolean {
  const host = String(req.headers.host ?? "").replace(/:\d+$/, "");
  if (!["localhost", "127.0.0.1", "[::1]"].includes(host)) return false;
  const site = req.headers["sec-fetch-site"];
  return site === undefined || site === "same-origin" || site === "none";
}

function send(res: ServerResponse, status: number, body: unknown) {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json");
  res.setHeader("Cache-Control", "no-store");
  res.end(JSON.stringify(body));
}

function gcloudToken(): Promise<string> {
  return new Promise((ok, fail) => {
    execFile("gcloud", ["auth", "print-access-token"], { timeout: 30_000 }, (err, stdout, stderr) => {
      if (err) return fail(new Error(String(stderr || err.message).trim().split("\n").slice(-1)[0] || "gcloud failed"));
      ok(stdout.trim());
    });
  });
}

export function devGcloud(): Plugin {
  return {
    name: "dbui-dev-gcloud",
    apply: "serve",
    configureServer(server) {
      server.middlewares.use(async (req, res, next) => {
        const path = (req.url ?? "").split("?")[0];
        if (!path?.startsWith("/__dev/")) return next();
        if (!isLocalRequest(req)) return send(res, 403, { error: "Only from the local dev page" });
        if (path === "/__dev/connections") {
          try {
            send(res, 200, JSON.parse(await readFile(CONNECTIONS_FILE, "utf8")));
          } catch {
            send(res, 200, []);
          }
          return;
        }
        if (path === "/__dev/gcloud-token") {
          try {
            send(res, 200, { token: await gcloudToken(), expiresAt: Date.now() + TOKEN_LIFETIME_MS });
          } catch (e) {
            send(res, 500, { error: `gcloud: ${(e as Error).message}. Run \`gcloud auth login\` in a terminal.` });
          }
          return;
        }
        send(res, 404, { error: "Unknown dev endpoint" });
      });
    },
  };
}
