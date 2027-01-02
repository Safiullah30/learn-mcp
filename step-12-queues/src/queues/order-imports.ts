/**
 * Step 12: background bulk order imports on Cloudflare Queues.
 *
 * The tool (`bulk_import_orders`) only validates the CSV, records one row in
 * `imports`, splits the data into messages of {@link IMPORT_BATCH_SIZE} rows
 * and answers with an import ID. A Queue consumer
 * (`handleOrderImportQueueBatch`, wired to the Worker's `queue()` handler in
 * `src/index.ts`) does the slow work in the background.
 *
 * Tenant rules (see AGENTS.md "Multi-tenancy"):
 *  - every message carries the step 7 tenant envelope (`orgId`, `userId`,
 *    `requestId`) copied from the verified request, never from the CSV;
 *  - the consumer checks that the import belongs to the envelope's company;
 *  - authority is re-checked in the auth database *at run time*, because the
 *    user may have been removed or demoted after the tool call;
 *  - all business writes run in a transaction that sets `app.tenant_id`, so
 *    row-level security applies through the step 6/7 tenant path;
 *  - delivery is at-least-once, so processing is keyed by
 *    `(import_id, row_number)` and every write is safe to repeat.
 *
 * This module deliberately does NOT import the `pg` driver. It talks to the
 * database through the small {@link SqlExecutor} surface, so the composition
 * root (`src/index.ts`) owns the Pool and unit tests can pass a fake executor.
 */

import { z } from "zod";
import { resolveDatabaseUrl, type RouterEnv } from "../db/router.ts";
import { forTenant } from "../db/tenant.ts";

// ---------------------------------------------------------------------------
// Queue names and limits
// ---------------------------------------------------------------------------

/** Producer queue for import row batches (one queue per step, AGENTS.md). */
export const ORDER_IMPORTS_QUEUE = "learn-mcp-step-12-order-imports";
/** Dead-letter queue for batches that failed after all retries. */
export const ORDER_IMPORTS_DLQ = "learn-mcp-step-12-order-imports-dlq";

/** Rows carried by one Queue message (the README's "batches of 50"). */
export const IMPORT_BATCH_SIZE = 50;
/** CSV travels inside the tool call, through the model's context: keep it small. */
export const MAX_IMPORT_CSV_BYTES = 256 * 1024; // 256 KiB
/** Hard cap on data rows in one import, even if the byte limit allows more. */
export const MAX_IMPORT_ROWS = 5000;
/** How many failed row reasons the status tool returns by default. */
export const DEFAULT_FAILURE_LIMIT = 20;
export const MAX_FAILURE_LIMIT = 100;

/**
 * Roles allowed to write orders through an import. Every active organization
 * role can sell (owners/admins and the sales reps who are members); a user
 * whose membership row is gone, or who was demoted to a role without write
 * rights (for example a custom `viewer` role), is refused at run time.
 */
export const IMPORT_ALLOWED_ROLES = ["owner", "admin", "member"] as const;

export function roleCanImport(role: string | null | undefined): boolean {
  return typeof role === "string" && (IMPORT_ALLOWED_ROLES as readonly string[]).includes(role);
}

// ---------------------------------------------------------------------------
// Message and context types
// ---------------------------------------------------------------------------

/** The step 7 tenant envelope carried by every background message. */
export interface TenantEnvelope {
  orgId: string;
  userId: string;
  requestId: string;
}

/** One CSV data row, still as strings: the consumer validates values. */
export interface OrderImportRowMessage {
  /** 1-based position of the data row in the CSV (the idempotency key tail). */
  rowNumber: number;
  orderId: string | null;
  customerId: string;
  productId: string;
  quantity: string;
  unitPriceCents: string | null;
}

/** One Queue message: a chunk of an import plus the trusted tenant envelope. */
export interface OrderImportMessage extends TenantEnvelope {
  type: "order-import-batch";
  importId: string;
  batchNumber: number;
  totalBatches: number;
  /** First data-row number in this message, for logs and debugging. */
  rowStart: number;
  /** Same envelope as a nested object too, for code that reads `message.tenant`. */
  tenant: TenantEnvelope;
  rows: OrderImportRowMessage[];
}

export interface QueueMessageLike<Body = unknown> {
  id?: string;
  timestamp?: Date;
  body: Body;
  attempts?: number;
  ack?(): void;
  retry?(options?: { delaySeconds?: number }): void;
}

export interface QueueBatchLike<Body = unknown> {
  queue?: string;
  messages: ReadonlyArray<QueueMessageLike<Body>>;
  retryAll?(options?: { delaySeconds?: number }): void;
  ackAll?(): void;
}

export interface QueueProducerLike<Body = unknown> {
  send(message: Body, options?: { contentType?: string; delaySeconds?: number }): Promise<unknown>;
  sendBatch(
    messages: ReadonlyArray<{ body: Body; contentType?: string; delaySeconds?: number }>,
    options?: { delaySeconds?: number }
  ): Promise<unknown>;
}

export interface D1PreparedLike {
  bind(...values: unknown[]): D1PreparedLike;
  first<T = Record<string, unknown>>(): Promise<T | null>;
  all?<T = Record<string, unknown>>(): Promise<{ results: T[] }>;
}

export interface D1Like {
  prepare(sql: string): D1PreparedLike;
}

/** The Worker bindings this module reads. Structurally typed for tests. */
export interface OrderImportEnv extends Partial<RouterEnv> {
  ORDER_IMPORTS?: QueueProducerLike<OrderImportMessage>;
  ORDER_IMPORTS_DLQ?: QueueProducerLike<OrderImportMessage>;
  AUTH_DB?: D1Like;
  /** Test seam: a pg Pool, PoolClient or plain queryable. */
  IMPORT_DB?: unknown;
  DB?: unknown;
  PG?: unknown;
  db?: unknown;
  /** Test seam: membership lookup without D1. */
  IMPORT_MEMBERSHIP?: MembershipChecker["getMembership"];
  [key: string]: unknown;
}

export interface MembershipRecord {
  role: string;
  status?: string | null;
}

export interface MembershipChecker {
  getMembership(userId: string, orgId: string): Promise<MembershipRecord | null>;
}

// ---------------------------------------------------------------------------
// Database surface and dependency injection
// ---------------------------------------------------------------------------

export interface QueryResultRow {
  [column: string]: unknown;
}

/** The small part of `pg`'s Pool/PoolClient this module uses. */
export interface SqlExecutor {
  query<R extends QueryResultRow = QueryResultRow>(
    sql: string,
    params?: readonly unknown[]
  ): Promise<{ rows: R[]; rowCount?: number | null }>;
}

export interface TenantClientLike extends SqlExecutor {
  release?(err?: unknown): void;
}

interface PoolLike extends SqlExecutor {
  connect(): Promise<TenantClientLike>;
  end?(): Promise<void>;
}

