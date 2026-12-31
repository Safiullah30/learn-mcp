import { describe, it, expect } from "vitest";
import {
  createTenantEnvelope,
  requireAdmin,
  resolveTenantContext,
  tenantKey,
  tenantObjectName,
  type MembershipChecker,
  type TenantContext,
} from "../../src/tenancy/context.ts";
import {
  getCompanySettings,
  updateCompanySettings,
  type TenantStore,
} from "../../src/tenancy/tools.ts";
import { resolveDatabaseUrl } from "../../src/db/router.ts";

describe("Step 07 Multi-Tenant Guards & Routing", () => {
  it("scopes KV keys, Durable Object names, and envelopes to orgId", () => {
    const ctxA: TenantContext = { orgId: "org-shared-a", userId: "u1", role: "admin", tier: "shared" };
    const ctxB: TenantContext = { orgId: "org-ent-b", userId: "u2", role: "member", tier: "enterprise" };

    expect(tenantKey(ctxA, "settings")).toBe("org:org-shared-a:settings");
    expect(tenantKey(ctxB, "settings")).toBe("org:org-ent-b:settings");
    expect(tenantKey(ctxA, "settings")).not.toBe(tenantKey(ctxB, "settings"));
    expect(tenantObjectName(ctxA)).toBe("tenant:org-shared-a");
    expect(createTenantEnvelope(ctxA, "req-1")).toEqual({
      orgId: "org-shared-a",
      userId: "u1",
      requestId: "req-1",
    });
  });

  it("routes shared tenants to shared DB and enterprise tenants to dedicated DB", () => {
    const env = {
      DATABASE_URL: "postgres://shared-db",
      ENTERPRISE_DATABASE_URL: "postgres://enterprise-db",
    };
    const sharedCtx: TenantContext = { orgId: "org-a", userId: "u1", role: "member", tier: "shared" };
    const entCtx: TenantContext = { orgId: "org-b", userId: "u2", role: "admin", tier: "enterprise" };

    expect(resolveDatabaseUrl(sharedCtx, env)).toBe("postgres://shared-db");
    expect(resolveDatabaseUrl(entCtx, env)).toBe("postgres://enterprise-db");
  });

  it("rejects removed members, demoted admins, and non-admin settings updates", async () => {
    const checker: MembershipChecker = {
      async getMembership(userId, orgId) {
        if (userId === "removed-user" && orgId === "org-a") return null;
        if (userId === "demoted-user" && orgId === "org-a") return { role: "member" };
        return { role: "admin" };
      },
      async getTenantTier(orgId) {
        return orgId === "org-ent" ? "enterprise" : "shared";
      },
    };

    await expect(resolveTenantContext({ orgId: "org-a", userId: "removed-user" }, checker)).rejects.toThrow(
      "FORBIDDEN_NOT_MEMBER"
    );

    const demotedCtx = await resolveTenantContext({ orgId: "org-a", userId: "demoted-user" }, checker);
    expect(() => requireAdmin(demotedCtx)).toThrow("FORBIDDEN_ADMIN_REQUIRED");

    const kv = new Map<string, string>();
    const dbSettings = new Map<string, { currency: string; fiscalYearStartMonth: number; salesThreshold: number }>();
    const store: TenantStore = {
      async listMemberships() {
        return [];
      },
      async getKv(key) {
        return kv.get(key) ?? null;
      },
      async setKv(key, value) {
        kv.set(key, value);
      },
      async deleteKv(key) {
        kv.delete(key);
      },
      async readSettingsFromDb(ctx) {
        return (
          dbSettings.get(ctx.orgId) ?? {
            currency: ctx.tier === "enterprise" ? "EUR" : "USD",
            fiscalYearStartMonth: 1,
            salesThreshold: 1000,
          }
        );
      },
      async writeSettingsToDb(ctx, settings) {
        dbSettings.set(ctx.orgId, settings);
      },
      async inviteMember() {
        return { status: "invited" };
      },
      async removeMember() {
        return { status: "removed" };
      },
    };

    const nextSettings = { currency: "PKR", fiscalYearStartMonth: 7, salesThreshold: 5000 };
    await expect(updateCompanySettings(demotedCtx, store, nextSettings)).rejects.toThrow(
      "FORBIDDEN_ADMIN_REQUIRED"
    );

    const adminCtx: TenantContext = { orgId: "org-a", userId: "u1", role: "admin", tier: "shared" };
    await updateCompanySettings(adminCtx, store, nextSettings);
    const loaded = await getCompanySettings(adminCtx, store);
    expect(loaded).toEqual(nextSettings);
    expect(kv.has("org:org-a:settings")).toBe(true);
  });
});
