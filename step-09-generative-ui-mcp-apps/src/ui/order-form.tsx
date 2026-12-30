import React, { useState } from "react";
import { createRoot } from "react-dom/client";
import { useMcpApp } from "./use-mcp-app";

function OrderFormWidget() {
	const { app, error, loading } = useMcpApp();
	const [customer, setCustomer] = useState("");
	const [sku, setSku] = useState("");
	const [quantity, setQuantity] = useState(1);
	const [statusMsg, setStatusMsg] = useState<string | null>(null);
	const [submitting, setSubmitting] = useState(false);

	async function onSubmit(e: React.FormEvent) {
		e.preventDefault();
		if (!app) {
			setStatusMsg("Host connection unavailable.");
			return;
		}
		setSubmitting(true);
		setStatusMsg(null);
		try {
			await app.callServerTool({
				name: "create_order",
				arguments: { customer: customer.trim(), sku: sku.trim(), quantity: Number(quantity) },
			});
			setStatusMsg("Order submitted.");
			setCustomer("");
			setSku("");
			setQuantity(1);
		} catch (err: unknown) {
			setStatusMsg(err instanceof Error ? err.message : "Failed to create order.");
		} finally {
			setSubmitting(false);
		}
	}

	if (loading) return <p role="status">Loading order form...</p>;
	if (error) return <p role="alert">Error: {error}</p>;

	return (
		<form onSubmit={onSubmit} style={{ display: "grid", gap: 8, maxWidth: 420 }}>
			<h2 style={{ margin: 0, fontSize: "1rem" }}>Create Order</h2>
			<label style={{ display: "grid", gap: 4 }}>
				<span>Customer</span>
				<input required value={customer} onChange={(e) => setCustomer(e.target.value)} />
			</label>
			<label style={{ display: "grid", gap: 4 }}>
				<span>SKU</span>
				<input required value={sku} onChange={(e) => setSku(e.target.value)} />
			</label>
			<label style={{ display: "grid", gap: 4 }}>
				<span>Quantity</span>
				<input type="number" min={1} required value={quantity} onChange={(e) => setQuantity(Number(e.target.value))} />
			</label>
			<button type="submit" disabled={submitting}>
				{submitting ? "Submitting..." : "Submit order"}
			</button>
			{statusMsg && <p role="status" style={{ margin: 0 }}>{statusMsg}</p>}
		</form>
	);
}

const rootEl = document.getElementById("root");
if (rootEl) createRoot(rootEl).render(<OrderFormWidget />);
