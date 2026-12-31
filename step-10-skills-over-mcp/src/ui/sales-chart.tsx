import React from "react";
import { createRoot } from "react-dom/client";
import { useMcpApp } from "./use-mcp-app";

interface Bucket {
	label: string;
	amount: number;
}

interface SummaryPayload {
	currency?: string;
	buckets?: Bucket[];
}

function SalesChartWidget() {
	const { data, error, loading } = useMcpApp<SummaryPayload>();
	const buckets = Array.isArray(data?.buckets) ? data.buckets : [];
	const maxVal = Math.max(1, ...buckets.map((b) => Number(b.amount) || 0));

	if (loading) return <p role="status">Loading sales summary...</p>;
	if (error) return <p role="alert">Error: {error}</p>;

	return (
		<section aria-label="Sales summary chart">
			<h2 style={{ margin: "0 0 10px", fontSize: "1rem" }}>
				Sales Summary {data?.currency ? `(${data.currency})` : ""}
			</h2>
			{buckets.length === 0 ? (
				<p>No sales summary points available.</p>
			) : (
				<div style={{ display: "grid", gap: 8 }}>
					{buckets.map((b) => {
						const pct = Math.max(2, Math.round(((Number(b.amount) || 0) / maxVal) * 100));
						return (
							<div key={b.label}>
								<div style={{ display: "flex", justifyContent: "space-between", fontSize: "0.85rem" }}>
									<span>{b.label}</span>
									<span>{Number(b.amount).toFixed(2)}</span>
								</div>
								<div style={{ height: 10, background: "rgba(128,128,128,0.2)", borderRadius: 4, overflow: "hidden" }}>
									<div style={{ width: `${pct}%`, height: "100%", background: "currentColor" }} />
								</div>
							</div>
						);
					})}
				</div>
			)}
		</section>
	);
}

const rootEl = document.getElementById("root");
if (rootEl) createRoot(rootEl).render(<SalesChartWidget />);
