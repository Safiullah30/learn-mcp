import { execFileSync } from "node:child_process";

const rawList = process.env.TENANT_DATABASE_URLS ?? process.env.DATABASE_URL ?? "";
const urls = rawList
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);

if (urls.length === 0) {
  console.error("Set TENANT_DATABASE_URLS (comma-separated) or DATABASE_URL before running migrations.");
  process.exit(1);
}

for (const [idx, url] of urls.entries()) {
  console.log(`Applying migrations to tenant DB #${idx + 1}...`);
  execFileSync(process.execPath, ["scripts/migrate.mjs"], {
    stdio: "inherit",
    env: { ...process.env, DATABASE_URL: url },
  });
}
