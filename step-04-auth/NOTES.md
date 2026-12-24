Live MCP URL: https://learn-mcp-step-03.safiullah-mcp.workers.dev/mcp

## Tool, Resource, or Prompt? (Stockroom Server Review)

| Feature | Primitive | Who Controls It | Why |
| :--- | :--- | :--- | :--- |
| `list_notes` | Tool | Model | Model checks available notes when answering questions |
| `get_note` | Tool | Model | Model fetches a specific note by ID during reasoning |
| `create_note` | Tool | Model | Mutates KV storage (write action) |
| `delete_note` | Tool | Model | Destructive action on KV storage |
| `note://{id}` | Resource | App / User | Read-only data with a fixed URI that a user or host app attaches |
| `summarize_notes` | Prompt | User | Reusable message template picked by a person with optional `tag` |

## Why MCP Prompts Are Rarely Used Today (vs. Skills in Step 10)
MCP prompts still exist in the spec, but clients show them inconsistently and a person has to pick them manually from a menu. A **skill served over MCP** (Step 10) works better across clients because the **model** discovers and loads the skill instructions automatically when a task needs them, instead of relying on the user to trigger a slash-menu prompt.

## Reflection
- What I learned: The three MCP primitives (tools, resources, prompts) and who controls each one, plus how `note://{id}` templates expose KV data as read-only resources.
- What was hard and how I got past it: Running `cf`/`tsc` from the wrong folder and copying files carefully; fixed by staying inside `step-03-resources-and-prompts` and updating `cloudflare.config.ts` and `src/index.ts` in VS Code.
- What I will learn next on my own: How Claude and ChatGPT surface resources/prompts differently, and how Step 04 adds auth with Better Auth and D1.