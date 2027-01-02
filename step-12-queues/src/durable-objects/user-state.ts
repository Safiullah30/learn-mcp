import { DurableObject } from "cloudflare:workers";

export interface DraftItem {
  productId: string;
  quantity: number;
}

export interface DraftOrder {
  draftId: string;
  customerId: string | null;
  items: DraftItem[];
  updatedAt: number;
}

export interface RateLimitResult {
  allowed: boolean;
  remaining: number;
  resetAt: number;
  retryAfterSeconds: number;
}

const DRAFT_KEY = "draft_order";
const WRITE_EVENTS_KEY = "write_events";
const DRAFT_TTL_MS = 24 * 60 * 60 * 1000;
const RATE_WINDOW_MS = 60 * 1000;
const MAX_WRITES_PER_WINDOW = 20;

export class UserState extends DurableObject {
  async checkAndRecordWrite(now = Date.now()): Promise<RateLimitResult> {
    return this.ctx.storage.transaction(async (txn) => {
      const stored = (await txn.get<number[]>(WRITE_EVENTS_KEY)) ?? [];
      const cutoff = now - RATE_WINDOW_MS;
      const active = stored.filter((ts) => ts > cutoff);

      if (active.length >= MAX_WRITES_PER_WINDOW) {
        const oldest = active[0] ?? now;
        const resetAt = oldest + RATE_WINDOW_MS;
        const retryAfterSeconds = Math.max(1, Math.ceil((resetAt - now) / 1000));
        await txn.put(WRITE_EVENTS_KEY, active);
        return { allowed: false, remaining: 0, resetAt, retryAfterSeconds };
      }

      active.push(now);
      await txn.put(WRITE_EVENTS_KEY, active);
      return {
        allowed: true,
        remaining: MAX_WRITES_PER_WINDOW - active.length,
        resetAt: active[0] + RATE_WINDOW_MS,
        retryAfterSeconds: 0,
      };
    });
  }

  async addToDraft(input: {
    customerId?: string;
    productId: string;
    quantity: number;
  }): Promise<DraftOrder> {
    const now = Date.now();
    return this.ctx.storage.transaction(async (txn) => {
      const existing = (await txn.get<DraftOrder>(DRAFT_KEY)) ?? {
        draftId: crypto.randomUUID(),
        customerId: null,
        items: [],
        updatedAt: now,
      };

      if (input.customerId?.trim()) {
        existing.customerId = input.customerId.trim();
      }

      const current = existing.items.find((i) => i.productId === input.productId);
      if (current) {
        current.quantity += input.quantity;
      } else {
        existing.items.push({ productId: input.productId, quantity: input.quantity });
      }

      existing.updatedAt = now;
      await txn.put(DRAFT_KEY, existing);
      await txn.setAlarm(now + DRAFT_TTL_MS);
      return existing;
    });
  }

  async viewDraft(): Promise<DraftOrder | null> {
    return (await this.ctx.storage.get<DraftOrder>(DRAFT_KEY)) ?? null;
  }

  async clearDraft(): Promise<{ cleared: boolean }> {
    const existed = (await this.ctx.storage.get<DraftOrder>(DRAFT_KEY)) !== undefined;
    await this.ctx.storage.delete(DRAFT_KEY);
    await this.ctx.storage.deleteAlarm();
    return { cleared: existed };
  }

  async alarm(): Promise<void> {
    const draft = await this.ctx.storage.get<DraftOrder>(DRAFT_KEY);
    if (!draft) return;

    const age = Date.now() - draft.updatedAt;
    if (age >= DRAFT_TTL_MS) {
      await this.ctx.storage.delete(DRAFT_KEY);
    } else {
      await this.ctx.storage.setAlarm(draft.updatedAt + DRAFT_TTL_MS);
    }
  }
}