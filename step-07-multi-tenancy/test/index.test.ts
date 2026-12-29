import { exports } from "cloudflare:workers";
import { expect, it } from "vite-plus/test";

it("rejects unauthenticated requests to /mcp with 401", async () => {
	const response = await exports.default.fetch("https://example.com/mcp", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }),
	});
	expect(response.status).toBe(401);
});