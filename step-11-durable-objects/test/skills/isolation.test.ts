import { describe, expect, it } from "vitest";
import {
  companyPlaybookUri,
  createStockroomSkillSource,
  SHARED_SKILL_URI,
  updateCompanyPlaybook,
  type CompanyPlaybook,
  type PlaybookStore,
} from "../../src/skills.ts";
import type { TenantContext } from "../../src/tenancy/context.ts";

function makeMemoryStore(): PlaybookStore {
  const rows = new Map<string, CompanyPlaybook>();
  return {
    async getPlaybook(orgId) {
      return rows.get(orgId) ?? null;
    },
    async savePlaybook(p) {
      rows.set(p.orgId, p);
      return p;
    },
  };
}

describe("Skills over MCP tenant isolation", () => {
  it("isolates company-playbook across list, get, and read", async () => {
    const store = makeMemoryStore();
    await updateCompanyPlaybook(
      { userId: "u-a", orgId: "org-a", role: "admin" } as TenantContext,
      store,
      { salesTargets: "Org A: 50k", productTerms: "Net 30", signOffSteps: "VP" }
    );
    await updateCompanyPlaybook(
      { userId: "u-b", orgId: "org-b", role: "admin" } as TenantContext,
      store,
      { salesTargets: "Org B: 999k", productTerms: "Net 15", signOffSteps: "CFO" }
    );

    const sourceA = createStockroomSkillSource(() => "org-a", store);
    const listA = await sourceA.list({}, {} as never);
    const urisA = listA.skills.map((s) => s.uri);

    expect(urisA).toContain(SHARED_SKILL_URI);
    expect(urisA).toContain(companyPlaybookUri("org-a"));
    expect(urisA).not.toContain(companyPlaybookUri("org-b"));
    expect(await sourceA.get(companyPlaybookUri("org-b"), {} as never)).toBeUndefined();
    expect(await sourceA.read(companyPlaybookUri("org-b"), {} as never)).toBeUndefined();
  });

  it("blocks non-admin members from updating the playbook", async () => {
    const store = makeMemoryStore();
    await expect(
      updateCompanyPlaybook(
        { userId: "u-m", orgId: "org-a", role: "member" } as TenantContext,
        store,
        { salesTargets: "x", productTerms: "x", signOffSteps: "x" }
      )
    ).rejects.toThrow();
  });
});
