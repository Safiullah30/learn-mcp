import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig, type Plugin } from "vite-plus";

function ajvCjsResolver(): Plugin {
        const ajvDist = resolve(import.meta.dirname, "node_modules/ajv/dist");
        return {
                name: "ajv-cjs-resolver",
                enforce: "pre",
                resolveId(source, importer) {
                        if (source === "ajv") {
                                return resolve(ajvDist, "ajv.js");
                        }
                        if (!importer || !source.startsWith("./")) return null;
                        const normalizedImporter = importer.replaceAll("\\", "/");
                        if (!normalizedImporter.includes("/node_modules/ajv/")) return null;

                        const base = resolve(importer, "..", source);
                        for (const candidate of [base, `${base}.js`, resolve(base, "index.js")]) {
                                if (existsSync(candidate)) return candidate;
                        }
                        return null;
                },
        };
}

export default defineConfig({
        plugins: [ajvCjsResolver(), cloudflareTest({ config: true })],
        resolve: {
                alias: [
                        { find: /^ajv$/, replacement: resolve(import.meta.dirname, "node_modules/ajv/dist/ajv.js") },
                        { find: /^ajv\/dist\/core$/, replacement: resolve(import.meta.dirname, "node_modules/ajv/dist/core.js") },
                ],
        },
        optimizeDeps: {
                exclude: ["ajv"],
        },
});