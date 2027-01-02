import { bindings, defineConfig, exports, triggers } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

const localHyperdriveUrl = process.env.HYPERDRIVE_LOCAL_CONNECTION_STRING;
const enterpriseHyperdriveId = process.env.ENTERPRISE_HYPERDRIVE_ID;

// Step 12 queues. The names carry the step number so later steps, which copy
// this config, never consume this step's messages (a queue has one consumer).
const ORDER_IMPORTS_QUEUE = "learn-mcp-step-12-order-imports";
const ORDER_IMPORTS_DLQ = "learn-mcp-step-12-order-imports-dlq";

export default defineConfig({
  worker: {
    name: "learn-mcp-step-12",
    compatibilityDate: "2026-12-24",
    entrypoint,
    observability: {
      enabled: true,
      logs: { enabled: true },
      traces: { enabled: true, headSamplingRate: 0.05 },
      issues: { enabled: true },
    },
    env: {
      AUTH_DB: bindings.d1({ id: "ce73d7ac-ec5a-4ac3-b9b6-893a79409a52" }),
      HYPERDRIVE: bindings.hyperdrive({
        id: "ba3e1a195ca74ad6a25efc123d7b4779",
        ...(localHyperdriveUrl ? { dev: { connectionString: localHyperdriveUrl } } : {}),
      }),
      USER_STATE: bindings.durableObject({
        worker: "learn-mcp-step-12",
        exportName: "UserState",
      }),
      // Producer binding: bulk_import_orders sends batches to this queue.
      ORDER_IMPORTS: bindings.queue({ name: ORDER_IMPORTS_QUEUE }),
      ...(enterpriseHyperdriveId
        ? { HYPERDRIVE_ENTERPRISE: bindings.hyperdrive({ id: enterpriseHyperdriveId }) }
        : {}),
    },
    // Consumer triggers: the same Worker's queue() handler processes the main
    // queue and, separately, its dead-letter queue (see src/queues/order-imports.ts).
    triggers: [
      triggers.queue({
        name: ORDER_IMPORTS_QUEUE,
        deadLetterQueue: ORDER_IMPORTS_DLQ,
        maxBatchSize: 10,
        maxBatchTimeout: 5,
        maxRetries: 3,
        retryDelay: 30,
      }),
      triggers.queue({
        name: ORDER_IMPORTS_DLQ,
        maxBatchSize: 10,
        maxBatchTimeout: 5,
        maxRetries: 3,
      }),
    ],
    exports: {
      UserState: exports.durableObject({ storage: "sqlite" }),
    },
  },
});