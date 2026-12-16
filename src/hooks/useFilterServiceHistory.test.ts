import { describe, expect, it } from 'vitest';
import { filterRowToService, reportedJobToService, type FilterServiceRow } from './useFilterServiceHistory';
import { withClosedServices } from './useOngoingServices';
import { isServiceDone, serviceDisplayDate, statusText } from '@/pages/service-cycle/status';

const row = (over: Partial<FilterServiceRow> = {}): FilterServiceRow => ({
  job_key: 'filter-2026-12-db-cust-c1',
  customer_id: 'db-cust-c1',
  scheduled_date: '2026-12-03',
  completion_status: 'done',
  notes: null,
  location: 'יונה פישר 7',
  city: 'פרדסיה',
  created_at: '2026-11-01T08:00:00Z',
  ...over,
});

describe('reportedJobToService', () => {
  const base = {
    id: 'u1', customer_name: 'רודי סולטן', phone: '0546660288', address: 'אהוד מנור 13', city: 'נתניה',
    scheduled_date: '2026-12-10', completion_status: 'done', notes: null, created_at: '2026-12-01T08:00:00Z',
  };

  it('labels a done malfunction and keeps it read-only under its visit day', () => {
    const s = reportedJobToService({ ...base, description: 'נזילה' }, 'malfunction');
    expect(s.task_description).toBe('תקלה · רודי סולטן — נזילה');
    expect(s.id).toBe('db-malf-u1');
    expect(statusText(s)).toBe('בוצע');
    expect(serviceDisplayDate(s)).toBe('2026-12-10');
    expect(s.closed).toBe(true);
  });

  it('labels an installation and keeps a not-done report', () => {
    const s = reportedJobToService({ ...base, completion_status: 'not_done', product_type: 'טל 1000' }, 'installation');
    expect(s.task_description).toBe('התקנה · רודי סולטן — טל 1000');
    expect(s.id).toBe('db-inst-u1');
    expect(statusText(s)).toBe('לא בוצע');
  });
});

describe('filterRowToService', () => {
  it('shows a done filter job as done, under its visit day, read-only', () => {
    const s = filterRowToService(row(), 'דנה לוי');
    expect(isServiceDone(s)).toBe(true);
    expect(statusText(s)).toBe('בוצע');
    expect(serviceDisplayDate(s)).toBe('2026-12-03');
    expect(s.customer_name).toBe('דנה לוי');
    expect(s.closed).toBe(true);
  });

  it('keeps need_return and not_done as they were reported', () => {
    expect(statusText(filterRowToService(row({ completion_status: 'need_return' }), null))).toBe('צריך לחזור');
    expect(statusText(filterRowToService(row({ completion_status: 'not_done' }), null))).toBe('לא בוצע');
  });

  it('falls back to the creation day when never scheduled', () => {
    expect(serviceDisplayDate(filterRowToService(row({ scheduled_date: null, completion_status: null }), null))).toBe('2026-11-01');
  });

  it('never clashes with an ongoing row', () => {
    const open = [{ ...filterRowToService(row({ job_key: 'a' }), null), id: 'uuid-1', closed: false }];
    expect(withClosedServices(open, [filterRowToService(row(), null)])).toHaveLength(2);
  });
});
