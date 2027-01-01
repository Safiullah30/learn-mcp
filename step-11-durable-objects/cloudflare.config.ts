import { bindings, defineConfig, exports } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

const localHyperdriveUrl = process.env.HYPERDRIVE_LOCAL_CONNECTION_STRING;
const enterpriseHyperdriveId = process.env.ENTERPRISE_HYPERDRIVE_ID;

export default defineConfig({
  worker: {
    name: "learn-mcp-step-11",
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
        worker: "learn-mcp-step-11",
        exportName: "UserState",
      }),
      ...(enterpriseHyperdriveId
        ? { HYPERDRIVE_ENTERPRISE: bindings.hyperdrive({ id: enterpriseHyperdriveId }) }
        : {}),
    },
    exports: {
      UserState: exports.durableObject({ storage: "sqlite" }),
    },
  },
});