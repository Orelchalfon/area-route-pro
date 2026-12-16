import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { technicians } from '@/data/technicians';
import { OngoingService } from '@/hooks/useOngoingServices';
import { cn } from '@/lib/utils';
import { format } from 'date-fns';
import { serviceDisplayDate, statusClass, statusText } from './status';
import { StatusEditPopover } from './StatusEditPopover';
import type { UpdateServiceFn } from './ServiceEditDialogs';

const Row = ({ label, children }: { label: string; children: React.ReactNode }) => (
  <div className="flex gap-2 text-sm">
    <span className="text-muted-foreground w-20 shrink-0">{label}</span>
    <span className="flex-1 whitespace-pre-wrap break-words">{children}</span>
  </div>
);

// What happened at one visit: status, who went, and what the technician wrote.
export function VisitDetailsDialog({
  service,
  onClose,
  onUpdateService,
}: {
  service: OngoingService | null;
  onClose: () => void;
  // When given, the status pill becomes a picker (the customer answered, the technician went back).
  onUpdateService?: UpdateServiceFn;
}) {
  // The dialog holds a snapshot of the row, so close it once the new status is saved.
  const saveAndClose: UpdateServiceFn = async (id, patch) => {
    const ok = await onUpdateService!(id, patch);
    if (ok) onClose();
    return ok;
  };
  const pill = service && (
    <span className={cn('text-xs rounded-full border px-2 py-0.5', statusClass(service))}>
      {statusText(service)}
    </span>
  );
  const technician = technicians.find((t) => t.id === service?.technician_id)?.name;
  return (
    <Dialog open={!!service} onOpenChange={(open) => !open && onClose()}>
      <DialogContent dir="rtl" className="max-w-md">
        {service && (
          <>
            <DialogHeader>
              <DialogTitle className="text-right">{service.task_description}</DialogTitle>
              <DialogDescription className="text-right">פרטי הביקור</DialogDescription>
            </DialogHeader>
            <div className="space-y-2">
              <Row label="סטטוס">
                {onUpdateService ? (
                  <StatusEditPopover service={service} onUpdateService={saveAndClose}>
                    <button type="button" title="לחץ לעדכון סטטוס" aria-label="עדכן סטטוס" className="cursor-pointer hover:opacity-80">
                      {pill}
                    </button>
                  </StatusEditPopover>
                ) : pill}
              </Row>
              <Row label="תאריך">{format(new Date(serviceDisplayDate(service)), 'dd/MM/yyyy')}</Row>
              <Row label="טכנאי">{technician || 'לא שובץ'}</Row>
              {service.location && <Row label="כתובת">{service.location}</Row>}
              {service.phone && <Row label="טלפון"><span dir="ltr">{service.phone}</span></Row>}
              <Row label="הערות טכנאי">{service.completion_notes?.trim() || 'אין הערות'}</Row>
            </div>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}
