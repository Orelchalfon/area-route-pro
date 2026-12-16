import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { technicians } from '@/data/technicians';
import { OngoingService } from '@/hooks/useOngoingServices';
import { cn } from '@/lib/utils';
import { format } from 'date-fns';
import { serviceDisplayDate, statusClass, statusText } from './status';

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
}: {
  service: OngoingService | null;
  onClose: () => void;
}) {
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
                <span className={cn('text-xs rounded-full border px-2 py-0.5', statusClass(service))}>
                  {statusText(service)}
                </span>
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
