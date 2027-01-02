import { useEffect, useState } from "react";
import { App } from "@modelcontextprotocol/ext-apps";

export function useMcpApp<TData = unknown>() {
	const [app, setApp] = useState<App | null>(null);
	const [data, setData] = useState<TData | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [loading, setLoading] = useState<boolean>(true);

	useEffect(() => {
		const instance = new App({ name: "stockroom-widget", version: "0.9.0" });
		let cancelled = false;

		instance.ontoolresult = (result) => {
			if (cancelled) return;
			setLoading(false);
			if (result.isError) {
				setError("Tool returned an error.");
				return;
			}
			const structured = (result as { structuredContent?: TData }).structuredContent;
			if (structured !== undefined) {
				setData(structured);
				return;
			}
			const textItem = result.content?.find(
				(item): item is { type: "text"; text: string } => item.type === "text"
			);
			if (textItem) {
				try {
					setData(JSON.parse(textItem.text) as TData);
				} catch {
					setData(textItem.text as unknown as TData);
				}
			}
		};

		instance
			.connect()
			.then(() => {
				if (!cancelled) {
					setApp(instance);
					setLoading(false);
				}
			})
			.catch((err: unknown) => {
				if (!cancelled) {
					setError(err instanceof Error ? err.message : "Failed to connect to host");
					setLoading(false);
				}
			});

		return () => {
			cancelled = true;
		};
	}, []);

	return { app, data, setData, error, loading };
}
