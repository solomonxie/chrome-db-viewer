# dbui — a database client in Chrome

A database GUI in the spirit of TablePlus and DBeaver, shipped as a **Chrome extension**
(Manifest V3) plus a small optional native **runner** written in C++. It also opens local
CSV/JSONL/Parquet files in a fast, keyboard-driven sheet view in the spirit of VisiData.

**v1:** PostgreSQL, SQLite, Redis, BigQuery, ClickHouse, DuckDB, and local data files.
**Backlog:** MongoDB, Snowflake (see §8).

Clickable mockup of the full-page app: `design/mockup.html`.

---

## 1. The constraint that shapes everything

A Chrome extension **cannot open raw TCP sockets**, and WebAssembly doesn't change that:
code in a page, compiled or not, only gets the browser's network APIs (`fetch`,
`WebSocket`, `WebTransport`, `WebRTC`), and each of those starts with a handshake that
Postgres and Redis don't speak. `chrome.sockets` existed only for the retired Chrome Apps,
and the Direct Sockets API is limited to Isolated Web Apps.

What an extension *can* do: call HTTP APIs, run WebAssembly, read files the user picks,
and start a registered local program through **Native Messaging**. So each source reaches
the extension the cheapest way that works:

| Source | Default path | Runner needed? | Runner adds |
|---|---|---|---|
| **Local files** (CSV, TSV, JSONL, JSON, Parquet) | DuckDB-WASM in the page, files read through the File System Access API | No | Native DuckDB for very large files |
| **DuckDB** (`.duckdb` files) | DuckDB-WASM in the page | No | Read-write access, extensions (httpfs, postgres, excel), no 4 GB memory cap |
| **SQLite** | `sqlite3` WASM in the page | No | — |
| **BigQuery** | REST v2 straight from the extension | No | gcloud ADC pick-up, workload identity federation, Keychain storage for keys |
| **ClickHouse** | **HTTP interface** (port 8123/8443) straight from the extension | No | Native protocol (port 9000/9440) via `clickhouse-cpp` |
| **PostgreSQL** | Native messaging → `dbui-runner` → `libpq` | **Yes** | — |
| **Redis** | Native messaging → `dbui-runner` → `hiredis` | **Yes** | — |

Everything except Postgres and Redis works with no install at all. No database driver
code for Postgres or Redis ships in the extension; the runner owns those connections.
Without the runner, those two connection types show an "Install dbui runner" card (§5).

### Alternatives considered for Postgres / Redis
| Option | Why not (for v1) |
|---|---|
| Runner in Rust or Go | Easier cross-compiling, but we chose **C++** to use the official C/C++ client libraries directly. Revisit if Windows/Linux builds get painful. |
| Thin WebSocket↔TCP relay + drivers compiled to WASM inside the extension | Moves libpq & co. into the extension. We want the extension free of driver code. |
| Cloud proxy we host | Credentials and query results pass through our servers, and it can't reach databases on private networks or `localhost`. |
| Local HTTP/WebSocket server the user runs | It's a server on a port: needs auth tokens, CORS, and the user has to start it. Native messaging gives a private pipe that Chrome starts and stops for us. |
| Team-hosted gateway (CloudBeaver model) | Good **later** as a paid team product. It can speak the same JSON protocol over a WebSocket, so the extension UI doesn't change. |

---

## 2. Stack

| Part | Choice | Why |
|---|---|---|
| Extension UI | **TypeScript + React 18 + Vite** (`@crxjs/vite-plugin`), a **full-page tab only** (`app.html`). No toolbar popup, no Chrome side panel | A full tab gives the room of a desktop app; MV3 allows it |
| Data grid | **Glide Data Grid** (canvas based) | Scrolls 1M rows smoothly and supports in-place editing; DOM grids stall past ~50k cells |
| SQL editor | **CodeMirror 6** with `@codemirror/lang-sql` (PostgreSQL, SQLite, DuckDB, ClickHouse, BigQuery dialects) | Light, extensible, schema-aware autocomplete hooks |
| DuckDB + file engine | `@duckdb/duckdb-wasm` in a Web Worker, loaded only when first used | One engine for `.duckdb` files and CSV/JSONL/Parquet sheets |
| SQLite | `@sqlite.org/sqlite-wasm` in a Web Worker, OPFS for scratch DBs | Official build |
| BigQuery | `fetch` + a `TokenProvider` per auth method (§3.8) | No runner, no backend |
| ClickHouse | `fetch` against the HTTP interface, streamed with `ReadableStream` (§3.9) | No dependency, no runner |
| Local state | IndexedDB (connections minus secrets, history, snippets, recent file handles, UI state), copied to the runner's `backup.json` (§3.16) | Survives restarts; stays on this machine; survives uninstall through the backup |
| Secrets | macOS Keychain through the runner when installed, otherwise the browser profile (§3.7) | Never synced, never in exported settings |
| Runner | **C++20**, CMake + vcpkg, one binary `dbui-runner` (static deps, universal arm64 + x86_64) | Official native client libraries; no runtime to install |
| Runner libs | `libpq`, `hiredis`, `libduckdb`, `clickhouse-cpp`, `libssh2`, OpenSSL 3, `libcurl` (Google token exchange), `nlohmann/json`, `Security.framework` | Mature C/C++ clients |

### Manifest essentials
```jsonc
{
  "manifest_version": 3,
  // Public key that pins the extension ID (dalbkdjjdgbjhoalobeikhpchkoddnpb) for unpacked
  // installs, whatever folder dist/ is loaded from (§5.1).
  "key": "MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAr5oL…",
  // Clicking the icon opens popup.html: a searchable list of connections (§4.1). No "side_panel".
  "name": "Chrome DB Viewer",
  "action": { "default_title": "Chrome DB Viewer", "default_popup": "popup.html" },
  "permissions": ["nativeMessaging", "downloads", "downloads.open", "identity", "storage", "unlimitedStorage",
                  "declarativeNetRequestWithHostAccess"],  // data-file links (§3.12); rules only act on hosts granted below
  "host_permissions": [
    "https://bigquery.googleapis.com/*",
    "https://oauth2.googleapis.com/*",
    "https://iamcredentials.googleapis.com/*",
    // All sites, granted at install, so Browser preview (§3.12) works with no extra prompt.
    // This also satisfies the per-origin request made when saving a ClickHouse HTTP connection.
    "https://*/*", "http://*/*"
  ],
  // The preview redirect can only land on a web-accessible page (§3.12). Only app.html.
  "web_accessible_resources": [{ "resources": ["app.html"], "matches": ["<all_urls>"] }],
  "oauth2": { "client_id": "<id>.apps.googleusercontent.com", "scopes": ["https://www.googleapis.com/auth/bigquery"] },
  // WASM needs 'wasm-unsafe-eval'. Cross-origin isolation gives SQLite-WASM SharedArrayBuffer.
  "content_security_policy": { "extension_pages": "script-src 'self' 'wasm-unsafe-eval'; object-src 'self'" },
  "cross_origin_embedder_policy": { "value": "require-corp" },
  "cross_origin_opener_policy": { "value": "same-origin" }
}
```
**All-sites host access is granted at install.** Browser preview is on by default (§3.12),
and its redirect rule only acts on hosts the extension has access to, so asking later meant the
feature silently did nothing for anyone who never opened Settings. The cost is Chrome's
install-time warning, **"Read and change all your data on all websites"**. What dbui actually
does with that access is narrow: there are no content scripts, so it never reads the pages you
browse; the only thing that uses it is one `declarativeNetRequest` redirect for `main_frame`
navigations to data-file URLs, which Chrome evaluates itself, plus the viewer's `fetch` of a file
you opened. Turning Browser preview off removes the rule. A user can still restrict dbui's site
access on `chrome://extensions`; Settings then shows **Site access is off for dbui in Chrome.
[Fix]**, which calls `chrome.permissions.request`.
MV3 forbids remotely loaded code, so every WASM module and DuckDB extension the
browser build uses is bundled in the package.

---

## 3. Architecture

```
┌──────────────────────────────── Chrome ──────────────────────────────────────┐
│  app.html tab (React) — one tab per open connection or file                   │
│   Sidebar · Tabs · Grid (Glide) · Editor (CodeMirror) · Sheet stack · Drawer  │
│        │                                                                      │
│  ┌─────▼────────────────── Client core (TypeScript) ──────────────────────┐   │
│  │ Driver interface                                                        │   │
│  │  In the browser:  DuckDbWasmDriver ─ FileSheetDriver (CSV/JSONL/Parquet)│   │
│  │                   SqliteDriver (WASM) · BigQueryDriver · ClickHouseHttp │   │
│  │  Via the runner:  RunnerDriver (postgres, redis, duckdb-native,         │   │
│  │                   clickhouse-native)                                    │   │
│  │ TokenProviders (Google auth) · SecretStore · ResultCache · ChangeSet    │   │
│  └─────┬──────────────────────────────────────┬────────────────────────────┘  │
│        │ connectNative("com.dbui.runner")      │ fetch (HTTPS)                 │
└────────┼───────────────────────────────────────┼──────────────────────────────┘
         │ stdin/stdout: 4-byte length + JSON     ├──► bigquery.googleapis.com
┌────────▼──────── dbui-runner (C++20) ───────┐   └──► your ClickHouse :8443
│ Framing · Router · Session (worker + cancel)│
│ PgDriver (libpq) · RedisDriver (hiredis)    │
│ DuckDbDriver (libduckdb) · ClickHouseNative │
│ GoogleAuth (ADC, WIF, SA keys → tokens)     │
│ SshTunnel · SecretStore (Keychain) · Pager  │
└───────┬───────────────┬─────────────────────┘
     Postgres         Redis       (plus local .duckdb files, ClickHouse :9440)
```

### 3.1 Who does what

| Extension (browser) | Runner (native process, optional) |
|---|---|
| Draws everything | Opens and owns Postgres/Redis connections |
| Runs DuckDB, SQLite, file sheets, BigQuery and ClickHouse HTTP itself | Offers native DuckDB and ClickHouse for heavier work |
| Holds pending edits until `⌘S` | Turns a ChangeSet into statements and runs them in one transaction |
| Stores connection settings in IndexedDB | Stores passwords, SSH keys and service-account keys in Keychain |
| Shows safety warnings | **Enforces** read-only mode for the drivers it runs |

### 3.2 Runner lifecycle

You never start or stop the runner yourself.

1. A connection tab calls `chrome.runtime.connectNative("com.dbui.runner")`.
2. Chrome finds `com.dbui.runner.json` in its `NativeMessagingHosts` folder, checks that
   the dbui extension ID is in `allowed_origins`, and starts the binary at `path`.
3. The tab sends `{"op":"hello"}`. The runner answers with its version and supported drivers.
4. When the tab closes or calls `port.disconnect()`, Chrome closes the pipe. The runner
   sees EOF on stdin, closes its connections and SSH tunnels, and exits.

**One runner process per connection tab.** Closing a tab disconnects that database,
a crash in one driver affects only one tab, and the runner never routes messages between tabs.
Tabs that only need a quick runner service (a Keychain read, a Google token) open a
short-lived port and close it right after.

```ts
const port = chrome.runtime.connectNative("com.dbui.runner"); // Chrome starts the runner
port.onMessage.addListener(onRunnerMessage);
port.onDisconnect.addListener(() => {
  const err = chrome.runtime.lastError?.message;
  // "Specified native messaging host not found." → show the install card
  // "Native host has exited."                    → runner crashed; offer Reconnect
});
port.postMessage({ id: 1, op: "hello", client: "1.0.0" });
```

- **stdout carries only protocol messages.** Logs go to `~/Library/Logs/dbui/runner.log`.
- After a crash the tab offers Reconnect. Pending edits live in the tab, so nothing is lost.

### 3.3 Runner protocol

JSON-RPC-style messages over the pipe. Every request has an `id`; results stream back as
several messages with the same `id`.

