import type { PoolClient } from "pg";
import { forTenant } from "./tenant.ts";

export interface OrderFilters {
  from?: string;
  to?: string;
  customerId?: string;
  productId?: string;
  cursor?: string;
  limit?: number;
}

export interface CreateOrderInput {
  customerId: string;
  items: Array<{ productId: string; quantity: number }>;
}

export async function listOrders(client: PoolClient, tenantId: string, filters: OrderFilters = {}) {
  const limit = Math.min(Math.max(filters.limit ?? 20, 1), 100);
  return forTenant(client, tenantId, async (tx) => {
    const clauses: string[] = [];
    const params: unknown[] = [];
    if (filters.from) { params.push(filters.from); clauses.push("o.created_at >= $" + params.length); }
    if (filters.to) { params.push(filters.to); clauses.push("o.created_at <= $" + params.length); }
    if (filters.customerId) { params.push(filters.customerId); clauses.push("o.customer_id = $" + params.length); }
    if (filters.productId) {
      params.push(filters.productId);
      clauses.push("EXISTS (SELECT 1 FROM order_items oi WHERE oi.order_id = o.id AND oi.product_id = $" + params.length + ")");
    }
    if (filters.cursor) { params.push(filters.cursor); clauses.push("o.id < $" + params.length); }
    params.push(limit + 1);
    const whereSql = clauses.length ? "WHERE " + clauses.join(" AND ") : "";
    const { rows } = await tx.query(
      "SELECT o.id, o.customer_id, o.status, o.total_cents, o.created_at FROM orders o " + whereSql + " ORDER BY o.id DESC LIMIT $" + params.length,
      params
    );
    const hasMore = rows.length > limit;
    const items = hasMore ? rows.slice(0, limit) : rows;
    const nextCursor = hasMore ? items[items.length - 1]?.id ?? null : null;
    return { items, nextCursor, hasMore };
  });
}

export async function getSalesSummary(
  client: PoolClient,
  tenantId: string,
  groupBy: "month" | "product" | "customer",
  from?: string,
  to?: string
) {
  return forTenant(client, tenantId, async (tx) => {
    const params: unknown[] = [];
    const dateClauses: string[] = [];
    if (from) { params.push(from); dateClauses.push("o.created_at >= $" + params.length); }
    if (to) { params.push(to); dateClauses.push("o.created_at <= $" + params.length); }
    const whereSql = dateClauses.length ? "WHERE " + dateClauses.join(" AND ") : "";

    if (groupBy === "month") {
      const { rows } = await tx.query(
        "SELECT to_char(date_trunc('month', o.created_at), 'YYYY-MM') AS bucket, COUNT(*)::int AS orders, COALESCE(SUM(o.total_cents), 0)::bigint AS revenue_cents FROM orders o " + whereSql + " GROUP BY 1 ORDER BY 1 DESC LIMIT 24",
        params
      );
      return { groupBy, rows };
    }
    if (groupBy === "product") {
      const { rows } = await tx.query(
        "SELECT oi.product_id AS bucket, COALESCE(SUM(oi.quantity), 0)::int AS units, COALESCE(SUM(oi.quantity * oi.unit_price_cents), 0)::bigint AS revenue_cents FROM order_items oi JOIN orders o ON o.id = oi.order_id " + whereSql + " GROUP BY 1 ORDER BY revenue_cents DESC LIMIT 25",
        params
      );
      return { groupBy, rows };
    }
    const { rows } = await tx.query(
      "SELECT o.customer_id AS bucket, COUNT(*)::int AS orders, COALESCE(SUM(o.total_cents), 0)::bigint AS revenue_cents FROM orders o " + whereSql + " GROUP BY 1 ORDER BY revenue_cents DESC LIMIT 25",
      params
    );
    return { groupBy, rows };
  });
}

export async function createOrder(client: PoolClient, tenantId: string, input: CreateOrderInput) {
  if (!input.customerId.trim()) {
    return { ok: false as const, code: "VALIDATION_ERROR", message: "customerId is required" };
  }
  if (!Array.isArray(input.items) || input.items.length === 0) {
    return { ok: false as const, code: "VALIDATION_ERROR", message: "At least one item is required" };
  }
  for (const item of input.items) {
    if (!item.productId.trim() || !Number.isInteger(item.quantity) || item.quantity <= 0) {
      return { ok: false as const, code: "VALIDATION_ERROR", message: "Each item needs a valid productId and positive integer quantity" };
    }
  }

  return forTenant(client, tenantId, async (tx) => {
    const { rows: customers } = await tx.query("SELECT id FROM customers WHERE id = $1", [input.customerId]);
    if (customers.length === 0) {
      return { ok: false as const, code: "NOT_FOUND", message: "Not found" };
    }

    const pricedItems: Array<{ productId: string; quantity: number; unitPriceCents: number }> = [];
    let totalCents = 0;
    for (const item of input.items) {
      const { rows: products } = await tx.query("SELECT id, price_cents FROM products WHERE id = $1", [item.productId]);
      if (products.length === 0) {
        return { ok: false as const, code: "NOT_FOUND", message: "Not found" };
      }
      const unitPriceCents = Number(products[0].price_cents);
      totalCents += unitPriceCents * item.quantity;
      pricedItems.push({ productId: item.productId, quantity: item.quantity, unitPriceCents });
    }

    const { rows: created } = await tx.query(
      "INSERT INTO orders (customer_id, status, total_cents) VALUES ($1, 'confirmed', $2) RETURNING id, customer_id, status, total_cents, created_at",
      [input.customerId, totalCents]
    );
    const order = created[0];

    for (const item of pricedItems) {
      await tx.query(
        "INSERT INTO order_items (order_id, product_id, quantity, unit_price_cents) VALUES ($1, $2, $3, $4)",
        [order.id, item.productId, item.quantity, item.unitPriceCents]
      );
    }

    return { ok: true as const, order, items: pricedItems };
  });
}
