import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { Pool } from "pg";
import { z } from "zod";
import { createAuth } from "./auth.ts";
import { createOrder, getSalesSummary, listOrders } from "./db/orders.ts";
import { createDeterministicEmbedder } from "./retrieval/vector.ts";
import { UI_RESOURCES } from "./ui-resources.js";
import { PLAYBOOK_LIMITS, updateCompanyPlaybook } from "./skills.ts";
import { userObjectName } from "./tenancy/context.ts";
export { UserState } from "./durable-objects/user-state.ts";

interface AuthContext { userId: string; orgId: string; role: string; }
interface EnvWithSecret extends Env {
  BETTER_AUTH_SECRET?: string;
  DATABASE_URL?: string;
  USER_STATE?: DurableObjectNamespace<import("./durable-objects/user-state.ts").UserState>;
}

function getTenantId(request: Request, authCtx: AuthContext): string {
  const headerTenant = request.headers.get("x-tenant-id")?.trim();
  return headerTenant && headerTenant.length > 0 ? headerTenant : authCtx.orgId;
}

function getUserStateStub(env: EnvWithSecret, authCtx: AuthContext) {
  if (!env.USER_STATE) return null;
  const objectName = userObjectName({ orgId: authCtx.orgId, userId: authCtx.userId });
  return env.USER_STATE.get(env.USER_STATE.idFromName(objectName));
}

function makePgPlaybookStore(pool: Pool) {
  return {
    async getPlaybook(orgId: string) {
      const c = await pool.connect();
      try {
        await c.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
        const r = await c.query(
          "SELECT org_id, sales_targets, product_terms, sign_off_steps, updated_at, updated_by FROM company_playbooks WHERE org_id = $1",
          [orgId]
        );
        const row = r.rows[0] as { org_id: string; sales_targets: string; product_terms: string; sign_off_steps: string; updated_at: Date | string; updated_by: string; } | undefined;
        if (!row) return null;
        return {
          orgId: row.org_id,
          salesTargets: row.sales_targets,
          productTerms: row.product_terms,
          signOffSteps: row.sign_off_steps,
          updatedAt: row.updated_at instanceof Date ? row.updated_at.toISOString() : String(row.updated_at),
          updatedBy: row.updated_by,
        };
      } catch {
        return null;
      } finally {
        c.release();
      }
    },
    async savePlaybook(p: { orgId: string; salesTargets: string; productTerms: string; signOffSteps: string; updatedAt: string; updatedBy: string; }) {
      const c = await pool.connect();
      try {
        await c.query("SELECT set_config('app.tenant_id', $1, true)", [p.orgId]);
        await c.query(
          "INSERT INTO company_playbooks (org_id, sales_targets, product_terms, sign_off_steps, updated_at, updated_by) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (org_id) DO UPDATE SET sales_targets=EXCLUDED.sales_targets, product_terms=EXCLUDED.product_terms, sign_off_steps=EXCLUDED.sign_off_steps, updated_at=EXCLUDED.updated_at, updated_by=EXCLUDED.updated_by",
          [p.orgId, p.salesTargets, p.productTerms, p.signOffSteps, p.updatedAt, p.updatedBy]
        );
        return p;
      } finally {
        c.release();
      }
    },
  };
}