```jsonc
// extension → runner
{"id": 1, "op": "hello", "client": "1.0.0"}
{"id": 7, "op": "connect", "conn": {"driver": "postgres", "host": "db.internal", "port": 5432,
          "user": "app", "db": "shop", "secretRef": "c_8f2", "readOnly": false,
          "ssh": {"host": "bastion.shop.internal", "user": "deploy", "keySecretRef": "c_8f2_ssh"}}}
{"id": 8, "op": "execute", "sql": "select * from orders", "pageSize": 2000}
{"id": 9, "op": "cancel",  "target": 8}
{"id": 10, "op": "google.token", "source": "adc"}
{"id": 11, "op": "backup.write", "json": "{\"format\":\"dbui-backup\",…}"}   // §3.16
{"id": 12, "op": "backup.read"}

// runner → extension
{"id": 1, "type": "hello", "runner": "1.0.3", "protocol": 1,
          "drivers": ["postgres", "redis", "duckdb", "clickhouse-native"], "google": ["adc", "wif", "sa-keychain"]}
{"id": 7, "type": "ok", "server": "PostgreSQL 16.4"}
{"id": 8, "type": "columns", "cols": [{"name": "id", "type": "int8"}, …]}
{"id": 8, "type": "page", "seq": 0, "rows": [[1, "paid", …], …]}   // each message < 1 MB
{"id": 8, "type": "done", "rowCount": 48211, "ms": 412}
{"id": 8, "type": "error", "code": "42P01", "message": "relation \"order\" does not exist"}
{"id": 10, "type": "token", "accessToken": "ya29…", "expiresAt": 1761660000}
{"id": 11, "type": "ok", "mtime": 1761700000000, "size": 48211}
{"id": 12, "type": "chunk", "seq": 0, "data": "{\"format\":\"dbui-backup\",…"}  // ≤ 300 KB of UTF-8 each
{"id": 12, "type": "backup", "exists": true, "mtime": 1761700000000, "size": 48211, "chunks": 1}
```

- Ops: `hello`, `connect`, `disconnect`, `listObjects`, `describe`, `execute`, `cancel`,
  `apply` (ChangeSet), `export` (writes a file directly), `secret.set` / `secret.get` /
  `secret.delete`, `backup.write` / `backup.read` (§3.16), `google.token`, `tunnel.test`.
- Chrome caps **runner → Chrome** messages at 1 MB (the other direction allows up to 4 GB).
  The Pager sends ~2,000-row pages and splits further when rows are wide. Large exports
  never go through the pipe: the runner writes the file itself and sends progress.
- `protocol` is an integer bumped on breaking changes. If the extension needs a newer
  protocol than the installed runner speaks, it shows the update card (§5).
- New ops are added without a bump when older builds can ignore them: an older runner answers
  `UNKNOWN_OP` and the extension treats that as "feature not available". `hello` lists such
  additions in `features` (e.g. `["backup"]`). `backup.*` arrived this way in protocol 1.

### 3.4 Runner internals (C++)

```cpp
// One connection per runner process, so a Session is the whole runtime state.
class Driver {
public:
    virtual ~Driver() = default;
    virtual json connect(const json& cfg, CancelToken&) = 0;
    virtual json listObjects(const json& parent, CancelToken&) = 0;   // lazy tree
    virtual json describe(const json& path, CancelToken&) = 0;
    virtual void execute(const json& stmt, PageSink&, CancelToken&) = 0;  // streams pages
    virtual json apply(const json& changeSet, CancelToken&) = 0;      // one transaction
    virtual void cancel() = 0;  // PQcancel / duckdb_interrupt / ClickHouse Cancel packet
};
```

