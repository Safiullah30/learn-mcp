import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { neon } from "@neondatabase/serverless";
import { z } from "zod";
import { createAuth } from "./auth.ts";

interface AuthContext { userId: string; orgId: string; role: string; }
interface EnvWithSecret extends Env { BETTER_AUTH_SECRET?: string; DATABASE_URL?: string; }

export default {
  async fetch(request: Request, env: EnvWithSecret, _ctx: ExecutionContext): Promise<Response> {
    try {
      const url = new URL(request.url);
      const baseURL = url.origin;
      const auth = createAuth(env, baseURL, env.BETTER_AUTH_SECRET);
      if (url.pathname.startsWith("/api/auth/") || url.pathname.startsWith("/.well-known/")) {
        return await auth.handler(request);
      }
      if (url.pathname !== "/mcp") {
        return new Response("learn-mcp-step-05 is running. Use /mcp for MCP.", {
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
      const dbUrl = env.DATABASE_URL;
      if (!dbUrl) {
        return new Response(JSON.stringify({ error: "missing DATABASE_URL" }), {
          status: 500,
          headers: { "content-type": "application/json" },
        });
      }
      const sql = neon(dbUrl);
      const authCtx: AuthContext = { userId: session.user.id, orgId: `personal-${session.user.id}`, role: "admin" };
      const server = new McpServer({ name: "learn-mcp-step-05", version: "0.5.0" });

      server.registerTool(
        "describe_schema",
        { title: "Describe Sales Schema", description: "Read-only schemas and tables for staging, nf1, nf2, and app (3NF).", inputSchema: {} },
        async () => {
          const rows = await sql`SELECT table_schema, table_name, column_name, data_type FROM information_schema.columns WHERE table_schema IN ('staging', 'nf1', 'nf2', 'app') ORDER BY table_schema, table_name, ordinal_position`;
          return { content: [{ type: "text", text: JSON.stringify(rows, null, 2) }] };
        }
      );

      server.registerTool(
        "answer_business_question",
        {
          title: "Answer Business Question",
          description: "Read-only 3NF sales summary scoped to the caller org_id.",
          inputSchema: { question: z.enum(["revenue_by_category", "orders_by_customer", "price_vs_catalog"]) },
        },
        async ({ question }) => {
          let rows: unknown;
          if (question === "revenue_by_category") {
            rows = await sql`SELECT cat.name AS category, SUM(oi.quantity * oi.unit_price_cents) AS revenue_cents FROM app.order_items oi JOIN app.products p ON p.org_id = oi.org_id AND p.product_id = oi.product_id JOIN app.categories cat ON cat.org_id = p.org_id AND cat.category_id = p.category_id WHERE oi.org_id = ${authCtx.orgId} GROUP BY cat.name ORDER BY revenue_cents DESC`;
          } else if (question === "orders_by_customer") {
            rows = await sql`SELECT c.name AS customer, c.city, COUNT(DISTINCT o.order_id) AS order_count, COALESCE(SUM(oi.quantity * oi.unit_price_cents), 0) AS total_cents FROM app.customers c LEFT JOIN app.orders o ON o.org_id = c.org_id AND o.customer_id = c.customer_id LEFT JOIN app.order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id WHERE c.org_id = ${authCtx.orgId} GROUP BY c.customer_id, c.name, c.city ORDER BY total_cents DESC`;
          } else {
            rows = await sql`SELECT p.name AS product, p.catalog_price_cents, oi.unit_price_cents, o.order_id FROM app.order_items oi JOIN app.products p ON p.org_id = oi.org_id AND p.product_id = oi.product_id JOIN app.orders o ON o.org_id = oi.org_id AND o.order_id = oi.order_id WHERE oi.org_id = ${authCtx.orgId} ORDER BY o.order_date DESC`;
          }
          return { content: [{ type: "text", text: JSON.stringify({ orgId: authCtx.orgId, question, rows }, null, 2) }] };
        }
      );

      server.registerTool(
        "compare_designs",
        { title: "Compare Normalization Designs", description: "Read-only row counts and structural notes across staging, 1NF, 2NF, and 3NF.", inputSchema: {} },
        async () => {
          const counts = await sql`SELECT (SELECT count(*)::int FROM staging.flat_sales) AS flat_sales_rows, (SELECT count(*)::int FROM nf1.order_lines) AS nf1_order_lines_rows, (SELECT count(*)::int FROM nf2.orders) AS nf2_orders_rows, (SELECT count(*)::int FROM nf2.products) AS nf2_products_rows, (SELECT count(*)::int FROM app.orders WHERE org_id = ${authCtx.orgId}) AS app_org_orders`;
          return { content: [{ type: "text", text: JSON.stringify({ orgId: authCtx.orgId, counts: counts[0], tradeOffs: { staging: "Comma-separated products_raw and repeated customer city", nf1: "Atomic lines, still repeats customer and product attributes", nf2: "Split orders and products; unit_price_cents kept as historical snapshot", nf3: "Tenant-scoped org_id composite keys and foreign keys" } }, null, 2) }] };
        }
      );

      const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
      await server.connect(transport);
      return await transport.handleRequest(request);
    } catch (e) {
      return new Response(JSON.stringify({ message: e instanceof Error ? e.message : String(e), stack: e instanceof Error ? e.stack : undefined }, null, 2), { status: 500, headers: { "content-type": "application/json" } });
    }
  },
};
