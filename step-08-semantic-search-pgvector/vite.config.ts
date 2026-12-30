import workersLint from "@cloudflare/oxlint-config/vite-plus";
import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig } from "vite-plus";

export default defineConfig({
	plugins: [
		{
			name: "ajv-core-resolver",
			resolveId(id, importer) {
				if (
					importer &&
					importer.replace(/\\/g, "/").endsWith("/ajv/dist/ajv.js") &&
					id === "./core"
				) {
					return "D:/MCP app/learn-mcp/step-08-semantic-search-pgvector/node_modules/ajv/dist/core.js";
				}
				return null;
			},
		},
		cloudflare(),
	],
	fmt: { useTabs: true },
	lint: {
		extends: [workersLint],
		env: workersLint.env,
		ignorePatterns: workersLint.ignorePatterns,
		options: { typeAware: true, typeCheck: true },
		overrides: [
			{
				files: ["cloudflare.config.ts"],
				rules: { "import/no-namespace": "off" },
			},
			{
				files: ["src/**"],
				rules: {
					"no-console": ["error", { allow: ["log", "warn", "error"] }],
				},
			},
		],
	},
});