- **Threads:** a stdin reader decodes frames and pushes jobs; one worker runs jobs in order
  (libpq and hiredis connections aren't thread safe); a stdout writer serializes replies.
  `cancel` is handled on the reader thread so it isn't stuck behind the job it cancels.
- **Metadata:** tree expansion and autocomplete use a second, read-only connection in the
  same process, so they don't wait behind a long query.
- **Read-only:** `SET default_transaction_read_only = on` (pg), `access_mode = 'READ_ONLY'`
  (DuckDB), `readonly = 1` (ClickHouse); the Redis driver refuses write commands by name.
- **Build:** CMake + vcpkg manifest mode, static deps, `-arch arm64 -arch x86_64`, hardened
  runtime, Developer ID signed and notarized. Catch2 tests against docker-compose pg/Redis/ClickHouse.

### 3.5 Driver interface in the extension (TypeScript)

Drivers declare **capabilities**, and the UI picks views from those, never from the
database name.

```ts
type StoreKind = "relational" | "keyvalue" | "warehouse" | "file";

interface Capabilities {
  kind: StoreKind;
  transactions: boolean;   // pg, sqlite, duckdb
  editableRows: boolean;   // pg, sqlite, duckdb, redis, file sheets
  costEstimate: boolean;   // bigquery dry run
  cancel: boolean;
}

interface Driver {
  capabilities(): Capabilities;
  connect(cfg: ConnectionConfig, signal: AbortSignal): Promise<void>;
  listObjects(parent: ObjectPath, signal: AbortSignal): Promise<ObjectNode[]>;
  describe(path: ObjectPath, signal: AbortSignal): Promise<TableSchema>;
  execute(stmt: Statement, signal: AbortSignal): AsyncIterable<ResultPage>;
  estimate?(stmt: Statement, signal: AbortSignal): Promise<CostEstimate>;
  apply(changes: ChangeSet, signal: AbortSignal): Promise<ApplyResult>;
}
```

- `ResultPage`s are stored **columnar** in the tab (typed arrays where possible, plus a
  null bitmap). The grid asks for rows by index; missing pages show placeholder cells.
- Results past a cap (default 100k rows) load only on "Load all".
- 64-bit integers are kept as strings or `BigInt`, never JavaScript numbers, so IDs don't
  lose precision (matters for ClickHouse `UInt64` and BigQuery `INT64`).

### 3.6 Editing model (ChangeSet)

Edits stay local until you commit, as in TablePlus.

1. Double-click a cell to edit it in place. The cell turns amber.
2. Add row (`⌘I`) or delete row (`⌫`) mark rows green or red.
3. The footer shows "3 pending changes". `⌘⇧P` opens a drawer with the exact statements.
4. `⌘S` applies the ChangeSet in one transaction. `⌘Z` undoes one edit.

| Source | How edits are applied |
|---|---|
| Postgres, SQLite, DuckDB | `UPDATE`/`INSERT`/`DELETE` by primary key, one transaction. Tables without a key are read-only unless you opt in to "match on all columns" |
| Redis | Typed commands (`SET … KEEPTTL`, `HSET`, `ZADD` …) in `MULTI`/`EXEC` |
| File sheets | Edits change the in-memory sheet; `⌘S` writes the file back (§3.11) |
| ClickHouse | Grid allows **inserts only**. Updates and deletes are mutations that rewrite data parts, so they go through the editor with a warning |
| BigQuery | Grid is read-only; DML only through the editor, behind the cost guard |

> Browser shortcut clash: `⌘S`, `⌘P`, `⌘R` and `⌘K` normally belong to Chrome. Inside
> `app.html` we call `preventDefault()` on them, but `⌘T`/`⌘W`/`⌘N` can't be taken from
> the browser. New query tab is `⌥T`, close tab `⌥W`. `⌘F` stays Chrome's find on every
> page; only views with their own filter (a table, a file sheet) take it for that filter.

### 3.7 Secrets

| Runner installed? | Where passwords and keys live |
|---|---|
| Yes | macOS Keychain, through `secret.set` / `secret.get`. The extension keeps only a `secretRef` |
| No | Your choice per connection: **Ask every session** (kept in memory only), or **Remember in this browser** (`chrome.storage.local`, never `storage.sync`, labelled as such in the UI) |

Secrets never appear in exported or synced settings, or in backups (§3.16). BigQuery OAuth
tokens are held by Chrome or kept in memory; key files can stay on disk (§3.8).

### 3.8 BigQuery authentication

Every method produces a short-lived access token through one interface, so the BigQuery
driver doesn't care how you signed in:

```ts
interface TokenProvider { getToken(signal: AbortSignal): Promise<{ token: string; expiresAt: number }>; }
```

| Method | How it works | Runner? |
|---|---|---|
| **Chrome profile account** (default in Chrome) | `chrome.identity.getAuthToken`. Uses the Google account signed in to Chrome; one consent screen, no password | No |
| **Any Google account** (Edge, Brave, Arc, or a different account) | `chrome.identity.launchWebAuthFlow`, OAuth 2.0 authorization code + PKCE, refresh token kept per §3.7 | No |
| **Service account key** (JSON) | The extension signs a JWT with WebCrypto (RS256) and exchanges it at `oauth2.googleapis.com/token`. The key is either kept as a **file handle** (stays on disk, read on each refresh) or stored per §3.7 | No |
| **gcloud ADC** (`gcloud auth application-default login`) | Runner reads `~/.config/gcloud/application_default_credentials.json` automatically and refreshes it. Without the runner, you pick that file once and the extension keeps a handle to it | Optional |
| **Service account impersonation** | Any of the above, then `iamcredentials.generateAccessToken` for the target service account | No |
| **Workload identity federation** (`external_account` configs, AWS/Azure/OIDC) | Runner, because some configs run a local executable to get the subject token | Yes |
| **Paste an access token** | e.g. output of `gcloud auth print-access-token`; memory only, expires in ~1 h | No |

**Why not reuse the browser's Google login cookies?** The BigQuery REST API only accepts
OAuth bearer tokens; it ignores cookies. The only thing cookies unlock is the Cloud
Console's private, undocumented endpoints, which change without notice, would require the
`cookies` permission on `google.com`, and get extensions rejected from the Web Store. The
Chrome profile method above gives the same "already signed in" experience through a
supported API.

Notes:
- The `bigquery` scope is a sensitive scope, so the OAuth client needs Google's app
  verification before public launch.
- The project list comes from `bigquery/v2/projects`, so no extra Google API is needed.

**When a sign-in stops working.** A connect that fails on its sign-in (an expired or revoked
gcloud login, `invalid_grant`/`invalid_rapt`; a pasted token past its hour; a 401 from BigQuery;
Chrome wanting a click before it lets dbui read the picked credentials file again; that file
replaced on disk) shows **Sign in again to <name>** instead of a bare error
(`src/app/lib/signIn.ts`). Its one main button fits the auth method: gcloud login → the command
to run (`gcloud auth application-default login`, with Copy) and **Retry**; a file Chrome needs
a click for → **Allow file access**; pasted token → **Paste a new token**; Google sign-in popup
or Chrome account → **Sign in again**; key file → **Edit connection**. "What Google said" keeps
the original message. Network errors and missing datasets are not sign-in problems and keep the
normal error. A connect still going after 15 s says what it is waiting for (a sign-in window
that may be behind this one, Chrome's file-access prompt, Google) and offers **Stop waiting**
and **Edit connection**, so it never spins with no way out.

### 3.9 ClickHouse

**Default: the HTTP interface, straight from the extension.** No runner and no SDK.

```
POST https://ch.example.com:8443/?database=analytics
     &default_format=JSONCompactEachRowWithNamesAndTypes
     &query_id=<uuid>&readonly=1&max_execution_time=300
X-ClickHouse-User: reader
X-ClickHouse-Key: ••••••
<body: SQL>
```

- **Streaming:** the response body is read with `ReadableStream` and split on newlines;
  line 1 is column names, line 2 is types, then one JSON array per row, batched into
  2,000-row pages. Big result sets never sit in memory as one string.
- **Cancel:** abort the `fetch`, then send `KILL QUERY WHERE query_id = '<uuid>'` on a
  second request, so the server stops work even if it doesn't notice the closed connection.
- **Read-only mode** passes `readonly=1`, which the server enforces.
- **Host access:** the extension asks for permission to that one origin
  (`chrome.permissions.request`) when you save the connection. Extension requests with host
  permission aren't blocked by CORS, so no server config is needed. Works with ClickHouse
  Cloud and with self-hosted servers reachable from your machine (VPN included).
- **Sidebar:** databases → tables (engine, rows, compressed size from `system.parts`),
  views, materialized views, dictionaries. Structure tab shows `SHOW CREATE TABLE`,
  partition key, order key and TTL.
- **Optional native protocol** (port 9000/9440) through the runner with `clickhouse-cpp`,
  for networks where the HTTP port is closed or for faster transfer of large results.
  The connection sheet has a **Protocol: HTTP (default) / Native (runner)** switch.

### 3.10 DuckDB

- **Default: DuckDB-WASM in a Web Worker.** Loaded the first time you open a DuckDB
  connection or a data file, so it doesn't slow down the rest of the extension.
- Open a `.duckdb` file through the file picker. In the browser it opens **read-only**;
  for read-write, use the runner, or copy it into browser storage (OPFS) as a scratch database.
- DuckDB-WASM runs single-threaded (the `eh` build, `mvp` as fallback). The threaded `coi` build
  is not used: the published `wasm_threads` parquet/json extensions import non-shared memory and
  fail to LOAD into it.
  Memory is capped at 4 GB by WebAssembly.
- Only DuckDB extensions bundled with the build (`json`, `parquet`) are available in the
  browser, because MV3 forbids loading code from the network.
- **Native DuckDB in the runner** (`libduckdb`) removes those limits: read-write files,
  all cores, no memory cap, and extensions like `httpfs` (S3/GCS with credentials),
  `postgres`, `excel` and `spatial`.
- Setting **DuckDB engine: Auto / Browser / Runner.** Auto uses the runner when it's
  installed and falls back to the browser.

### 3.11 Local data files (VisiData-style sheets)

Open a CSV, TSV, JSONL/NDJSON, JSON array or Parquet file (also `.gz`) and get a fast
sheet you drive from the keyboard. It's built on DuckDB, so a 5 GB CSV doesn't need to
fit in memory.

**Opening:** drag a file onto dbui, use **Open file** in the toolbar popup or the palette (`⌘O`), or pick from
recent files on the Open file page. Dropping a data file onto any Chrome tab opens it here too, read straight from
where it is (`file://`, needs **Allow access to file URLs**). The copy Chrome would otherwise
save to Downloads is cancelled before it's written. Recent files are kept as File System Access handles in IndexedDB; Chrome
asks once per session to read them again.

**Loading:**
- DuckDB's sniffer detects the delimiter, header, quoting and column types
  (`read_csv`, `read_json`, `read_parquet`). You can override any of them in the sheet header.
- Files under ~500 MB are loaded into a temp table on open, so sorting and scrolling are instant.
- Bigger files stay as a view over the file. Each sort or filter re-scans the file, with a
  progress bar and Stop.

**Sorting:** the header menu's Sort A → Z / Z → A sorts every sheet (⇧-click on a header adds a key):
the file's own sheet and filtered sheets in their `SELECT`, a Summary or SQL sheet by running
its query as a subquery with an `ORDER BY` around it.

**Sheet stack (from VisiData):** every derived view opens as a new sheet on top of the
current one. A breadcrumb shows the stack (`orders.csv › summary › status = 'paid'`)
and `Esc` (or `q` with VisiData keys) goes back one. Running SQL from a SQL sheet replaces that
sheet instead of stacking another. The breadcrumb stays on one line: with more than 4 sheets
it shows the first, a **…** menu with the middle ones, and the last two. A SQL crumb is tagged
**SQL** and titled by what follows `FROM "sheet"`; hovering shows the full query.

| Feature | What you get | dbui key | VisiData key |
|---|---|---|---|
| Column summary | Type, nulls, distinct, min, max, mean, top value and a histogram per column (DuckDB `SUMMARIZE`) | `⌘I` on header | `Shift+I` |
| Sort | Ascending / descending on the current column, stackable | click header | `[` / `]` |
| Filter | Regex on the current column, or a SQL `WHERE` expression | `⌘F` | `\|` / `z\|` |
| Select rows | Select, unselect, toggle; open the selection as a new sheet | `Space` | `s` `u` `t` `"` |
| Derived column | New column from a SQL expression, e.g. `total * 0.2` | `⌘=` | `=` |
| Column type | Set as int, float, date or text | header menu | `#` `%` `@` `~` |
| Hide column | Hide or show columns | header menu | `-` |
| Pivot | Group by one column, spread another into columns, choose the aggregate | palette | `Shift+W` |
| Row detail | `Enter` opens the row; nested JSONL objects and arrays shown as a tree | `Enter` | `Enter` |
| Expand nested | Turn a nested JSON column into its own columns | header menu | `(` |
| SQL | The **SQL** button opens a SQL panel at the bottom of the sheet (resizable; a toolbar row with **Run** above the editor, which has autocomplete). The file is the table named there. Any DuckDB SQL runs, and the result opens as a new sheet (`Esc` goes back) | `⌘E`, then `⌘↵` | — |
| Details | Right-hand pane (same as a connection's) showing the selected rows' fields, read-only; long text wraps and URLs are links. Each field has a copy button. Resizable, and stays open for the next file | `⌘⌥R` | — |

**Cells:** a whole `http(s)://` URL gets a small open-link button that opens it in a new tab.
No other scheme becomes a link. Double-clicking a column's header edge fits the column to its
longest value (up to 900px). The top bar wraps its buttons onto a second line when the window
is narrow.

**Result size cap:** a result grid (query results, each statement's tab, a table with "All
rows") keeps at most 100,000 rows. At the cap dbui closes the driver's stream, which stops the
query on the server, and the status line says "stopped at the first 100,000 rows; add a LIMIT
or narrow the query". Without it, a query with no LIMIT streamed every row into the tab until
Chrome killed it for memory ("Aw, Snap!"). BigQuery scripts are not capped yet.

**Cell peek and cell box** (every result grid: file sheets, query results, tables, workflow
previews).
- **Keyboard:** the arrow keys, Home/End (⌘ for the first or last row) and PageUp/PageDown move
  the cell cursor; ⇧↑/⇧↓ extend the row selection.
- **Peek:** when the cursor's value is cut off (long, multi-line or JSON), an arrow key onto
  the cell shows the whole value over it (a click only selects the cell), pretty-printed, up to 2,000 characters.
  It takes no focus and lets clicks through, so the keys keep moving the cursor. Esc hides it
  until the cursor moves.
- **Box:** **Space**, **Enter** or a **double-click** opens the cell box over the cell, for
  selecting part of the value and copying:
  - **Layout:** at least 460px wide and up to 320px tall, and it scrolls.
  - **Text:** the whole value with a caret, so arrows, ⇧-arrows and ⌘A select part of it.
    JSON, including JSON stored as text, is pretty-printed.
  - **Header and footer:** the column name, type and length, and a **Copy** button.
  - **Closing:** Esc, Space or clicking elsewhere.
  - **Editing:** in an editable grid, Enter/double-click on a long, multi-line or JSON value
    opens the box as an editor. ⌘↵ or clicking away saves, and Esc cancels. Short values keep
    the one-line inline editor.

**Saving:** the top bar has a **Save** button, `⌘S` / `Ctrl+S`, with a ▾ next to it (`⌘⇧S`)
for **Save as** CSV, TSV, Parquet, JSON Lines or a JSON array. DuckDB writes the bytes
(`COPY … TO`, `src/app/file/saveFile.ts`), so this works for every source: a picked file, a URL,
and a captured download, including a page's `blob:` export.
- **What gets saved:** on the original sheet, every row of the file, under the file's own name
  and format (a `.gz`/`.zst` file saves as plain CSV). On a filtered or SQL sheet, that
  sheet's rows, named `<file> (<sheet>).<ext>`.
- **Where:** Chrome's save dialog when it has one, otherwise a normal download. Cancelling saves
  nothing.
- Demo data can't be saved.

**Keymap:** dbui keys by default; a **VisiData keys** setting turns on `hjkl` movement and
the single-letter commands above.

### 3.12 Browser preview: opening files from the browser

When this is on, a data file (CSV, JSONL, Parquet …) you open in Chrome shows up in a dbui
file sheet instead of being downloaded. Images and video that a site sends as a download go to
the media viewer instead (*Images and video* below). It's **on by default**: the all-sites host access the redirect rule needs is
granted at install (§2, *Manifest essentials*), and the background worker installs rule 1 on
install and on every service-worker start. Settings → **Browser preview** turns it off
(which removes the rule) and lets you pick the file extensions.

Why on by default: the feature is the main reason to keep dbui installed for people who look at
CSV/Parquet links all day, and as an opt-in behind a permission prompt it was easy to never find.
When it was opt-in, a reinstall (which resets settings) quietly turned it off, and links
downloaded again with nothing to say why. The trade-off is the install-time "all websites"
warning; Chrome evaluates the rule itself and dbui runs no content scripts.

| How the file arrives | What dbui does |
|---|---|
| You click a link or type a URL ending in a data extension | A redirect rule sends the tab to `app.html?src=<url>`, and the viewer loads the file |
| Opening a link turns into a download (a signed URL, a console "Download" that redirects, `Content-Disposition: attachment`, no extension in the URL) | `downloads.onDeterminingFilename` recognises the file name or MIME type. Because a tab navigated to the URL, dbui can fetch it again, so it cancels the download before anything is saved and opens the sheet directly, with no prompt. When the URL shows no extension (a Google Sheets "Download → CSV" link is `…/export?format=csv`), the viewer link carries the download's name as `?name=Sheet1.csv&src=…` (or the URL's last part plus an extension from the MIME type), and the format is read from that name |
| A page saves a file itself (an Export button that builds a `blob:`, `<a download>`, *Save link as…*) | `downloads.onCreated` recognises the file name or MIME type and shows an **Open in dbui** prompt; the file is saved as usual. A JavaScript export (file-saver's `saveAs`) has no name yet in onCreated, and is often `text/plain`, so the check runs again in `onDeterminingFilename` with the suggested name (`orders-chart.csv`) |
| A local file in Chrome (`file:///…/data.csv`) | Same redirect rule. Needs **Allow access to file URLs** turned on for dbui on `chrome://extensions`; the settings page links there and says so |
| Double-clicking a file in Finder | Not possible. macOS can't make an extension the app for a file type. Drag it onto the dbui tab or use `⌘O` |

**Settings → Browser preview: choose the file extensions.** Settings lists every supported
extension as a checkbox, grouped. You pick exactly which ones dbui opens; everything else
downloads or displays the way Chrome normally does. The master switch is on by default.

| Group | Extensions (each one its own checkbox) | Checked by default |
|---|---|---|
| Tables | `.csv` `.tsv` `.psv` | Yes |
| JSON Lines | `.jsonl` `.ndjson` | Yes |
| Columnar | `.parquet` `.arrow` `.feather` | Yes |
| Databases | `.duckdb` `.sqlite` `.db` | Yes |
| JSON | `.json` | **No.** Chrome's own JSON view is often what you want for API responses |
| Compressed | `.gz` `.zst` (applies on top of the data types above, e.g. `.csv.gz`) | Yes |

Saved settings from older versions that still list image or video extensions have them
dropped on load, so they can't bring media matching back.

Below the list: **Never open from these sites** (a domain list), plus a note and link for
**Allow access to file URLs** on `chrome://extensions` for local files.

**Redirect rule** (rebuilt with `updateDynamicRules` on install, on every service-worker start
— `onStartup` doesn't fire on an extension reload — and whenever the checklist changes; removed
when the master switch is off or when site access is missing):

```jsonc
{
  "id": 1, "priority": 1,
  "condition": {
    // generated from the checked extensions, e.g. with csv, jsonl, parquet checked:
    "regexFilter": "^(https?|file)://[^?#]*\\.(csv|jsonl|parquet)(\\.gz|\\.zst)?([?#].*)?$",
    "resourceTypes": ["main_frame"],  // only tabs you navigate; sites' own fetches are untouched
    "excludedRequestDomains": []      // "Never open from these sites"
  },
  "action": { "type": "redirect",
    "redirect": { "regexSubstitution": "chrome-extension://<id>/app.html?src=\\0" } }
}
```

- Chrome evaluates the rule itself. dbui never sees the rest of your browsing.
- `syncPreviewRules` still checks `chrome.permissions.contains` for all sites. That's normally
  true from install; if the user restricted site access on `chrome://extensions`, the rule is
  removed and Settings shows **Site access is off for dbui in Chrome. [Fix]**.
- `.gz`/`.zst` only match after a checked data extension, so a plain `backup.tar.gz` still downloads.
- `app.html` is listed in `web_accessible_resources` for `<all_urls>`. Chrome refuses a DNR
  redirect from a web page to an extension page that isn't web-accessible to that origin, and
  the navigation then carries on as a plain download. Only that one page is exposed (no
  `assets/*`, no `sandbox.html`), and without `use_dynamic_url`, since the redirect target is
  the static `chrome-extension://<id>/` URL.
- Rule 1 only acts on `main_frame`, so a file a page loads itself is never affected. The rule
  only catches a file opened directly as the tab's address.
- Ids 2 and 3 belonged to the removed image/video viewer. Every sync still removes them
  (`LEGACY_RULE_IDS`), so installs that had them get them cleared.
- A **Download instead** button in the viewer calls `chrome.downloads.download(url)`. That's
  a download, not a tab navigation, so the rule doesn't catch it again.
- **Never open from this site** is also a button in the viewer; it adds the domain to the list.

**Loading the file in the viewer:**
- **Parquet** is read with HTTP range requests: DuckDB-WASM reads the footer, then only the
  columns and row groups it needs. A multi-GB file on S3 or GCS opens in about a second.
- **CSV / JSONL** are streamed through DuckDB's readers. `.gz` and `.zst` are decompressed
  while reading; a `Content-Encoding: gzip` transfer is decompressed by `fetch` itself.
- The extension's `fetch` sends your cookies for that site, so files behind a login work
  the same way they would in the tab.
- Over ~1 GB for a remote CSV/JSONL, the viewer warns before reading it all, and offers
  **Download instead** or, with the runner, **Open with native DuckDB**.
- The sheet has the full file-sheet features (§3.11). Edits can't be saved back to a URL;
  `⌘S` saves the sheet as a local file instead.
- `.duckdb` / `.sqlite` links are downloaded into browser storage (OPFS) and opened
  read-only as a connection tab.

**When the URL can't be fetched again** (one-time links, form-POST exports, `blob:` URLs
made by a page): dbui lets Chrome finish the download, then opens the file from disk
(`downloads.onChanged` → `state: complete`). Reading it needs **Allow access to file URLs**;
without it, the prompt says **Show in Finder** and you drag the file into dbui.

**Header-based matching** (files served as `text/csv` from a URL with no extension) would
need DNR response-header conditions. Use them only on Chrome versions that support them;
check the minimum version before building. The `downloads.onCreated` prompt covers these
files on older versions.

**Images and video** (`src/preview/media.ts`, `media.html`): when a tab's navigation turns into a
download of an image or video Chrome can show, such as a GCS signed URL served with
`Content-Disposition: attachment`, dbui cancels and erases that download and opens
`media.html?url=…&kind=…&name=…` instead. The page shows the image (fit to the window, with
**Actual size**) or plays the video, with a **Download** button that saves it the usual way.
- What counts: an `image/*` or `video/*` type Chrome renders (PNG, JPEG, GIF, WebP, AVIF, BMP,
  SVG, ICO; MP4, WebM, Ogg, MOV, M4V). If the type is missing or `application/octet-stream`,
  the file name or URL path decides. TIFF, `blob:`/`data:` URLs and anything else stay downloads.
- Only navigations count. `webNavigation.onBeforeNavigate` records the URLs tabs navigate to,
  and `downloads.onDeterminingFilename` acts only on a download whose URL is in that list. That
  hook is where Chrome already knows the name from `Content-Disposition`, and it runs before any
  Save As dialog. *Save image as…*, `<a download>` and the viewer's own Download button still
  save.
- Rule 3 sets `Cross-Origin-Resource-Policy: cross-origin` on image/media responses requested by
  dbui's own pages only (`initiatorDomains`). Without it, the extension's COEP `require-corp`
  would block a cross-origin `<video>` or `<img>`. It's installed whether or not the data-file
  preview is on. Rule 2 (an older image/video redirect) is still removed on every sync.
- This used to live in the chrome-llm-mcp extension and moved here, so only one extension
  handles downloads.

### 3.13 Safety

- **Environment tag** per connection: `local`, `dev`, `staging`, `production`. Production
  paints the header red and turns on the checks below.
- **Read-only mode** enforced below the UI: by the runner (pg, DuckDB native, ClickHouse
  native, Redis), by the server (`readonly=1` for ClickHouse HTTP), or by the worker
  (`PRAGMA query_only` for SQLite, `READ_ONLY` attach for DuckDB-WASM).
- **Destructive statement check**: `DROP`, `TRUNCATE`, and `DELETE`/`UPDATE` with no
  `WHERE` (plus ClickHouse `ALTER TABLE … DELETE/UPDATE`) ask you to type the table name on
  production connections.
- **BigQuery cost guard**: a dry run on every edit (debounced) shows the bytes the query
  will scan. Above your limit (default 10 GB), Run becomes "Run anyway". Every job also
  sets `maximumBytesBilled`.
- **ClickHouse guard**: previews add `max_result_rows` with `result_overflow_mode=break`,
  and every query sets `max_execution_time`.

### 3.14 Collections: named queries, variables and templates

A **Collection** is a notebook of named queries, like a Postman collection, but for SQL.
Queries are **Jinja templates**. dbui fills in variables and includes, shows you the exact
SQL it will send, and only then runs it.

Collections hold only queries: folders, named queries, and the variables, environments and
scripts those queries use. **Collections and Workflows (§3.15) are separate tabs** in the
left pane (Schema · Collections · Workflows · History): a collection is a library of reusable
queries, and a workflow is a pipeline that uses them. The old **Saved** tab is gone: ⌘S in
a plain query tab saves into a collection (§ below), and queries saved before this change
were moved into a **Saved queries** collection once, on first start.

**Structure**
```
Collection "Ad performance"           variables: client_id, start_date, end_date, model
├─ folder "Base"
│   ├─ sales_metrics      (connection: Acme BigQuery)
│   └─ fb_ads
├─ ad_report_daily        {% include "Base/sales_metrics" %} … joins fb_ads
└─ top_ads_by_roas        uses ad_report_daily
```
- **Folders nest to any depth** ("Reports / Weekly / Daily"). A folder's menu makes a
  subfolder; dragging a folder onto another moves it, and dbui refuses to move a folder into
  itself or one of its own subfolders. Each collection and folder row shows how many queries
  it holds and a **+** for a new query right there. An empty collection says "Add a query,
  or save one from History".
- **No browser dialogs.** Names are edited inline in the tree row (Enter or click away saves,
  Esc cancels; an empty name keeps the old one). **New collection / folder / query** creates
  the item with a default name ("New collection", "New folder", "new_query") and opens that
  row for rename with the text selected. **Delete** happens at once, with **Undo** in the toast
  for 6 seconds. Undo writes back exactly what was removed, including a collection's folders and
  queries, secret values, and a deleted folder's queries returned to it. Workflows and workflow
  steps work the same way. The "New …" buttons in the Save dialog and in collection settings
  turn into an inline name field.
- **A query** has a name, SQL template, connection (or "the collection's default"),
  description, and variable defaults.
- **A query can hold several statements** separated by `;`. **Run** (`⌘↵`) runs the
  selection or the statement at the cursor; **Run all** (`⌘⇧↵`) renders the template, splits
  the rendered SQL on `;` outside strings and comments, and runs every statement in order.
  Each gets its own result tab (**Result 1**, **Result 2** …, with the statement's first line
  as a tooltip), and the run stops at the first error, marking the statement that failed.
  The Rendered tab shows all statements, the Parameters panel collects variables across
  them, and the BigQuery dry run estimates each statement and shows the total.
- **BigQuery scripts.** A variable from `DECLARE` (or `SET`, a `CREATE TEMP FUNCTION/TABLE`)
  only exists inside one BigQuery script job, so on BigQuery text with any of those isn't
  split: **Run all** sends it as one script job and still shows **one result tab per query**
  in it (Result 1, Result 2 …, each with its own SQL as the tooltip; DECLARE/SET make no tab).
  The driver's `runScript` reads the script's child jobs (`jobs.list?parentJobId=`) and
  fetches each one's rows. An error fails the whole script on one tab. **Run**
  sends the statement at the cursor together with the setup statements above it. The dry run
  covers the whole script; if BigQuery won't dry-run it, there's no estimate and it still runs.
  A workflow query step does the same. Other engines split as above.
- **Export query results.** Under the results, next to the row count, **Export** (shown once
  a result has columns) offers **CSV**, **TSV**, **JSON array** and **JSON Lines**. It saves the
  shown result: the active Result tab of a multi-statement run, or only the selected rows when
  rows are selected (the button then reads **Export selected**). NULL is an empty field in
  CSV/TSV; JSON and arrays are written as JSON text there and kept as values in JSON. The file
  is `<tab title>_<YYYY-MM-DD>.<ext>` through Chrome's save dialog (a download when there is
  none). It's what the query fetched (up to 2,000 rows a statement); for all rows of a big
  table, use the table view's Export or a workflow Export step.
- **A collection** has a default connection, collection variables, and **environments**
  (like Postman): named sets of values, e.g. `dev` → `client_id = 1111…`, `prod-client-A` →
  `client_id = 4c1e…`. A dropdown picks the active one.
- **Storage:** IndexedDB on this machine. Collections export and import as one JSON file, or
  as a folder of `.sql` files plus `collection.yaml`, so they can live in git.
- **Never in exports:** variable values marked **secret** are kept in the SecretStore and
  left out of exports.

**Saving a query: one click from History, or `⌘S`.** Every History row has a **Save**
button (on hover), and `⌘S` in a plain query tab opens the same dialog:
1. the collection and folder default to the last ones used, or to a **Saved queries**
   collection created on the first save; the folder picker shows nested paths and can make a
   new subfolder in place. The name defaults to the first table plus the date (`orders
   2026-10-30`), or the first 40 characters of the SQL. Save is then one click. After `⌘S`
   the tab is bound to the new named query, so the next `⌘S` just saves it. Each save is one
   query; History entries are never merged;
2. optionally, under **Make it reusable…** (collapsed), dbui offers to **turn literals into
   variables**. It finds string, number and date
   literals in the SQL (e.g. `'2026-10-01'`, `'last_touch'`) and lists them with a
   suggested name, so `WHERE localdate >= '2026-10-01'` becomes
   `WHERE localdate >= {{ start_date | sql }}` with the old value as the default;
3. dataset or schema names that look like a tenant (`production__<uuid>`) are offered as a
   variable too, so the same query works for every client.

**Template syntax: Jinja2**, rendered in the browser with a Jinja engine
(`@huggingface/jinja`, pinned), plus a few dbui helpers:

| Syntax | Meaning |
|---|---|
| `{{ start_date }}` | Variable, inserted as is (for identifiers and fragments) |
| `{{ start_date \| sql }}` | Variable as a **SQL literal** in the connection's dialect: quoted and escaped strings, `NULL`, numbers, `DATE '…'` |
| `{{ ids \| sql_list }}` | List → `(1, 2, 3)` / `('a', 'b')` |
| `{{ table \| ident }}` | Quoted identifier (`` `x` `` in BigQuery, `"x"` in Postgres) |
| `{% include "Base/sales_metrics" %}` | Paste another query's rendered SQL (same variables) |
| `{{ ref("ad_report_daily") }}` | Use another query **as a table**: becomes a CTE, a subquery, or a materialised table name (workflows, §3.15) |
| `{% if model %} … {% endif %}`, `{% for … %}` | Normal Jinja control flow |
| `{{ var("days", 7) }}` | Variable with a default |

- **Includes and `ref`** resolve by path within the collection, are rendered recursively,
  and a cycle (`a` includes `b` includes `a`) is an error naming the loop.
- `{{ x }}` without `| sql` is allowed but the editor underlines it in amber when it sits where a
  value belongs (after `=`, `IN`, `>`…), because pasting raw text there is an injection risk.
  For values, the `| sql` filter is the safe default, and the "turn literals into variables"
  step always uses it.

**Detecting parameters.** As you type, dbui parses the template (Jinja AST, including inside
includes) and lists every variable it uses. Before Run:
- A **Parameters** panel shows each one with its value from the active environment, the query
  default, or empty. Types are inferred from the default or name (`*_date` → date picker,
  `*_ids` → list, `limit`/`days` → number), and can be set by hand.
- Missing values block Run and the panel opens. Values you fill in can be kept for the
  session, saved as the query default, or saved to the active environment.
- Plain SQL parameters (`@start_date` in BigQuery, `$1` in Postgres, `?` in SQLite) are
  detected too and get the same panel. Those values are sent as real query parameters, not
  pasted into the text.

**Rendered SQL, always visible.** Next to the template, a **Rendered** tab shows the final SQL
exactly as it will be sent, updated live, with includes expanded and literals inlined. That's
the same text the SQL strip and History record. For BigQuery the dry-run estimate runs on
the rendered SQL. **Copy rendered SQL** is one click.

**Pre-run and post-run scripts (like Postman).** Any named query, folder or collection can
have two optional JavaScript scripts. They run in the script sandbox (§3.15) with a small
`db` object, like Postman's `pm`:

| Script | Runs | Typical uses |
|---|---|---|
| **Pre-run** | After variables are resolved, before rendering | Compute variables (`db.vars.set("end_date", today())`, `start_date = end_date - 7 days`); pick an environment value; check inputs and stop with a message (`db.fail("client_id is required")`) |
| **Post-run** | After the result arrives | Assertions (`db.test("has rows", rowCount > 0)`); pull values out of the result into variables for the next query (`db.vars.set("top_ids", db.result.column("ad_hash"))`); reshape rows for display; summarise |

- **Order**, as in Postman: collection pre → folder pre → query pre → **render and run** →
  query post → folder post → collection post. A script can only see and change variables
  and the result. It can't change the SQL text directly, so the Rendered tab always shows
  exactly what ran.
- **The `db` API:**
  - `db.vars.get/set/unset` and `db.env.get/set` (writing to the environment asks first)
  - `db.result.rows`, `db.result.columns`, `db.result.column(name)` and `db.result.rowCount`
    (post-run only). For a query with several statements, `db.result` is the last
    statement's result and `db.results` is the array of all of them (`[db.result]` otherwise).
    Pre and post scripts run once around the whole query, not per statement
  - `db.test(name, bool)`, `db.fail(msg)`, `db.log(...)`, and date helpers
- **Results:** test results appear in a **Tests** tab next to the results (pass/fail per
  assertion), and `db.log` output in a **Console** tab. A failed pre-run script stops the run.
- **Variables carry over:** variables set in post-run scripts persist for the session, so
  running query A then query B in the same collection works like a two-step flow without
  building a workflow. Workflows reuse the same scripts: a query step runs its pre and post scripts too.

### 3.15 Workflows: multi-step pipelines (dbt-style)

A **Workflow** runs several steps in order, where later steps use earlier steps' output, like a
small dbt project inside dbui.

> Naming note: the code calls workflows **chains** (`src/chains/`, the `Chain` type, the
> `chains` IndexedDB store). The UI always says "workflow".

**Where they live.** Workflows and collections are separate things. Workflows have their own
**Workflows** tab in the left pane, next to Collections. It's a flat list of every workflow with a
filter, **New workflow** (asks only for a name), rename, duplicate and delete. Each row shows the
step count, the last run (passed, failed, stopped or blocked, and when), and small tags for the
collection(s) its named queries come from. A workflow opens at `#workflow/<id>` (old
`#chain/<id>` links still work). The same list, with its **+** (New workflow, Import from file…),
is also a page of its own at `#workflows`, opened from the toolbar popup's Workflows section, so
workflows can be reached without opening a connection first. Each workflow has one tab: opening
it again (from this page, the popup or the left pane) switches to that tab;
the list refreshes when you come back to the tab.

**Named queries.** A Query step can run its own SQL or a named query from **any** collection
(shown as `Collection/folder/name`). The **Saved query** picker ("None: SQL written below", then
every named query) shows only when there are named queries to pick. A named query brings its own collection's variables, active
environment, default connection and pre/post scripts; values set by the workflow's Set variables
steps override them.
Collection exports don't include workflows (an older export that has them imports them as
standalone workflows). Older workflow rows still carry an unused `collectionId`.

**Step kinds**

| Kind | What it does | Output |
|---|---|---|
| **Query** | Runs a named query (or inline SQL) on a connection, with the variables set so far | A result table |
| **Transform: DuckDB** | Runs DuckDB SQL over earlier steps' results **on this machine (DuckDB-WASM)**, e.g. `SELECT … FROM {{ ref("sales") }} JOIN {{ ref("ads") }}` even when `sales` came from BigQuery and `ads` from Postgres | A result table |
| **Transform: JavaScript** | Runs a JavaScript function on earlier results, in a sandboxed Web Worker: `(inputs, vars) => rows \| { rows, vars }` | A result table and/or new variables |
| **Set variables** | Sets values for later steps, written in one small box as `SET name = value` lines (a value can span lines until the next `SET`; `--` comments; a trailing `;` is fine). A value is a literal (`"Acme"`, `'2026-10-14'`, `7`, `[1, 2]`) or **DuckDB SQL in parentheses** over earlier results and earlier variables, which must return exactly one row and one column: `SET since = (SELECT max(day) FROM {{ ref("runs") }})`, a list with `SET ids = (SELECT list(DISTINCT id) FROM {{ ref("clients") }})` (an empty `list()` is an empty list). Anything else is an error that says how to fix it. The older function form (`column("step", "col")`, `first`, `count` …) still runs but isn't shown in hints. The text is saved while it parses; a mistake shows its line and isn't saved. Stored as `assignments` (name → expression), so files and older workflows read the same. Output: a foldable **Preview** (no tabs) with each variable's name, kind (`text`, `number`, `list · 33`) and value | Variables |
| **Export** | Saves a step's result as CSV, JSON Lines or Parquet with DuckDB's `COPY … TO`, on this machine; Chrome asks where to save. Pick a step, or *DuckDB query…* to filter or reshape it first | A file |
| **Assert** | A check, e.g. "row count > 0" or "no NULL ad_id". Fails the workflow when not met | Pass/fail |

So a **middle step that converts one step's output into the next step's input** is either:
- **Transform: DuckDB**, for reshaping, joining, filtering or aggregating with SQL. It runs on
  this machine in DuckDB, so it works across different databases and costs nothing on the warehouse;
- **Transform: JavaScript**, for logic that's awkward in SQL (parsing JSON, calling a formula,
  building a list);
