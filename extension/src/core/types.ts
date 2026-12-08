// Shared contracts between the UI and every driver. See design/DESIGN.md §3.5.
// Drivers live in src/drivers/<name>/ and must only import from src/core.

export type StoreKind = "relational" | "keyvalue" | "warehouse" | "file";

export type DriverId = "duckdb" | "sqlite" | "bigquery" | "clickhouse" | "postgres" | "redis" | "file";

export type Env = "local" | "dev" | "staging" | "production";

export interface Capabilities {
  kind: StoreKind;
  transactions: boolean;
  editableRows: boolean;
  costEstimate: boolean;
  cancel: boolean;
}

export interface ConnectionConfig {
  id: string;
  name: string;
  driver: DriverId;
  env: Env;
  readOnly: boolean;
  /** Driver-specific settings: host, port, database, url, file handle id, auth method … */
  options: Record<string, unknown>;
  /** Key for the secret in SecretStore; never the secret itself. */
  secretRef?: string;
}

/** Path of an object in the sidebar tree, outermost first, e.g. ["public", "tables", "orders"]. */
export type ObjectPath = string[];

export type ObjectType =
  | "database" | "schema" | "group" | "table" | "view" | "materialized_view"
  | "function" | "dictionary" | "dataset" | "key" | "file";

export interface ObjectNode {
  path: ObjectPath;
  name: string;
  type: ObjectType;
  hasChildren: boolean;
  /** Short right-aligned hint in the tree: row count, size, key type … */
  meta?: string;
}

export interface Column {
  name: string;
  /** Type name as the source reports it (int8, jsonb, UInt64, STRING …). */
  type: string;
  nullable: boolean;
  primaryKey?: boolean;
  default?: string | null;
  /** "table.column" this column references. */
  references?: string;
  /** Allowed values for enum-like columns, used by the Details pane. */
  enumValues?: string[];
}

export interface Index {
  name: string;
  columns: string[];
  unique: boolean;
  primary: boolean;
  definition?: string;
}

export interface TableSchema {
  path: ObjectPath;
  columns: Column[];
  indexes: Index[];
  ddl?: string;
  /** Free-form facts shown in the Structure tab: engine, partition key, TTL, size … */
  info?: Record<string, string>;
}

/**
 * Cell values crossing the driver boundary. 64-bit integers, decimals and timestamps are
 * strings so they never lose precision; JSON columns are parsed values.
 */
export type Cell = string | number | boolean | null | unknown[] | { [k: string]: unknown };

export interface ResultPage {
  /** Present on the first page of a result set. */
  columns?: Column[];
  rows: Cell[][];
  /** 0-based page number within this result set. */
  seq: number;
}

export interface ExecuteSummary {
  rowCount: number;
  ms: number;
  /** For statements that don't return rows. */
  affectedRows?: number;
  bytesProcessed?: number;
  message?: string;
}

/** One statement of a script run: its text and what it returned. */
export interface ScriptResult {
  sql: string;
  columns: Column[];
  rows: Cell[][];
  summary: ExecuteSummary;
}

/**
 * Driver.listAllObjects: the objects, and notes on what couldn't be listed. A driver that can
 * list millions (BigQuery) returns them `packed` instead (src/core/catalog.ts), built as it goes,
 * so no full ObjectNode list exists at any point.
 */
export interface ObjectCatalog {
  objects?: ObjectNode[];
  packed?: import("./catalog").PackedCatalog;
  notes?: string[];
}

export interface Statement {
  sql: string;
  params?: Cell[];
  pageSize?: number;
  /** Driver-specific: query_id for ClickHouse, maximumBytesBilled for BigQuery … */
  options?: Record<string, unknown>;
}

export interface CostEstimate {
  bytes: number;
  usd?: number;
  note?: string;
}

/** A pending edit. Rows are identified by their primary-key values. */
export type Change =
  | { type: "update"; table: ObjectPath; key: Record<string, Cell>; column: string; value: Cell; old: Cell }
  | { type: "insert"; table: ObjectPath; values: Record<string, Cell> }
  | { type: "delete"; table: ObjectPath; key: Record<string, Cell> };

export interface ChangeSet {
  changes: Change[];
}

export interface ApplyResult {
  applied: number;
  ms: number;
  /** Statements that ran, for the history log. */
  statements: string[];
}

