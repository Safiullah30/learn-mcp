import { McpServer, ResourceTemplate } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { z } from "zod";
import { createAuth } from "./auth.ts";

interface NoteRecord { id: string; title: string; body: string; updatedAt: string; }
interface AuthContext { userId: string; orgId: string; role: string; }
interface EnvWithSecret extends Env { BETTER_AUTH_SECRET?: string; }

function notePrefixFor(ctx: AuthContext): string {
  return `org:${ctx.orgId}:user:${ctx.userId}:note:`;
}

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
        return new Response("learn-mcp-step-04 is running. Use /mcp for MCP.", {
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
      const authCtx: AuthContext = { userId: session.user.id, orgId: `personal-${session.user.id}`, role: "admin" };
      const server = new McpServer({ name: "learn-mcp-step-04", version: "0.4.0" });
      const prefix = notePrefixFor(authCtx);
      server.registerTool("list_notes", { title: "List Stockroom Notes", description: "List notes", inputSchema: {} }, async () => {
        const listed = await env.NOTES.list({ prefix });
        return { content: [{ type: "text", text: JSON.stringify(listed.keys) }] };
      });
      const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
      await server.connect(transport);
      return await transport.handleRequest(request);
    } catch (e) {
      return new Response(JSON.stringify({
        message: e instanceof Error ? e.message : String(e),
        stack: e instanceof Error ? e.stack : undefined,
      }, null, 2), { status: 500, headers: { "content-type": "application/json" } });
    }
  },
};