- **Set variables**, when the next step needs *values* rather than a table (a list of IDs, a
  date). For example, step 1 finds yesterday's top 50 ads in BigQuery, a Set variables step
  turns them into `top_ad_ids`, and step 3 runs `WHERE ad_hash IN {{ top_ad_ids | sql_list }}`
  on Postgres.

**Inputs are Set variables steps.** There is no separate "Workflow variables" panel. The values
you change between runs (a client name, a start date) sit in a Set variables step at the top,
usually named `inputs`, with the *Value* pick. A step that uses a variable depends on the Set
variables step that sets it: in its template, or in a set-vars or assert expression. So **Run
only** on a later step runs that step first, or uses its cached values. Workflows saved with the
old panel, and workflow files with `vars`, get those values as a first `inputs` step when they
open or import. Secret variables stay in the workflow's hidden list, because their values live
in the secret store.

**Step cards.** Each card leads with its number and a coloured type tag: Query blue, DuckDB and
JavaScript purple, Set variables amber, Assert green, Export grey. The card's left edge has the
same colour.
- **Header:** a Query card shows where it runs (the engine icon, the connection name,
  *production* and *read-only*). Transforms say *on this machine*. Then the row count, time,
  bytes billed and status, a ▶ (**Run only this step**, earlier results from the cache), and a
  ⋯ menu (**Run from here**, which also runs the steps after it, **Run only this step**, **Add
  description**, **Move up/down**, **Delete step**).
