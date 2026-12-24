import { createMcpHandler } from "agents/mcp/server";
import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

function createServer(): McpServer {
  const server = new McpServer({
    name: "learn-mcp-step-01",
    version: "0.1.0",
  });

  server.registerTool(
    "greet",
    {
      description: "Return a friendly greeting for a person by name.",
      inputSchema: {
        name: z.string().min(1).describe("Person's name"),
      },
    },
    async ({ name }) => ({
      content: [{ type: "text", text: `Hello, ${name}! Welcome to Stockroom.` }],
    }),
  );

  server.registerTool(
    "get_time",
    {
      description: "Return the current time, optionally formatted for an IANA timezone.",
      inputSchema: {
        timezone: z.string().optional().describe("IANA timezone, e.g. Asia/Karachi"),
      },
    },
    async ({ timezone }) => {
      const now = new Date();
      const tz = timezone || "UTC";
      const formatted = new Intl.DateTimeFormat("en-US", {
        timeZone: tz,
        dateStyle: "full",
        timeStyle: "long",
      }).format(now);
      return {
        content: [{ type: "text", text: `${tz}: ${formatted}` }],
      };
    },
  );

  return server;
}

const mcpHandler = createMcpHandler(() => createServer());

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/mcp") {
      return mcpHandler(request, env, ctx);
    }
    return new Response("learn-mcp-step-01 is running. Use /mcp for MCP.", {
      status: 200,
    });
  },
};
