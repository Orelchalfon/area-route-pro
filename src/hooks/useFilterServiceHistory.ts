import { useCallback, useEffect, useMemo, useState } from 'react';
import { supabase } from '@/integrations/supabase/client';
import { mapCompletionStatus } from '@/lib/jobMappers';
import type { CompletionStatus } from '@/types';
import type { OngoingService } from '@/hooks/useOngoingServices';

export type FilterServiceRow = {
  job_key: string;
  customer_id: string;
  scheduled_date: string | null;
  completion_status: string | null;
  notes: string | null;
  location: string | null;
  city: string | null;
  created_at: string;
  technician_id?: string | null;
  completion_notes?: string | null;
};

// Shapes an automatic filter service as a service-page row. Always read-only (closed):
// the page's edit/delete write to ongoing_services, which is the wrong table for it.
export function filterRowToService(row: FilterServiceRow, customerName: string | null): OngoingService {
  const completion = mapCompletionStatus(row.completion_status);
  return {
    id: row.job_key,
    service_date: (row.scheduled_date || row.created_at).slice(0, 10),
    task_description: row.notes || 'החלפת פילטר שנתית',
    location: row.location || row.city || '',
    is_done: completion === 'done',
    status_label: null,
    completion_status: completion ?? null,
    customer_id: row.customer_id,
    customer_name: customerName,
    scheduled_date: row.scheduled_date,
    phone: null,
    closed: true,
    technician_id: row.technician_id,
    completion_notes: row.completion_notes,
  };
}

export type ReportedJobRow = {
  id: string;
  customer_name: string | null;
  phone: string | null;
  address: string | null;
  city: string | null;
  scheduled_date: string | null;
  completion_status: string | null;
  description?: string | null;
  product_type?: string | null;
  notes: string | null;
  created_at: string;
  technician_id?: string | null;
  completion_notes?: string | null;
};

const KIND_LABEL = { malfunction: 'תקלה', installation: 'התקנה' } as const;

// A reported malfunction/installation as a read-only service-page row. The cycle views show
// no customer column, so the kind label and the customer name go into the text itself.
export function reportedJobToService(row: ReportedJobRow, kind: keyof typeof KIND_LABEL): OngoingService {
  const completion = mapCompletionStatus(row.completion_status);
  const what = (kind === 'malfunction' ? row.description : row.product_type) || row.notes || '';
  const name = (row.customer_name || '').trim();
  return {
    id: `${kind === 'malfunction' ? 'db-malf-' : 'db-inst-'}${row.id}`,
    service_date: (row.scheduled_date || row.created_at).slice(0, 10),
    task_description: [`${KIND_LABEL[kind]} ·`, name, what && '—', what].filter(Boolean).join(' '),
    location: row.address || row.city || '',
    is_done: completion === 'done',
    status_label: null,
    completion_status: completion ?? null,
    customer_id: null,
    customer_name: name || null,
    scheduled_date: row.scheduled_date,
    phone: row.phone,
    closed: true,
    technician_id: row.technician_id,
    completion_notes: row.completion_notes,
  };
}

// Every malfunction/installation with a technician report, archived ones included.
// shortcut: one unpaged query per table (PostgREST caps at 1000 rows); page it once either passes that.
export function useReportedJobHistory() {
  const [services, setServices] = useState<OngoingService[]>([]);

  const refresh = useCallback(async () => {
    const cols = 'id,customer_name,phone,address,city,scheduled_date,completion_status,completion_notes,technician_id,notes,created_at';
    const [malf, inst] = await Promise.all([
      supabase.from('malfunctions').select(`${cols},description`).not('completion_status', 'is', null),
      supabase.from('installations').select(`${cols},product_type`).not('completion_status', 'is', null),
    ]);
    if (malf.error || inst.error) {
      console.error('Error fetching reported jobs:', malf.error ?? inst.error);
      return;
    }
    setServices([
      ...((malf.data as unknown as ReportedJobRow[] | null) ?? []).map((r) => reportedJobToService(r, 'malfunction')),
      ...((inst.data as unknown as ReportedJobRow[] | null) ?? []).map((r) => reportedJobToService(r, 'installation')),
    ]);
  }, []);

  useEffect(() => {
    void refresh();
    const channel = supabase
      .channel('reported-job-history-realtime')
      .on('postgres_changes', { event: '*', schema: 'public', table: 'malfunctions' }, () => void refresh())
      .on('postgres_changes', { event: '*', schema: 'public', table: 'installations' }, () => void refresh())
      .subscribe();
    return () => {
      supabase.removeChannel(channel);
    };
  }, [refresh]);

  return { services, refresh };
}

// Every row of scheduled_filter_services INCLUDING archived ones (a closed call archives
// its row), so the service page can show what happened to the automatic filter jobs.
export function useFilterServiceHistory(customers: { id: string; name: string }[]) {
  const [rows, setRows] = useState<FilterServiceRow[]>([]);

  const refresh = useCallback(async () => {
    const { data, error } = await supabase
      .from('scheduled_filter_services')
      .select('job_key,customer_id,scheduled_date,completion_status,completion_notes,technician_id,notes,location,city,created_at');
    if (error) {
      console.error('Error fetching filter service history:', error);
      return;
    }
    setRows((data as unknown as FilterServiceRow[] | null) ?? []);
  }, []);

  useEffect(() => {
    void refresh();
    const channel = supabase
      .channel('filter-service-history-realtime')
      .on('postgres_changes', { event: '*', schema: 'public', table: 'scheduled_filter_services' }, () => void refresh())
      .subscribe();
    return () => {
      supabase.removeChannel(channel);
    };
  }, [refresh]);

  const services = useMemo(() => {
    const names = new Map(customers.map((c) => [c.id, c.name]));
    return rows.map((r) => filterRowToService(r, names.get(r.customer_id) ?? null));
  }, [rows, customers]);
  return { services, refresh };
}

// Writes a manager-corrected report (e.g. the customer answered and the technician went back)
// to the table the row came from. Returns whether the write landed.
export async function saveVisitStatus(id: string, completion: CompletionStatus | null): Promise<boolean> {
  const patch = { completion_status: completion };
  const write = id.startsWith('db-malf-') ? supabase.from('malfunctions').update(patch).eq('id', id.slice(8))
    : id.startsWith('db-inst-') ? supabase.from('installations').update(patch).eq('id', id.slice(8))
    : id.startsWith('filter-') ? supabase.from('scheduled_filter_services').update(patch).eq('job_key', id)
    : null;
  if (!write) return false;
  const { error } = await write;
  if (error) console.error(`Failed to update visit status ${id}:`, error);
  return !error;
}