export class DriverError extends Error {
  constructor(message: string, public code?: string, public detail?: unknown) {
    super(message);
    this.name = "DriverError";
  }
}

export interface Driver {
  readonly id: DriverId;
  capabilities(): Capabilities;
  connect(cfg: ConnectionConfig, signal?: AbortSignal): Promise<{ serverVersion?: string }>;
  disconnect(): Promise<void>;
  listObjects(parent: ObjectPath, signal?: AbortSignal): Promise<ObjectNode[]>;
  describe(path: ObjectPath, signal?: AbortSignal): Promise<TableSchema>;
  /**
   * Which parts of an object path are tree folders ("tables", "views") rather than SQL names,
   * so a table's SQL name can be built before the tree has loaded (a favorite, a restored tab).
   */
  groupIndexes?(path: ObjectPath): number[];
  /**
   * Where the tree starts, when not at the top: BigQuery scoped to one project starts inside it,
   * so its datasets are the first level. Paths keep the full form.
   */
  rootPath?(): ObjectPath;
  /** Changes when the set of objects listAllObjects covers changes, so a saved list is redone. */
  catalogScope?(): string;
  /**
   * Every table and view (and, for BigQuery, dataset) in the database, including branches the
   * sidebar hasn't loaded, for the schema search to filter locally. Paths match listObjects'
   * paths, so a hit opens like a tree node; `meta` says where it lives. Drivers without a
   * catalog to list leave it out.
   */
  listAllObjects?(signal?: AbortSignal, onProgress?: (partial: import("./catalog").PackedCatalog) => void): Promise<ObjectCatalog>;
  /**
   * Streams result pages. The generator's return value is the summary.
   * Aborting the signal must stop the work on the server, not just the stream.
   */
  execute(stmt: Statement, signal?: AbortSignal): AsyncGenerator<ResultPage, ExecuteSummary, void>;
  estimate?(stmt: Statement, signal?: AbortSignal): Promise<CostEstimate>;
  /**
   * Runs several statements as one script (BigQuery: DECLARE/SET variables live only inside one
   * job) and returns each statement's result, in order. Drivers without scripts leave it out.
   */
  runScript?(stmt: Statement, signal?: AbortSignal): Promise<ScriptResult[]>;
  apply(changes: ChangeSet, signal?: AbortSignal): Promise<ApplyResult>;
  /** SQL dialect used by the editor and the ChangeSet → SQL preview. */
  readonly dialect: SqlDialect;
}

export interface SqlDialect {
  name: "postgres" | "sqlite" | "duckdb" | "clickhouse" | "bigquery" | "redis";
  quoteIdent(name: string): string;
  /** Literal for display in previews only. Drivers must use parameters when executing. */
  literal(value: Cell): string;
}

/**
 * Most rows a result grid keeps in the tab. A query without a LIMIT could otherwise stream
 * millions of rows into the page until Chrome kills it ("Aw, Snap!", out of memory).
 */
export const RESULT_ROW_LIMIT = 100_000;

/** The summary message for a result stopped at `limit` rows. */
export function rowLimitMessage(limit: number): string {
  return `stopped at the first ${limit.toLocaleString("en-US")} rows; add a LIMIT or narrow the query`;
}

/**
 * Drains a driver's execute() into memory. With `maxRows`, stops reading after that many rows
 * (the driver's generator is closed, which stops the query) and says so in summary.message.
 */
export async function collect(
  gen: AsyncGenerator<ResultPage, ExecuteSummary, void>,
  maxRows?: number,
): Promise<{ columns: Column[]; rows: Cell[][]; summary: ExecuteSummary; truncated?: boolean }> {
  const started = Date.now();
  let columns: Column[] = [];
  const rows: Cell[][] = [];
  for (;;) {
    const next = await gen.next();
    if (next.done) return { columns, rows, summary: next.value };
    if (next.value.columns) columns = next.value.columns;
    for (const r of next.value.rows) rows.push(r);
    if (maxRows !== undefined && rows.length >= maxRows) {
      rows.length = maxRows;
      await gen.return(undefined as never).catch(() => undefined);
      return { columns, rows, truncated: true, summary: { rowCount: maxRows, ms: Date.now() - started, message: rowLimitMessage(maxRows) } };
    }
  }
}