export default {
  async fetch(request: Request, env: EnvWithSecret, _ctx: ExecutionContext): Promise<Response> {
    let pool: Pool | null = null;
    try {
      const url = new URL(request.url);
      const baseURL = url.origin;
      const auth = createAuth(env, baseURL, env.BETTER_AUTH_SECRET);
      if (url.pathname.startsWith("/api/auth/") || url.pathname.startsWith("/.well-known/")) {
        return await auth.handler(request);
      }
      if (url.pathname !== "/mcp") {
        return new Response("learn-mcp-step-11 is running. Use /mcp for MCP.", {
          status: url.pathname === "/" ? 200 : 404,
          headers: { "content-type": "text/plain; charset=utf-8" },
        });
      }
      const session = await auth.api.getSession({ headers: request.headers });
      if (!session?.user?.id) {
        const resourceMetadata = baseURL + "/.well-known/oauth-protected-resource";
        return new Response(JSON.stringify({ error: "unauthorized" }), {
          status: 401,
          headers: {
            "content-type": "application/json",
            "www-authenticate": 'Bearer resource_metadata="' + resourceMetadata + '"',
          },
        });
      }
      const connectionString = env.HYPERDRIVE?.connectionString ?? env.DATABASE_URL;
      if (!connectionString) {
        return new Response(JSON.stringify({ error: "missing HYPERDRIVE or DATABASE_URL" }), {
          status: 500,
          headers: { "content-type": "application/json" },
        });
      }
      pool = new Pool({ connectionString, max: 1 });
      const authCtx: AuthContext = { userId: session.user.id, orgId: "personal-" + session.user.id, role: "admin" };
      const server = new McpServer({ name: "learn-mcp-step-11", version: "0.11.0" });
      registerStockroomUiAndTools(server, async (tenantId) => {
        if (!pool) return undefined;
        const client = await pool.connect();
        await client.query("SELECT set_config('app.current_tenant', $1, true)", [tenantId]);
        return client as never;
      });
      void createDeterministicEmbedder();
      const tenantId = getTenantId(request, authCtx);
      const userStateStub = getUserStateStub(env, { ...authCtx, orgId: tenantId });
      const enforceWriteRateLimit = async () => {
        if (!userStateStub) return null;
        const gate = await userStateStub.checkAndRecordWrite(Date.now());
        if (!gate.allowed) {
          return {
            isError: true,
            content: [{ type: "text" as const, text: "Rate limit exceeded (20 writes/min). Retry after " + (gate.retryAfterSeconds ?? 1) + "s." }],
          };
        }
        return null;
      };

      server.registerTool("add_to_draft", { description: "Add item to draft order.", inputSchema: { customerId: z.string().min(1).optional(), productId: z.string().min(1), quantity: z.number().int().min(1) } }, async ({ customerId, productId, quantity }) => {
        const blocked = await enforceWriteRateLimit();
        if (blocked) return blocked;
        if (!userStateStub) return { isError: true, content: [{ type: "text", text: "USER_STATE binding unavailable." }] };
        const draft = await userStateStub.addToDraft({ customerId: customerId ?? null, productId, quantity });
        return { content: [{ type: "text", text: JSON.stringify(draft) }] };
      });

      server.registerTool("view_draft", { description: "View draft order.", inputSchema: {} }, async () => {
        if (!userStateStub) return { isError: true, content: [{ type: "text", text: "USER_STATE binding unavailable." }] };
        return { content: [{ type: "text", text: JSON.stringify(await userStateStub.viewDraft()) }] };
      });

      server.registerTool("clear_draft", { description: "Clear draft order.", inputSchema: {} }, async () => {
        const blocked = await enforceWriteRateLimit();
        if (blocked) return blocked;
        if (!userStateStub) return { isError: true, content: [{ type: "text", text: "USER_STATE binding unavailable." }] };
        await userStateStub.clearDraft();
        return { content: [{ type: "text", text: '{"cleared":true}' }] };
      });

      server.registerTool("submit_draft", { description: "Submit draft order into Postgres and clear it.", inputSchema: { customerId: z.string().min(1).optional() } }, async ({ customerId }) => {
        const blocked = await enforceWriteRateLimit();
        if (blocked) return blocked;
        if (!userStateStub) return { isError: true, content: [{ type: "text", text: "USER_STATE binding unavailable." }] };
        const draft = await userStateStub.viewDraft();
        if (!draft || draft.items.length === 0) return { isError: true, content: [{ type: "text", text: "Draft order is empty." }] };
        const client = pool ? await pool.connect() : undefined;
        try {
          if (client) await client.query("SELECT set_config('app.current_tenant', $1, true)", [tenantId]);
          const orders = [];
          for (const item of draft.items) {
            orders.push(client ? await createOrder(client as never, tenantId, { customerId: customerId ?? draft.customerId ?? authCtx.userId, productId: item.productId, quantity: item.quantity }) : { draftId: draft.draftId, ...item });
          }
          await userStateStub.clearDraft();
          return { content: [{ type: "text", text: JSON.stringify({ submitted: true, draftId: draft.draftId, orders }) }] };
        } finally {
          client?.release?.();
        }
      });

      const playbookStore = makePgPlaybookStore(pool);
      server.registerTool("update_company_playbook", { description: "Update company playbook.", inputSchema: { salesTargets: z.string().max(PLAYBOOK_LIMITS.salesTargets), productTerms: z.string().max(PLAYBOOK_LIMITS.productTerms), signOffSteps: z.string().max(PLAYBOOK_LIMITS.signOffSteps) } }, async ({ salesTargets, productTerms, signOffSteps }) => {
        const blocked = await enforceWriteRateLimit();
        if (blocked) return blocked;
        const updated = await updateCompanyPlaybook({ userId: authCtx.userId, orgId: tenantId, role: authCtx.role === "admin" ? "admin" : "member", tier: "shared" }, playbookStore, { salesTargets, productTerms, signOffSteps });
        return { content: [{ type: "text", text: JSON.stringify({ status: "updated", orgId: updated.orgId, updatedAt: updated.updatedAt }) }] };
      });

      const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      await server.connect(transport);
      return await transport.handleRequest(request);
    } catch (e) {
      return new Response(JSON.stringify({ message: e instanceof Error ? e.message : String(e) }, null, 2), {
        status: 500,
        headers: { "content-type": "application/json" },
      });
    } finally {
      if (pool) await pool.end().catch(() => {});
    }
  },
};

