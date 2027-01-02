import { describe, it, expect } from "vitest";
import { UserState } from "../../src/durable-objects/user-state.ts";

// Minimal in-memory stand-in for DurableObjectStorage. The DO only uses
// get/put/delete, deleteAlarm/setAlarm and transaction() with get/put/setAlarm.
class FakeTransaction {
  constructor(private readonly map: Map<string, unknown>) {}
  async get<T>(key: string): Promise<T | undefined> {
    return this.map.get(key) as T | undefined;
  }
  async put(key: string, value: unknown): Promise<void> {
    this.map.set(key, value);
  }
  async setAlarm(): Promise<void> {}
}

class FakeStorage {
  readonly map = new Map<string, unknown>();
  alarmAt: number | null = null;

  async get<T>(key: string): Promise<T | undefined> {
    return this.map.get(key) as T | undefined;
  }
  async put(key: string, value: unknown): Promise<void> {
    this.map.set(key, value);
  }
  async delete(key: string): Promise<boolean> {
    return this.map.delete(key);
  }
  async deleteAlarm(): Promise<void> {
    this.alarmAt = null;
  }
  async setAlarm(at: number): Promise<void> {
    this.alarmAt = at;
  }
  async transaction<T>(fn: (txn: FakeTransaction) => Promise<T>): Promise<T> {
    return fn(new FakeTransaction(this.map));
  }
}

// The methods only touch `this.ctx.storage`, so bind the real prototype to a
// fake `this` instead of constructing the workerd DurableObject base class
// (which requires a real DurableObjectState).
function makeUserState(storage: FakeStorage): UserState {
  const self = { ctx: { storage } } as unknown as UserState;
  for (const name of Object.getOwnPropertyNames(UserState.prototype)) {
    if (name === "constructor") continue;
    const fn = (UserState.prototype as unknown as Record<string, unknown>)[name];
    if (typeof fn === "function") {
      (self as unknown as Record<string, unknown>)[name] = fn.bind(self);
    }
  }
  return self;
}

describe("Step 11 UserState durable object", () => {
  it("builds one draft across messages, merging repeated products", async () => {
    const storage = new FakeStorage();
    const state = makeUserState(storage);
    await state.addToDraft({ customerId: "cust-1", productId: "prod-1", quantity: 2 });
    const draft = await state.addToDraft({ productId: "prod-1", quantity: 3 });
    expect(draft.items).toEqual([{ productId: "prod-1", quantity: 5 }]);
    expect(draft.customerId).toBe("cust-1");

    await state.addToDraft({ productId: "prod-2", quantity: 1 });
    const viewed = await state.viewDraft();
    expect(viewed?.items).toHaveLength(2);

    const cleared = await state.clearDraft();
    expect(cleared.cleared).toBe(true);
    expect(await state.viewDraft()).toBeNull();
  });

  it("allows 20 writes per minute and refuses the 21st with a retry delay", async () => {
    const state = makeUserState(new FakeStorage());
    const now = 1_700_000_000_000;
    for (let i = 0; i < 20; i += 1) {
      const gate = await state.checkAndRecordWrite(now + i);
      expect(gate.allowed).toBe(true);
    }
    const blocked = await state.checkAndRecordWrite(now + 20);
    expect(blocked.allowed).toBe(false);
    expect(blocked.remaining).toBe(0);
    expect(blocked.retryAfterSeconds).toBeGreaterThan(0);

    // After the window slides, writes are allowed again.
    const later = await state.checkAndRecordWrite(now + 61_000);
    expect(later.allowed).toBe(true);
  });

  it("alarm clears a draft older than the 24h TTL", async () => {
    const storage = new FakeStorage();
    const state = makeUserState(storage);
    await state.addToDraft({ productId: "prod-1", quantity: 1 });
    // Make the stored draft look stale without waiting 24 hours.
    const draft = storage.map.get("draft_order") as { updatedAt: number };
    draft.updatedAt = Date.now() - 25 * 60 * 60 * 1000;
    storage.map.set("draft_order", draft);

    await state.alarm();
    expect(await state.viewDraft()).toBeNull();
  });
});
