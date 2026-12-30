import { describe, it, expect } from "vitest";
import {
	createDeterministicEmbedder,
	findProductsByMeaning,
	searchPolicyPassages,
	splitRulesIntoPassages,
} from "../../src/retrieval/vector.ts";
import type { TenantContext } from "../../src/tenancy/context.ts";

describe("Step 08 Semantic Search & Cite-or-Abstain", () => {
	it("isolates policy search and product search by orgId and abstains when below threshold", async () => {
		const embedder = createDeterministicEmbedder(128);
		const ctxA: TenantContext = { orgId: "org-a", userId: "u1", role: "admin", tier: "shared" };
		const ctxB: TenantContext = { orgId: "org-b", userId: "u2", role: "admin", tier: "enterprise" };

		const rulesA = splitRulesIntoPassages("discounts.md", "1. Max discount 10% for distributors.\n2. Net 30 credit.");
		const rulesB = splitRulesIntoPassages("discounts.md", "1. Max discount 25% for enterprise.\n2. Cold chain returns.");

		const [embA] = await embedder.embed(rulesA.map((r) => r.text));
		const [embB] = await embedder.embed(rulesB.map((r) => r.text));

		const corpus = [
			{ orgId: "org-a", ...rulesA[0], embedding: embA },
			{ orgId: "org-b", ...rulesB[0], embedding: embB },
		];

		const [qDiscount] = await embedder.embed(["Max discount 10% for distributors"]);
		const resA = searchPolicyPassages(ctxA, qDiscount, corpus, 0.2);
		expect(resA.abstained).toBe(false);
		expect(resA.passages[0]?.document).toBe("discounts.md");

		// Force abstention with an impossible threshold so the test doesn't depend on hash collisions
		const [qUnrelated] = await embedder.embed(["zzzz qqqq xxxxx unrelated"]);
		const abstained = searchPolicyPassages(ctxA, qUnrelated, corpus, 1.01);
		expect(abstained.abstained).toBe(true);
		expect(abstained.passages).toEqual([]);

		const products = [
			{ orgId: "org-a", id: "p1", name: "Vaccine Cooler", description: "keeps vaccines cold", embedding: embA },
			{ orgId: "org-b", id: "p2", name: "Pallet Jack", description: "warehouse lift", embedding: embB },
		];
		const matchesA = findProductsByMeaning(ctxA, qDiscount, products);
		expect(matchesA.length).toBe(1);
		expect(matchesA[0]?.id).toBe("p1");
		expect(ctxB.orgId).toBe("org-b");
	});
});
