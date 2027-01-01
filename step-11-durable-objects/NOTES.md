MCP Endpoint: https://learn-mcp-step-11.safiullah-mcp.workers.dev/mcp

# Step 11 Notes`n

Reflection:
- Durable Objects with SQLite storage keep per-user draft orders isolated and enforce exact 20/min write rate limits.
- Using verified tenancy keys (userObjectName) prevents cross-tenant state leaks while 24-hour alarms clean stale drafts.
- Pairing Hyperdrive/Postgres order submission with DO drafts keeps multi-step MCP flows atomic.
