import { vi, describe, it, expect } from "vitest";

vi.mock("@modelcontextprotocol/sdk/validation/ajv-provider.js", () => ({
	AjvJsonSchemaValidator: class {
		getValidator() {
			return () => true;
		}
	},
}));

vi.mock("pg", () => ({
	default: { Pool: class {}, Client: class {} },
	Pool: class {},
	Client: class {},
}));

import worker from "../src/index.ts";

describe("Worker /mcp auth gate", () => {
	it("rejects unauthenticated requests to /mcp with 401", async () => {
		const env = (globalThis as { __env__?: unknown }).__env__ ?? {};
		const response = await worker.fetch(
			new Request("https://example.com/mcp", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }),
			}),
			env as never,
			{} as never
		);
		expect(response.status).toBe(401);
	});
});