- **Body:** the step's note, then its editor.
- **Descriptions:** the workflow's has an **Edit** button; a step's is edited from its ⋯ menu
  (**Edit description**, or **Add description** when it has none). Either opens a box with
  **Save** and **Cancel** (⌘↵ saves, Esc cancels). Clicking the text itself does nothing. The
  workflow's description shows 8 lines before **Show more**, a step's 3; Show more appears only
  when something is cut. The workflow name fills the header's free width.
- **Footer:** a name is shown only on steps whose result is a table later steps read (Query and
  the two Transforms), as **Result table** `[name]` `{{ ref("name") }}` *below* the SQL. Set
  variables, Assert and Export steps keep an automatic name that is never shown. The footer
  also lists what the step uses (`uses inputs, client`).

**How data flows between steps**
- Each step's result is loaded into the workflow's **local DuckDB** as table `step_<name>`, which
  `{{ ref("name") }}` points at in transforms.
- When a **Query** step refers to an earlier step on the **same warehouse connection**, dbui
  inlines it as a CTE, so BigQuery does the work and nothing is downloaded. Across
  connections, the earlier result is passed as values (`sql_list`, a `VALUES` list, or a
  BigQuery `UNNEST` array parameter), up to a size limit (default 10,000 values). Above
  that, the step must be a local transform.
- **Graph:** steps form a graph from their `ref`s. dbui orders them, runs independent steps
  in parallel, and refuses a cycle.

**Running**
- **Run all**, **Run from here**, or **Run only this step**. Each step shows status,
  row count, time and bytes billed (BigQuery).
- **Output under each step:** once a step has run, its card ends with a foldable panel (a plain
  Preview of the values on Set variables steps, none on Assert steps, whose header says
  *passed*; a passed assert is saved so it still says so after a reload, and runs again every run). Opening a workflow shows earlier results folded, with the row count
  ("3 rows · cached") in the panel's header; running a step unfolds its panel live. The panel has
  **Result** (a grid up to about 12 rows tall, then it scrolls; or the variables a Set
  variables step set), **Rendered SQL** and **Tests & log**. There's no side panel: the whole
  page scrolls as one, with the header (Run all) kept at the top.
- **Unset variables:** a step whose SQL outputs a variable with no value (not only tests it in
  `{% if %}`) fails before it runs, naming the variables. A plain `{{ x }}` would otherwise
  render as nothing, e.g. `` `{{ project }}.ds.t` `` → `` `.ds.t` ``, which BigQuery reads in the
  connection's own project.
- **Errors:** a failed step's error shows on its own card only. So does a graph problem that
  belongs to one step (a ref to a step that doesn't exist, naming the `SET` line; a bad or
  duplicate name); Run all is off until it's fixed. A cycle shows above the steps. A blocked run (over the cost
  guard) opens the estimate dialog. Only an error that belongs to no step goes above the steps.
- **Results are kept** per step by rendered SQL plus input hashes, so changing step 4 doesn't
  re-run steps 1–3. They're saved in IndexedDB (`chainResults`, one row per workflow), so
  reopening the workflow or reloading the extension shows each step's last result. Only
  **Clear result** (or deleting the step, or deleting the workflow from the Trash) removes
  them; Clear result also makes the next run re-run every step.
- **Cost guard:** before Run all, BigQuery steps are dry-run together and the total
  estimate is shown. The run stops if any single step is over the connection's cost guard.
- **Safety:** write statements in a workflow step follow the connection's Read-only and production
  rules. A workflow can't bypass them.
- **Query steps with several statements:** when a step's named query holds several statements
  (§3.14), the earlier ones run first as setup and the **last** statement's result is the
  step's output. Such a step is never inlined as a CTE. The step editor says so.

**Script sandbox.** Script steps run in a dedicated Web Worker with no network (`fetch`,
`XMLHttpRequest` and `importScripts` are removed), no access to extension APIs, secrets or
other tabs, a time limit (default 30 s) and a row limit. They see only their declared inputs
and workflow variables. MV3 forbids `eval`, so scripts run in a sandboxed extension page
(`"sandbox"` in the manifest), which is the supported way to run user code in an extension.

**Not in v1:** schedules, incremental models, writing results back to a warehouse table
(`materialized: table` in dbt terms), and Python steps. Python could come later via Pyodide in
the same sandbox.

**Workflow files.** A workflow can be saved as and imported from a `.dbui-workflow.json` file
(`src/chains/workflowFile.ts`, format `"dbui-workflow"` version 1). This lets a workflow written
elsewhere, by hand or by Claude through the `db-workflow` skill, be run here.
- **What the file holds:** the name, a description and the steps. Inputs are a first Set
  variables step. An older file's `vars` list still imports, as that step.
- **Connections:** a step names its connection by an *alias*. The file lists each alias with its
  engine and a hint, such as a host or project name.
- **Export:** "Export file" in the workflow view, or "Export file…" in a row's menu, writes the
  aliases named after the connections. A named query step also carries its path and SQL.
- **Import:**
  - Where: the Workflows tab's **+** button opens a menu with **New workflow** and **Import from file…**. An upload arrow next to it read as Export or Share.
  - Checks first: step kinds, listed aliases, refs to steps that exist, and cycles.
  - The dialog shows the steps and maps each alias to a saved connection of the same engine. It
    pre-picks the one whose name or settings match the alias and hint words best. With no match,
    the steps import without a connection.
  - **Never replaces anything.** When the name is taken, the import is named "name (2)",
    "name (3)" and so on, and the dialog says so. To get rid of the old workflow, delete it
    yourself; it goes to the Trash (§3.17).
  - The file's description is folded to 4 lines (**Show more**), and the step list scrolls.
  - The imported workflow is added to the list and **not opened**; open it yourself.
- **Notes:** a step's `note` becomes its description, shown under the step header. It doesn't
  affect caching.

### 3.16 Backup: surviving uninstall

Chrome deletes an extension's IndexedDB and `chrome.storage.local` when it is uninstalled (and
used to, for unpacked builds, whenever the folder moved and the ID changed; §5.1). Connections,
collections, workflows and history would be lost with it, so dbui keeps a copy outside Chrome.

**Backup file** (`src/app/store/backup.ts`):

