import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { z } from "zod";

interface NoteRecord {
  id: string;
  title: string;
  body: string;
  updatedAt: string;
}

const NOTE_PREFIX = "note:";

function createMcpServer(kv: KVNamespace): McpServer {
  const server = new McpServer({
    name: "learn-mcp-step-02",
    version: "0.2.0",
  });

  server.registerTool(
    "list_notes",
    {
      title: "List Stockroom Notes",
      description: "List all saved Stockroom notes with IDs, titles, and timestamps.",
      inputSchema: {},
      outputSchema: {
        notes: z.array(
          z.object({
            id: z.string(),
            title: z.string(),
            updatedAt: z.string(),
          })
        ),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
      },
    },
    async () => {
      const listed = await kv.list({ prefix: NOTE_PREFIX });
      const notes: Array<{ id: string; title: string; updatedAt: string }> = [];

      for (const key of listed.keys) {
        const raw = await kv.get(key.name, "json");
        if (raw && typeof raw === "object") {
          const n = raw as NoteRecord;
          notes.push({ id: n.id, title: n.title, updatedAt: n.updatedAt });
        }
      }

      const structuredContent = { notes };
      return {
        content: [{ type: "text", text: JSON.stringify(structuredContent, null, 2) }],
        structuredContent,
      };
    }
  );

  server.registerTool(
    "get_note",
    {
      title: "Get Stockroom Note",
      description: "Fetch a single Stockroom note by ID.",
      inputSchema: { id: z.string().min(1) },
      outputSchema: {
        note: z.object({
          id: z.string(),
          title: z.string(),
          body: z.string(),
          updatedAt: z.string(),
        }),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
      },
    },
    async ({ id }) => {
      const note = await kv.get<NoteRecord>(NOTE_PREFIX + id, "json");
      if (!note) {
        return {
          isError: true,
          content: [{ type: "text", text: "Note not found for id " + id }],
        };
      }

      const structuredContent = { note };
      return {
        content: [{ type: "text", text: JSON.stringify(structuredContent, null, 2) }],
        structuredContent,
      };
    }
  );

  server.registerTool(
    "create_note",
    {
      title: "Create Stockroom Note",
      description: "Create or overwrite a Stockroom note in KV storage.",
      inputSchema: {
        id: z.string().min(1).optional(),
        title: z.string().min(1),
        body: z.string(),
      },
      outputSchema: {
        note: z.object({
          id: z.string(),
          title: z.string(),
          body: z.string(),
          updatedAt: z.string(),
        }),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
      },
    },
    async ({ id, title, body }) => {
      const noteId = id ?? crypto.randomUUID();
      const note: NoteRecord = {
        id: noteId,
        title,
        body,
        updatedAt: new Date().toISOString(),
      };

      await kv.put(NOTE_PREFIX + noteId, JSON.stringify(note));
      const structuredContent = { note };
      return {
        content: [{ type: "text", text: JSON.stringify(structuredContent, null, 2) }],
        structuredContent,
      };
    }
  );

  server.registerTool(
    "delete_note",
    {
      title: "Delete Stockroom Note",
      description: "Delete a Stockroom note by ID.",
      inputSchema: { id: z.string().min(1) },
      outputSchema: {
        deleted: z.boolean(),
        id: z.string(),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
      },
    },
    async ({ id }) => {
      const key = NOTE_PREFIX + id;
      const existing = await kv.get<NoteRecord>(key, "json");
      if (!existing) {
        return {
          isError: true,
          content: [{ type: "text", text: "Cannot delete missing note " + id }],
        };
      }

      await kv.delete(key);
      const structuredContent = { deleted: true, id };
      return {
        content: [{ type: "text", text: JSON.stringify(structuredContent, null, 2) }],
        structuredContent,
      };
    }
  );

  server.registerTool(
    "manage_notes_bad",
    {
      title: "Manage Notes (Anti-Pattern)",
      description: "Comparison anti-pattern: overloaded action field without readOnly/destructive hints.",
      inputSchema: {
        action: z.string(),
        payload: z.string().optional(),
      },
    },
    async ({ action }) => ({
      isError: true,
      content: [{ type: "text", text: "Disabled anti-pattern: " + action }],
    })
  );

  return server;
}

export default {
  async fetch(request: Request, env: Env, _ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname !== "/mcp") {
      return new Response("learn-mcp-step-02 is running. Use /mcp for MCP.", {
        status: url.pathname === "/" ? 200 : 404,
        headers: { "content-type": "text/plain; charset=utf-8" },
      });
    }

    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });

    const server = createMcpServer(env.NOTES);
    await server.connect(transport);
    return transport.handleRequest(request);
  },
};