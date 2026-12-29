# Step 07: Multi-Tenancy Architecture Decision Record

## Isolation Model Comparison

| Criterion | Shared Schema + RLS (Pool) | Schema per Tenant (Bridge) | Database / Neon Project per Tenant (Silo) |
| :--- | :--- | :--- | :--- |
| **Isolation** | Logical (`org_id` + RLS `FORCE ROW LEVEL SECURITY`) | Logical (separate schema per tenant) | Physical / Strongest (separate DB & credentials) |
| **Cost** | Lowest (shared compute & DB) | Medium (catalog grows per tenant) | Highest (dedicated DB & Hyperdrive per tenant) |
| **Migrations** | Once per shared DB | N times (once per schema) | Multi-DB script across all tenant DBs |
| **Noisy Neighbours** | Shared (mitigated with per-tenant limits) | Shared | Isolated compute/DB |
| **Compliance / Backups** | Shared backups | Shared backups | Dedicated backup/restore & residency |

## Decision
- **Default (`shared`):** Shared schema with `org_id` and PostgreSQL RLS (`NOBYPASSRLS`, `FORCE ROW LEVEL SECURITY`) over the shared Hyperdrive config.
- **Enterprise (`enterprise`):** Dedicated Neon database with its own Hyperdrive config (`HYPERDRIVE_ENTERPRISE`), applying the exact same numbered migrations.
- **Router:** One tenant router resolves the DB client from the verified tenant context; tool handlers never branch on tier.

## Tenant Context & Scoped Helpers
- Token-derived context: `{ orgId, userId, role, tier }` resolved once per request.
- Membership and role are re-checked on every request so removed members or demoted admins lose access immediately.
- No tool accepts `org_id` or `user_id` as input.
- Helpers: `tenantKey(ctx, ...parts)`, `tenantObjectName(ctx)`, and `TenantEnvelope`.

## Invitation Limitation
- This server sends no email. An invitation may only be accepted by a signed-in user whose verified email matches the invite.

## Cross-Tenant Test Results
- Run `npm test` (or `npx vitest run test/tenancy`) to execute the cross-tenant isolation suite.