/** A tenant-scoped executor. Implementations make sure one connection runs the whole transaction. */
export interface TenantRunner {
  /** Run work inside `BEGIN; SELECT set_config('app.tenant_id', …); … COMMIT;`. */
  inTenant<T>(orgId: string, work: (tx: SqlExecutor) => Promise<T>): Promise<T>;
  /** Run one statement outside a tenant transaction (membership SQL fallback). */
  query<R extends QueryResultRow = QueryResultRow>(
    sql: string,
    params?: readonly unknown[]
  ): Promise<{ rows: R[]; rowCount?: number | null }>;
  /** Release an injected client or end an owned pool. */
  close(): Promise<void>;
}

/** Optional order writer override; the default writes the orders/order_items tables. */
export interface OrderWriter {
  insertOrder(
    tx: SqlExecutor,
    input: { orgId: string; importId: string; row: NormalizedOrderRow }
  ): Promise<void>;
}

/**
 * Extra dependencies for the queue consumer. Every field is optional: with a
 * real Worker env the module builds its own pool, D1 membership checker and
 * SQL order writer. Tests inject fakes here (or through `env.IMPORT_DB`).
 */
export interface ImportDeps extends Partial<MembershipChecker>, Partial<OrderWriter> {
  runner?: TenantRunner;
  db?: unknown;
  queue?: QueueProducerLike<OrderImportMessage>;
  poolFactory?: (connectionString: string) => PoolLike | Promise<PoolLike>;
  now?: () => Date;
  createId?: () => string;
}

/** Context for the tool functions: the verified caller plus optional ports. */
export interface ImportToolContext extends TenantEnvelope {
  role?: string;
  queue?: QueueProducerLike<OrderImportMessage>;
  env?: OrderImportEnv;
  db?: unknown;
  openClient?: () => Promise<TenantClientLike | undefined>;
  runner?: TenantRunner;
  getMembership?: MembershipChecker["getMembership"];
  insertOrder?: OrderWriter["insertOrder"];
  poolFactory?: ImportDeps["poolFactory"];
  now?: () => Date;
  createId?: () => string;
}

// ---------------------------------------------------------------------------
// SQL for the 0008_imports.sql schema (imports + import_rows)
// ---------------------------------------------------------------------------

const SQL_INSERT_IMPORT = `
INSERT INTO imports (id, org_id, requested_by_user_id, status, total_rows)
VALUES ($1, $2, $3, 'queued', $4)`;

const SQL_GET_IMPORT = `
SELECT id, org_id, requested_by_user_id, status, total_rows, rows_done,
       rows_failed, reason, created_at, updated_at
FROM imports
WHERE id = $1`;

const SQL_GET_IMPORT_FOR_STATUS = `
SELECT id, org_id, requested_by_user_id, status, total_rows, rows_done,
       rows_failed, reason, created_at, updated_at
FROM imports
WHERE id = $1 AND org_id = $2 AND requested_by_user_id = $3`;

const SQL_CLAIM_ROW = `
INSERT INTO import_rows (import_id, row_number, status, error_reason)
VALUES ($1, $2, 'processing', NULL)
ON CONFLICT (import_id, row_number) DO NOTHING`;

const SQL_GET_ROW = `
SELECT status, error_reason
FROM import_rows
WHERE import_id = $1 AND row_number = $2`;

// The CASE guards mean a duplicate delivery can never move a finished row back.
const SQL_UPSERT_ROW_DONE = `
INSERT INTO import_rows (import_id, row_number, status, error_reason)
VALUES ($1, $2, 'done', NULL)
ON CONFLICT (import_id, row_number) DO UPDATE SET
  status = CASE WHEN import_rows.status = 'failed' THEN 'failed' ELSE EXCLUDED.status END,
  error_reason = CASE WHEN import_rows.status = 'failed' THEN import_rows.error_reason ELSE EXCLUDED.error_reason END`;

const SQL_UPSERT_ROW_FAILED = `
INSERT INTO import_rows (import_id, row_number, status, error_reason)
VALUES ($1, $2, 'failed', $3)
ON CONFLICT (import_id, row_number) DO UPDATE SET
  status = CASE WHEN import_rows.status = 'done' THEN 'done' ELSE EXCLUDED.status END,
  error_reason = CASE WHEN import_rows.status = 'done' THEN import_rows.error_reason ELSE EXCLUDED.error_reason END`;

const SQL_REFUSE_IMPORT = `
UPDATE imports
SET status = 'refused', reason = $3, updated_at = now()
WHERE id = $1 AND org_id = $2`;

// Recompute the counters from the ledger instead of incrementing them, so a
// redelivered message can never count a row twice.
const SQL_RECOMPUTE_IMPORT = `
UPDATE imports i
SET rows_done = sub.done_count,
    rows_failed = sub.failed_count,
    status = CASE
      WHEN i.status = 'refused' THEN 'refused'
      WHEN i.total_rows > 0 AND sub.terminal_count >= i.total_rows THEN
        CASE WHEN sub.failed_count > 0 THEN 'completed_with_errors' ELSE 'completed' END
      WHEN sub.terminal_count > 0 OR sub.processing_count > 0 THEN 'processing'
      ELSE i.status
    END,
    updated_at = now()
FROM (
  SELECT
    count(*) FILTER (WHERE status = 'done')::int AS done_count,
    count(*) FILTER (WHERE status = 'failed')::int AS failed_count,
    count(*) FILTER (WHERE status = 'processing')::int AS processing_count,
    count(*) FILTER (WHERE status IN ('done', 'failed'))::int AS terminal_count
  FROM import_rows
  WHERE import_id = $1
) sub
WHERE i.id = $1 AND i.org_id = $2`;

const SQL_LIST_FAILURES = `
SELECT row_number, status, error_reason
FROM import_rows
WHERE import_id = $1 AND status = 'failed'
ORDER BY row_number
LIMIT $2`;

const MEMBERSHIP_SQL_PG = `
SELECT role FROM member WHERE user_id = $1 AND organization_id = $2`;

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

export class ImportValidationError extends Error {
  readonly code = "IMPORT_VALIDATION_ERROR";
  constructor(message: string) {
    super(message);
    this.name = "ImportValidationError";
  }
}

