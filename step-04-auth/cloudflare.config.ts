import { bindings, defineConfig } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

export default defineConfig({
  worker: {
    name: "learn-mcp-step-04",
    compatibilityDate: "2026-12-24",
    entrypoint,
    observability: { enabled: true, logs: { enabled: true }, traces: { enabled: true, headSamplingRate: 0.05 }, issues: { enabled: true } },
    env: {
      NOTES: bindings.kv({ id: "892ef54760b74755896072c8f7d0c9c5" }),
      AUTH_DB: bindings.d1({ id: "ce73d7ac-ec5a-4ac3-b9b6-893a79409a52" }),
    },
  },
});
