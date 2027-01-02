MCP Endpoint: https://learn-mcp-step-12.safiullah-mcp.workers.dev/mcp

Reflection:
- Cloudflare Queues let bulk_import_orders return an importId immediately while processing 50-row batches in the background with retries and a dead-letter queue.
- Using the tenant envelope, active DB role re-check, and idempotent (import_id, row_number) keys keeps retries safe and prevents cross-tenant writes.
- Next I will learn Step 13 (Cloudflare Workflows) for multi-step durable jobs with waits.
