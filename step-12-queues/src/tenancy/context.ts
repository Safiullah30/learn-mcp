export type TenantTier = "shared" | "enterprise";
export type TenantRole = "owner" | "admin" | "member";

export interface TenantContext {
  orgId: string;
  userId: string;
  role: TenantRole;
  tier: TenantTier;
}

export interface TenantEnvelope {
  orgId: string;
  userId: string;
  requestId: string;
}

export interface MembershipChecker {
  getMembership(userId: string, orgId: string): Promise<{ role: TenantRole } | null>;
  getTenantTier(orgId: string): Promise<TenantTier>;
}

const SAFE_PART = /[^a-zA-Z0-9:_-]/g;

function sanitizePart(value: string): string {
  return value.trim().replace(SAFE_PART, "_");
}

export function tenantKey(ctx: Pick<TenantContext, "orgId">, ...parts: string[]): string {
  const org = sanitizePart(ctx.orgId);
  const tail = parts.map(sanitizePart).filter(Boolean);
  return tail.length > 0 ? `org:${org}:${tail.join(":")}` : `org:${org}`;
}

export function tenantObjectName(ctx: Pick<TenantContext, "orgId">): string {
  return `tenant:${sanitizePart(ctx.orgId)}`;
}

export function createTenantEnvelope(ctx: Pick<TenantContext, "orgId" | "userId">, requestId: string): TenantEnvelope {
  return {
    orgId: ctx.orgId,
    userId: ctx.userId,
    requestId,
  };
}

export async function resolveTenantContext(
  tokenClaims: { orgId: string; userId: string },
  checker: MembershipChecker
): Promise<TenantContext> {
  if (!tokenClaims.orgId || !tokenClaims.userId) {
    throw new Error("UNAUTHORIZED_TENANT");
  }
  const membership = await checker.getMembership(tokenClaims.userId, tokenClaims.orgId);
  if (!membership) {
    throw new Error("FORBIDDEN_NOT_MEMBER");
  }
  const tier = await checker.getTenantTier(tokenClaims.orgId);
  return {
    orgId: tokenClaims.orgId,
    userId: tokenClaims.userId,
    role: membership.role,
    tier,
  };
}

export function requireAdmin(ctx: TenantContext): void {
  if (ctx.role !== "admin" && ctx.role !== "owner") {
    throw new Error("FORBIDDEN_ADMIN_REQUIRED");
  }
}

export function userObjectName(ctx: { orgId: string; userId: string }): string {
  return `org:${sanitizePart(ctx.orgId)}:user:${sanitizePart(ctx.userId)}`;
}
