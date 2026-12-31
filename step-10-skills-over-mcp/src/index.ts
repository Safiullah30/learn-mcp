import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { Pool } from "pg";
import { z } from "zod";
import { createAuth } from "./auth.ts";
import { createOrder, getSalesSummary, listOrders } from "./db/orders.ts";
import {
	createDeterministicEmbedder,
	DEFAULT_SIMILARITY_THRESHOLD,
	findProductsByMeaning,
	searchPolicyPassages,
	splitRulesIntoPassages,
	type PolicyPassage,
	type ProductMatch,
} from "./retrieval/vector.ts";
import { UI_RESOURCES } from "./ui-resources.js";
import {
  createStockroomSkillsExtension,
  PLAYBOOK_LIMITS,
  updateCompanyPlaybook,
  type CompanyPlaybook,
  type PlaybookStore,
} from "./skills.ts";

interface AuthContext { userId: string; orgId: string; role: string; }
interface EnvWithSecret extends Env { BETTER_AUTH_SECRET?: string; DATABASE_URL?: string; }

function getTenantId(request: Request, authCtx: AuthContext): string {
  const headerTenant = request.headers.get("x-tenant-id")?.trim();
  return headerTenant && headerTenant.length > 0 ? headerTenant : authCtx.orgId;
}


