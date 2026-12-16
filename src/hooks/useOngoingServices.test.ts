import { renderHook, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { useOngoingServices, withClosedServices } from './useOngoingServices';

const rows = vi.hoisted(() => {
  const row = (id: string, status: string, completion_status: string | null) => ({
    id, status, completion_status,
    service_date: '2026-12-01', task_description: id, scheduled_date: '2026-12-01',
  });
  return [
    row('open', 'draft', null),
    row('closed-done', 'archived', 'done'),
    row('closed-return', 'archived', 'need_return'),
    row('closed-not-done', 'archived', 'not_done'),
    row('deleted-reported', 'archived', 'need_return'),
    row('deleted', 'archived', null),
    row('deleted-done', 'archived', 'done'),
  ];
});

// Applies the two filters the hook uses: `.or(not archived)` and `.eq(column, value)`.
vi.mock('@/integrations/supabase/client', () => {
  const from = (table: string) => {
    if (table === 'activity_logs') {
      const logs = { data: [{ job_key: 'db-ongoing-deleted-done' }, { job_key: 'db-ongoing-deleted-reported' }], error: null };
      return { select: () => ({ eq: () => Promise.resolve(logs) }) };
    }
    let out = rows;
    const query = {
      select: () => query,
      order: () => query,
      or: () => { out = out.filter((r) => r.status !== 'archived'); return query; },
      eq: (column: 'status' | 'completion_status', value: string) => {
        out = out.filter((r) => r[column] === value);
        return query;
      },
      in: (column: 'completion_status', values: string[]) => {
        out = out.filter((r) => r[column] !== null && values.includes(r[column]!));
        return query;
      },
      range: () => Promise.resolve({ data: out, error: null }),
    };
    return query;
  };
  const channel = { on: () => channel, subscribe: () => channel };
  return { supabase: { from, channel: () => channel, removeChannel: () => {} } };
});

const ids = (list: { id: string }[]) => list.map((x) => x.id);

describe('closed service visits', () => {
  it('loads closed done visits as history only, never as board jobs', async () => {
    const { result } = renderHook(() => useOngoingServices());
    await waitFor(() => expect(result.current.closedServices).toHaveLength(3));

    expect(ids(result.current.services)).toEqual(['open']);
    expect(ids(result.current.jobs)).toEqual(['db-ongoing-open']);
    expect(result.current.closedServices.map((s) => [s.id, s.completion_status])).toEqual([
      ['closed-done', 'done'], ['closed-return', 'need_return'], ['closed-not-done', 'not_done'],
    ]);
    expect(result.current.closedServices.every((s) => s.closed)).toBe(true);
    expect(ids(withClosedServices(result.current.services, result.current.closedServices)))
      .toEqual(['open', 'closed-done', 'closed-return', 'closed-not-done']);
  });

  it('keeps the open row when both lists hold the same id', () => {
    const open = { id: 'a' };
    expect(
      withClosedServices([open] as never, [{ id: 'a', closed: true }] as never),
    ).toEqual([open]);
  });
});
