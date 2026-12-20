// A job row holds one visit. Before a returned job is rescheduled, its previous visit is
// copied into its own archived ongoing_services row, so the new visit does not overwrite
// the old report. Archived rows never become board jobs (useOngoingServices skips them).
import { supabase } from "@/integrations/supabase/client";

export type PreviousVisit = {
  label: string; // job type label, e.g. "תקלה"
  scheduledDate: string;
  technicianId: string | null;
  completionStatus: string;
  completionNotes: string | null;
  address: string | null;
  city: string | null;
  customerName: string | null;
  phone: string | null;
  // The raw customers uuid, or null (useCustomerVisits then matches by name + phone).
  customerId: string | null;
};

export async function savePreviousVisit(v: PreviousVisit) {
  const { error } = await supabase.from("ongoing_services").insert({
    status: "archived",
    source: "app",
    service_date: v.scheduledDate,
    scheduled_date: v.scheduledDate,
    technician_id: v.technicianId,
    completion_status: v.completionStatus,
    completion_notes: v.completionNotes,
    address: v.address,
    city: v.city,
    location: v.address ?? "",
    customer_name: v.customerName,
    phone: v.phone,
    customer_id: v.customerId,
    task_description: `ביקור קודם — ${v.label}`,
  });
  if (error) throw error;
}
