import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { Pool } from "pg";
import { z } from "zod";
import { createAuth } from "./auth.ts";
import { createOrder, getSalesSummary, listOrders } from "./db/orders.ts";

interface AuthContext { userId: string; orgId: string; role: string; }
interface EnvWithSecret extends Env { BETTER_AUTH_SECRET?: string; DATABASE_URL?: string; }

function getTenantId(request: Request, authCtx: AuthContext): string {
  const headerTenant = request.headers.get("x-tenant-id")?.trim();
  return headerTenant && headerTenant.length > 0 ? headerTenant : authCtx.orgId;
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
        return new Response("learn-mcp-step-06 is running. Use /mcp for MCP.", {
          status: url.pathname === "/" ? 200 : 404,
          headers: { "content-type": "text/plain; charset=utf-8" },
        });
      }
      const session = await auth.api.getSession({ headers: request.headers });
      if (!session?.user?.id) {
        const resourceMetadata = `${baseURL}/.well-known/oauth-protected-resource`;
        return new Response(JSON.stringify({ error: "unauthorized" }), {
          status: 401,
          headers: {
            "content-type": "application/json",
            "www-authenticate": `Bearer resource_metadata="${resourceMetadata}"`,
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
      const authCtx: AuthContext = { userId: session.user.id, orgId: `personal-${session.user.id}`, role: "admin" };
      const tenantId = getTenantId(request, authCtx);
      const server = new McpServer({ name: "learn-mcp-step-06", version: "0.6.0" });

      server.registerTool(
        "list_orders",
        {
          title: "List Orders",
          description: "Cursor-paginated orders scoped to the active tenant via RLS.",
          annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
          inputSchema: {
            from: z.string().optional(),
            to: z.string().optional(),
            customerId: z.string().optional(),
            productId: z.string().optional(),
            cursor: z.string().optional(),
            limit: z.number().int().min(1).max(100).optional(),
          },
        },
        async (filters) => {
          const client = await pool!.connect();
          try {
            const data = await listOrders(client, tenantId, filters);
            return { content: [{ type: "text", text: JSON.stringify({ tenantId, ...data }, null, 2) }] };
          } finally {
            client.release();
          }
        }
      );

      server.registerTool(
        "get_sales_summary",
        {
          title: "Get Sales Summary",
          description: "Read-only aggregated sales summary by month, product, or customer for the active tenant.",
          annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
          inputSchema: {
            groupBy: z.enum(["month", "product", "customer"]),
            from: z.string().optional(),
            to: z.string().optional(),
          },
        },
        async ({ groupBy, from, to }) => {
          const client = await pool!.connect();
          try {
            const data = await getSalesSummary(client, tenantId, groupBy, from, to);
            return { content: [{ type: "text", text: JSON.stringify({ tenantId, ...data }, null, 2) }] };
          } finally {
            client.release();
          }
        }
      );

      server.registerTool(
        "create_order",
        {
          title: "Create Order",
          description: "Transactional order creation with server-side product price snapshotting.",
          annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
          inputSchema: {
            customerId: z.string().min(1),
            items: z.array(z.object({ productId: z.string().min(1), quantity: z.number().int().positive() })).min(1),
          },
        },
        async (input) => {
          const client = await pool!.connect();
          try {
            const result = await createOrder(client, tenantId, input);
            if (!result.ok) {
              return { content: [{ type: "text", text: JSON.stringify({ error: result.message, code: result.code }) }], isError: true };
            }
            return { content: [{ type: "text", text: JSON.stringify({ tenantId, ...result }, null, 2) }] };
          } finally {
            client.release();
          }
        }
      );

      const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
      await server.connect(transport);
      return await transport.handleRequest(request);
    } catch (e) {
      return new Response(JSON.stringify({ message: e instanceof Error ? e.message : String(e), stack: e instanceof Error ? e.stack : undefined }, null, 2), { status: 500, headers: { "content-type": "application/json" } });
    } finally {
      if (pool) await pool.end().catch(() => {});
    }
  },
};
