import { useCallback, useEffect, useRef, useState } from 'react';
import { supabase } from '@/integrations/supabase/client';
import { Job, JOB_TYPE_CONFIG } from '@/types';
import { mapCompletionStatus, mapStatus } from '@/lib/jobMappers';

type ScheduledFilterServiceRow = {
  id: string;
  job_key: string;
  customer_id: string;
  scheduled_date: string | null;
  scheduled_time: string | null;
  technician_id: string | null;
  status: string | null;
  completion_status: string | null;
  completion_notes: string | null;
  estimated_duration: number | null;
  location: string | null;
  city: string | null;
  notes: string | null;
  created_at: string;
  updated_at: string;
};

const SCHEDULED_FILTER_SERVICE_COLUMNS = [
  'id',
  'job_key',
  'customer_id',
  'scheduled_date',
  'scheduled_time',
  'technician_id',
  'status',
  'completion_status',
  'completion_notes',
  'estimated_duration',
  'location',
  'city',
  'notes',
  'created_at',
  'updated_at',
].join(',');

// A scheduled filter service reconciles back to its synthetic board id via job_key,
// so the loaded Job keeps id === job_key (filter-{year}-{month}-{customerId}).
function rowToJob(row: ScheduledFilterServiceRow): Job {
  return {
    id: row.job_key,
    type: 'filter_replacement',
    status: mapStatus(row.status, 'confirmed'),
    priority: 'low',
    customerId: row.customer_id,
    technicianId: row.technician_id || undefined,
    scheduledDate: row.scheduled_date || undefined,
    scheduledTime: row.scheduled_time || undefined,
    estimatedDuration: row.estimated_duration || JOB_TYPE_CONFIG.filter_replacement.duration,
    location: row.location || '',
    city: row.city || '',
    notes: row.notes || 'החלפת פילטר שנתית',
    completionStatus: mapCompletionStatus(row.completion_status),
    completionNotes: row.completion_notes || undefined,
    createdAt: (row.scheduled_date || row.created_at).slice(0, 10),
    hasRow: true,
  };
}

export function useScheduledFilterServices() {
  const [jobs, setJobs] = useState<Job[]>([]);
  // Rows sent back with "החזר קריאה" (status 'returned', not the closed 'archived'). Their
  // job key and customer stay known, so a customer with no filter month of its own
  // (request-derived, month 0) still gets the job back in the pool to reschedule.
  const [reported, setReported] = useState<{ jobKey: string; customerId: string }[]>([]);
  // Rows closed with "סגור קריאה" (or archived): that month's job is done, so the board
  // must not generate it again from the customer's filter month.
  const [closedKeys, setClosedKeys] = useState<ReadonlySet<string>>(() => new Set());
  const [loaded, setLoaded] = useState(false);
  // Only the newest refetch may publish: an older, slower response would put back a job
  // a newer one already dropped.
  const generationRef = useRef(0);

  const refresh = useCallback(async () => {
    const generation = ++generationRef.current;
    const { data, error } = await supabase
      .from('scheduled_filter_services')
      .select(SCHEDULED_FILTER_SERVICE_COLUMNS)
      .order('scheduled_date', { ascending: true });
    if (generation !== generationRef.current) return;

    if (error) {
      console.error('Error fetching scheduled filter services:', error);
      setLoaded(true);
      return;
    }

    const rows = (data as ScheduledFilterServiceRow[] | null) ?? [];
    setJobs(rows.filter((r) => r.status !== 'archived' && r.status !== 'returned').map(rowToJob));
    setReported(
      rows
        .filter((r) => r.status === 'returned')
        .map((r) => ({ jobKey: r.job_key, customerId: r.customer_id })),
    );
    setClosedKeys(new Set(rows.filter((r) => r.status === 'archived').map((r) => r.job_key)));
    setLoaded(true);
  }, []);

  useEffect(() => {
    void refresh();
    const channel = supabase
      .channel('scheduled-filter-services-realtime')
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'scheduled_filter_services' },
        () => void refresh(),
      )
      .subscribe();
    return () => {
      supabase.removeChannel(channel);
    };
  }, [refresh]);

  return { jobs, reported, closedKeys, loaded, refresh };
}
