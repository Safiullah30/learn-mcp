import React, { useState } from "react";
import { createRoot } from "react-dom/client";
import { useMcpApp } from "./use-mcp-app";

interface OrderRow {
	id: string | number;
	customer?: string;
	status?: string;
	total?: number;
}

interface OrdersPayload {
	orders?: OrderRow[];
	nextCursor?: string | null;
}

function OrdersTableWidget() {
	const { app, data, error, loading } = useMcpApp<OrdersPayload>();
	const [busy, setBusy] = useState(false);

	const orders = Array.isArray(data?.orders) ? data.orders : [];

	async function loadNextPage() {
		if (!app || !data?.nextCursor) return;
		setBusy(true);
		try {
			await app.callServerTool({
				name: "list_orders",
				arguments: { cursor: data.nextCursor },
			});
		} finally {
			setBusy(false);
		}
	}

	if (loading) return <p role="status">Loading orders...</p>;
	if (error) return <p role="alert">Error: {error}</p>;

	return (
		<section aria-label="Orders table">
			<h2 style={{ margin: "0 0 8px", fontSize: "1rem" }}>Orders</h2>
			{orders.length === 0 ? (
				<p>No orders found for your organization.</p>
			) : (
				<table style={{ width: "100%", borderCollapse: "collapse", fontSize: "0.9rem" }}>
					<thead>
						<tr>
							<th style={{ textAlign: "left", borderBottom: "1px solid currentColor", padding: 6 }}>ID</th>
							<th style={{ textAlign: "left", borderBottom: "1px solid currentColor", padding: 6 }}>Customer</th>
							<th style={{ textAlign: "left", borderBottom: "1px solid currentColor", padding: 6 }}>Status</th>
							<th style={{ textAlign: "right", borderBottom: "1px solid currentColor", padding: 6 }}>Total</th>
						</tr>
					</thead>
					<tbody>
						{orders.map((row) => (
							<tr key={String(row.id)}>
								<td style={{ borderBottom: "1px solid rgba(128,128,128,0.25)", padding: 6 }}>{String(row.id)}</td>
								<td style={{ borderBottom: "1px solid rgba(128,128,128,0.25)", padding: 6 }}>{row.customer ?? "-"}</td>
								<td style={{ borderBottom: "1px solid rgba(128,128,128,0.25)", padding: 6 }}>{row.status ?? "open"}</td>
								<td style={{ borderBottom: "1px solid rgba(128,128,128,0.25)", padding: 6, textAlign: "right" }}>
									{typeof row.total === "number" ? row.total.toFixed(2) : "-"}
								</td>
							</tr>
						))}
					</tbody>
				</table>
			)}
			{data?.nextCursor && (
				<button type="button" disabled={busy} onClick={loadNextPage} style={{ marginTop: 10 }}>
					{busy ? "Loading..." : "Next page"}
				</button>
			)}
		</section>
	);
}

const rootEl = document.getElementById("root");
if (rootEl) createRoot(rootEl).render(<OrdersTableWidget />);
