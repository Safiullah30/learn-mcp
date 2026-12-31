import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { drizzle } from "drizzle-orm/d1";
import { jwt, organization } from "better-auth/plugins";
import { mcp } from "@better-auth/mcp";
import { cimd } from "@better-auth/cimd";
import * as schema from "./db/schema.ts";

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

export async function safeFetchClientMetadata(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const response = await fetch(input, { ...init, redirect: "manual" });
  if (REDIRECT_STATUSES.has(response.status)) {
    throw new Error(`Refusing redirect (${response.status}) while fetching client metadata`);
  }
  return response;
}

export function createAuth(env: { AUTH_DB: D1Database }, baseURL: string, secret?: string) {
  const resource = `${baseURL.replace(/\/$/, "")}/mcp`;
  const db = drizzle(env.AUTH_DB, { schema });

  return betterAuth({
    baseURL,
    secret,
    database: drizzleAdapter(db, { provider: "sqlite", schema }),
    emailAndPassword: { enabled: true },
    plugins: [
      jwt(),
      organization(),
      cimd({
        metadataProfile: "mcp-2026-07-28",
        fetchClientMetadataResource: async (url, init) => safeFetchClientMetadata(url, init),
      }),
      mcp({ loginPage: "/sign-in", consentPage: "/consent", resource }),
    ],
  });
}
