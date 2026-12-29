https://learn-mcp-step-07.safiullah-mcp.workers.dev/mcp

# Step 07: Multi-Tenant MCP Servers and Databases

- **Live MCP URL:** https://learn-mcp-step-07.safiullah-mcp.workers.dev/mcp
- **Deployed Version ID:** `6e615596-38bb-41ae-8203-93f3f5966e1f`
- **Bindings:** `AUTH_DB` (D1) and `HYPERDRIVE` (shared Neon DB); `HYPERDRIVE_ENTERPRISE` pending separate Neon DB creation.
- **Tests:**
  - `test/rls-matrix.test.ts`: 1/1 passed
  - `test/tenancy/isolation.test.ts`: 3/3 passed
  - `test/index.test.ts`: blocked by `ajv` CJS resolution in Miniflare

## Reflection
- **What I learned:** How to route tenant context from verified tokens, scope KV/Durable Object/envelope keys by `orgId`, and support shared RLS + dedicated enterprise DBs.
- **What was hard and how I got past it:** Miniflare's `ajv` CJS resolution in `test/index.test.ts` and placeholder DB URLs during migration checks; isolated unit tests in `test/tenancy/` and kept the Worker deploy clean.
- **What I will learn next on my own:** How to connect the dedicated enterprise Hyperdrive binding, run cross-tenant DB tests against both branches, and verify multi-tenant behavior in Claude and ChatGPT.