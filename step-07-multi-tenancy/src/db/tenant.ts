import type { PoolClient } from 'pg';

export async function forTenant<T>(
  client: PoolClient,
  tenantId: string,
  fn: (tx: PoolClient) => Promise<T>
): Promise<T> {
  if (!tenantId || typeof tenantId !== 'string') {
    throw new Error('Missing verified tenant ID');
  }
  await client.query('BEGIN');
  try {
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenantId]);
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch {}
    throw err;
  }
}
