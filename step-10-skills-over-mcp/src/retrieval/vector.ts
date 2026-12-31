import type { TenantContext } from "../tenancy/context.ts";

export interface Embedder {
	embed(texts: string[]): Promise<number[][]>;
}

export interface PolicyPassage {
	document: string;
	line: number;
	text: string;
	similarity: number;
}

export interface SearchPolicyResult {
	abstained: boolean;
	reason?: string;
	passages: PolicyPassage[];
}

export interface ProductMatch {
	id: string;
	name: string;
	description: string;
	similarity: number;
}

const VECTOR_DIM = 1024;
export const DEFAULT_SIMILARITY_THRESHOLD = 0.25;

export function createDeterministicEmbedder(dim = VECTOR_DIM): Embedder {
	return {
		async embed(texts: string[]): Promise<number[][]> {
			return texts.map((text) => {
				const vec = new Array<number>(dim).fill(0);
				const tokens = text
					.toLowerCase()
					.replace(/[^a-z0-9\s]/g, " ")
					.split(/\s+/)
					.filter(Boolean);

				for (const tok of tokens) {
					let h = 2166136261;
					for (let i = 0; i < tok.length; i++) {
						h ^= tok.charCodeAt(i);
						h = Math.imul(h, 16777619);
					}
					const idx = Math.abs(h) % dim;
					vec[idx] += 1;
				}

				const norm = Math.hypot(...vec) || 1;
				return vec.map((v) => v / norm);
			});
		},
	};
}

export function cosineSimilarity(a: number[], b: number[]): number {
	const len = Math.min(a.length, b.length);
	let dot = 0;
	let normA = 0;
	let normB = 0;
	for (let i = 0; i < len; i++) {
		dot += a[i] * b[i];
		normA += a[i] * a[i];
		normB += b[i] * b[i];
	}
	const denom = Math.sqrt(normA) * Math.sqrt(normB);
	return denom === 0 ? 0 : dot / denom;
}

export function searchPolicyPassages(
	ctx: TenantContext,
	queryEmbedding: number[],
	corpus: Array<{ orgId: string; document: string; line: number; text: string; embedding: number[] }>,
	threshold = DEFAULT_SIMILARITY_THRESHOLD
): SearchPolicyResult {
	const ranked = corpus
		.filter((row) => row.orgId === ctx.orgId)
		.map((row) => ({
			document: row.document,
			line: row.line,
			text: row.text,
			similarity: cosineSimilarity(queryEmbedding, row.embedding),
		}))
		.sort((a, b) => b.similarity - a.similarity)
		.slice(0, 3);

	const aboveThreshold = ranked.filter((r) => r.similarity >= threshold);
	if (aboveThreshold.length === 0) {
		return {
			abstained: true,
			reason: "No policy passage met the similarity threshold; tell the user the policies do not cover this.",
			passages: [],
		};
	}

	return {
		abstained: false,
		passages: aboveThreshold,
	};
}

export function splitRulesIntoPassages(document: string, content: string) {
	return content
		.split("\r")
		.join("")
		.split("\n")
		.map((line) => line.trim())
		.filter(Boolean)
		.map((text, index) => ({
			document,
			line: index + 1,
			text,
		}));
}

export function findProductsByMeaning(
	ctx: TenantContext,
	queryEmbedding: number[],
	products: Array<{ orgId: string; id: string; name: string; description: string; embedding: number[] }>,
	limit = 5
): ProductMatch[] {
	return products
		.filter((p) => p.orgId === ctx.orgId)
		.map((p) => ({
			id: p.id,
			name: p.name,
			description: p.description,
			similarity: cosineSimilarity(queryEmbedding, p.embedding),
		}))
		.sort((a, b) => b.similarity - a.similarity)
		.slice(0, limit);
}
