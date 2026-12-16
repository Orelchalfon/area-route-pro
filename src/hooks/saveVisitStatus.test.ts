import { beforeEach, describe, expect, it, vi } from 'vitest';

const calls = vi.hoisted(() => [] as { table: string; patch: unknown; col: string; val: string }[]);
vi.mock('@/integrations/supabase/client', () => ({
  supabase: {
    from: (table: string) => ({
      update: (patch: unknown) => ({
        eq: (col: string, val: string) => {
          calls.push({ table, patch, col, val });
          return Promise.resolve({ error: table === 'broken' ? {} : null });
        },
      }),
    }),
  },
}));

import { saveVisitStatus } from './useFilterServiceHistory';

describe('saveVisitStatus', () => {
  beforeEach(() => { calls.length = 0; });

  it('writes the status to the table the row came from', async () => {
    expect(await saveVisitStatus('db-malf-m1', 'done')).toBe(true);
    expect(await saveVisitStatus('db-inst-i1', 'need_return')).toBe(true);
    expect(await saveVisitStatus('filter-2026-12-db-cust-c1', null)).toBe(true);
    expect(calls).toEqual([
      { table: 'malfunctions', patch: { completion_status: 'done' }, col: 'id', val: 'm1' },
      { table: 'installations', patch: { completion_status: 'need_return' }, col: 'id', val: 'i1' },
      { table: 'scheduled_filter_services', patch: { completion_status: null }, col: 'job_key', val: 'filter-2026-12-db-cust-c1' },
    ]);
  });

  it('refuses ids it does not own', async () => {
    expect(await saveVisitStatus('db-ongoing-x', 'done')).toBe(false);
    expect(calls).toHaveLength(0);
  });
});
