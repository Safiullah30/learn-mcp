import { describe, it, expect } from 'vitest';
import rlsSql from '../db/migrations/0005_rls_connector.sql?raw';

describe('Step 06 RLS & Data Matrix Guards', () => {
  it('enforces NOBYPASSRLS, forced RLS, fail-closed tenant_id, and NO TRUNCATE in migration', () => {
    expect(rlsSql).toContain('NOBYPASSRLS');
    expect(rlsSql).toContain('FORCE ROW LEVEL SECURITY');
    expect(rlsSql).toContain("current_setting(''app.tenant_id'', true)");
    expect(rlsSql).toContain('REVOKE TRUNCATE');
    expect(rlsSql).not.toMatch(/WITH CHECK\s*\(\s*true\s*\)/i);
  });
});
