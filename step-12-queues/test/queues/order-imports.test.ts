import { describe, it, expect, vi, beforeEach } from "vitest";

// The worker module pulls in the MCP SDK's AJV validator; use the same mock as
// test/index.test.ts so the suite does not depend on ajv's CJS resolution in
// the Cloudflare pool.
vi.mock("@modelcontextprotocol/sdk/validation/ajv-provider.js", () => ({
  AjvJsonSchemaValidator: class {
    getValidator() {
      return () => true;
    }
  },
}));

// The worker module imports pg statically; mock it the same way test/index.test.ts does.
vi.mock("pg", () => ({
  default: { Pool: class {}, Client: class {} },
  Pool: class {},
  Client: class {},
}));

import {
  bulk_import_orders,
  get_import_status,
  handleOrderImportQueueBatch,
  parseOrderImportCsv,
  mapHeader,
  buildImportMessages,
  ORDER_IMPORTS_QUEUE,
  ORDER_IMPORTS_DLQ,
  IMPORT_BATCH_SIZE,
  type ImportToolContext,
  type OrderImportMessage,
  type QueueMessageLike,
} from "../../src/queues/order-imports.ts";
import worker, { registerStockroomUiAndTools } from "../../src/index.ts";

// ---------------------------------------------------------------------------
// In-memory fake of the tiny SQL surface the queue module uses. It understands
// the imports / import_rows statements from db/migrations/0008_imports.sql.
// ---------------------------------------------------------------------------

interface FakeImportRec {
  id: string;
  org_id: string;
  requested_by_user_id: string;
  status: string;
  total_rows: number;
  rows_done: number;
  rows_failed: number;
  reason: string | null;
}

interface FakeRowRec {
  import_id: string;
  row_number: number;
  status: string;
  error_reason: string | null;
}

class FakeImportDb {
  imports = new Map<string, FakeImportRec>();
  rows = new Map<string, FakeRowRec>();
  releases = 0;
  queries: Array<{ sql: string; params: unknown[] }> = [];

  private key(importId: string, rowNumber: number) {
    return `${importId}:${rowNumber}`;
  }

  release() {
    this.releases += 1;
  }

