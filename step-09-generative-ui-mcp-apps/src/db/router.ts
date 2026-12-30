import type { TenantContext } from "../tenancy/context.ts";

export interface RouterEnv {
  DATABASE_URL?: string;
  ENTERPRISE_DATABASE_URL?: string;
  HYPERDRIVE?: { connectionString?: string };
  HYPERDRIVE_ENTERPRISE?: { connectionString?: string };
}

export function resolveDatabaseUrl(ctx: TenantContext, env: RouterEnv): string {
  if (ctx.tier === "enterprise") {
    const dedicated = env.HYPERDRIVE_ENTERPRISE?.connectionString ?? env.ENTERPRISE_DATABASE_URL;
    if (!dedicated) {
      throw new Error("MISSING_ENTERPRISE_DATABASE");
    }
    return dedicated;
  }
  const shared = env.HYPERDRIVE?.connectionString ?? env.DATABASE_URL;
  if (!shared) {
    throw new Error("MISSING_SHARED_DATABASE");
  }
  return shared;
}
