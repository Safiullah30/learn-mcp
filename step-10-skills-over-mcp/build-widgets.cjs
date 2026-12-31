const fs = require("node:fs");
const path = require("node:path");
const { build } = require("vite");

async function main() {
	const uiDir = path.resolve("src/ui");
	const outDir = path.resolve("dist/ui");
	fs.mkdirSync(outDir, { recursive: true });

	const entries = [
		{ name: "orders-table", entry: path.join(uiDir, "orders-table.tsx") },
		{ name: "sales-chart", entry: path.join(uiDir, "sales-chart.tsx") },
		{ name: "order-form", entry: path.join(uiDir, "order-form.tsx") },
	];

	for (const item of entries) {
		if (!fs.existsSync(item.entry)) {
			console.log(`Skipping ${item.name} (missing ${item.entry})`);
			continue;
		}

		await build({
			configFile: false,
			build: {
				outDir,
				emptyOutDir: false,
				lib: {
					entry: item.entry,
					formats: ["iife"],
					name: item.name.replace(/-/g, "_"),
					fileName: () => `${item.name}.js`,
				},
				rollupOptions: {
					output: {
						inlineDynamicImports: true,
					},
				},
			},
		});

		const jsPath = path.join(outDir, `${item.name}.js`);
		const jsCode = fs.readFileSync(jsPath, "utf8");
		const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${item.name}</title>
  <style>
    :root { color-scheme: light dark; }
    body { margin: 0; font-family: system-ui, -apple-system, sans-serif; padding: 12px; }
  </style>
</head>
<body>
  <div id="root"></div>
  <script>${jsCode}</script>
</body>
</html>`;
		fs.writeFileSync(path.join(outDir, `${item.name}.html`), html, "utf8");
		console.log(`Built dist/ui/${item.name}.html`);
	}
}

main().catch((err) => {
	console.error(err);
	process.exit(1);
});