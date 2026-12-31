import {
  requireAdmin,
  tenantKey,
  type TenantContext,
  type TenantRole,
} from "./context.ts";

export interface CompanySettings {
  currency: string;
  fiscalYearStartMonth: number;
  salesThreshold: number;
}

export interface CompanyMembershipRecord {
  orgId: string;
  name: string;
  role: TenantRole;
  tier: "shared" | "enterprise";
}

export interface TenantStore {
  listMemberships(userId: string): Promise<CompanyMembershipRecord[]>;
  getKv(key: string): Promise<string | null>;
  setKv(key: string, value: string): Promise<void>;
  deleteKv(key: string): Promise<void>;
  readSettingsFromDb(ctx: TenantContext): Promise<CompanySettings>;
  writeSettingsToDb(ctx: TenantContext, settings: CompanySettings): Promise<void>;
  inviteMember(ctx: TenantContext, email: string, role: TenantRole): Promise<{ status: "invited" }>;
  removeMember(ctx: TenantContext, targetUserId: string): Promise<{ status: "removed" }>;
}

export async function listMyCompanies(ctx: TenantContext, store: TenantStore) {
  const companies = await store.listMemberships(ctx.userId);
  return {
    activeOrgId: ctx.orgId,
    companies,
    reconnectNotice: "To work in another company, reconnect so a new token is issued for that organization.",
  };
}

export async function getCompanySettings(ctx: TenantContext, store: TenantStore): Promise<CompanySettings> {
  const key = tenantKey(ctx, "settings");
  const cached = await store.getKv(key);
  if (cached) {
    return JSON.parse(cached) as CompanySettings;
  }
  const settings = await store.readSettingsFromDb(ctx);
  await store.setKv(key, JSON.stringify(settings));
  return settings;
}

export async function updateCompanySettings(
  ctx: TenantContext,
  store: TenantStore,
  settings: CompanySettings
): Promise<CompanySettings> {
  requireAdmin(ctx);
  await store.writeSettingsToDb(ctx, settings);
  await store.deleteKv(tenantKey(ctx, "settings"));
  return settings;
}

export async function inviteCompanyMember(
  ctx: TenantContext,
  store: TenantStore,
  input: { email: string; role: TenantRole }
) {
  requireAdmin(ctx);
  return store.inviteMember(ctx, input.email, input.role);
}

export async function removeCompanyMember(
  ctx: TenantContext,
  store: TenantStore,
  input: { targetUserId: string }
) {
  requireAdmin(ctx);
  return store.removeMember(ctx, input.targetUserId);
}