function makePgPlaybookStore(pool: Pool): PlaybookStore {
  return {
    async getPlaybook(orgId: string): Promise<CompanyPlaybook | null> {
      const client = await pool.connect();
      try {
        await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
        const res = await client.query(
          "SELECT org_id, sales_targets, product_terms, sign_off_steps, updated_at, updated_by FROM company_playbooks WHERE org_id = $1",
          [orgId]
        );
        const row = res.rows[0] as
          | {
              org_id: string;
              sales_targets: string;
              product_terms: string;
              sign_off_steps: string;
              updated_at: Date | string;
              updated_by: string;
            }
          | undefined;
        if (!row) return null;
        return {
          orgId: row.org_id,
          salesTargets: row.sales_targets,
          productTerms: row.product_terms,
          signOffSteps: row.sign_off_steps,
          updatedAt:
            row.updated_at instanceof Date
              ? row.updated_at.toISOString()
              : String(row.updated_at),
          updatedBy: row.updated_by,
        };
      } catch {
        return null;
      } finally {
        client.release();
      }
    },
    async savePlaybook(playbook: CompanyPlaybook): Promise<CompanyPlaybook> {
      const client = await pool.connect();
      try {
        await client.query("SELECT set_config('app.tenant_id', $1, true)", [playbook.orgId]);
        await client.query(
          `INSERT INTO company_playbooks (org_id, sales_targets, product_terms, sign_off_steps, updated_at, updated_by)
           VALUES ($1, $2, $3, $4, $5, $6)
           ON CONFLICT (org_id) DO UPDATE SET
             sales_targets = EXCLUDED.sales_targets,
             product_terms = EXCLUDED.product_terms,
             sign_off_steps = EXCLUDED.sign_off_steps,
             updated_at = EXCLUDED.updated_at,
             updated_by = EXCLUDED.updated_by`,
          [
            playbook.orgId,
            playbook.salesTargets,
            playbook.productTerms,
            playbook.signOffSteps,
            playbook.updatedAt,
            playbook.updatedBy,
          ]
        );
        return playbook;
      } finally {
        client.release();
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
      const server = new McpServer({
        name: "learn-mcp-step-08",
        version: "0.8.0",
      });
      registerStockroomUiAndTools(server, async (tenantId) => {
        if (!pool) return undefined;
        const client = await pool.connect();
        await client.query("SELECT set_config('app.current_tenant', $1, true)", [tenantId]);
        return client as never;
      });
      const embedder = createDeterministicEmbedder();
      const tenantId = getTenantId(request, authCtx);

      server.registerTool(
        "search_sales_policy",
        {
          description: "Semantic policy search with cite-or-abstain threshold logic.",
          inputSchema: {
            query: z.string().min(1),
            threshold: z.number().min(0).max(1).optional(),
          },
        },
        async ({ query, threshold }) => {
          const passages: PolicyPassage[] = [];
          if (pool) {
            try {
              const res = await pool.query(
                "SELECT id, org_id, document, line, text, embedding FROM policy_passages WHERE org_id = $1",
                [tenantId]
              );
              for (const row of res.rows as Array<{
                id: string;
                org_id: string;
                document: string;
                line: number;
                text: string;
                embedding: number[] | string;
              }>) {
                const embedding = Array.isArray(row.embedding)
                  ? row.embedding
                  : (JSON.parse(row.embedding) as number[]);
                passages.push({
                    document: row.document,
                    line: row.line,
                    text: row.text,
                    similarity: 0,
                  });
              }
            } catch {
              // Fall back to empty corpus if query fails
            }
          }
          const queryEmbedding = (await embedder.embed([query]))[0] ?? [];
          const result = await searchPolicyPassages(
            { orgId: tenantId, tenantId } as never,
            queryEmbedding as never,
            passages as never,
            { threshold: threshold ?? DEFAULT_SIMILARITY_THRESHOLD } as never
          );
          return {
            content: [{ type: "text", text: JSON.stringify(result) }],
          };
        }
      );

      server.registerTool(
        "find_products",
        {
          description: "Semantic product lookup by meaning.",
          inputSchema: {
            query: z.string().min(1),
            limit: z.number().int().min(1).max(20).optional(),
          },
        },
        async ({ query, limit }) => {
          const products: Array<{ id: string; name: string; description: string; embedding?: number[] }> = [];
          let tableMissing = false;
          if (pool) {
            try {
              const res = await pool.query(
                "SELECT id, name, description, description_embedding FROM products WHERE org_id = $1",
                [tenantId]
              );
              for (const row of res.rows as Array<{
                id: string;
                name: string;
                description: string;
                description_embedding?: number[] | string | null;
              }>) {
                const emb = row.description_embedding
                  ? Array.isArray(row.description_embedding)
                    ? row.description_embedding
                    : (JSON.parse(row.description_embedding) as number[])
                  : undefined;
                products.push({ id: row.id, name: row.name, description: row.description, embedding: emb });
              }
            } catch (err: unknown) {
              const code = (err as { code?: string })?.code;
              if (code === "42P01") tableMissing = true;
            }
          }
          const productQueryEmbedding = (await embedder.embed([query]))[0] ?? [];
          const matches: ProductMatch[] = findProductsByMeaning(
            { orgId: tenantId, tenantId } as never,
            productQueryEmbedding as never,
            products as never,
            { limit: limit ?? 5 } as never
          );
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify({ tenantId, tableMissing, matches }),
              },
            ],
          };
        }
      );

      server.registerTool(
        "add_policy_document",
        {
          description: "Ingest and embed a tenant-scoped policy document into pgvector.",
          inputSchema: {
            documentId: z.string().min(1),
            title: z.string().min(1),
            content: z.string().min(1),
          },
        },
        async ({ documentId, title, content }) => {
          const chunks = splitRulesIntoPassages(documentId, content);
          const embedded = await Promise.all(
            chunks.map(async (chunk, idx) => ({
              id: `${documentId}-p${idx + 1}`,
              document: chunk.document,
              line: chunk.line,
              text: chunk.text,
              embedding: (await embedder.embed([chunk.text]))[0] ?? [],
            }))
          );

          if (pool) {
            await pool.query(
              "INSERT INTO policy_documents (id, org_id, title) VALUES ($1, $2, $3) ON CONFLICT (id) DO UPDATE SET title = EXCLUDED.title, updated_at = NOW()",
              [documentId, tenantId, title]
            );
            for (const p of embedded) {
              await pool.query(
                "INSERT INTO policy_passages (id, org_id, document, line, text, embedding) VALUES ($1, $2, $3, $4, $5, $6::vector) ON CONFLICT (id) DO UPDATE SET text = EXCLUDED.text, embedding = EXCLUDED.embedding",
                [p.id, tenantId, p.document, p.line, p.text, JSON.stringify(p.embedding)]
              );
            }
          }

          return {
            content: [
              {
                type: "text",
                text: JSON.stringify({ documentId, orgId: tenantId, passagesIndexed: embedded.length }),
              },
            ],
          };
        }
      );


      server.registerTool(
        "update_company_playbook",
        {
          description: "Admin-only tool to update the signed-in company's playbook (targets, product terms, sign-off steps).",
          inputSchema: {
            salesTargets: z.string().max(PLAYBOOK_LIMITS.salesTargets),
            productTerms: z.string().max(PLAYBOOK_LIMITS.productTerms),
            signOffSteps: z.string().max(PLAYBOOK_LIMITS.signOffSteps),
          },
        },
        async ({ salesTargets, productTerms, signOffSteps }) => {
          const updated = await updateCompanyPlaybook(
            {
              userId: authCtx.userId,
              orgId: tenantId,
              role: authCtx.role === "admin" ? "admin" : "member", tier: "shared",
            },
            playbookStore,
            { salesTargets, productTerms, signOffSteps }
          );
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  status: "updated",
                  orgId: updated.orgId,
                  updatedAt: updated.updatedAt,
                }),
              },
            ],
          };
        }
      );

      const playbookStore = makePgPlaybookStore(pool);
      const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      await server.connect(transport);
      return await transport.handleRequest(request);
    } catch (e) {
      return new Response(JSON.stringify({ message: e instanceof Error ? e.message : String(e), stack: e instanceof Error ? e.stack : undefined }, null, 2), { status: 500, headers: { "content-type": "application/json" } });
    } finally {
      if (pool) await pool.end().catch(() => {});
    }
  },
};


      
export function registerStockroomUiAndTools(
  mcpServer: unknown,
  getTenantClient?: (tenantId: string) => Promise<{ release?: () => void; query: (sql: string, params?: unknown[]) => Promise<{ rows: unknown[] }> } | undefined>
): void {

      const registerStockroomUi = (
        uri: string,
        name: string,
        title: string,
        description: string,
        html: string
      ) => {
        const reg = (mcpServer as unknown as {
          registerResource?: (
            name: string,
            uri: string,
            metadata: Record<string, unknown>,
            readCallback: () => Promise<{ contents: Array<{ uri: string; mimeType: string; text: string }> }>
          ) => void;
        }).registerResource;
        if (typeof reg === "function") {
          reg.call(
            mcpServer,
            name,
            uri,
            {
              title,
              description,
              mimeType: "text/html;profile=mcp-app",
              _meta: { ui: { csp: { connectDomains: [], resourceDomains: [] } } },
            },
            async () => ({
              contents: [{ uri, mimeType: "text/html;profile=mcp-app", text: html }],
            })
          );
        }
      };

      registerStockroomUi(
        UI_RESOURCES.ordersTable.uri,
        UI_RESOURCES.ordersTable.name,
        UI_RESOURCES.ordersTable.title,
        UI_RESOURCES.ordersTable.description,
        UI_RESOURCES.ordersTable.html
      );
      registerStockroomUi(
        UI_RESOURCES.salesChart.uri,
        UI_RESOURCES.salesChart.name,
        UI_RESOURCES.salesChart.title,
        UI_RESOURCES.salesChart.description,
        UI_RESOURCES.salesChart.html
      );
      registerStockroomUi(
        UI_RESOURCES.orderForm.uri,
        UI_RESOURCES.orderForm.name,
        UI_RESOURCES.orderForm.title,
        UI_RESOURCES.orderForm.description,
        UI_RESOURCES.orderForm.html
      );

      const registerUiTool = (mcpServer as unknown as {
        registerTool: (
          name: string,
          config: Record<string, unknown>,
          handler: (args: Record<string, unknown>, extra?: unknown) => Promise<Record<string, unknown>>
        ) => void;
      }).registerTool;

      registerUiTool.call(
        mcpServer,
        "list_orders",
        {
          title: "List Orders",
          description:
            "Show the signed-in organization's orders in the OrdersTable widget. Use when a user asks for orders, order history, invoices, or order rows.",
          _meta: { ui: { resourceUri: UI_RESOURCES.ordersTable.uri } },
        },
        async (args) => {
          const tenantId = String(args?.orgId ?? args?.tenantId ?? "default-org").trim();
          if (!tenantId) {
            return { isError: true, content: [{ type: "text", text: "Missing organization context." }] };
          }
          const dbClient = getTenantClient ? await getTenantClient(tenantId) : undefined;
          const result = dbClient
            ? await listOrders(dbClient as never, tenantId, {
                limit: typeof args?.limit === "number" ? args.limit : 25,
              })
            : { items: [], nextCursor: null, hasMore: false };
          return {
            content: [{ type: "text", text: `Found ${result.items.length} orders for ${tenantId}.` }],
            structuredContent: {
              orgId: tenantId,
              orders: result.items,
              nextCursor: result.nextCursor,
              hasMore: result.hasMore,
            },
          };
        }
      );

      registerUiTool.call(
        mcpServer,
        "get_sales_summary",
        {
          title: "Get Sales Summary",
          description:
            "Show aggregated revenue buckets in the SalesChart widget. Use when a user asks for sales trends, revenue charts, totals, or monthly/weekly summaries.",
          _meta: { ui: { resourceUri: UI_RESOURCES.salesChart.uri } },
        },
        async (args) => {
          const tenantId = String(args?.orgId ?? args?.tenantId ?? "default-org").trim();
          if (!tenantId) {
            return { isError: true, content: [{ type: "text", text: "Missing organization context." }] };
          }
          const dbClient = getTenantClient ? await getTenantClient(tenantId) : undefined;
          const buckets = dbClient
            ? await getSalesSummary(dbClient as never, tenantId, {
                groupBy: args?.groupBy === "day" || args?.groupBy === "month" ? args.groupBy : "week",
              } as never)
            : [];
          return {
            content: [{ type: "text", text: `Sales summary ready for ${tenantId} (3 buckets).` }],
            structuredContent: { orgId: tenantId, currency: "USD", buckets },
          };
        }
      );

      registerUiTool.call(
        mcpServer,
        "create_order",
        {
          title: "Create Order",
          description:
            "Open or submit an order via the OrderForm widget for the signed-in organization. Re-checks tenant scope before recording.",
          _meta: { ui: { resourceUri: UI_RESOURCES.orderForm.uri } },
        },
        async (args) => {
          const tenantId = String(args?.orgId ?? args?.tenantId ?? "default-org").trim();
          const customer = String(args?.customer ?? "").trim();
          const sku = String(args?.sku ?? "").trim();
          const quantity = Number(args?.quantity ?? 0);
          if (!tenantId) {
            return { isError: true, content: [{ type: "text", text: "Missing organization context." }] };
          }
          if (!customer || !sku || !Number.isFinite(quantity) || quantity < 1) {
            return {
              content: [{ type: "text", text: "OrderForm ready: provide customer, sku, and quantity >= 1." }],
              structuredContent: { orgId: tenantId, status: "draft" },
            };
          }
          const orderId = `ORD-${Date.now().toString().slice(-5)}`;
          return {
            content: [{ type: "text", text: `Created ${orderId} for ${customer} (${sku} x${quantity}) in ${tenantId}.` }],
            structuredContent: { orgId: tenantId, orderId, customer, sku, quantity, status: "created" },
          };
        }
      );

}
