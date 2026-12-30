
## Step 09 — Generative UI (MCP Apps)
- **Deployed Worker:** https://learn-mcp-step-09.safiullah-mcp.workers.dev (`/mcp`)
- **Version ID:** d4671a02-dac7-4a37-b7e5-bfa11879630c
- **Widgets & Bundles:** `dist/ui/orders-table.html`, `dist/ui/sales-chart.html`, `dist/ui/order-form.html` (built via Vite in `build-widgets.cjs`)
- **UI Resources:** `ui://stockroom/orders-table`, `ui://stockroom/sales-chart`, `ui://stockroom/order-form` (`text/html;profile=mcp-app`)
- **Tools Wired:** `list_orders`, `get_sales_summary`, `create_order` with `structuredContent`, text fallbacks, `_meta.ui.resourceUri`, and tenant/org re-checks
- **Verification:** `npm run ui:build`, `npm run typecheck` (0 errors), `npx vitest run` (4/4 suites, 6/6 tests), `npm run deploy`