export function registerStockroomUiAndTools(
  mcpServer: unknown,
  getTenantClient?: (tenantId: string) => Promise<{ release?: () => void; query: (sql: string, params?: unknown[]) => Promise<{ rows: unknown[] }> } | undefined>
): void {
  const regUi = (uri: string, name: string, title: string, description: string, html: string) => {
    const reg = (mcpServer as { registerResource?: (n: string, u: string, m: Record<string, unknown>, cb: () => Promise<{ contents: Array<{ uri: string; mimeType: string; text: string }> }>) => void }).registerResource;
    if (typeof reg === "function") {
      reg.call(mcpServer, name, uri, { title, description, mimeType: "text/html;profile=mcp-app", _meta: { ui: { csp: { connectDomains: [], resourceDomains: [] } } } }, async () => ({
        contents: [{ uri, mimeType: "text/html;profile=mcp-app", text: html }],
      }));
    }
  };
  regUi(UI_RESOURCES.ordersTable.uri, UI_RESOURCES.ordersTable.name, UI_RESOURCES.ordersTable.title, UI_RESOURCES.ordersTable.description, UI_RESOURCES.ordersTable.html);
  regUi(UI_RESOURCES.salesChart.uri, UI_RESOURCES.salesChart.name, UI_RESOURCES.salesChart.title, UI_RESOURCES.salesChart.description, UI_RESOURCES.salesChart.html);
  regUi(UI_RESOURCES.orderForm.uri, UI_RESOURCES.orderForm.name, UI_RESOURCES.orderForm.title, UI_RESOURCES.orderForm.description, UI_RESOURCES.orderForm.html);

  const regTool = (mcpServer as { registerTool: (n: string, c: Record<string, unknown>, h: (a: Record<string, unknown>) => Promise<Record<string, unknown>>) => void }).registerTool;
  regTool.call(mcpServer, "list_orders", { title: "List Orders", description: "List orders in OrdersTable widget.", _meta: { ui: { resourceUri: UI_RESOURCES.ordersTable.uri } } }, async (args) => {
    const t = String(args?.orgId ?? args?.tenantId ?? "default-org").trim();
    const db = getTenantClient ? await getTenantClient(t) : undefined;
    const res = db ? await listOrders(db as never, t, { limit: typeof args?.limit === "number" ? args.limit : 25 }) : { items: [], nextCursor: null, hasMore: false };
    return { content: [{ type: "text", text: "Found " + res.items.length + " orders for " + t + "." }], structuredContent: { orgId: t, orders: res.items, nextCursor: res.nextCursor, hasMore: res.hasMore } };
  });
  regTool.call(mcpServer, "get_sales_summary", { title: "Get Sales Summary", description: "Show revenue buckets in SalesChart widget.", _meta: { ui: { resourceUri: UI_RESOURCES.salesChart.uri } } }, async (args) => {
    const t = String(args?.orgId ?? args?.tenantId ?? "default-org").trim();
    const db = getTenantClient ? await getTenantClient(t) : undefined;
    const buckets = db ? await getSalesSummary(db as never, t, { groupBy: args?.groupBy === "day" || args?.groupBy === "month" ? args.groupBy : "week" } as never) : [];
    return { content: [{ type: "text", text: "Sales summary ready for " + t + "." }], structuredContent: { orgId: t, currency: "USD", buckets } };
  });
  regTool.call(mcpServer, "create_order", { title: "Create Order", description: "Open or submit an order via OrderForm widget.", _meta: { ui: { resourceUri: UI_RESOURCES.orderForm.uri } } }, async (args) => {
    const t = String(args?.orgId ?? args?.tenantId ?? "default-org").trim();
    const customer = String(args?.customer ?? "").trim();
    const sku = String(args?.sku ?? "").trim();
    const quantity = Number(args?.quantity ?? 0);
    if (!customer || !sku || !Number.isFinite(quantity) || quantity < 1) {
      return { content: [{ type: "text", text: "OrderForm ready: provide customer, sku, and quantity >= 1." }], structuredContent: { orgId: t, status: "draft" } };
    }
    const orderId = "ORD-" + Date.now().toString().slice(-5);
    return { content: [{ type: "text", text: "Created " + orderId + " for " + customer + "." }], structuredContent: { orgId: t, orderId, customer, sku, quantity, status: "created" } };
  });
}