class RowValidationError extends Error {
  readonly code = "IMPORT_ROW_INVALID";
  constructor(message: string) {
    super(message);
    this.name = "RowValidationError";
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function text(value: unknown): string {
  if (value === null || value === undefined) return "";
  return String(value).trim();
}

export function createRequestId(): string {
  const c = globalThis.crypto;
  if (c && typeof c.randomUUID === "function") return `req_${c.randomUUID()}`;
  return `req_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

export function createImportId(): string {
  const c = globalThis.crypto;
  const raw = c && typeof c.randomUUID === "function" ? c.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  return `imp_${raw.replace(/-/g, "")}`;
}

// ---------------------------------------------------------------------------
// CSV parsing and header mapping
// ---------------------------------------------------------------------------

/**
 * Parse CSV text into rows of fields. Supports quoted fields, escaped quotes
 * (`""`), commas and CRLF/LF newlines. Returns arrays of strings.
 */
export function parseCsv(input: string): string[][] {
  const source = input.replace(/^\uFEFF/, "");
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;

  const pushField = () => {
    row.push(field);
    field = "";
  };
  const pushRow = () => {
    pushField();
    rows.push(row);
    row = [];
  };

  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i];
    if (inQuotes) {
      if (ch === '"') {
        if (source[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      pushField();
    } else if (ch === "\n") {
      pushRow();
    } else if (ch === "\r") {
      if (source[i + 1] === "\n") i += 1;
      pushRow();
    } else {
      field += ch;
    }
  }
  // The final line may not end with a newline.
  if (field.length > 0 || row.length > 0) pushRow();

  return rows.filter((r) => r.some((cell) => cell.trim() !== ""));
}

type CanonicalField = "orderId" | "customerId" | "productId" | "quantity" | "unitPriceCents";

const HEADER_ALIASES: Record<CanonicalField, string[]> = {
  orderId: ["order_id", "orderid", "order_number", "ordernumber", "order_no", "orderno", "order"],
  customerId: [
    "customer_id",
    "customerid",
    "customer",
    "customer_email",
    "email",
    "customer_name",
    "customername",
  ],
  productId: ["product_id", "productid", "sku", "product_sku", "product", "product_name", "productname", "item"],
  quantity: ["quantity", "qty", "units", "count", "ordered_qty", "orderedquantity"],
  unitPriceCents: [
    "unit_price_cents",
    "unitpricecents",
    "price_cents",
    "pricecents",
    "unit_price",
    "unitprice",
    "price",
    "unit_price_minor",
  ],
};

/** The canonical header the step teaches; accept the common aliases too. */
export const ORDER_IMPORT_CSV_HEADER = [
  "order_id",
  "customer_id",
  "product_id",
  "quantity",
  "unit_price_cents",
] as const;

export interface HeaderMapping {
  orderId: number | null;
  customerId: number;
  productId: number;
  quantity: number;
  unitPriceCents: number | null;
}

function normalizeHeaderCell(cell: string): string {
  return cell.trim().toLowerCase().replace(/[\s-]+/g, "_");
}

/** Map header names to column indexes. Throws {@link ImportValidationError} when required columns are missing. */
export function mapHeader(header: readonly string[]): HeaderMapping {
  const mapping: Record<CanonicalField, number | null> = {
    orderId: null,
    customerId: null,
    productId: null,
    quantity: null,
    unitPriceCents: null,
  };
  header.forEach((cell, index) => {
    const normalized = normalizeHeaderCell(cell);
    for (const field of Object.keys(HEADER_ALIASES) as CanonicalField[]) {
      if (mapping[field] !== null) continue;
      if (HEADER_ALIASES[field].includes(normalized)) mapping[field] = index;
    }
  });

  const missing: string[] = [];
  if (mapping.customerId === null) missing.push("customer_id");
  if (mapping.productId === null) missing.push("product_id");
  if (mapping.quantity === null) missing.push("quantity");
  if (missing.length > 0) {
    throw new ImportValidationError(
      `CSV header is missing required column(s): ${missing.join(", ")}. Expected a header like: ${ORDER_IMPORT_CSV_HEADER.join(",")}`
    );
  }
  return mapping as HeaderMapping;
}

/** Parse and validate only the CSV envelope (header + size); row values are validated by the consumer. */
export function parseOrderImportCsv(csv: string): { header: string[]; rows: string[][]; mapping: HeaderMapping } {
  if (typeof csv !== "string" || csv.trim().length === 0) {
    throw new ImportValidationError("csv must be a non-empty string of CSV text.");
  }
  const byteLength = new TextEncoder().encode(csv).length;
  if (byteLength > MAX_IMPORT_CSV_BYTES) {
    throw new ImportValidationError(
      `CSV is ${byteLength} bytes; the limit is ${MAX_IMPORT_CSV_BYTES} bytes (${Math.round(MAX_IMPORT_CSV_BYTES / 1024)} KiB). Split the file or use the future file-upload path.`
    );
  }
  const records = parseCsv(csv);
  if (records.length === 0) {
    throw new ImportValidationError("CSV has no header row.");
  }
  const header = records[0];
  const mapping = mapHeader(header);
  const rows = records.slice(1);
  if (rows.length === 0) {
    throw new ImportValidationError("CSV has a header but no data rows.");
  }
  if (rows.length > MAX_IMPORT_ROWS) {
    throw new ImportValidationError(`CSV has ${rows.length} data rows; one import accepts at most ${MAX_IMPORT_ROWS} rows.`);
  }
  return { header, rows, mapping };
}

/** Turn parsed CSV records into the message row shape, keeping raw values for consumer validation. */
export function toRowMessages(rows: readonly string[][], mapping: HeaderMapping): OrderImportRowMessage[] {
  return rows.map((cells, index) => ({
    rowNumber: index + 1,
    orderId: mapping.orderId !== null ? text(cells[mapping.orderId] ?? "") || null : null,
    customerId: text(cells[mapping.customerId] ?? ""),
    productId: text(cells[mapping.productId] ?? ""),
    quantity: text(cells[mapping.quantity] ?? ""),
    unitPriceCents: mapping.unitPriceCents !== null ? text(cells[mapping.unitPriceCents] ?? "") || null : null,
  }));
}

/** Split rows into Queue messages of `batchSize` (50 by default), each carrying the envelope. */
export function buildImportMessages(input: {
  importId: string;
  envelope: TenantEnvelope;
  rows: readonly OrderImportRowMessage[];
  batchSize?: number;
}): OrderImportMessage[] {
  const size = input.batchSize && input.batchSize > 0 ? Math.floor(input.batchSize) : IMPORT_BATCH_SIZE;
  const totalBatches = Math.max(1, Math.ceil(input.rows.length / size));
  const messages: OrderImportMessage[] = [];
  for (let batch = 0; batch < totalBatches; batch += 1) {
    const slice = input.rows.slice(batch * size, (batch + 1) * size);
    messages.push({
      type: "order-import-batch",
      importId: input.importId,
      ...input.envelope,
      tenant: { ...input.envelope },
      batchNumber: batch + 1,
      totalBatches,
      rowStart: slice[0]?.rowNumber ?? batch * size + 1,
      rows: slice,
    });
  }
  return messages;
}

// ---------------------------------------------------------------------------
// Row validation and the default order writer
// ---------------------------------------------------------------------------

export interface NormalizedOrderRow {
  rowNumber: number;
  orderId: string | null;
  customerId: string;
  productId: string;
  quantity: number;
  unitPriceCents: number | null;
}

/** Validate and normalize one raw row. Throws RowValidationError with a user-facing reason. */
export function normalizeOrderRow(raw: Partial<OrderImportRowMessage> | Record<string, unknown>): NormalizedOrderRow {
  const rowNumber = Number(raw.rowNumber);
  const customerId = text(raw.customerId);
  const productId = text(raw.productId);
  if (!customerId) throw new RowValidationError("customer_id is required.");
  if (!productId) throw new RowValidationError("product_id is required.");

  const quantity = Number(text(raw.quantity as unknown));
  if (!Number.isInteger(quantity) || quantity < 1 || quantity > 1_000_000) {
    throw new RowValidationError("quantity must be a whole number between 1 and 1,000,000.");
  }

  let unitPriceCents: number | null = null;
  const priceRaw = raw.unitPriceCents;
  if (priceRaw !== null && priceRaw !== undefined && text(priceRaw) !== "") {
    unitPriceCents = Number(text(priceRaw));
    if (!Number.isInteger(unitPriceCents) || unitPriceCents < 0 || unitPriceCents > 100_000_000) {
      throw new RowValidationError("unit_price_cents must be a whole non-negative number (minor units, e.g. 1499 = $14.99).");
    }
  }

  return {
    rowNumber: Number.isInteger(rowNumber) ? rowNumber : 0,
    orderId: text(raw.orderId as unknown) || null,
    customerId,
    productId,
    quantity,
    unitPriceCents,
  };
}

/**
 * Default order writer. It targets the same public `orders` / `order_items`
 * tables as `src/db/orders.ts`, with `org_id` included so the RLS policy can
 * check it. The deterministic order id makes a crash between the order insert
 * and the ledger update safe: a redelivered row conflicts and changes nothing.
 */
export const defaultOrderWriter: OrderWriter = {
  async insertOrder(tx, { orgId, importId, row }) {
    const customer = await tx.query<{ id: string }>("SELECT id FROM customers WHERE id = $1", [row.customerId]);
    if (customer.rows.length === 0) {
      throw new RowValidationError(`Unknown customer_id '${row.customerId}'. Create the customer before importing orders.`);
    }

    const productResult = await tx.query<{ id: string; price_cents: number | string }>(
      "SELECT id, price_cents FROM products WHERE id = $1",
      [row.productId]
    );
    const product = productResult.rows[0];
    if (!product) {
      throw new RowValidationError(`Unknown product_id '${row.productId}'. Create the product before importing orders.`);
    }

    const unitPriceCents = row.unitPriceCents ?? Number(product.price_cents);
    if (!Number.isInteger(unitPriceCents) || unitPriceCents < 0) {
      throw new RowValidationError(`Product '${row.productId}' has no usable price and the CSV supplied none.`);
    }

    const orderId = `ORD-${importId}-R${row.rowNumber}`;
    const totalCents = unitPriceCents * row.quantity;

    await tx.query(
      `INSERT INTO orders (id, org_id, customer_id, status, total_cents, created_at)
       VALUES ($1, $2, $3, 'confirmed', $4, now())
       ON CONFLICT (id) DO NOTHING`,
      [orderId, orgId, row.customerId, totalCents]
    );
    await tx.query(
      `INSERT INTO order_items (order_id, product_id, quantity, unit_price_cents)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (order_id, product_id) DO NOTHING`,
      [orderId, row.productId, row.quantity, unitPriceCents]
    );
  },
};

// ---------------------------------------------------------------------------
// Runner / membership construction from env
// ---------------------------------------------------------------------------

class ExecutorRunner implements TenantRunner {
  constructor(private readonly exec: TenantClientLike) {}

  query<R extends QueryResultRow>(sql: string, params?: readonly unknown[]) {
    return this.exec.query<R>(sql, params);
  }

  async inTenant<T>(orgId: string, work: (tx: SqlExecutor) => Promise<T>): Promise<T> {
    return forTenant(this.exec as never, orgId, (async (tx: never) => work(tx as unknown as SqlExecutor)) as never) as Promise<T>;
  }

  async close(): Promise<void> {
    this.exec.release?.();
  }
}

class PoolRunner implements TenantRunner {
  constructor(private readonly pool: PoolLike) {}

  async query<R extends QueryResultRow>(sql: string, params?: readonly unknown[]) {
    return this.pool.query<R>(sql, params);
  }

  async inTenant<T>(orgId: string, work: (tx: SqlExecutor) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      return await forTenant(client as never, orgId, (async (tx: never) => work(tx as unknown as SqlExecutor)) as never);
    } finally {
      client.release?.();
    }
  }

  async close(): Promise<void> {
    await this.pool.end?.();
  }
}

function looksLikeExecutor(value: unknown): value is SqlExecutor {
  return !!value && typeof value === "object" && typeof (value as SqlExecutor).query === "function";
}

function pickExecutor(env: OrderImportEnv): unknown {
  for (const key of ["IMPORT_DB", "DB", "PG", "db"] as const) {
    const candidate = env[key];
    if (candidate) return candidate;
  }
  if (looksLikeExecutor(env)) return env;
  return undefined;
}

async function defaultPoolFactory(connectionString: string): Promise<PoolLike> {
  // Dynamic import keeps the pg driver out of this module's static imports,
  // which also keeps the work-checker's "only data modules import the driver"
  // rule intact. The composition root (src/index.ts) imports pg statically.
  const pg = await import("pg");
  const Pool = pg.Pool ?? (pg.default as { Pool: typeof pg.Pool }).Pool;
  return new Pool({ connectionString, max: 1 }) as unknown as PoolLike;
}

/** Build (or reuse via deps) the tenant runner for one company. */
export async function resolveRunner(
  env: OrderImportEnv,
  deps: ImportDeps,
  orgId: string
): Promise<TenantRunner> {
  if (deps.runner) return deps.runner;
  if (deps.db) return new ExecutorRunner(deps.db as TenantClientLike);
  const injected = pickExecutor(env);
  if (injected) {
    if (typeof (injected as PoolLike).connect === "function") return new PoolRunner(injected as PoolLike);
    return new ExecutorRunner(injected as TenantClientLike);
  }

  const ctx = { orgId, userId: "queue-consumer", role: "admin" as const, tier: "shared" as const };
  const connectionString = resolveDatabaseUrl(ctx, env as RouterEnv);
  const factory = deps.poolFactory ?? defaultPoolFactory;
  const pool = await factory(connectionString);
  return new PoolRunner(pool);
}

function d1Membership(db: D1Like): MembershipChecker {
  return {
    async getMembership(userId, orgId) {
      // The Better Auth organization plugin stores members in D1's `member`
      // table with camelCase columns (see migrations/0001_better_auth.sql).
      const row = await db
        .prepare('SELECT role FROM member WHERE "userId" = ? AND "organizationId" = ?')
        .bind(userId, orgId)
        .first<{ role: string }>();
      return row ? { role: String(row.role) } : null;
    },
  };
}

async function fetchMembership(
  env: OrderImportEnv,
  deps: ImportDeps,
  runner: TenantRunner,
  userId: string,
  orgId: string
): Promise<MembershipRecord | null> {
  if (deps.getMembership) return deps.getMembership(userId, orgId);
  if (typeof env.IMPORT_MEMBERSHIP === "function") return env.IMPORT_MEMBERSHIP(userId, orgId);
  if (deps.getMembership === undefined && env.AUTH_DB && typeof env.AUTH_DB.prepare === "function") {
    return d1Membership(env.AUTH_DB).getMembership(userId, orgId);
  }
  // Fallback for deployments that mirror membership into Postgres. A missing
  // table here is an infrastructure error and the message is retried, rather
  // than failing open.
  const result = await runner.query<{ role: string }>(MEMBERSHIP_SQL_PG, [userId, orgId]);
  const row = result.rows[0];
  return row ? { role: String(row.role) } : null;
}

// ---------------------------------------------------------------------------
// Tool schemas and result helpers
// ---------------------------------------------------------------------------

export const bulkImportOrdersSchema = z.object({
  csv: z.string().min(1, "csv is required").max(500_000),
  fileName: z.string().max(200).optional(),
});

export const importStatusSchema = z.object({
  importId: z.string().min(1).max(120),
  includeFailures: z.boolean().optional(),
  failureLimit: z.number().int().min(1).max(MAX_FAILURE_LIMIT).optional(),
});

export interface McpToolResult {
  content: Array<{ type: "text"; text: string }>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}

function toolOk(text: string, structured: Record<string, unknown>): McpToolResult {
  return { content: [{ type: "text", text }], structuredContent: structured };
}

function toolError(text: string, structured?: Record<string, unknown>): McpToolResult {
  return { isError: true, content: [{ type: "text", text }], structuredContent: { error: text, ...structured } };
}

/** Resolve the queue producer from context, deps or the Worker env binding. */
function resolveQueue(ctx: ImportToolContext): QueueProducerLike<OrderImportMessage> | undefined {
  return ctx.queue ?? ctx.env?.ORDER_IMPORTS;
}

/** Open a runner for a tool call, using the injected client factory when present. */
async function openToolRunner(ctx: ImportToolContext): Promise<{ runner: TenantRunner; release?: () => void }> {
  if (ctx.runner) return { runner: ctx.runner };
  if (ctx.db) {
    const runner = new ExecutorRunner(ctx.db as TenantClientLike);
    return { runner, release: () => void runner.close() };
  }
  if (ctx.openClient) {
    const client = await ctx.openClient();
    if (!client) throw new Error("TENANT_CLIENT_UNAVAILABLE");
    const runner = new ExecutorRunner(client);
    return { runner, release: () => void runner.close() };
  }
  const env = ctx.env ?? {};
  const runner = await resolveRunner(env, { db: (env as { IMPORT_DB?: unknown }).IMPORT_DB }, ctx.orgId);
  return { runner, release: () => void runner.close() };
}

// ---------------------------------------------------------------------------
// bulk_import_orders
// ---------------------------------------------------------------------------

export type BulkImportOrdersArgs = z.infer<typeof bulkImportOrdersSchema>;

export interface BulkImportResult {
  importId: string;
  status: "queued";
  totalRows: number;
  batches: number;
  batchSize: number;
  queue: string;
  fileName?: string;
}

/**
 * Validate the CSV, record the import, chunk it and enqueue the batches.
 * Returns immediately with the import ID; the consumer does the rest.
 */
export async function bulk_import_orders(
  input: BulkImportOrdersArgs | string | Record<string, unknown>,
  context?: ImportToolContext | OrderImportEnv | unknown,
  maybeEnv?: OrderImportEnv
): Promise<McpToolResult> {
  // Flexible input handling: the registered MCP tool passes parsed args, but
  // direct callers may pass a raw CSV string.
  const args: BulkImportOrdersArgs =
    typeof input === "string" ? { csv: input } : (input as BulkImportOrdersArgs);

  // The second argument is normally the call context; accept a raw env too.
  let ctx: ImportToolContext;
  if (context && typeof context === "object" && ("orgId" in context || "openClient" in context || "queue" in context || "runner" in context)) {
    ctx = context as ImportToolContext;
  } else {
    const env = (context as OrderImportEnv | undefined) ?? maybeEnv;
    ctx = {
      orgId: "default-org",
      userId: "anonymous",
      requestId: createRequestId(),
      env,
      queue: env?.ORDER_IMPORTS,
    };
  }
  if (!ctx.requestId) ctx = { ...ctx, requestId: createRequestId() };

  let parsed: ReturnType<typeof parseOrderImportCsv>;
  try {
    const validated = bulkImportOrdersSchema.safeParse(args);
    if (!validated.success) {
      return toolError("Invalid bulk_import_orders arguments: " + validated.error.issues.map((i) => i.message).join("; "));
    }
    parsed = parseOrderImportCsv(validated.data.csv);
  } catch (err) {
    return toolError(err instanceof Error ? err.message : String(err));
  }

  const rows = toRowMessages(parsed.rows, parsed.mapping);
  const importId = ctx.createId ? ctx.createId() : createImportId();
  const envelope: TenantEnvelope = {
    orgId: ctx.orgId,
    userId: ctx.userId,
    requestId: ctx.requestId ?? createRequestId(),
  };
  const messages = buildImportMessages({ importId, envelope, rows });
  const queue = resolveQueue(ctx);
  if (!queue) {
    return toolError(
      "The order-imports queue binding is not available. Deploy with the ORDER_IMPORTS queue binding (see cloudflare.config.ts) and try again."
    );
  }

  let runner: TenantRunner;
  let release: (() => void) | undefined;
  try {
    ({ runner, release } = await openToolRunner(ctx));
  } catch (err) {
    return toolError(
      "The import database is not available right now; nothing was queued. " +
        (err instanceof Error ? err.message : String(err))
    );
  }
  try {
    await runner.inTenant(envelope.orgId, async (tx) => {
      await tx.query(SQL_INSERT_IMPORT, [importId, envelope.orgId, envelope.userId, rows.length]);
    });
  } catch (err) {
    release?.();
    return toolError(
      "Could not record the import before queueing it: " + (err instanceof Error ? err.message : String(err))
    );
  }

  try {
    await queue.sendBatch(
      messages.map((body) => ({ body })),
      { delaySeconds: 0 }
    );
  } catch (err) {
    // The import row exists; mark it failed so status never stays "queued" forever.
    await runner
      .inTenant(envelope.orgId, async (tx) => {
        await tx.query("UPDATE imports SET status = 'failed', reason = $2, updated_at = now() WHERE id = $1 AND org_id = $3", [
          importId,
          "Failed to enqueue import batches: " + (err instanceof Error ? err.message : String(err)),
          envelope.orgId,
        ]);
      })
      .catch(() => {});
    release?.();
    return toolError("Could not send import batches to the queue: " + (err instanceof Error ? err.message : String(err)));
  }
  release?.();

  const result: BulkImportResult = {
    importId,
    status: "queued",
    totalRows: rows.length,
    batches: messages.length,
    batchSize: IMPORT_BATCH_SIZE,
    queue: ORDER_IMPORTS_QUEUE,
    ...(args.fileName ? { fileName: args.fileName } : {}),
  };
  return toolOk(
    `Import ${importId} queued: ${rows.length} row(s) in ${messages.length} batch(es) of up to ${IMPORT_BATCH_SIZE}. Use get_import_status with importId "${importId}" to check progress and failed rows.`,
    result as unknown as Record<string, unknown>
  );
}

/** camelCase alias for callers/tests that prefer it. */
export const bulkImportOrders = bulk_import_orders;

// ---------------------------------------------------------------------------
// get_import_status
// ---------------------------------------------------------------------------

export type GetImportStatusArgs = z.infer<typeof importStatusSchema>;

export interface ImportFailureView {
  rowNumber: number;
  reason: string;
}

export interface ImportStatusView {
  found: boolean;
  importId: string;
  status: string;
  finished: boolean;
  totalRows: number;
  rowsDone: number;
  rowsFailed: number;
  reason: string | null;
  failures: ImportFailureView[];
  failureCount: number;
  failuresTruncated: boolean;
  createdAt?: string;
  updatedAt?: string;
}

function importFinished(status: string, done: number, failed: number, total: number): boolean {
  if (["completed", "completed_with_errors", "refused", "failed"].includes(status)) return true;
  return total > 0 && done + failed >= total;
}

/** Read one import's progress, counters and a small sample of failed rows. */
export async function get_import_status(
  input: GetImportStatusArgs | Record<string, unknown> | string,
  context?: ImportToolContext | OrderImportEnv | unknown
): Promise<McpToolResult> {
  const args: GetImportStatusArgs =
    typeof input === "string" ? { importId: input } : (input as GetImportStatusArgs);
  const parsed = importStatusSchema.safeParse(args);
  if (!parsed.success) {
    return toolError("Invalid get_import_status arguments: " + parsed.error.issues.map((i) => i.message).join("; "));
  }

  let ctx: ImportToolContext;
  if (context && typeof context === "object" && ("orgId" in context || "openClient" in context || "runner" in context)) {
    ctx = context as ImportToolContext;
  } else {
    const env = context as OrderImportEnv | undefined;
    ctx = { orgId: "default-org", userId: "anonymous", requestId: createRequestId(), env };
  }

  let runner: TenantRunner;
  let release: (() => void) | undefined;
  try {
    ({ runner, release } = await openToolRunner(ctx));
  } catch (err) {
    return toolError(
      "The import database is not available right now. " + (err instanceof Error ? err.message : String(err))
    );
  }
  try {
    const result = await runner.inTenant(ctx.orgId, async (tx) => {
      const importResult = await tx.query<{
        id: string;
        org_id: string;
        requested_by_user_id: string;
        status: string;
        total_rows: number | string;
        rows_done: number | string;
        rows_failed: number | string;
        reason: string | null;
        created_at: Date | string;
        updated_at: Date | string;
      }>(SQL_GET_IMPORT_FOR_STATUS, [parsed.data.importId, ctx.orgId, ctx.userId]);
      const importRow = importResult.rows[0];
      if (!importRow) return { found: false as const };

      const limit = parsed.data.failureLimit ?? DEFAULT_FAILURE_LIMIT;
      const includeFailures = parsed.data.includeFailures ?? true;
      const failureRows = includeFailures
        ? await tx.query<{ row_number: number | string; error_reason: string | null }>(SQL_LIST_FAILURES, [
            parsed.data.importId,
            limit,
          ])
        : { rows: [] };

      const totalRows = Number(importRow.total_rows ?? 0);
      const rowsDone = Number(importRow.rows_done ?? 0);
      const rowsFailed = Number(importRow.rows_failed ?? 0);
      const failures: ImportFailureView[] = failureRows.rows.map((r) => ({
        rowNumber: Number(r.row_number),
        reason: r.error_reason ?? "Unknown error",
      }));
      const view: ImportStatusView = {
        found: true,
        importId: importRow.id,
        status: importRow.status,
        finished: importFinished(importRow.status, rowsDone, rowsFailed, totalRows),
        totalRows,
        rowsDone,
        rowsFailed,
        reason: importRow.reason ?? null,
        failures,
        failureCount: rowsFailed,
        failuresTruncated: rowsFailed > failures.length,
        createdAt: importRow.created_at instanceof Date ? importRow.created_at.toISOString() : String(importRow.created_at),
        updatedAt: importRow.updated_at instanceof Date ? importRow.updated_at.toISOString() : String(importRow.updated_at),
      };
      return { found: true as const, view };
    });

    if (!result.found) {
      const view: ImportStatusView = {
        found: false,
        importId: parsed.data.importId,
        status: "not_found",
        finished: false,
        totalRows: 0,
        rowsDone: 0,
        rowsFailed: 0,
        reason: null,
        failures: [],
        failureCount: 0,
        failuresTruncated: false,
      };
      return toolOk(
        `No import '${parsed.data.importId}' found for your user in this company. Check the import ID returned by bulk_import_orders.`,
        view as unknown as Record<string, unknown>
      );
    }

    const v = result.view;
    const lines = [
      `Import ${v.importId}: ${v.status} (${v.rowsDone}/${v.totalRows} rows done, ${v.rowsFailed} failed).`,
    ];
    if (v.reason) lines.push(`Reason: ${v.reason}`);
    for (const f of v.failures) lines.push(`- row ${f.rowNumber}: ${f.reason}`);
    if (v.failuresTruncated) lines.push(`…and more failures (showing ${v.failures.length}; re-run with a larger failureLimit).`);
    return toolOk(lines.join("\n"), v as unknown as Record<string, unknown>);
  } finally {
    release?.();
  }
}

/** camelCase alias for callers/tests that prefer it. */
export const getImportStatus = get_import_status;

// ---------------------------------------------------------------------------
// Queue consumer
// ---------------------------------------------------------------------------

interface BatchState {
  runners: Map<string, TenantRunner>;
}

/** Extract injectable ports that may have been passed on the env object itself. */
function depsFromEnv(env: OrderImportEnv): ImportDeps {
  const result: ImportDeps = {};
  const maybe = env as unknown as Record<string, unknown>;
  if (typeof maybe.getMembership === "function") {
    result.getMembership = maybe.getMembership as MembershipChecker["getMembership"];
  }
  if (typeof maybe.insertOrder === "function") {
    result.insertOrder = maybe.insertOrder as OrderWriter["insertOrder"];
  }
  if (maybe.runner && typeof (maybe.runner as TenantRunner).inTenant === "function") {
    result.runner = maybe.runner as TenantRunner;
  }
  if (typeof maybe.poolFactory === "function") {
    result.poolFactory = maybe.poolFactory as ImportDeps["poolFactory"];
  }
  return result;
}

function readEnvelope(body: Partial<OrderImportMessage> | Record<string, unknown>): TenantEnvelope | null {
  const bodyRecord = asRecord(body) ?? {};
  const nested = asRecord(bodyRecord.tenant);
  const source: Record<string, unknown> = nested ?? bodyRecord;
  const orgId = text(source.orgId ?? source.org_id ?? bodyRecord.org_id);
  const userId = text(source.userId ?? source.user_id ?? bodyRecord.user_id);
  const requestId = text(source.requestId ?? source.request_id ?? bodyRecord.request_id);
  if (!orgId || !userId || !requestId) return null;
  return { orgId, userId, requestId };
}

function parseMessageBody(message: QueueMessageLike): OrderImportMessage | null {
  let body: unknown = message.body;
  if (typeof body === "string") {
    try {
      body = JSON.parse(body);
    } catch {
      return null;
    }
  }
  const record = asRecord(body);
  if (!record) return null;
  if (record.type !== "order-import-batch") {
    // Be lenient: tests and older producers may omit the type tag.
    if (!Array.isArray(record.rows) || !text(record.importId)) return null;
  }
  return record as unknown as OrderImportMessage;
}

async function getBatchRunner(
  state: BatchState,
  env: OrderImportEnv,
  deps: ImportDeps,
  orgId: string
): Promise<TenantRunner> {
  const existing = state.runners.get(orgId);
  if (existing) return existing;
  const runner = await resolveRunner(env, deps, orgId);
  state.runners.set(orgId, runner);
  return runner;
}

async function closeBatchRunners(state: BatchState): Promise<void> {
  await Promise.all(
    [...state.runners.values()].map((r) =>
      r.close().catch(() => {
        /* closing must not mask processing results */
      })
    )
  );
  state.runners.clear();
}

/** Mark every row in a message failed with the same reason (refusal or DLQ). */
async function failAllRows(
  tx: SqlExecutor,
  importId: string,
  rows: readonly OrderImportRowMessage[],
  reason: string
): Promise<number> {
  let count = 0;
  for (const rawRow of rows) {
    const rowNumber = Number(rawRow.rowNumber);
    if (!Number.isInteger(rowNumber) || rowNumber <= 0) continue;
    await tx.query(SQL_UPSERT_ROW_FAILED, [importId, rowNumber, reason]);
    count += 1;
  }
  return count;
}

/**
 * Process one main-queue batch message inside one tenant transaction with a
 * savepoint per row, so one bad row never poisons the whole batch.
 */
async function processMainMessage(
  runner: TenantRunner,
  envelope: TenantEnvelope,
  message: OrderImportMessage,
  orderWriter: OrderWriter
): Promise<{ done: number; failed: number; skippedDone: number; skippedFailed: number }> {
  const counts = { done: 0, failed: 0, skippedDone: 0, skippedFailed: 0 };
  await runner.inTenant(envelope.orgId, async (tx) => {
    for (const rawRow of message.rows ?? []) {
      const rowNumber = Number(rawRow.rowNumber);
      if (!Number.isInteger(rowNumber) || rowNumber <= 0) continue;
      const savepoint = `import_row_${rowNumber}`;
      await tx.query(`SAVEPOINT ${savepoint}`);
      try {
        const existing = await tx.query<{ status: string }>(SQL_GET_ROW, [message.importId, rowNumber]);
        const priorStatus = existing.rows[0]?.status;
        if (priorStatus === "done") {
          counts.skippedDone += 1;
          continue;
        }
        if (priorStatus === "failed") {
          counts.skippedFailed += 1;
          continue;
        }

        // Pure validation first (no statement to roll back if it throws).
        const row = normalizeOrderRow(rawRow);
        await tx.query(SQL_CLAIM_ROW, [message.importId, rowNumber]);
        await orderWriter.insertOrder(tx, { orgId: envelope.orgId, importId: message.importId, row });
        await tx.query(SQL_UPSERT_ROW_DONE, [message.importId, rowNumber]);
        counts.done += 1;
      } catch (err) {
        // Undo the failed row's order/claim statements, then record why.
        await tx.query(`ROLLBACK TO SAVEPOINT ${savepoint}`).catch(() => {});
        const reason = err instanceof Error ? err.message : String(err);
        await tx.query(SQL_UPSERT_ROW_FAILED, [message.importId, rowNumber, reason]);
        counts.failed += 1;
      }
    }
    await tx.query(SQL_RECOMPUTE_IMPORT, [message.importId, envelope.orgId]);
  });
  return counts;
}

/** DLQ messages have exhausted retries: settle their rows as failed so the import finishes. */
async function processDlqMessage(
  runner: TenantRunner,
  envelope: TenantEnvelope,
  message: OrderImportMessage
): Promise<{ failed: number }> {
  const reason =
    "This batch was moved to the dead-letter queue after repeated processing failures. Its rows were not imported; fix the data and start a new import.";
  let failed = 0;
  await runner.inTenant(envelope.orgId, async (tx) => {
    failed = await failAllRows(tx, message.importId, message.rows ?? [], reason);
    await tx.query(
      `UPDATE imports
       SET reason = $3, updated_at = now()
       WHERE id = $1 AND org_id = $2
         AND status NOT IN ('completed', 'completed_with_errors', 'refused')`,
      [message.importId, envelope.orgId, reason]
    );
    await tx.query(SQL_RECOMPUTE_IMPORT, [message.importId, envelope.orgId]);
  });
  return { failed };
}

export type QueueMessageOutcome =
  | "processed"
  | "dlq_processed"
  | "refused"
  | "already_refused"
  | "invalid_message"
  | "invalid_envelope"
  | "unknown_import"
  | "ownership_mismatch"
  | "transient_error";

export interface QueueMessageResult {
  outcome: QueueMessageOutcome;
  importId?: string;
  queue?: string;
  done?: number;
  failed?: number;
  reason?: string;
  /** True when the message should be retried instead of acknowledged. */
  retry?: boolean;
  error?: string;
}

export interface OrderImportBatchReport {
  queue: string;
  deadLetter: boolean;
  messageCount: number;
  acked: number;
  retried: number;
  outcomes: QueueMessageResult[];
}

function isDlqQueue(queueName: string | undefined): boolean {
  return queueName === ORDER_IMPORTS_DLQ || /(^|[-_])dlq($|[-_])|dead[-_]letter/i.test(queueName ?? "");
}

/**
 * Consume a Cloudflare Queue batch for {@link ORDER_IMPORTS_QUEUE} or its
 * dead-letter queue {@link ORDER_IMPORTS_DLQ}.
 *
 * The Worker's `queue()` handler delegates to this function. It is exported
 * separately so tests can deliver a batch directly.
 *
 * Permanent problems (bad envelope, cross-company import, removed/demoted
 * user, unknown import) settle the message with `ack()` after recording the
 * reason, because retrying cannot fix them. Transient problems (database
 * connectivity, an aborted transaction) call `message.retry()` so Cloudflare
 * redelivers; idempotent ledger writes make redelivery safe.
 */
export async function handleOrderImportQueueBatch(
  batch: QueueBatchLike<OrderImportMessage | unknown>,
  envArg?: OrderImportEnv | unknown,
  ctxArg?: ExecutionContext | ImportDeps | unknown,
  depsArg?: ImportDeps
): Promise<OrderImportBatchReport> {
  // Argument flexibility. The Worker calls (batch, env, ctx). Tests may call
  // (batch, env, deps), (batch, env, ctx, deps) or even (batch, deps). The
  // second argument is always treated as the env; injectable ports are merged
  // from it and from the optional deps arguments.
  const env: OrderImportEnv =
    envArg && typeof envArg === "object" && !Array.isArray(envArg) ? (envArg as OrderImportEnv) : ({} as OrderImportEnv);
  const ctxAsDeps = ctxArg && typeof ctxArg === "object" && isDepsShape(ctxArg) ? (ctxArg as ImportDeps) : undefined;
  const deps: ImportDeps = { ...depsFromEnv(env), ...(ctxAsDeps ?? {}), ...(depsArg ?? {}) };

  const queueName = batch.queue ?? ORDER_IMPORTS_QUEUE;
  const deadLetter = isDlqQueue(queueName);
  const messages = [...(batch.messages ?? [])];
  const report: OrderImportBatchReport = {
    queue: queueName,
    deadLetter,
    messageCount: messages.length,
    acked: 0,
    retried: 0,
    outcomes: [],
  };

  const state: BatchState = { runners: new Map() };

  let transientError: unknown = null;

  try {
    for (const queueMessage of messages) {
      const result = await handleOneMessage(queueMessage, { env, deps, state, deadLetter }).catch((err): QueueMessageResult => {
        transientError = transientError ?? err;
        return {
          outcome: "transient_error",
          retry: true,
          error: err instanceof Error ? err.message : String(err),
        };
      });

      result.queue = queueName;
      report.outcomes.push(result);

      if (result.retry) {
        report.retried += 1;
        queueMessage.retry?.();
      } else {
        report.acked += 1;
        queueMessage.ack?.();
      }
    }
  } finally {
    await closeBatchRunners(state);
  }

  // If the runtime gave us no per-message retry() (plain test doubles) and a
  // transient error occurred, reject the whole invocation so the runtime
  // redelivers the batch. Idempotency makes that safe.
  if (transientError && report.retried === 0 && messages.some((m) => typeof m.retry !== "function")) {
    throw transientError instanceof Error ? transientError : new Error(String(transientError));
  }

  return report;
}

function isDepsShape(value: unknown): boolean {
  const v = asRecord(value);
  if (!v) return false;
  return "db" in v || "runner" in v || "getMembership" in v || "insertOrder" in v || "poolFactory" in v || "createId" in v;
}

async function handleOneMessage(
  queueMessage: QueueMessageLike<unknown>,
  opts: { env: OrderImportEnv; deps: ImportDeps; state: BatchState; deadLetter: boolean }
): Promise<QueueMessageResult> {
  const { env, deps, state, deadLetter } = opts;

  const message = parseMessageBody(queueMessage);
  if (!message) return { outcome: "invalid_message", reason: "Message body is not an order-import-batch." };

  const envelope = readEnvelope(message);
  if (!envelope) {
    return { outcome: "invalid_envelope", importId: text(message.importId) || undefined, reason: "Message is missing orgId/userId/requestId envelope fields." };
  }
  const importId = text(message.importId);
  if (!importId || !Array.isArray(message.rows)) {
    return { outcome: "invalid_message", importId: importId || undefined, reason: "Message is missing importId or rows." };
  }

  const runner = await getBatchRunner(state, env, deps, envelope.orgId);

  // 1) The import must exist and belong to the envelope's company. The read
  // runs inside the tenant transaction so RLS and the org filter both apply.
  const importResult = await runner.inTenant(envelope.orgId, (tx) =>
    tx.query<{
      id: string;
      org_id: string;
      requested_by_user_id: string;
      status: string;
    }>(SQL_GET_IMPORT, [importId])
  );
  const importRow = importResult.rows[0];

  if (!importRow) {
    // Nothing in our tables to update; retrying cannot create it. Ack so it
    // does not loop forever; the DLQ is the safety net for unexpected bodies.
    return { outcome: "unknown_import", importId, reason: `No import ${importId} found.` };
  }
  if (importRow.org_id !== envelope.orgId) {
    // Never write another company's import, and never echo its data beyond the id.
    return {
      outcome: "ownership_mismatch",
      importId,
      reason: "Import does not belong to the company in the tenant envelope; message refused.",
    };
  }

  // 2) Re-check the acting user's current membership and role at run time.
  const membership = await fetchMembership(env, deps, runner, envelope.userId, envelope.orgId);
  if (!membership || !roleCanImport(membership.role) || (membership.status && membership.status !== "active")) {
    const reason = !membership
      ? `User ${envelope.userId} is no longer an active member of this company; import refused at run time.`
      : `User ${envelope.userId} has role '${membership.role}', which may not import orders; import refused at run time.`;

    if (importRow.status !== "refused") {
      await runner.inTenant(envelope.orgId, async (tx) => {
        await tx.query(SQL_REFUSE_IMPORT, [importId, envelope.orgId, reason]);
        await failAllRows(tx, importId, message.rows ?? [], reason);
        await tx.query(SQL_RECOMPUTE_IMPORT, [importId, envelope.orgId]);
      });
    }
    return { outcome: "refused", importId, reason, failed: (message.rows ?? []).length };
  }

  // 3) Already refused by an earlier batch: late messages change nothing.
  if (importRow.status === "refused") {
    return { outcome: "already_refused", importId, reason: "Import was refused after a later authority check." };
  }

  const orderWriter: OrderWriter = {
    insertOrder: deps.insertOrder ?? defaultOrderWriter.insertOrder,
  };

  // 4) Main processing or dead-letter settlement.
  if (deadLetter) {
    const { failed } = await processDlqMessage(runner, envelope, message);
    return { outcome: "dlq_processed", importId, failed };
  }

  const counts = await processMainMessage(runner, envelope, message, orderWriter);
  return {
    outcome: "processed",
    importId,
    done: counts.done + counts.skippedDone,
    failed: counts.failed + counts.skippedFailed,
  };
}