```jsonc
{ "format": "dbui-backup", "version": 1, "exportedAt": 1761700000000,
  "stores": { "connections": […], "history": […], "queries": […], "recentFiles": […], "groups": […],
              "collections": […], "folders": […], "namedQueries": […], "chains": […] },  // every store but "handles"
  "settings": { "previewSettings": {…}, "theme": "dark" } }                            // chrome.storage.local keys dbui owns
```

- **No secrets.** Password, token and key fields are stripped from connection options (refs
  such as `secretRef` and `keySecretRef` stay), secret collection/query/workflow variables lose
  their values, and nothing the SecretStore keeps (`secret:*`) is read. Secrets stay in Keychain
  or are typed again.
- **No file handles.** `FileSystemFileHandle`s can't be serialised, so the `handles` store is
  skipped, and connections and recent files that used one get `needsRepick: true`. A restore
  on the same profile re-attaches handles that are still there.
- **Import** validates `format` and `version` (older, newer, collection exports and broken
  files are refused with a message saying which). **Merge** matches rows by id and keeps the
  newer one by `updatedAt` (else `lastUsedAt` / `openedAt` / `at` / `createdAt`), ties keep the
  local row, and only fills settings that aren't set. **Replace** clears each store first.

**Manual:** Settings → **Backup** → **Export…** (`showSaveFilePicker`, else `chrome.downloads`
with a blob URL) and **Import…** (file picker → summary such as "12 connections, 3 collections,
5 workflows" → **Merge** or **Replace…** with an in-page confirm).

**Automatic, through the runner** (`src/app/store/autoBackup.ts`):

- The db wrapper emits a change event after every `put`/`del`; about 5 s after the last one (or
  a change to a backed-up setting, or when the page is hidden with one pending), the app sends
  `exportAll()` with `backup.write` over a short-lived native port. Writes never wait for it.
  No runner, or a runner without `backup.*` (`UNKNOWN_OP`): it stops trying for that page.
- The runner writes `~/Library/Application Support/dbui/backup.json` atomically (temp file,
  `fsync`, `rename`), keeps the file it replaces as `backup.prev.json`, refuses more than 50 MB,
  and checks that the payload is a `dbui-backup` object. `backup.read` sends the file back in
  UTF-8-safe chunks of ≤ 300 KB, so each message stays under Chrome's 1 MB limit.
- **A fresh profile never overwrites a backup it hasn't seen.** Automatic writes start only once
  this profile is *linked* to the file: it wrote it, restored it, the user pressed **Back up
  now**, or there was no file yet. The link flag is in `chrome.storage.local`, which uninstall
  clears, so a reinstall starts unlinked and its first edits can't destroy the backup it is
  about to be offered. Settings → Backup says when automatic backup is paused for this reason.
- **Restore on a fresh install:** when Settings loads with no connections, collections or history
  and the runner has a backup, Settings shows **Found a backup from <date>: 12 connections,
  3 collections… Restore?** with **Restore** / **Not now**. Restore imports in replace mode.
  Never silent, never over existing data.
- Settings → Backup shows the last automatic backup time and a **Back up now** button.

---

### 3.17 Trash

Deleting a **workflow, collection, folder, saved query or connection** moves it to the Trash
(`src/app/store/trash.ts`, IndexedDB store `trash`) instead of removing it.
- **What an entry holds:** the exact rows that were removed (a collection with its folders and
  queries), and the values of its secret refs: a connection's password, token and keys, and
  secret variables.
- **Undo:** the toast's Undo is a Restore from the Trash.
- **Folders:** a deleted folder's queries and subfolders move up a level, as before. Restoring
  the folder brings back the folder only.
- **Settings › Trash:** lists the entries, newest first, with their kind, name, where they were,
  and when they were deleted.
  - **Restore** writes the rows and secrets back.
  - **Delete forever** asks first, then removes the entry and its secret values.
  - **Empty trash** does that for every entry.
- **Nothing expires on its own.**
- **Not in backups:** the Trash isn't in backups (§3.16), because its entries carry secret values.

## 4. UI

### 4.1 Surfaces
The extension is named **Chrome DB Viewer** in Chrome (manifest `name`); the app itself still calls
itself dbui. All work happens in full-page tabs; the only other surface is the toolbar popup.
There's no Chrome side panel.

- **Toolbar icon**: opens a popup (`popup.html`, `src/popup/Popup.tsx`, 380px wide). It is
  the only connection list: **there is no Home page.** Connections are grouped A–Z, Demo last.
  A connection with no group of its own is listed under its engine (PostgreSQL, BigQuery …), so
  engines that share a badge colour (Postgres and BigQuery are both blue) don't mix; a group
  that is all one engine shows that engine's small badge in its header. Read-only is a lock
  icon, not a word on every row, so the rows' differences stand out. Inside a group they keep the order set in Settings ›
  Connections, not last use, so a list you know doesn't reshuffle. A row shows the engine badge, name, `host : database` (BigQuery: the project), a lock when it's read-only and the env dot.
  Clicking a connection (or Enter) opens it in its tab (`#c_<id>`), records `lastUsedAt` and
  closes the popup.
  - **One tab per connection and per workflow** (and for Settings and the Workflows page):
    opening one that's already open in a tab switches to that tab instead of opening another.
    The connection tab's top bar has no "open in new browser tab" button. Pages for one job
    (connection editor, a data file) still always open a new tab.
  - There's no search box; `↑↓` + `Enter` work on the list.
  - Each saved connection's **⋯** opens a small vertical menu under its row (inline, since a
    floating menu would be clipped by the popup): **Edit**, **Duplicate**, **Copy as ›**, **Move to
    group** (type or pick; empty ungroups), **Export** (JSON, no secrets) and, after a divider,
    **Delete** (asks inline). The demo has none.
  - **Copy as ›** lists what fits the engine. Postgres: connection URL (also *with password* when
    it's remembered), `psql` command, JDBC URL, `PG*` environment variables. ClickHouse: HTTP URL,
    `clickhouse client`, `curl`, JDBC. BigQuery: `bq query` command, Google Cloud console link,
    `gcloud config set project`, `project.dataset`. Redis: URL, `redis-cli`. DuckDB/SQLite: the CLI
    command. Each row previews the text.
  - **Duplicate** saves "<name> copy" with a new id and copies its secrets with it (password or
    token, BigQuery refresh token and key, SSH key: every `c_<id>`/`c_<id>_<what>` ref is renamed
    and its value copied), so the copy connects without asking. A password typed for one
    session only lives in the tab it was typed in and can't be copied; the popup says the copy
    will ask for it.
  - **Edit** opens the connection's settings page in a tab (`#edit/<id>`) and closes the popup:
    the full page has room for the form and its file pickers. **New connection** shows the engine
    picker and the form inside the popup (460px wide while open). A file field (DuckDB/SQLite file, a BigQuery key file) can't open a chooser
    there, since Chrome closes the popup when it loses focus, so it offers **Choose in a tab…**,
    which continues in `#new/<engine>` or `#edit/<id>`.
  - Under the connections, a **Workflows** section like a connection group lists the 4 most
    recently changed workflows (step count, last run); clicking one opens `#workflow/<id>`. Its
    header has **All workflows ›** (**New or import ›** when there are none), which opens the
    `#workflows` page (§3.15), focusing an open one. Arrow keys and Enter stay on connections.
  - **Order** (Settings › Connections): each group is listed with a drag handle and ↑/↓ on every
    row. Moving one saves `order` 0, 1, 2 … on every connection in that group, so never-ordered
    ones get a place too. Connections without an `order` (new ones) go after the ordered ones,
    oldest first, then by name. The popup, the connection switcher and Settings all sort with
    `compareConnections`. Moving a connection to another group drops its `order` (it goes to the
    end there); a duplicate sits right after the original. Export leaves `order` out; a dev
    connection keeps its order in IndexedDB, like its favorites.
  - The **Demo** group can be hidden: Settings › Connections › **Show the demo connection** (on
    by default, `chrome.storage.local["showDemo"]`). Hidden, it's left out of the popup and every
    connection picker; a `#c_demo` link still opens it.
  - Footer: **New connection** and Settings (focuses an open Settings tab, else opens one). No
    Open file button: data files open passively when Chrome navigates to one (§3.12).
- **Connection editor** (`app.html#new`, `#new/<engine>`, `#edit/<id>`): a tab holding just the
  engine picker and connection form, used when a form needs a file chooser. The picker is a grid of engine badges with a search box, arrow keys to move,
  `Enter` to pick; backlog engines (MongoDB, Snowflake) are greyed out with "Coming later";
  **Import connection** takes a URL such as `postgres://user@host:5432/db`. **Save & connect**
  turns the tab into the connection; **Save** or **Cancel** closes it.
- `app.html` with no route, or one it doesn't know, shows **Settings**. Pages that used to send
  you Home (a connection that no longer exists, a cancelled password prompt) offer **Close tab**.
- **App tab** (`chrome-extension://…/app.html#c_8f2`): one tab per open connection or file,
  so Chrome's own tab strip acts as the switcher. Inside the page there's an object tree
  on the left (tables, keys, files). That's part of the page layout, not a Chrome side panel,
  and it can be collapsed (`⌘\`) to give the grid the full width.
- Users who want even more room can use Chrome's full screen (`⌃⌘F`). dbui doesn't need its own full-screen mode.
- **Connection sheet**: a form per driver, "Test connection", env tag, color. BigQuery shows
  the auth methods from §3.8; ClickHouse shows URL, user, password and the protocol switch.

### 4.2 Connection tab layout (TablePlus-style, three panes)

```
┌ [≡][⏻]  [🔒][🗄][SQL]  ┃ PRODUCTION │ PostgreSQL 17.9 : shop-prod : shop : public.orders ┃ [⚠][⟳][⌘K]  [▭][◨] ┐
├ [Schema│Queries│History]─┬ ‹ › ┃          orders          ┃ ◫ ─────────────────────┬ [Details│Assistant] ─┤
│ 🔍 orde            ⊗ ☰ │ ☑ [status ▾][= ▾][ paid        ] [Apply] [−][+]       │ 🔍 Search for field   │
│ ▸ Functions            │ ☑ [total  ▾][> ▾][ 100         ]         [−][+]       │ id              int8  │
│ ▾ Tables               │ [Export][SQL] Show:⌘F Insert:⌘I Remove:⌘⌫ [Clear][Apply All ▾] │ 10421         │
│   ▸ ▦ orders      ◀sel │ ⟲ │ id    │ customer_id  │ status  │ total  │ …       │ customer_id     int8  │
│   ▸ ▦ order_items      │ 1 │ 10421 │ 4821 →       │ paid    │ 129.00 │         │ 4821  → customers     │
│   ▸ ▦ customers        │ 2 │ 10422 │ 3307 →       │ paid    │  54.50 │         │ status          text  │
│ ▸ Views                │ … │       │              │         │        │         │ paid             ▾    │
│                        │                                                      │ metadata       jsonb  │
│                        │                                                      │ { "source": "web",    │
│                        │                                                      │   "coupon": null }    │
├ [+][▾] [ public    ⇕ ] ┼ [Data│Structure│Index][+]   1 of 200 rows selected  🔍 ⊜  ‹ ☰ › ┴────────────────────┤
└────────────────────────┴───────────────────────────────────────────────────────────────────────────────────┘
```

**Top bar**
- Left: toggle the left pane, read-only lock, switch database, open a SQL query tab.
- Centre: a **status capsule in the env colour** (grey for local, blue for dev, purple for staging, amber for production; red is kept for errors and Delete).
  It reads `ENV │ Engine version : connection : database : schema.table`. Click it to open connection settings.
- Right: refresh (`⌘R`), command palette (`⌘K`), toggle the bottom panel, toggle the right pane.
  The statement log (every statement dbui ran, with timings) is toggled from a terminal icon at
  the right end of the view's bottom bar. It opens just below that bar as a fixed-height strip
  (132px, scrolls inside), so it never pushes the grid around.

**Left pane**
- Four folding sections stacked down the pane, each header an uppercase label with no chevron.
  One section is open at a time: its header is a full-width accent bar and its body fills the
  remaining height. The folded ones sit below it, divided by hairlines. Clicking the open
  section folds it.
  - **Schema**: object tree with fuzzy search (a substring, or the letters in order: `dexpres`
    finds `data_export_results`; case and spaces ignored); matched letters are highlighted. A
    filter menu chooses which object types to show. A table's row count and star appear on hover
    and take no width otherwise, so long names use the whole row. Row counts are rough marks,
    not exact numbers: `<100`, `~450`, `~12k`, `~2.4M`, `~24M`, `~1.1B` (hover shows the full
    estimate). Object counts on schemas and groups stay exact. In Postgres each type group
    (Tables, Views, Materialized views, Functions) shows its count, from one `pg_class`/`pg_proc`
    query when the schema opens, and an empty group has no chevron.
    The fuzzy filter only sees loaded items, so the search also filters a saved list of every
    object name in the connection (`Driver.listAllObjects`, IndexedDB `schemaCatalog`), locally,
    with no database round trip. The list is **packed** (`src/core/catalog.ts`): each distinct
    parent ("project.dataset") once, every name in one joined string, typed arrays for parent,
    type and offsets, plus the normalized search text. 2.6M names take ~320 MB packed against
    ~1.7 GB as ObjectNodes, which crashed the tab. It lives in a **worker**
    (`src/app/store/catalogWorker.ts`), which loads and saves it and answers searches; the page
    keeps only the count, the time it was listed and the ≤200 hits it shows (page heap ~20 MB at
    2.6M names). BigQuery packs its listing a page (10,000 rows) at a time as it arrives (`CatalogBuilder`), so
    no full object list exists even while listing. Holding a region's pages until it was fully
    read crashed the tab on a real 2.5M-name account. Measured on that account: 2,542,191 names
    listed in ~3 min, peak heap 455 MB, with the old code still climbing past 660 MB when stopped.
    **Searching during the first listing:** every 10 s the driver hands over a snapshot of what
    it has (`CatalogBuilder.snapshot()`, via `listAllObjects(signal, onProgress)`), which the
    worker holds unsaved (`op: "partial"`). Searches run on it, and the foot says "Still listing ·
    N names so far". A miss says "No match in the N names listed so far. Still listing…",
    never "nothing matches". A refresh over a saved list keeps searching the saved one until the
    new list is complete. Results for the text before stay dimmed with "searching…" until the
    new ones arrive. Saved lists from before the packed form are
    listed again. Once that list exists, a search shows
    only its results, under **In the database**; the tree hides until the search is cleared.
    Matching:
    - Words split at spaces, any case, `-` and `_` alike (pasted UUIDs find underscored names).
    - A word without dots must appear somewhere in the object's path (project, dataset, name).
    - A dotted word (`events.<uuid>.pro`) reads left to right along the path: each part in the
      same level as the part before or a deeper one, so `.pro` after a dataset id never matches
      the project before it.
    - Each match comes back once, at the shallowest place that holds every word: a project whose
      name matches is one result (not each of its tables), a client UUID gives each dataset named
      with it, a table name gives each copy. At most 200, and the list says when it stopped.
    - When nothing contains the words as typed, letters in order within one name count instead
      (as in the tree): `acme-adhoc` finds acme-bq-adhoc.
    Results are grouped under a plain heading per project / dataset (parent faint, name in the
    accent colour; long names wrap). A matched project lists its datasets, which expand in place;
    a matched dataset lists its tables (first 50, then a count). Words are highlighted where they
    match, `-`/`_` alike. Tables open like tree nodes; headings aren't clickable; the search stays
    until Esc or ✕. Speed at 2.6M names, in the worker: 55–80 ms for a search, ~120 ms when nothing
    matches, ~225 ms for the letters-in-order fallback (worked out once per distinct parent, then
    only leftover letters per name). Typing never waits on it. Engines without a saved list keep the tree's filter.
  - **Folder names in paths:** tree paths can hold folders that aren't SQL names (Postgres
    `[schema, "tables", name]`, SQLite `["tables", name]`). Each driver says which parts are folders
    (`Driver.groupIndexes`), so a table opened before the tree has loaded its folder (from
    Favorites, a restored tab or a link) still queries `"schema"."name"`. The tree's own node types
    are the fallback for drivers that don't say.
  - **Favorites:** tables, views and other openable objects, and also databases / projects,
    schemas and datasets, get a star (click it, or F on the focused row), in the tree and in the
    search results. Starred items move out of the tree into a **Favorites** block at the top of
    the Schema pane, as ordinary tree rows: a starred table opens, a starred project or dataset
    expands in place. While anything is typed in the search box the Favorites block hides and
    starred items show in their usual place, so the search finds them like anything else. The list is listed again in the
    background when the connection opens and the saved one is over an hour old (the old one
    answers meanwhile), and by **Refresh** under the hits, next to "N names · listed 5 min ago".
    Matching: the text splits into terms at spaces and dots, every term must appear in
    `parent.name`, and `-` matches `_` (BigQuery dataset names can't hold `-`, but people paste
    UUIDs with them). Up to 200 hits.
    Listing per engine: BigQuery lists each visible project's datasets (billing project first,
    then the connection's **Other projects**, then the project list; all of them, 6 projects at a time), and runs one
    `region-<location>.INFORMATION_SCHEMA.TABLES` query per location the project's datasets use
    (a normal query job under the cost guard; BigQuery bills a small minimum for each). That view needs project-wide rights; where it's denied (only some datasets shared with you), the project's datasets in that region are listed one by one with `tables.list` instead. A region query that fails after some pages keeps what it got and adds a note ("listing stopped after N tables"), since the fallback would list those tables twice.
    Postgres `pg_class`, ClickHouse `system.tables`, DuckDB `duckdb_tables()`/`duckdb_views()`,
    SQLite `sqlite_schema`. Redis and data files have no list. Places the listing couldn't reach (a project it can't read) are skipped quietly; during a refresh an empty result says "No match in the saved names. Still refreshing…".
    BigQuery's project list leaves out projects where only some datasets are shared with you;
    the connection's **Other projects** field (`options.extraProjects`) adds them to the tree
    and the list. With a billing project set, the tree and the search show only that project
    and the Other projects, and the project list isn't read at all; **Show all my projects**
    (`options.allProjects`) lists every project the account can see. With no billing project,
    every visible project is listed, as before. Scoped to a single project, the tree starts inside it
    (`Driver.rootPath`), so datasets are the first level and a star on the project itself isn't
    shown. The saved search list records which projects it covers (`Driver.catalogScope`), and
    a list made for other projects is redone instead of searched.
    The loaded items and open branches are cached per connection (IndexedDB `schemaCache`), so
    reopening a connection shows the last list at once. The root and the open branches then
    reload in the background and replace what's cached; folded branches load fresh when opened.
    Deleting the connection drops its cache.
  - **Collections**: named queries in collections and folders (§3.14).
  - **Workflows**: multi-step pipelines (§3.15).
  - **History**: every statement you ran, searchable, with time, duration and rows, and a **Save** button per row.
- Bottom: **+** (new table, view or query), and a **schema / database picker** (`public ⇕`).

**Centre pane**
- A tab row with **back/forward** (`⌘[` `⌘]`) through tables you've visited, the current table
  name, and a split button that shows two tables side by side.
- **SQL autocomplete** (query tabs and the file sheet's SQL panel, `src/app/lib/completion.ts`):
  a list opens at the caret as you type a name. A bare word offers keywords, functions,
  schemas, tables, and the columns of tables already in `FROM`/`JOIN`. `schema.` lists that
  schema's tables and views. `table.` or `alias.` (from `FROM t AS a`) lists its columns with
  their types. ↑/↓ move, Enter or Tab inserts (names are quoted when needed), Esc closes, and
  `⌃Space` opens the list on demand. Nothing is suggested inside strings or comments. Names come
  from the same tree the left pane lists (group nodes are skipped) and `describe`, cached per tab.
- **Filter rows**, toggled with `⌘F`. Each row is `☑ [column ▾] [operator ▾] [value]` with `−`/`+`.
  - The checkbox turns that condition on or off without deleting it.
  - **✕** at the end of the footer, or `Esc` inside the bar, hides it (as `⌘F` does). Applied conditions stay applied.
  - The column list starts with **Raw SQL**, for a free `WHERE` expression.
  - Operators: `=`, `≠`, `<`, `>`, `≤`, `≥`, `contains`, `starts with`, `in`, `between`, `is null`, `is not null`.
  - **Apply** runs one condition, **Apply All** (`⌘↵`) runs all of them joined with AND. The `▾` beside it switches to OR.
  - **Clear** removes them all. **SQL** shows the generated query in a query tab.
- A shortcut hint line: `Show: ⌘F  Insert: ⌘I  Remove: ⌘⌫  Apply All: ⌘↵`. **Export** saves the current result as CSV, JSON or SQL.
- **Grid:**
  - row numbers; the selected row is highlighted and the selected cell outlined
  - sticky header; drag its edge to resize, drag the header to reorder
  - clicking a header opens its menu instead of sorting:
    - **Sort A → Z / Z → A**, worded for the column type (1 → 9, oldest first, false first). It sorts by that column only, and the current direction is ticked.
    - **Clear sort**.
    - **Filter this column…** adds a condition on the column to the filter bar (a WHERE box in file sheets).
    - **Value counts** lists each value with its count, its share and a bar, most common first (top 100, then "and N other values"). Clicking a value filters by it. The counts are kept per column, so reopening shows them at once with "N min ago". The panel's ↻ counts again, and so do a new filter or the tab's Refresh.
    - **Copy column name** and **Fit width**.
  - ⇧-click on a header still adds that column to the sort without opening the menu
  - Table tabs count in the database: one `GROUP BY` over the rows the current filter matches. If the engine can't group the column (BigQuery STRUCT, ARRAY or JSON), the loaded rows are counted instead and the note says so. File sheets, query results and workflow steps always count their loaded rows.
  - the corner button resets column widths
- **Foreign keys:** cells show a small **→**. Click it to open the referenced row (in the same tab;
  `⌥`-click opens a new tab), and **back** returns.
- Bottom bar:
  - **Data / Structure / Index** tabs (plus **Definition** on a view: its SQL from describe's
    `ddl`, with Copy and Open in query tab), and **+** for a new query tab
  - "1 of 200 rows selected"
  - quick search in the loaded rows (🔍)
  - row-count options (⊜): page size 200, 500, 1000, or all
  - previous/next page arrows

**Right pane: Details** (toggle `⌘⌥R`)
- Shows the selected row as a vertical form. There's one field per column, with its name and type on
  the right (`uuid`, `jsonb`, `timestamptz`).
- A search box filters the fields, which helps on wide tables.
- Each field has a small copy button beside its type. It copies that field's value as shown,
  pending edit included: JSON is copied indented, and NULL copies as an empty string. A check
  shows for a moment after copying.
- Editors fit the type:
  - JSON / `jsonb` is pretty-printed with colours and can be folded
  - `bool` is a TRUE / FALSE / NULL menu
  - enums are a menu of their values
  - timestamps get a date-time picker
  - long text expands
  - foreign keys show **→ table**
- Editing here is the same as editing the cell: the field turns amber and joins the pending ChangeSet.
- With several rows selected, fields that differ show `(multiple values)`. Editing one sets it on all of them.
- **Assistant** tab: asks an LLM to write or explain SQL using this connection's schema. It's **off until
  you add an API key in Settings**, and it never sends row data unless you click "Include selected rows".

**Keys in the grid**

| Action | Keys |
|---|---|
| Edit cell | `Enter` or double-click |
| Insert row / Remove selected rows | `⌘I` / `⌘⌫` |
| Copy selection as TSV / as `INSERT` / as JSON | `⌘C` / `⌘⇧C` / right-click menu |
| Set cell to NULL / to default | right-click menu, or `⌘⇧N` |
| Open foreign key | `⌘→` on the cell |
| Toggle Details pane | `⌘⌥R` |
| Back / forward | `⌘[` / `⌘]` |

### 4.3 File sheet layout
```
┌ ⌂ orders.csv › summary      CSV · 1.2 GB · 9.4M rows  Summary Filter SQL ◨Details┐
├────────────────────────────────────────────────────────────────────────────────┤
│ column_name  column_type  min         max         approx_unique  null_%       │
│ id           BIGINT       1           9400000     9391022        0.0%         │
│ status       VARCHAR      paid        refunded    3              0.0%         │
│ total        DOUBLE       0.5         4999.0      48210          0.2%         │
├────────────────────────────────────────────────────────────────────────────────┤
│ Esc: back · ⌘I: summary · ⌘F: filter · ⌘E: SQL                   3 rows · 41 ms │
└────────────────────────────────────────────────────────────────────────────────┘
```

### 4.4 Views for each kind of source
| Kind | Sidebar | Main views |
|---|---|---|
| Relational (pg, sqlite, duckdb) | schemas → tables / views / functions | Data grid + filter bar, Structure (columns, indexes, FKs, DDL), Query editor |
| Key-value (Redis) | db 0–15, keys grouped by `:` prefix | Key list (SCAN, type, TTL, memory) + value editor per type |
| Warehouse (BigQuery, ClickHouse) | projects/databases → datasets → tables, with partition and size info | Query editor (BigQuery: live dry-run estimate), schema view, job/query history with bytes read |
| File | open files and recent files | Sheet stack, column summary, pivot, SQL over files |

### 4.5 Keyboard map
| Action | Keys |
|---|---|
| Command palette | `⌘K` |
| Open file | `⌘O` |
| Collapse / show the left pane | `⌘\` |
| Show / hide the Details pane | `⌘⌥R` |
| Show / hide the filter rows | `⌘F` |
| Run statement / run all | `⌘↵` / `⌘⇧↵` |
| Stop | `⌘.` |
| Commit / review changes (file sheets: save) | `⌘S` / `⌘⇧P` |
| New / close query tab | `⌥T` / `⌥W` |
| Refresh | `⌘R` (taken inside the app tab) |

---

## 5. Install and distribution

### 5.1 Extension
Chrome Web Store. Also works in Edge, Brave and Arc (same MV3 + native messaging).
Everything except Postgres and Redis works right after installing the extension.

**Stable extension ID.** An unpacked extension's ID normally comes from its folder path, so
moving the repo (or loading `dist/` from somewhere else) gave it a new ID. Chrome then treated it
as a different extension, with empty IndexedDB and storage, and the runner's `allowed_origins`
no longer matched. `public/manifest.json` therefore carries a `key` (the public half of a key
pair), which pins the ID to **`dalbkdjjdgbjhoalobeikhpchkoddnpb`** wherever it is loaded from
and across reloads. Don't change or remove it. Register the dev runner for that ID with
`runner/scripts/dev-install.sh dalbkdjjdgbjhoalobeikhpchkoddnpb`.

**Uninstalling still clears Chrome's storage** for the extension, whatever the ID. That's why
the automatic backup exists (§3.16): with the runner installed, reinstalling offers to restore
from `~/Library/Application Support/dbui/backup.json`.

**Local web page for development and automated testing.** `cd extension && npx vite`, then open
`http://localhost:5173/app.html` (or `#c_demo` for the demo connection). It's the same app page
as the extension. The parts that need `chrome.*` (popup, browser preview rules, the runner,
Chrome sign-in) are off, but the demo driver, BigQuery over REST, files, DuckDB and SQLite all
work. A browser-automation tool can drive this page, which it can't do for a
`chrome-extension://` page. Two dev-only additions (`extension/dev/devServer.ts`, a Vite plugin
with `apply: "serve"`, so never in the extension build):
- `GET /__dev/connections` lists `extension/.dev/connections.json` (untracked, git-excluded: it
  names real projects). Those connections (ids `dev_…`) appear in the app next to the saved ones.
  Their favorites and last-used time are still stored in IndexedDB.
- `GET /__dev/gcloud-token` runs `gcloud auth print-access-token` on this machine for the
  `dev-gcloud` sign-in method. It answers only a `localhost` Host with `Sec-Fetch-Site`
  same-origin or none, so another open site can't take the token. Nothing is written to disk,
  and the page caches the token in memory for 50 minutes.

Example `.dev/connections.json` entry:
`{"id":"dev_bq","name":"BigQuery (gcloud)","driver":"bigquery","env":"dev","readOnly":true,
"createdAt":0,"options":{"projectId":"my-project","auth":{"method":"dev-gcloud","options":{}}}}`

### 5.2 Runner: one click from the extension
The runner is installed once, per macOS user, with no admin password and no brew.

1. You open a Postgres or Redis connection (or turn on a runner-only feature).
   `connectNative` fails with "Specified native messaging host not found", so the tab
   shows the **Install dbui runner** card.
2. You click **Install runner**. The extension calls `chrome.downloads.download()` for the
   signed `dbui-runner-<version>.pkg`, then `chrome.downloads.open()` when it finishes.
3. macOS Installer opens. The package is **per-user only**, so you click Continue → Install
   and never type an admin password.
4. The card's **Check again** button sends `hello`. From now on Chrome starts the runner on every connect.

What the `.pkg` installs, all inside your home folder:

| File | Path |
|---|---|
| Runner binary | `~/Library/Application Support/dbui/dbui-runner` |
| Uninstall script | `~/Library/Application Support/dbui/uninstall.sh` |
| Automatic backup (written later, §3.16) | `~/Library/Application Support/dbui/backup.json`, `backup.prev.json` |
| Chrome manifest | `~/Library/Application Support/Google/Chrome/NativeMessagingHosts/com.dbui.runner.json` |
| Other browsers (if installed) | the same file under `Microsoft Edge/`, `BraveSoftware/Brave-Browser/`, `Arc/User Data/`, `Chromium/` |

```json
{
  "name": "com.dbui.runner",
  "description": "dbui database runner",
  "path": "/Users/<you>/Library/Application Support/dbui/dbui-runner",
  "type": "stdio",
  "allowed_origins": ["chrome-extension://<dbui-extension-id>/"]
}
```

- `path` must be absolute, so the package's `postinstall` script writes the manifests with
  the real home path, for each browser folder it finds.
- Package build: `pkgbuild` + `productbuild` with
  `<domains enable_currentUserHome="true" enable_localSystem="false"/>`, signed with a
  Developer ID Installer certificate and notarized. Without notarization Gatekeeper blocks
  the binary and Chrome only reports "Native host has exited."
- **Updates:** the Web Store doesn't update the runner. If `hello` reports an older
  `protocol` than the extension needs, the card changes to **Update runner** and runs the
  same download-and-open flow.
- **Uninstall:** `uninstall.sh`, also linked from the extension's settings page, removes the
  binary, the manifests and dbui's Keychain items.
- **Developer alternative:** `curl -fsSL https://<dbui-site>/install.sh | sh` does the same
  two steps from a terminal.
- **Windows later:** same flow; the manifest location is a registry key under
  `HKEY_CURRENT_USER`, which needs no admin rights.

---

## 6. Repo layout

```
chrome-db-viewer/
  extension/                 TypeScript, Vite, React
    manifest.config.ts
    src/app/                 app.html UI (sidebar, tabs, grid, editor, sheet stack, drawer)
    src/background.ts        preview redirect rules (the toolbar icon opens src/popup/)
    src/core/                driver interface, ChangeSet, dialects, caches, SecretStore
    src/auth/google/         TokenProviders: chromeIdentity, webAuthFlow, serviceAccount, adcFile, impersonate, pasted
    src/drivers/  duckdb/  files/  sqlite/  bigquery/  clickhouse/  runner/
    tests/                   vitest; reads fixture .sqlite, .duckdb, .csv, .jsonl, .parquet files
  runner/                    C++20, CMake, vcpkg
    CMakeLists.txt  vcpkg.json
    src/main.cpp             framing + router
    src/session.cpp          worker thread, job queue, cancel
    src/drivers/  postgres/  redis/  duckdb/  clickhouse/
    src/google_auth.cpp      ADC, workload identity federation, SA keys from Keychain
    src/ssh_tunnel.cpp  src/secret_store_keychain.mm  src/pager.cpp
    src/backup.cpp           backup.write / backup.read: ~/Library/Application Support/dbui/backup.json (§3.16)
    tests/                   Catch2; docker-compose pg/redis/clickhouse
    packaging/macos/         pkgbuild/productbuild scripts, postinstall, uninstall.sh,
                             host manifest template, notarize script
  design/  DESIGN.md  mockup.html
```

---

## 7. Milestones

| # | Scope | Done when |
|---|---|---|
| M0 | MV3 skeleton (Vite + React), full-page app tab, toolbar popup, CSP/COOP/COEP set, CI build | Extension loads unpacked and opens the app tab |
| M1 | Grid + **DuckDB-WASM** + **file sheets** (CSV/JSONL/Parquet open, sort, filter, summary, sheet stack) | Open a 5 GB CSV and get its column summary without the tab running out of memory |
| M1b | **Browser preview** (§3.12): settings with per-extension checkboxes + permission request, redirect rule, `?src=` loading with Parquet range reads, download prompt, `file://` support; image and video downloads open in the media viewer | Click a `.parquet` link on S3 and see the sheet in about a second; turn the setting off and the same link downloads |
| M2 | **SQLite** and **DuckDB** files, SQL editor (CodeMirror, autocomplete, history), cancel; file sheet editing and save | Query across a `.duckdb` file and two CSVs in one statement |
| M3 | **BigQuery**: Chrome account, web auth flow, service account key, pasted token, impersonation; dry-run cost guard; job history | Same query works signed in three different ways, with the bytes cap enforced |
| M4 | **ClickHouse** over HTTP: streaming, cancel, sidebar, structure | Stream 10M rows from ClickHouse Cloud and cancel mid-query |
| M5 | **dbui-runner**: framing, `hello`, **PostgreSQL**, Keychain, SSH tunnel; per-user `.pkg` + install card | Fresh Mac: click Install runner, connect to pg through a bastion host |
| M6 | ChangeSet editing + review drawer + env tags + read-only mode across drivers | Edit, review and commit rows on pg, SQLite and DuckDB |
| M7 | **Redis** key browser + value editors (runner) | SCAN 1M keys, edit hash/zset values |
| M8 | Runner extras: native DuckDB, ClickHouse native protocol, gcloud ADC, workload identity federation | DuckDB engine "Auto" switches to the runner when it's installed |
| M9 | Export (runner writes files), runner update flow, polish, Web Store listing, OAuth verification | Public beta |
| M10 | **Collections** (§3.14): collections, folders, environments, Jinja templates with `sql`/`ident`/`sql_list` filters, `include`, parameter detection and panel, Rendered tab, History → named query with literal-to-variable, JSON and folder export | Save a History query as a named query with `start_date` turned into a variable, run it in two environments, and see the rendered SQL each time |
| M11 | **Workflows** (§3.15): Query, Transform SQL, Set variables, Export and Assert steps, `ref()` graph, local DuckDB step tables, CTE inlining on the same connection, step cache, combined dry run | A 3-step workflow: BigQuery top ads → Set variables → Postgres lookup by those IDs, re-running only the last step after an edit |
| M12 | **Scripts**: pre-run and post-run scripts on queries, folders and collections (the `db` API, Tests and Console tabs); workflow **Transform: JavaScript** steps; all in the sandboxed page. Collection import/export as a git-friendly folder | A post-run script asserts a row count and sets `top_ids`, the next query uses them, and a script step reshapes JSON into rows |

Everything before M5 needs no runner, so the extension is useful from the first release.

---

## 8. Backlog

| Item | Plan |
|---|---|
| **MongoDB** | Runner driver on `mongo-cxx-driver` (or `libmongoc` to save ~15 MB). Document view (JSON or flattened table), filter as a Mongo query, aggregation pipeline editor; edits become `updateOne({_id}, {$set: …})` inside `withTransaction`. The current mockup already shows this view. |
| **Snowflake** | Default: **SQL API v2** (`POST /api/v2/statements`) straight from the extension, like ClickHouse HTTP. Auth with key-pair JWT (signed with WebCrypto) or OAuth; results arrive in partitions that map onto pages. Host permission requested for `https://<account>.snowflakecomputing.com`. A runner driver (ADBC) only if the SQL API proves too limited. |
| Excel files | `.xlsx` sheets through the DuckDB `excel` extension (runner), or a bundled JS parser in the browser |
| Workflow schedules and write-back | Run a workflow on a schedule (needs the runner or the team gateway to run without a tab open); write a step's result to a warehouse table, dbt `materialized: table` style |
| Python steps | Pyodide in the workflow sandbox, for pandas-style transforms |
| Team gateway | Self-hosted server speaking the runner protocol over WebSocket, for shared connections, SSO and audit |
| Vendor HTTP drivers | Neon serverless Postgres, Supabase, Upstash Redis REST: Postgres/Redis without the runner for those vendors |
| Windows / Linux runner | Same code, registry or `~/.config` manifest location |

## 9. Open questions
- Who owns the Apple Developer certificate ($99/year) for signing and notarizing the runner?
- Who owns the Google OAuth client and goes through app verification for the `bigquery` scope?
- File sheets: is ~500 MB the right cut-off between "load into a temp table" and "query the file in place"?
- ClickHouse: should the grid allow updates and deletes through lightweight `UPDATE`/`DELETE`
  on servers that support them, instead of inserts only?
- Browser preview asks for all-sites access. Will the Web Store review accept
  that for an opt-in feature, or should we ask per site the first time a data link is clicked?