  async query(sql: string, params: unknown[] = []): Promise<{ rows: Record<string, unknown>[]; rowCount: number }> {
    const s = sql.replace(/\s+/g, " ").trim();
    this.queries.push({ sql: s, params });

    if (/^(BEGIN|COMMIT|ROLLBACK)\b/i.test(s.trim())) return { rows: [], rowCount: 0 };
    if (/ROLLBACK TO SAVEPOINT/i.test(s)) return { rows: [], rowCount: 0 };
    if (/^SAVEPOINT\b/i.test(s.trim())) return { rows: [], rowCount: 0 };
    if (/set_config/i.test(s)) return { rows: [], rowCount: 0 };

    // imports ----------------------------------------------------------------
    if (/INSERT INTO imports/i.test(s)) {
      const [id, orgId, userId, total] = params as [string, string, string, number];
      this.imports.set(id, {
        id,
        org_id: orgId,
        requested_by_user_id: userId,
        status: "queued",
        total_rows: total,
        rows_done: 0,
        rows_failed: 0,
        reason: null,
      });
      return { rows: [], rowCount: 1 };
    }

    if (/INSERT INTO import_rows/i.test(s)) {
      const [importId, rowNumber] = params as [string, number, string?];
      const key = this.key(importId, rowNumber);
      const existing = this.rows.get(key);
      if (/['"]processing['"]/.test(s)) {
        if (!existing) {
          this.rows.set(key, { import_id: importId, row_number: rowNumber, status: "processing", error_reason: null });
        }
        return { rows: [], rowCount: existing ? 0 : 1 };
      }
      if (params.length === 3) {
        // failed upsert with guard that never overwrites done rows
        const reason = params[2] as string;
        if (existing && existing.status === "done") return { rows: [], rowCount: 1 };
        this.rows.set(key, {
          import_id: importId,
          row_number: rowNumber,
          status: "failed",
          error_reason: reason,
        });
        return { rows: [], rowCount: 1 };
      }
      // done upsert with guard that never overwrites failed rows
      if (existing && existing.status === "failed") return { rows: [], rowCount: 1 };
      this.rows.set(key, { import_id: importId, row_number: rowNumber, status: "done", error_reason: null });
      return { rows: [], rowCount: 1 };
    }

    if (/SELECT status, error_reason FROM import_rows/i.test(s)) {
      const [importId, rowNumber] = params as [string, number];
      const row = this.rows.get(this.key(importId, rowNumber));
      return { rows: row ? [row as unknown as Record<string, unknown>] : [], rowCount: row ? 1 : 0 };
    }

    if (/FROM import_rows[\s\S]*status = 'failed' ORDER BY row_number LIMIT/i.test(s)) {
      const [importId, limit] = params as [string, number];
      const out = [...this.rows.values()]
        .filter((r) => r.import_id === importId && r.status === "failed")
        .sort((a, b) => a.row_number - b.row_number)
        .slice(0, limit)
        .map((r) => ({ row_number: r.row_number, status: r.status, error_reason: r.error_reason }));
      return { rows: out, rowCount: out.length };
    }

    if (/rows_done = sub\.done_count/.test(s)) {
      const [importId] = params as [string];
      const rec = this.imports.get(importId);
      if (rec) {
        const mine = [...this.rows.values()].filter((r) => r.import_id === importId);
        const done = mine.filter((r) => r.status === "done").length;
        const failed = mine.filter((r) => r.status === "failed").length;
        const processing = mine.filter((r) => r.status === "processing").length;
        const terminal = done + failed;
        rec.rows_done = done;
        rec.rows_failed = failed;
        if (rec.status !== "refused") {
          if (rec.total_rows > 0 && terminal >= rec.total_rows) {
            rec.status = failed > 0 ? "completed_with_errors" : "completed";
          } else if (terminal > 0 || processing > 0) {
            rec.status = "processing";
          }
        }
      }
      return { rows: [], rowCount: 1 };
    }

    if (/SET status = 'refused'/.test(s)) {
      const [importId, orgId, reason] = params as [string, string, string];
      const rec = this.imports.get(importId);
      if (rec && rec.org_id === orgId) {
        rec.status = "refused";
        rec.reason = reason;
      }
      return { rows: [], rowCount: 1 };
    }

    if (/status NOT IN \('completed'/.test(s)) {
      const [importId, orgId, reason] = params as [string, string, string];
      const rec = this.imports.get(importId);
      if (rec && rec.org_id === orgId && !["completed", "completed_with_errors", "refused"].includes(rec.status)) {
        rec.reason = reason;
      }
      return { rows: [], rowCount: 1 };
    }

    if (/FROM imports/i.test(s)) {
      if (/requested_by_user_id = \$3/.test(s)) {
        const [id, orgId, userId] = params as [string, string, string];
        const rec = this.imports.get(id);
        const match = rec && rec.org_id === orgId && rec.requested_by_user_id === userId ? rec : undefined;
        return { rows: match ? [match as unknown as Record<string, unknown>] : [], rowCount: match ? 1 : 0 };
      }
      const [id] = params as [string];
      const rec = this.imports.get(id);
      return { rows: rec ? [rec as unknown as Record<string, unknown>] : [], rowCount: rec ? 1 : 0 };
    }

    return { rows: [], rowCount: 0 };
  }
}

class FakeQueue {
  sent: OrderImportMessage[] = [];
  async send(body: OrderImportMessage) {
    this.sent.push(body);
  }
  async sendBatch(messages: Array<{ body: OrderImportMessage }>) {
    for (const m of messages) this.sent.push(m.body);
  }
}

function csv(rows: string[]): string {
  return ["order_id,customer_id,product_id,quantity,unit_price_cents", ...rows].join("\n");
}

function batchFromMessages(messages: OrderImportMessage[], queueName = ORDER_IMPORTS_QUEUE) {
  const wrapped: QueueMessageLike<OrderImportMessage>[] = messages.map((body, i) => ({
    id: `msg-${i}-${body.importId}`,
    body,
    ack: vi.fn(),
    retry: vi.fn(),
  }));
  return { batch: { queue: queueName, messages: wrapped }, wrapped };
}

function toolContext(db: FakeImportDb, queue: FakeQueue, orgId = "org-a", userId = "u1"): ImportToolContext {
  return { orgId, userId, requestId: "req-test", queue, db };
}

describe("Step 12 order import CSV parsing", () => {
  it("maps the canonical header and common aliases", () => {
    const canonical = mapHeader(["order_id", "customer_id", "product_id", "quantity", "unit_price_cents"]);
    expect(canonical).toMatchObject({ customerId: 1, productId: 2, quantity: 3, unitPriceCents: 4, orderId: 0 });

    const aliased = mapHeader(["Order No", "Customer Email", "SKU", "Qty", "Price"]);
    expect(aliased.customerId).toBe(1);
    expect(aliased.productId).toBe(2);
    expect(aliased.quantity).toBe(3);
    expect(aliased.unitPriceCents).toBe(4);
  });

  it("rejects a header missing required columns and an oversized/empty CSV", () => {
    expect(() => parseOrderImportCsv("order_id,customer_id\nO1,c1")).toThrow(/missing required column/);
    expect(() => parseOrderImportCsv("")).toThrow(/non-empty/);
    expect(() => parseOrderImportCsv("a,b\n1,2")).toThrow(/missing required column/);
  });

  it("chunks rows into batches of 50 carrying the tenant envelope", () => {
    const rows = Array.from({ length: 120 }, (_, i) => ({
      rowNumber: i + 1,
      orderId: null,
      customerId: "c1",
      productId: "p1",
      quantity: "1",
      unitPriceCents: null,
    }));
    const messages = buildImportMessages({
      importId: "imp_x",
      envelope: { orgId: "org-a", userId: "u1", requestId: "r1" },
      rows,
    });
    expect(messages).toHaveLength(3);
    expect(messages[0].rows).toHaveLength(IMPORT_BATCH_SIZE);
    expect(messages[2].rows).toHaveLength(20);
    expect(messages.every((m) => m.orgId === "org-a" && m.userId === "u1" && m.requestId === "r1")).toBe(true);
    expect(messages[0].tenant.orgId).toBe("org-a");
  });
});

describe("Step 12 bulk_import_orders + queue consumer", () => {
  let db: FakeImportDb;
  let queue: FakeQueue;
  let membership: import("vitest").Mock<(userId: string, orgId: string) => Promise<{ role: string } | null>>;
  let writer: import("vitest").Mock<(tx: unknown, input: unknown) => Promise<void>>;

  beforeEach(() => {
    db = new FakeImportDb();
    queue = new FakeQueue();
    membership = vi.fn(async () => ({ role: "member" }));
    writer = vi.fn(async () => {});
  });

  async function bulk(content: string, ctx = toolContext(db, queue)) {
    const result = await bulk_import_orders({ csv: content }, ctx);
    expect(result.isError).toBeFalsy();
    return result.structuredContent as unknown as { importId: string; totalRows: number; batches: number };
  }

  async function deliver(messages: OrderImportMessage[], queueName = ORDER_IMPORTS_QUEUE) {
    const { batch, wrapped } = batchFromMessages(messages, queueName);
    const report = await handleOrderImportQueueBatch(batch, {}, undefined, {
      db,
      getMembership: membership,
      insertOrder: writer,
    });
    return { report, wrapped };
  }

  it("records the import, enqueues batches of 50 and processes a happy-path batch", async () => {
    const info = await bulk(csv(["O1,cust-1,prod-1,2,1500", "O2,cust-1,prod-2,1,2500"]));
    expect(info.totalRows).toBe(2);
    expect(queue.sent).toHaveLength(1);
    expect(queue.sent[0].importId).toBe(info.importId);

    const { report, wrapped } = await deliver(queue.sent);
    expect(report.outcomes[0].outcome).toBe("processed");
    expect(wrapped[0].ack).toHaveBeenCalledTimes(1);
    expect(wrapped[0].retry).not.toHaveBeenCalled();
    expect(writer).toHaveBeenCalledTimes(2);

    const rec = db.imports.get(info.importId)!;
    expect(rec.status).toBe("completed");
    expect(rec.rows_done).toBe(2);
    expect(db.rows.size).toBe(2);

    const status = await get_import_status({ importId: info.importId }, toolContext(db, queue));
    const view = status.structuredContent as unknown as { finished: boolean; rowsDone: number; rowsFailed: number; failures: unknown[] };
    expect(view.finished).toBe(true);
    expect(view.rowsDone).toBe(2);
    expect(view.rowsFailed).toBe(0);
    expect(view.failures).toHaveLength(0);
  });

  it("is idempotent when the same message is delivered twice (at-least-once)", async () => {
    const info = await bulk(csv(["O1,c1,p1,1,100", "O2,c1,p2,3,200"]));
    await deliver(queue.sent);
    expect(writer).toHaveBeenCalledTimes(2);

    // Redeliver the exact same message, like a Queue retry.
    const { report } = await deliver(queue.sent.map((m) => ({ ...m })));
    expect(report.outcomes[0].outcome).toBe("processed");
    expect(writer).toHaveBeenCalledTimes(2); // no duplicate order writes
    const rec = db.imports.get(info.importId)!;
    expect(rec.rows_done).toBe(2);
    expect(rec.rows_failed).toBe(0);
  });

  it("records per-row failures with reasons and completes with errors", async () => {
    const content = csv([
      "O1,c1,p1,1,100", // good
      "O2,c1,p2,0,100", // bad quantity
      "O3,c1,,2,100", // missing product
      "O4,c1,p4,1,not-a-price", // bad price
    ]);
    const info = await bulk(content);
    const { report } = await deliver(queue.sent);
    expect(report.outcomes[0].failed).toBe(3);
    expect(writer).toHaveBeenCalledTimes(1);

    const rec = db.imports.get(info.importId)!;
    expect(rec.status).toBe("completed_with_errors");
    expect(rec.rows_done).toBe(1);
    expect(rec.rows_failed).toBe(3);

    const status = await get_import_status({ importId: info.importId }, toolContext(db, queue));
    const view = status.structuredContent as unknown as { finished: boolean; status: string; failures: Array<{ rowNumber: number; reason: string }> };
    expect(view.finished).toBe(true);
    expect(view.status).toBe("completed_with_errors");
    expect(view.failures.map((f) => f.rowNumber).sort()).toEqual([2, 3, 4]);
    expect(view.failures.every((f) => f.reason.length > 0)).toBe(true);
  });

  it("refuses the remaining batches when the user was removed mid-import", async () => {
    const info = await bulk(csv(["O1,c1,p1,1,100", "O2,c1,p2,1,100"]));
    membership.mockImplementation(async () => null); // removed from the company

    const { report, wrapped } = await deliver(queue.sent);
    expect(report.outcomes[0].outcome).toBe("refused");
    expect(writer).not.toHaveBeenCalled();
    expect(wrapped[0].ack).toHaveBeenCalledTimes(1); // permanent: do not retry forever

    const rec = db.imports.get(info.importId)!;
    expect(rec.status).toBe("refused");
    expect(rec.reason).toMatch(/no longer an active member/);
    expect([...db.rows.values()].every((r) => r.status === "failed")).toBe(true);

    const status = await get_import_status({ importId: info.importId }, toolContext(db, queue));
    const view = status.structuredContent as unknown as { status: string; reason: string };
    expect(view.status).toBe("refused");
    expect(view.reason).toMatch(/no longer an active member/);
  });

  it("refuses a user demoted to a role that may not import", async () => {
    const info = await bulk(csv(["O1,c1,p1,1,100"]));
    membership.mockImplementation(async () => ({ role: "viewer" }));
    const { report } = await deliver(queue.sent);
    expect(report.outcomes[0].outcome).toBe("refused");
    expect(db.imports.get(info.importId)!.reason).toMatch(/viewer/);
  });

  it("blocks a message whose import belongs to another company", async () => {
    const info = await bulk(csv(["O1,c1,p1,1,100"]));
    const attack: OrderImportMessage = {
      ...queue.sent[0],
      orgId: "org-other",
      tenant: { orgId: "org-other", userId: "u-other", requestId: "r-x" },
    };
    const { report } = await deliver([attack]);
    expect(report.outcomes[0].outcome).toBe("ownership_mismatch");
    expect(writer).not.toHaveBeenCalled();
    // The victim import is untouched.
    expect(db.imports.get(info.importId)!.status).toBe("queued");
  });

  it("handles the dead-letter queue by settling rows as failed without writing orders", async () => {
    const info = await bulk(csv(["O1,c1,p1,1,100"]));
    const { report } = await deliver(queue.sent, ORDER_IMPORTS_DLQ);
    expect(report.deadLetter).toBe(true);
    expect(report.outcomes[0].outcome).toBe("dlq_processed");
    expect(writer).not.toHaveBeenCalled();
    const rec = db.imports.get(info.importId)!;
    expect(rec.status).toBe("completed_with_errors");
    expect(rec.rows_failed).toBe(1);
    expect([...db.rows.values()][0].error_reason).toMatch(/dead-letter queue/);
  });

  it("rejects a message missing the tenant envelope without touching the database", async () => {
    const bad = { importId: "imp_missing", rows: [] } as unknown as OrderImportMessage;
    const { batch, wrapped } = batchFromMessages([bad]);
    const report = await handleOrderImportQueueBatch(batch, {}, undefined, { db, getMembership: membership });
    expect(report.outcomes[0].outcome).toBe("invalid_envelope");
    expect(wrapped[0].ack).toHaveBeenCalled();
    expect(membership).not.toHaveBeenCalled();
  });

  it("returns a not-found status for another user's import", async () => {
    const info = await bulk(csv(["O1,c1,p1,1,100"]));
    const otherCtx = toolContext(db, queue, "org-a", "u2");
    const status = await get_import_status({ importId: info.importId }, otherCtx);
    const view = status.structuredContent as unknown as { found: boolean };
    expect(view.found).toBe(false);
  });

  it("worker.queue delegates a Cloudflare batch to the queue handler", async () => {
    const info = await bulk(csv(["O1,c1,p1,1,100"]));
    const env = {
      IMPORT_DB: db,
      IMPORT_MEMBERSHIP: async () => ({ role: "member" }),
      // Injected order writer stands in for the real customers/products SQL.
      insertOrder: vi.fn(async () => {}),
    } as unknown as Parameters<typeof worker.queue>[1];

    const ack = vi.fn();
    const cfBatch = {
      queue: ORDER_IMPORTS_QUEUE,
      messages: queue.sent.map((body, i) => ({ id: `cf-${i}`, body, ack, retry: vi.fn(), timestamp: new Date(), attempts: 1 })),
      metadata: {},
      ackAll: vi.fn(),
      retryAll: vi.fn(),
    } as unknown as Parameters<typeof worker.queue>[0];

    await worker.queue(cfBatch, env, {} as ExecutionContext);
    expect(ack).toHaveBeenCalledTimes(1);
    expect(db.imports.get(info.importId)!.status).toBe("completed");
  });
});

describe("Step 12 MCP tool registration", () => {
  interface RegisteredTool {
    config: {
      inputSchema?: { safeParse(value: unknown): { success: boolean } };
      annotations?: Record<string, unknown>;
      description?: string;
    };
    handler: (args: Record<string, unknown>) => Promise<{
      isError?: boolean;
      content?: Array<{ text: string }>;
      structuredContent?: Record<string, unknown>;
    }>;
  }

  it("registers bulk_import_orders and get_import_status with schemas, annotations and working handlers", async () => {
    const tools = new Map<string, RegisteredTool>();
    const server = {
      registerResource() {},
      registerTool(name: string, config: RegisteredTool["config"], handler: RegisteredTool["handler"]) {
        tools.set(name, { config, handler });
      },
    };

    const db = new FakeImportDb();
    const queue = new FakeQueue();
    registerStockroomUiAndTools(server as never, undefined, {
      tenant: { orgId: "org-a", userId: "u1", role: "admin", requestId: "r-reg" },
      env: { IMPORT_DB: db } as never,
      queue: queue as never,
    });

    expect([...tools.keys()]).toEqual(expect.arrayContaining(["bulk_import_orders", "get_import_status"]));

    const bulkTool = tools.get("bulk_import_orders")!;
    expect(bulkTool.config.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false });
    expect(bulkTool.config.inputSchema?.safeParse({}).success).toBe(false);
    expect(bulkTool.config.inputSchema?.safeParse({ csv: 42 }).success).toBe(false);
    expect(bulkTool.config.inputSchema?.safeParse({ csv: csv(["O1,c1,p1,1,100"]) }).success).toBe(true);

    // A bad CSV header is a recoverable tool error, not a rejected call.
    const badHeader = await bulkTool.handler({ csv: "order_id,customer_id\nO1,c1" });
    expect(badHeader.isError).toBe(true);

    const bulkResult = await bulkTool.handler({ csv: csv(["O1,c1,p1,1,100", "O2,c1,p2,2,200"]) });
    expect(bulkResult.isError).toBeFalsy();
    const importId = bulkResult.structuredContent!.importId as string;
    expect(queue.sent).toHaveLength(1);
    expect(queue.sent[0].orgId).toBe("org-a");

    // Process the queued batch.
    const { batch, wrapped } = batchFromMessages(queue.sent);
    await handleOrderImportQueueBatch(batch, {}, undefined, {
      db,
      getMembership: async () => ({ role: "member" }),
      insertOrder: async () => {},
    });
    expect(wrapped[0].ack).toHaveBeenCalledTimes(1);

    const statusTool = tools.get("get_import_status")!;
    expect(statusTool.config.annotations).toMatchObject({ readOnlyHint: true, idempotentHint: true });
    const statusResult = await statusTool.handler({ importId });
    expect(statusResult.isError).toBeFalsy();
    expect(statusResult.structuredContent).toMatchObject({ found: true, finished: true, rowsDone: 2 });
  });
});
