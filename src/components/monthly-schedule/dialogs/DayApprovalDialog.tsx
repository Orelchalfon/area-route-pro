import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { useJobsContext } from "@/contexts/JobsContext";
import { arrivalStateFor } from "@/hooks/useArrivalConfirmations";
import type { DayDocumentationRecord } from "@/hooks/useCompletedDayRecords";
import { getCustomerCoords } from "@/lib/customerCoords";
import { buildDayExportRows } from "@/lib/dayExport/rows";
import { isOngoingJob } from "@/lib/idConventions";
import { splitJobNotes } from "@/lib/jobNotes";
import { optimizeStopOrder, type LatLng } from "@/lib/routeOptimizer";
import { cn } from "@/lib/utils";
import { normalizeIsraeliPhone, whatsappUrl } from "@/lib/whatsapp";
import { CompletionStatus, Job, JOB_TYPE_CONFIG, JobType } from "@/types";
import { format } from "date-fns";
import { he } from "date-fns/locale";
import {
  AlertTriangle,
  Archive,
  ArrowLeftRight,
  CheckCircle,
  CheckCircle2,
  ChevronDown,
  Circle,
  Clock,
  FileDown,
  FileText,
  GripVertical,
  Lock,
  LockOpen,
  MessageCircle,
  MoreHorizontal,
  Navigation,
  Pencil,
  Printer,
  RotateCcw,
  Save,
  Trash2,
  Undo2,
  Wand2,
  X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { toast } from "sonner";
import { showConflictAlert } from "@/components/ConflictAlertDialog";
import { AddressAutocomplete } from "../../AddressAutocomplete";
import { CustomerInfoPopover } from "../../CustomerInfoPopover";
import { DayRouteMap } from "../../DayRouteMap";
import { DayRouteSheet } from "../DayRouteSheet";
import { FollowUpTasksPopover } from "../FollowUpTasksPopover";
import { typeColors, typeIcons } from "../constants";
import { useDragReorder } from "../hooks/useDragReorder";
import { useJobEditForm } from "../hooks/useJobEditForm";
import { buildRouteSheetRows } from "../routeSheet";
import { calculateTimeRanges } from "../utils";

const DOCUMENTED_OUTCOME: Record<CompletionStatus, string> = {
  done: "✓ בוצע",
  not_done: "✗ לא בוצע",
  need_return: "↻ צריך לחזור",
};

const COMPLETION_COLORS: Record<CompletionStatus, string> = {
  done: "border-success bg-success/10",
  not_done: "border-destructive bg-destructive/10",
  need_return: "border-warning bg-warning/10",
};

// Day approval dialog: proposes an efficient route, lets the manager rearrange it, and
// persists that arrangement.
//
// Route order is stored implicitly as `scheduledTime` — every consumer sorts by it
// (DailyRoutePage, TechnicianView, the schedule boards) — so "saving the order" means
// rewriting each stop's clock time from its position in the list.
export function DayApprovalDialog({
  open,
  onClose,
  dateStr,
  dayJobs,
  filterJobs,
  onApprove,
  onSaveRouteOrder,
  onUnapprove,
  approvedDays,
  isLocked,
  onToggleLock,
  onAddJob,
  dayAreas,
  technicianName,
  documentation = [],
  onRemoveJob,
  onCloseJob,
  onReturnJob,
  onResetDay,
  onMoveDayToOtherTech,
  otherTechName,
  moveDisabled,
}: {
  open: boolean;
  onClose: () => void;
  dateStr: string;
  dayJobs: Job[];
  filterJobs: Job[];
  // Both take this dialog's own copies (their tokens guard the save) and resolve to the
  // ids of the stops that were NOT saved.
  onApprove: (orderedJobs: Job[], dateStr: string) => Promise<string[]>;
  // Re-saves the stop order on an already-approved day. Writes times only and must NOT
  // touch approved_schedule_days, so re-saving can never clear the day's `locked` flag.
  onSaveRouteOrder: (orderedJobs: Job[], dateStr: string) => Promise<string[]>;
  onUnapprove: (dateStr: string, resetCompletions: boolean) => void;
  approvedDays: Set<string>;
  isLocked: boolean;
  onToggleLock: () => void;
  // Returns the created job (when it came from addJob) so a caller can offer an undo.
  onAddJob?: (data: {
    type: JobType;
    customerId: string;
    technicianId: string;
    scheduledDate: string;
    scheduledTime: string;
    notes: string;
    serviceDate?: string;
  }) => void | Promise<Job | undefined>;
  // Both only reach the printed day sheet: the areas the manager selected for the day,
  // and whose sheet this is.
  dayAreas: string[];
  technicianName: string;
  // Per-job detail work, folded in from the day-detail dialog this replaced: the manager
  // fixes an address, drops a stop, or acts on a technician's report without leaving the
  // route they just arranged. All of it is the board's logic, passed straight through.
  /** Finished visits for this day, including ones whose call was already closed. */
  documentation?: DayDocumentationRecord[];
  onRemoveJob: (jobId: string) => void;
  onCloseJob?: (jobId: string) => void;
  onReturnJob?: (jobId: string) => void;
  // The remaining day-level actions, grouped in this dialog's overflow menu now that the
  // day cell itself only carries add / transfer / reset. Each one replaces this dialog
  // with another one, so the board closes this dialog before opening the next.
  onResetDay?: () => void;
  /** Swap this day with the other technician — each one's live stops become the other's. */
  onMoveDayToOtherTech?: () => void;
  otherTechName?: string;
  /** The other technician's day is locked — the swap would produce unreportable stops. */
  moveDisabled?: boolean;
}) {
  const initialJobs = useMemo(
    () =>
      [...filterJobs, ...dayJobs].sort((a, b) =>
        (a.scheduledTime || "").localeCompare(b.scheduledTime || ""),
      ),
    [filterJobs, dayJobs],
  );
  const [orderedJobs, setOrderedJobs] = useState<Job[]>(initialJobs);
  const [confirmUnapproveOpen, setConfirmUnapproveOpen] = useState(false);
  // 'auto' means we own the order and may re-optimize it; 'manual' means the manager
  // arranged it by hand and nothing may reorder it behind their back.
  const [routeMode, setRouteMode] = useState<"auto" | "manual">("auto");
  const [optimizing, setOptimizing] = useState(false);
  const [resolvedCoords, setResolvedCoords] = useState<Map<string, LatLng>>(
    () => new Map(),
  );
  // Content signature of the last coordinate report we accepted, and the job-set key we
  // last auto-optimized for. Both are reset when the dialog moves to another day.
  const coordsSignatureRef = useRef("");
  const autoOptimizedKeyRef = useRef("");
  const {
    customersList: customers,
    markJobCompletion,
    arrivalConfirmations,
    confirmArrival,
    unconfirmArrival,
  } = useJobsContext();
  const {
    dragIdx,
    overIdx,
    handleDragStart,
    handleDragOver,
    handleDragEnd,
    handleDrop: reorderOnDrop,
  } = useDragReorder(setOrderedJobs);
  // Same hook the detail dialog used, handed this dialog's own list: an edited duration
  // flows straight into timeRanges, so the times and the map update as they are typed.
  const {
    editingJobId,
    editForm,
    setEditForm,
    setPendingEditCoords,
    isEditSaving,
    startEditingJob,
    closeEditingJob,
    handleSaveEditedJob,
  } = useJobEditForm(setOrderedJobs);
  const [expandedJobId, setExpandedJobId] = useState<string | null>(null);
  const dayDate = new Date(dateStr + "T00:00:00");
  const dayLabel = format(dayDate, "EEEE d/M", { locale: he });
  const dayDateText = format(dayDate, "d/M/yyyy");
  const isApproved = approvedDays.has(dateStr);

  // A hand-drag pins the order for good: routeMode flips to 'manual' and auto-optimize
  // never runs again for this day.
  const handleDrop = useCallback(
    (idx: number) => {
      if (dragIdx !== null && dragIdx !== idx) setRouteMode("manual");
      reorderOnDrop(idx);
    },
    [dragIdx, reorderOnDrop],
  );

  // Resync the ordered list when the day's actual job set changes (by id). This MERGES
  // rather than replaces: ids still present keep their current relative position, new
  // ids are appended, removed ids are dropped. Replacing (the previous behavior) would
  // wipe an optimized or hand-dragged order whenever a background refresh changed the
  // set — and since routeMode would still be 'manual', nothing would rebuild it.
  const jobIdsKey = [...filterJobs, ...dayJobs].map((j) => j.id).join(",");
  useEffect(() => {
    setOrderedJobs((prev) => {
      const incoming = new Map(initialJobs.map((j) => [j.id, j]));
      const kept = prev
        .filter((j) => incoming.has(j.id))
        // Fresh fields, but the token this dialog loaded: a save from here must still
        // conflict with a change made since then (BUG_FIX_BRIEF Problem 1 step 4).
        .map((j) => ({ ...incoming.get(j.id)!, updatedAt: j.updatedAt }));
      const keptIds = new Set(kept.map((j) => j.id));
      const added = initialJobs.filter((j) => !keptIds.has(j.id));
      return [...kept, ...added];
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [jobIdsKey]);

  // Some stops changed since this dialog loaded them, so they were not saved (and the day
  // was not approved). Close: reopening loads fresh order and tokens.
  const reportUnsaved = (unsaved: string[]) => {
    if (unsaved.length === 0) return false;
    const names = unsaved.map((id) => {
      const job = orderedJobs.find((j) => j.id === id);
      return (
        customers.find((c) => c.id === job?.customerId)?.name ||
        job?.customerName ||
        "—"
      );
    });
    showConflictAlert(
      `${unsaved.length} עצירות לא נשמרו: ${names.join(", ")}. מישהו שינה את היום בזמן שהחלון היה פתוח. פתח את היום שוב ושמור מחדש.`,
    );
    onClose();
    return true;
  };

  // Reset per-day planning state when the dialog moves to another day.
  useEffect(() => {
    setRouteMode("auto");
    setResolvedCoords(new Map());
    coordsSignatureRef.current = "";
    autoOptimizedKeyRef.current = "";
  }, [dateStr]);

  // --- Coordinates -------------------------------------------------------------
  // DayRouteMap reports the coordinates it geocoded. Ignore reports whose content is
  // unchanged (the signature is id-sorted, so merely reordering the list does not
  // count) — otherwise optimizing would change the order, which would re-report, which
  // would optimize again.
  const handleCoordsResolved = useCallback((coords: Map<string, LatLng>) => {
    const signature = [...coords.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([id, c]) => `${id}:${c.lat.toFixed(5)}:${c.lng.toFixed(5)}`)
      .join("|");
    if (signature === coordsSignatureRef.current) return;
    coordsSignatureRef.current = signature;
    setResolvedCoords(coords);
  }, []);

  // Geocoded position when we have one; otherwise the city-centre estimate, which is
  // rough but still better than optimizing on nothing.
  const coordsForJob = useCallback(
    (job: Job): LatLng => {
      const resolved = resolvedCoords.get(job.id);
      if (resolved) return resolved;
      const customer = customers.find((c) => c.id === job.customerId);
      return customer
        ? getCustomerCoords(customer)
        : { lat: 32.07, lng: 34.77 };
    },
    [resolvedCoords, customers],
  );

  // --- Optimization ------------------------------------------------------------
  const runOptimize = useCallback(async () => {
    const snapshot = orderedJobs;
    if (snapshot.length < 2) return;
    setOptimizing(true);
    try {
      const order = await optimizeStopOrder(snapshot.map(coordsForJob));
      setOrderedJobs((prev) => {
        // Bail if the job set shifted while we were awaiting Google.
        const stale =
          prev.length !== snapshot.length ||
          prev.some((j, i) => j.id !== snapshot[i].id);
        return stale ? prev : order.map((i) => snapshot[i]);
      });
    } finally {
      setOptimizing(false);
    }
  }, [orderedJobs, coordsForJob]);

  // Propose an efficient route as soon as the day is opened — but only while we still
  // own the order, and never on an approved day (whose saved order is the plan of
  // record, and whose customers have already been told their times).
  // Runs at most twice per job set: once on the first coordinates we get, once more if
  // they later become complete enough to give a better answer.
  const coordsComplete =
    orderedJobs.length > 0 &&
    orderedJobs.every((j) => resolvedCoords.has(j.id));
  useEffect(() => {
    if (!open || isApproved || routeMode === "manual") return;
    if (orderedJobs.length < 2) return;
    const key = `${dateStr}|${jobIdsKey}|${coordsComplete ? "full" : "partial"}`;
    if (key === autoOptimizedKeyRef.current) return;
    autoOptimizedKeyRef.current = key;
    void runOptimize();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, isApproved, routeMode, dateStr, jobIdsKey, coordsComplete]);

  const handleManualOptimize = useCallback(async () => {
    setRouteMode("auto");
    autoOptimizedKeyRef.current = `${dateStr}|${jobIdsKey}|manual-run`;
    await runOptimize();
    toast.success("המסלול סודר מחדש לפי המרחק בפועל");
  }, [dateStr, jobIdsKey, runOptimize]);

  const timeRanges = useMemo(
    () => calculateTimeRanges(orderedJobs),
    [orderedJobs],
  );
  const totalMinutes = orderedJobs.reduce((s, j) => s + j.estimatedDuration, 0);
  const endMinutes = 10 * 60 + totalMinutes;

  // Anything unsaved at all, including stops that had no time yet.
  const hasUnsavedOrder = timeRanges.some(
    ({ job, startTime }) => job.scheduledTime !== startTime,
  );

  // Whether the customer agreed to this visit, judged against the slot currently ON SCREEN
  // rather than the persisted one. That way an unsaved reorder immediately shows the affected
  // customers as needing re-confirmation, and confirming during an unsaved reorder records the
  // time the manager is actually looking at.
  const arrivalStateOf = useCallback(
    (job: Job, startTime: string) =>
      arrivalStateFor(
        { scheduledDate: dateStr, scheduledTime: startTime },
        arrivalConfirmations.get(job.id),
      ),
    [dateStr, arrivalConfirmations],
  );

  // Rows of the printable day sheet. Built from `timeRanges` — the very array the
  // timeline below maps over — rather than from the persisted times, so the numbers on
  // paper are the numbers on screen even mid-reorder. `startTime` is derived from list
  // position, so buildRouteSheetRows' sort by it is the identity here.
  const sheetRows = useMemo(
    () =>
      buildRouteSheetRows(
        timeRanges.map(({ job, startTime }) => ({
          ...job,
          scheduledTime: startTime,
        })),
        customers,
      ),
    [timeRanges, customers],
  );

  // The same stops, in the same on-screen order, shaped for the downloadable table. Kept
  // separate from sheetRows: that one feeds the printed hand-fill form, which carries far
  // less (no times, no outcome, no technician report).
  const exportRows = useMemo(
    () => buildDayExportRows(timeRanges, customers),
    [timeRanges, customers],
  );

  // PDF/Word generation pulls in jspdf + docx, so both exporters are loaded on demand —
  // DayApprovalDialog itself is not lazy, and a static import would put them in the
  // monthly-schedule chunk every manager downloads on login.
  const handleExport = useCallback(
    async (fileFormat: "pdf" | "docx") => {
      const meta = {
        dayLabel,
        dateText: dayDateText,
        technicianName,
        areas: dayAreas,
      };
      const filename = `דף-יום-${dateStr}.${fileFormat}`;
      // The first export of a session also downloads the embedded Hebrew font, so there
      // is a beat with nothing on screen; the toast is replaced in place by its result.
      const toastId = toast.loading("מכין את הקובץ…");
      try {
        if (fileFormat === "pdf") {
          const { exportDayPdf } = await import("@/lib/dayExport/exportDayPdf");
          await exportDayPdf(meta, exportRows, filename);
        } else {
          const { exportDayDocx } = await import(
            "@/lib/dayExport/exportDayDocx"
          );
          await exportDayDocx(meta, exportRows, filename);
        }
        toast.success(`הקובץ הורד — ${exportRows.length} משימות`, {
          id: toastId,
        });
      } catch (error) {
        console.error("day export failed", error);
        toast.error("הפקת הקובץ נכשלה — נסה שוב", {
          id: toastId,
          description: error instanceof Error ? error.message : undefined,
        });
      }
    },
    [dayLabel, dayDateText, technicianName, dayAreas, dateStr, exportRows],
  );

  const arrivalCounts = useMemo(() => {
    const counts = { confirmed: 0, stale: 0, none: 0 };
    timeRanges.forEach(({ job, startTime }) => {
      counts[arrivalStateOf(job, startTime)] += 1;
    });
    return counts;
  }, [timeRanges, arrivalStateOf]);

  return (
    <Dialog open={open} onOpenChange={onClose}>
      <DialogContent
        className='max-w-6xl max-h-[90vh] overflow-y-auto'
        dir='rtl'>
        <DialogHeader>
          <DialogTitle className='flex items-center justify-between'>
            <div className='flex items-center gap-2'>
              {isApproved && <CheckCircle className='w-5 h-5 text-success' />}
              אישור לו״ז — {dayLabel}
            </div>
            <span className='text-xs font-normal text-muted-foreground flex items-center gap-1 me-6'>
              <GripVertical className='w-3 h-3' />
              {routeMode === "manual" ? "סדר ידני — נשמר כפי שסידרת" : "גרור לשינוי סדר"}
            </span>
          </DialogTitle>
        </DialogHeader>

        {/* Nothing at all to show — no live stops AND no finished visits. A day with
            only documentation still opens, so the manager can read what was reported. */}
        {orderedJobs.length === 0 && documentation.length === 0 ? (
          <p className='text-sm text-muted-foreground text-center py-6'>
            אין משימות ליום זה
          </p>
        ) : (
          <div
            className='grid grid-cols-1 lg:grid-cols-[65%_35%] gap-4'
            style={{ direction: "ltr" }}>
            {/* Map - LEFT side */}
            <div className='rounded-xl overflow-hidden border border-border order-first h-[45vh] lg:h-[70vh]'>
              {orderedJobs.length > 0 ? (
                <DayRouteMap
                  jobs={orderedJobs}
                  height='100%'
                  onCoordsResolved={handleCoordsResolved}
                />
              ) : (
                <div className='flex items-center justify-center h-full bg-muted/20'>
                  <p className='text-sm text-muted-foreground'>
                    אין משימות להצגה
                  </p>
                </div>
              )}
            </div>

            {/* Job list - RIGHT side */}
            <div
              className='order-last flex flex-col gap-3 h-[55vh] lg:h-[70vh]'
              dir='rtl'>
              {/* Summary */}
              <div className='flex items-center justify-between p-3 rounded-lg bg-muted/50 text-sm shrink-0'>
                <span>{orderedJobs.length} משימות</span>
                {/* All three states, not a "5/8" fraction: re-optimizing a fully confirmed day
                    would send a fraction to 0/8, which reads as data loss rather than "these
                    need re-confirming". */}
                {isApproved && (
                  <span className='flex items-center gap-2 text-xs'>
                    <span className='text-success'>✓ {arrivalCounts.confirmed}</span>
                    {arrivalCounts.stale > 0 && (
                      <span className='text-warning'>⚠ {arrivalCounts.stale}</span>
                    )}
                    {arrivalCounts.none > 0 && (
                      <span className='text-muted-foreground'>○ {arrivalCounts.none}</span>
                    )}
                    <span className='text-muted-foreground'>אישרו הגעה</span>
                  </span>
                )}
                <span>
                  10:00 – {String(Math.floor(endMinutes / 60)).padStart(2, "0")}
                  :{String(endMinutes % 60).padStart(2, "0")}
                </span>
              </div>

              {/* Re-optimize — always an explicit act, never something that happens
                  to a manually arranged route on its own. Hidden outright on a day with
                  no live stops, which reaches this dialog for its documentation alone. */}
              {orderedJobs.length > 0 && (
              <Button
                variant='outline'
                size='sm'
                className='w-full gap-2 shrink-0'
                disabled={optimizing || orderedJobs.length < 2}
                onClick={handleManualOptimize}>
                {optimizing ? (
                  <>
                    <span className='w-4 h-4 rounded-full border-2 border-current border-t-transparent animate-spin' />
                    מחשב מסלול יעיל…
                  </>
                ) : (
                  <>
                    <Wand2 className='w-4 h-4' />
                    סדר מסלול אוטומטית (מאבני חפץ וחזרה)
                  </>
                )}
              </Button>
              )}

              {/* Scrollable timeline */}
              <div className='flex-1 overflow-y-auto space-y-1 min-h-0'>
                {timeRanges.map(({ job, startTime, endTime }, i) => {
                  const customer = customers.find(
                    (c) => c.id === job.customerId,
                  );
                  const phone = job.phone || customer?.phone;
                  const typeConfig = JOB_TYPE_CONFIG[job.type];
                  // Job details (הערות) shown inline so the manager sees them without
                  // opening anything — mirrors UnifiedJobPickerDialog: ongoing-service
                  // jobs store "task | note", so surface just the task description; all
                  // other jobs show their full notes string.
                  const isOngoing = isOngoingJob(job.id);
                  const noteText = (
                    isOngoing ? (job.notes || "").split(" | ")[0] : job.notes
                  )?.trim();
                  const isDragging = dragIdx === i;
                  const isOver = overIdx === i && dragIdx !== i;
                  const isCompleted = job.status === "completed";
                  const isEditing = editingJobId === job.id;
                  const isExpanded = expandedJobId === job.id;
                  // A stop the technician already reported is coloured by its outcome
                  // rather than its type — the rule the detail view used, now that this
                  // list is also the detail view.
                  const borderClass = job.completionStatus
                    ? COMPLETION_COLORS[job.completionStatus]
                    : typeColors[job.type];
                  return (
                    <div key={job.id}>
                      <div
                        draggable={!isEditing}
                        onDragStart={() => handleDragStart(i)}
                        onDragOver={(e) => handleDragOver(e, i)}
                        onDrop={() => handleDrop(i)}
                        onDragEnd={handleDragEnd}
                        className={cn(
                          `p-3 rounded-lg border ${borderClass} transition-all`,
                          isEditing
                            ? "cursor-default"
                            : "cursor-grab active:cursor-grabbing",
                          isDragging && "opacity-40 scale-95",
                          isOver && "ring-2 ring-primary ring-offset-2",
                        )}>
                        <div className='flex items-center justify-between mb-1'>
                          <div className='flex items-center gap-2'>
                            <div className='w-6 h-6 rounded-full flex items-center justify-center text-xs font-bold text-white bg-primary shrink-0'>
                              {i + 1}
                            </div>
                            <GripVertical className='w-4 h-4 text-muted-foreground/40' />
                            {typeIcons[job.type]}
                            {customer ? (
                              <CustomerInfoPopover customer={customer}>
                                <span className='font-medium text-sm'>
                                  {customer.name}
                                </span>
                              </CustomerInfoPopover>
                            ) : (
                              <span className='font-medium text-sm'>—</span>
                            )}
                          </div>
                          <div className='flex items-center gap-1.5'>
                            <div className='flex items-center gap-1.5 text-xs font-mono'>
                              <Clock className='w-3 h-3' />
                              <span>
                                {startTime} – {endTime}
                              </span>
                            </div>
                            {/* Per-stop actions, folded in from the day-detail dialog.
                                draggable={false} on each one: an <a> is a native drag
                                source, so without it a grab near the icon drags the URL
                                away instead of reordering the stop. */}
                            <div className='flex items-center gap-0.5 shrink-0'>
                              <button
                                draggable={false}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  startEditingJob(job);
                                }}
                                className='p-1 rounded hover:bg-info/10 transition-colors'
                                title='ערוך משימה'>
                                <Pencil className='w-3.5 h-3.5 text-info' />
                              </button>
                              {customer && (
                                <a
                                  draggable={false}
                                  href={`https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent(customer.address + ", " + customer.city)}`}
                                  target='_blank'
                                  rel='noopener noreferrer'
                                  className='p-1 rounded hover:bg-primary/10 transition-colors'
                                  title='נווט'
                                  onClick={(e) => e.stopPropagation()}>
                                  <Navigation className='w-3.5 h-3.5 text-primary' />
                                </a>
                              )}
                              {!isCompleted && (
                                <button
                                  draggable={false}
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    onRemoveJob(job.id);
                                  }}
                                  className='p-1 rounded hover:bg-destructive/10'
                                  title='הסר מהלו״ז'>
                                  <X className='w-3.5 h-3.5 text-destructive' />
                                </button>
                              )}
                              {/* Only a reported stop has anything behind the chevron:
                                  the technician's notes and the close/return actions. */}
                              {isCompleted && (
                                <button
                                  draggable={false}
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    setExpandedJobId(isExpanded ? null : job.id);
                                  }}
                                  className='p-1 rounded hover:bg-muted transition-colors'
                                  aria-expanded={isExpanded}
                                  title={isExpanded ? "הסתר דיווח טכנאי" : "הצג דיווח טכנאי"}>
                                  <ChevronDown
                                    className={cn(
                                      "w-3.5 h-3.5 text-muted-foreground transition-transform",
                                      isExpanded && "rotate-180",
                                    )}
                                  />
                                </button>
                              )}
                            </div>
                          </div>
                        </div>
                        <div className='flex items-center justify-between text-xs opacity-70'>
                          <span>
                            {typeConfig.label} · {job.estimatedDuration} דק׳
                          </span>
                          <span
                            title={[job.location, job.city]
                              .filter(Boolean)
                              .join(", ")}>
                            {job.location}
                            {job.city ? `, ${job.city}` : ""}
                          </span>
                        </div>
                        {noteText && (
                          <p
                            className='text-xs opacity-70 mt-1 line-clamp-2'
                            title={noteText}>
                            {noteText}
                          </p>
                        )}
                        {phone && (
                          <div className='text-xs opacity-60 mt-0.5'>
                            📱 <span dir='ltr'>{phone}</span>
                          </div>
                        )}
                        {isCompleted && job.completionStatus && (
                          <p className='text-xs font-medium mt-0.5'>
                            {DOCUMENTED_OUTCOME[job.completionStatus]}
                          </p>
                        )}
                        {/* What the technician actually wrote, on the card rather than
                            behind the chevron — a manager reading the day should not have
                            to open every reported stop one at a time. Clamped like the
                            job's own notes above it, with the full text in the tooltip and
                            behind the chevron; `?.trim()` rather than a truthy check so a
                            whitespace-only note renders no labelled block at all. */}
                        {job.completionNotes?.trim() && (
                          <p
                            className='text-xs mt-0.5 whitespace-pre-wrap line-clamp-3'
                            title={job.completionNotes}>
                            <span className='font-medium'>הערות טכנאי: </span>
                            {job.completionNotes}
                          </p>
                        )}
                        {/* WhatsApp — fades in once the day is approved; coordinates the appointment a week ahead */}
                        {isApproved &&
                          (() => {
                            const waPhone = normalizeIsraeliPhone(phone);
                            if (!waPhone) return null;
                            return (
                              <button
                                onClick={(e) => {
                                  e.stopPropagation();
                                  window.open(
                                    whatsappUrl(waPhone),
                                    "_blank",
                                  );
                                }}
                                className='mt-2 w-full flex items-center justify-center gap-1.5 h-8 rounded-md bg-[#25D366] hover:bg-[#1da851] text-white text-xs font-medium animate-in fade-in slide-in-from-top-2 duration-300'>
                                <MessageCircle className='w-3.5 h-3.5' />
                                תאם בוואטסאפ
                              </button>
                            );
                          })()}
                        {/* Did the customer actually agree? Recorded by the manager after the
                            WhatsApp reply comes back. Deliberately NOT gated on having a phone —
                            plenty of customers confirm by voice. One click either way. */}
                        {isApproved &&
                          (() => {
                            const state = arrivalStateOf(job, startTime);
                            const confirmation = arrivalConfirmations.get(job.id);
                            const isConfirmed = state === "confirmed";
                            return (
                              <button
                                onClick={(e) => {
                                  e.stopPropagation();
                                  if (isConfirmed) {
                                    unconfirmArrival(job.id);
                                    return;
                                  }
                                  confirmArrival(
                                    job.id,
                                    dateStr,
                                    startTime,
                                    job.technicianId,
                                  );
                                }}
                                title={
                                  isConfirmed && confirmation
                                    ? `אושר ב-${new Date(confirmation.confirmedAt).toLocaleString("he-IL")} — לחץ לביטול`
                                    : "סמן שהלקוח אישר את הגעת הטכנאי"
                                }
                                className={cn(
                                  "mt-1.5 w-full flex items-center justify-center gap-1.5 h-8 rounded-md border text-xs font-medium transition-colors",
                                  isConfirmed
                                    ? "bg-success/10 border-success/30 text-success hover:bg-success/20"
                                    : state === "stale"
                                      ? "bg-warning/10 border-warning/30 text-warning hover:bg-warning/20"
                                      : "border-border text-muted-foreground hover:bg-muted",
                                )}>
                                {isConfirmed ? (
                                  <>
                                    <CheckCircle2 className='w-3.5 h-3.5' />
                                    אושרה הגעת טכנאי
                                  </>
                                ) : state === "stale" ? (
                                  <>
                                    <AlertTriangle className='w-3.5 h-3.5' />
                                    אושר ל-{confirmation?.scheduledTime} · המועד השתנה
                                  </>
                                ) : (
                                  <>
                                    <Circle className='w-3.5 h-3.5' />
                                    סמן שהלקוח אישר
                                  </>
                                )}
                              </button>
                            );
                          })()}
                        {/* Follow-up tasks (משימות להמשך) — only for a job the technician
                            already reported as done. Each task is dated from `dateStr`,
                            the day the work was done, not from the day the manager
                            approves it. */}
                        {job.completionStatus === "done" && onAddJob && (
                          <div className='mt-2 flex' onClick={(e) => e.stopPropagation()}>
                            <FollowUpTasksPopover
                              job={job}
                              visitDate={dateStr}
                              customers={customers}
                              onAddJob={(data) => {
                                // Only re-affirm a job that isn't marked completed yet.
                                // Re-sending status:'completed' made
                                // buildDbJobUpdatePatch re-stamp completed_at with the
                                // approval time, so a visit on the 15th ended up recorded
                                // as done on the day the follow-ups were added, plus a
                                // duplicate "דיווח טכנאי" log line per task.
                                if (job.status !== "completed") {
                                  markJobCompletion(
                                    job.id,
                                    "done",
                                    job.completionNotes || "",
                                  );
                                }
                                // Returned so the popover can offer to revert what it created.
                                return onAddJob(data);
                              }}
                            />
                          </div>
                        )}
                      </div>
                      {/* Outside the draggable card on purpose: a draggable ancestor
                          swallows text selection inside its inputs. */}
                      {isEditing && (
                        <div className='mt-1 p-3 rounded-lg bg-info/5 border border-info/30 space-y-2'>
                          <div>
                            <label className='text-xs font-semibold text-muted-foreground'>
                              כתובת
                            </label>
                            <AddressAutocomplete
                              value={editForm.location}
                              onChange={(val) => {
                                setEditForm((f) => ({ ...f, location: val }));
                                setPendingEditCoords(null);
                              }}
                              onPlaceSelect={(place) => {
                                setEditForm((f) => ({
                                  ...f,
                                  location: place.address,
                                  city: place.city,
                                }));
                                setPendingEditCoords({
                                  lat: place.lat,
                                  lng: place.lng,
                                  placeId: place.placeId,
                                });
                              }}
                              placeholder='הקלד כתובת...'
                              className='h-8 text-xs'
                            />
                          </div>
                          <div className='grid grid-cols-2 gap-2'>
                            <div>
                              <label className='text-xs font-semibold text-muted-foreground'>
                                עיר
                              </label>
                              <Input
                                value={editForm.city}
                                onChange={(e) => {
                                  setEditForm((f) => ({
                                    ...f,
                                    city: e.target.value,
                                  }));
                                  setPendingEditCoords(null);
                                }}
                                className='h-8 text-xs'
                              />
                            </div>
                            <div>
                              <label className='text-xs font-semibold text-muted-foreground'>
                                טלפון
                              </label>
                              <Input
                                type='tel'
                                dir='ltr'
                                value={editForm.phone}
                                onChange={(e) =>
                                  setEditForm((f) => ({
                                    ...f,
                                    phone: e.target.value,
                                  }))
                                }
                                className='h-8 text-xs'
                              />
                            </div>
                          </div>
                          <div className='grid grid-cols-2 gap-2'>
                            <div className='w-full'>
                              <label className='text-xs font-semibold text-muted-foreground'>
                                משך (דקות)
                              </label>
                              <Input
                                type='number'
                                value={editForm.estimatedDuration}
                                onChange={(e) =>
                                  setEditForm((f) => ({
                                    ...f,
                                    estimatedDuration:
                                      parseInt(e.target.value) || 0,
                                  }))
                                }
                                className='h-8 text-xs'
                              />
                            </div>
                          </div>
                          {/* Free text that runs long — a fault description, the gist of a
                              call with the customer. text-base below md matches the base
                              Input component and keeps iOS from zooming the page on focus;
                              resize-y lets it grow taller without breaking this 35% column. */}
                          {/* Read-only: on a calendar row with no customer_name this
                              description IS the name on the board, so it must not be
                              reachable from the notes editor. The תיאור field in the
                              picker edit form is where it is changed on purpose. */}
                          {splitJobNotes(job.notes).description && (
                            <div className='mb-2'>
                              <span className='text-xs font-semibold text-muted-foreground'>
                                תיאור המשימה
                              </span>
                              <p className='whitespace-pre-wrap text-xs text-foreground'>
                                {splitJobNotes(job.notes).description}
                              </p>
                            </div>
                          )}
                          <div>
                            <label
                              htmlFor={`edit-notes-${job.id}`}
                              className='text-xs font-semibold text-muted-foreground'>
                              הערות
                            </label>
                            <Textarea
                              id={`edit-notes-${job.id}`}
                              rows={4}
                              value={editForm.notes}
                              onChange={(e) =>
                                setEditForm((f) => ({
                                  ...f,
                                  notes: e.target.value,
                                }))
                              }
                              className='text-base md:text-xs resize-y'
                            />
                          </div>
                          {/* Saving a duration rewrites every stop time below it, so the
                              route legitimately reads as unsaved right afterwards. */}
                          <div className='flex gap-2 pt-1'>
                            <Button
                              size='sm'
                              className='text-xs gap-1'
                              onClick={() => void handleSaveEditedJob(job)}
                              disabled={isEditSaving}>
                              <Save className='w-3 h-3' />
                              {isEditSaving ? "שומר..." : "שמור"}
                            </Button>
                            <Button
                              size='sm'
                              variant='ghost'
                              className='text-xs'
                              onClick={closeEditingJob}
                              disabled={isEditSaving}>
                              ביטול
                            </Button>
                          </div>
                        </div>
                      )}
                      {/* The technician's report and what the manager does with it.
                          FollowUpTasksPopover is deliberately NOT repeated here — the
                          card above already renders one, wrapped in markJobCompletion. */}
                      {isExpanded && isCompleted && !isEditing && (
                        <div className='mt-1 p-3 rounded-lg bg-muted/50 border border-border space-y-2'>
                          {job.completionNotes && (
                            <div>
                              <p className='text-xs font-semibold text-muted-foreground mb-0.5'>
                                הערות טכנאי:
                              </p>
                              <p className='text-sm whitespace-pre-wrap'>
                                {job.completionNotes}
                              </p>
                            </div>
                          )}
                          <div className='flex flex-wrap gap-2'>
                            {onCloseJob && (
                              <Button
                                size='sm'
                                variant='outline'
                                className='flex-1 text-xs'
                                onClick={() => {
                                  onCloseJob(job.id);
                                  toast.success("הקריאה נסגרה והועברה להיסטוריה");
                                }}>
                                <Archive className='w-3 h-3 ml-1' />
                                סגור קריאה
                              </Button>
                            )}
                            {onReturnJob &&
                              (job.completionStatus === "not_done" ||
                                job.completionStatus === "need_return") && (
                                <Button
                                  size='sm'
                                  variant='outline'
                                  className='flex-1 text-xs border-warning text-warning-strong hover:bg-warning/10'
                                  onClick={() => {
                                    onReturnJob(job.id);
                                    toast.success(
                                      job.type === "filter_replacement"
                                        ? "המשימה הוחזרה לשיבוץ"
                                        : "הקריאה הוחזרה לטבלה",
                                    );
                                  }}>
                                  <Undo2 className='w-3 h-3 ml-1' />
                                  החזר קריאה
                                </Button>
                              )}
                          </div>
                        </div>
                      )}
                    </div>
                  );
                })}

                {orderedJobs.length === 0 && (
                  <p className='text-sm text-muted-foreground text-center py-4'>
                    אין משימות ליום זה
                  </p>
                )}

                {/* Visits already finished (and possibly closed) on this day. They are no
                    longer work, so they sit below the route as a read-only record. */}
                {documentation.length > 0 && (
                  <div className='pt-3 mt-3 border-t border-border space-y-2'>
                    <p className='text-xs font-semibold text-muted-foreground'>
                      תיעוד — משימות שהושלמו ({documentation.length})
                    </p>
                    {documentation.map((record) => (
                      <div
                        key={record.id}
                        className='rounded-lg border border-dashed border-border bg-muted/20 p-2'>
                        <div className='flex items-center justify-between gap-2'>
                          <span className='truncate text-sm font-medium'>
                            {record.customerName}
                          </span>
                          <span className='shrink-0 text-xs text-muted-foreground'>
                            {DOCUMENTED_OUTCOME[record.completionStatus]}
                          </span>
                        </div>
                        {[record.location, record.city].filter(Boolean).length > 0 && (
                          <p className='truncate text-xs text-muted-foreground'>
                            {[record.location, record.city]
                              .filter(Boolean)
                              .join(", ")}
                          </p>
                        )}
                        <p className='mt-1 whitespace-pre-wrap text-xs'>
                          <span className='font-medium'>הערות טכנאי: </span>
                          {record.completionNotes || "לא נרשמו הערות"}
                        </p>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              {/* Day actions. One row, laid out right-to-left by the enclosing dir='rtl':
                  primary action · save · everything else behind a menu. An unapproved day
                  has only the one button, so it keeps the full width and the full label.
                  Hidden entirely on a day with no live stops: it reached this dialog for
                  its documentation alone, and there is nothing left to approve, print,
                  transfer or reset — the same read-only record the detail view showed. */}
              {orderedJobs.length > 0 && (
              <div className='shrink-0 space-y-2'>
                {isApproved && (
                  <div className='flex items-center justify-center gap-2 p-3 bg-success/10 rounded-lg text-success text-sm font-medium'>
                    <span>✓ יום זה אושר — הודעות נשלחו ללקוחות</span>
                    {/* The lock button now lives in the menu, so its state has to show
                        somewhere it can be seen without opening anything. */}
                    {isLocked && (
                      <span className='flex items-center gap-1'>
                        <Lock className='w-3.5 h-3.5' />
                        נעול
                      </span>
                    )}
                  </div>
                )}
                <div className='flex items-center gap-2'>
                  {!isApproved ? (
                    <Button
                      className='flex-1 min-w-0 gap-2 bg-success hover:bg-success/90 text-success-foreground'
                      onClick={async () => {
                        const unsaved = await onApprove(orderedJobs, dateStr);
                        if (reportUnsaved(unsaved)) return;
                        toast.success(
                          `יום ${dayLabel} אושר — ${orderedJobs.length} משימות שובצו לטכנאי`,
                        );
                      }}>
                      <CheckCircle className='w-4 h-4 shrink-0' />
                      <span className='truncate'>אשר יום ושלח הודעות ללקוחות</span>
                    </Button>
                  ) : (
                    /* Re-save the arrangement on an already-approved day. Writes stop
                       times only — it must not re-approve, or it would risk clearing
                       the day's lock. It is the one thing a manager does repeatedly on an
                       approved day, so it gets the row to itself; בטל אישור moved into the
                       menu with the rest of the day-level actions. */
                    <Button
                      className='flex-1 min-w-0'
                      disabled={!hasUnsavedOrder}
                      onClick={async () => {
                        const unsaved = await onSaveRouteOrder(orderedJobs, dateStr);
                        if (reportUnsaved(unsaved)) return;
                        toast.success(
                          `סדר המסלול נשמר — ${orderedJobs.length} עצירות`,
                        );
                      }}>
                      <Save className='w-4 h-4' />
                      <span className='truncate'>
                        {hasUnsavedOrder ? "שמור סדר מסלול" : "סדר המסלול שמור"}
                      </span>
                    </Button>
                  )}
                  {/* Every remaining day-level action, in one menu — the day cell keeps
                      only add / transfer / reset. Rendered for an unapproved day too:
                      the reset is reachable from nowhere else once the cell's icon
                      buttons are gone. */}
                  {/* dir belongs on the root, not on Content: Radix reads it for arrow-key
                      direction and passes it down to the rendered element. */}
                  <DropdownMenu dir='rtl'>
                    <DropdownMenuTrigger asChild>
                      {/* "More actions", not "expand the button beside me" — hence the
                          overflow glyph rather than a chevron. */}
                      <Button
                        variant='outline'
                        size='icon'
                        className='shrink-0'
                        title='פעולות נוספות'
                        aria-label='פעולות נוספות ליום'>
                        <MoreHorizontal className='w-4 h-4' />
                      </Button>
                    </DropdownMenuTrigger>
                    {/* Fixed width: the item set changes between an approved and an
                        unapproved day, and an auto-sized menu would jump between them. */}
                    <DropdownMenuContent align='end' className='w-64'>
                      {isApproved && (
                        <DropdownMenuItem onSelect={onToggleLock}>
                          {isLocked ? (
                            <Lock className='w-4 h-4' />
                          ) : (
                            <LockOpen className='w-4 h-4' />
                          )}
                          {isLocked
                            ? "בטל נעילה — אפשר לטכנאי לערוך"
                            : "נעל יום — מנע עריכה מהטכנאי"}
                        </DropdownMenuItem>
                      )}
                      {/* The paper sheet the technician takes to the field, replacing
                          the hand-copied form. Only for an approved day — the portalled
                          sheet below renders on the same condition. Print CSS hides the
                          app and this dialog and leaves only that sheet.
                          Deferred a tick: window.print() blocks the main thread until
                          the print dialog is dismissed, and firing it mid-close leaves
                          the menu's unmount — including the pointer-events lock Radix
                          puts on <body> — half-finished behind the modal. */}
                      {isApproved && (
                        <DropdownMenuItem
                          onSelect={() => {
                            window.setTimeout(() => window.print(), 0);
                          }}>
                          <Printer className='w-4 h-4' />
                          הדפס דף יום
                        </DropdownMenuItem>
                      )}
                      {/* The same day as a file rather than as paper: every column the
                          stop cards show, including the times, the reported outcome and
                          the technician's note — none of which fit the hand-fill sheet
                          above. Not gated on isApproved: the action row is already hidden
                          on a day with no stops, so this is reachable exactly when there
                          is a route to export, a day still being planned included. */}
                      <DropdownMenuItem onSelect={() => void handleExport("pdf")}>
                        <FileDown className='w-4 h-4' />
                        הורד דף יום — PDF
                      </DropdownMenuItem>
                      <DropdownMenuItem onSelect={() => void handleExport("docx")}>
                        <FileText className='w-4 h-4' />
                        הורד דף יום — Word
                      </DropdownMenuItem>
                      {onMoveDayToOtherTech && otherTechName && !isLocked && (
                        <DropdownMenuItem
                          onSelect={onMoveDayToOtherTech}
                          disabled={moveDisabled}>
                          <ArrowLeftRight className='w-4 h-4' />
                          {moveDisabled
                            ? `היום נעול אצל ${otherTechName}`
                            : `החלף את היום עם ${otherTechName}`}
                        </DropdownMenuItem>
                      )}
                      {/* Everything that undoes work sits below the separator, away from
                          the routine actions above it. */}
                      {(isApproved || onResetDay) && <DropdownMenuSeparator />}
                      {isApproved && (
                        <DropdownMenuItem
                          onSelect={() => setConfirmUnapproveOpen(true)}
                          className='text-destructive focus:text-destructive'>
                          <RotateCcw className='w-4 h-4' />
                          בטל אישור יום
                        </DropdownMenuItem>
                      )}
                      {onResetDay && (
                        <DropdownMenuItem
                          onSelect={onResetDay}
                          className='text-destructive focus:text-destructive'>
                          <Trash2 className='w-4 h-4' />
                          אפס יום — הסר את כל המשימות
                        </DropdownMenuItem>
                      )}
                    </DropdownMenuContent>
                  </DropdownMenu>
                </div>
              </div>
              )}
            </div>
          </div>
        )}
      </DialogContent>

      {/* Portalled to <body> rather than rendered inside DialogContent, whose
          max-h/overflow would clip the printed output to a single viewport. The rows
          still come from this dialog's own state, so the sheet cannot disagree with the
          route that was approved. */}
      {open &&
        isApproved &&
        sheetRows.length > 0 &&
        createPortal(
          <div className='print-sheet-root'>
            <DayRouteSheet
              dateText={dayDateText}
              areas={dayAreas}
              technicianName={technicianName}
              rows={sheetRows}
            />
          </div>,
          document.body,
        )}

      <AlertDialog
        open={confirmUnapproveOpen}
        onOpenChange={setConfirmUnapproveOpen}>
        <AlertDialogContent dir='rtl'>
          <AlertDialogHeader>
            <AlertDialogTitle className='text-right'>
              לאפס גם את דיווחי ההשלמה?
            </AlertDialogTitle>
            <AlertDialogDescription className='text-right'>
              ביטול האישור יחזיר את היום לעריכה. האם לאפס גם את הדיווחים
              ("בוצע"/"לא בוצע") שהטכנאי כבר סימן, כך שהמשימות יחזרו למצב פתוח?
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>ביטול</AlertDialogCancel>
            <Button
              variant='outline'
              onClick={() => {
                onUnapprove(dateStr, false);
                setConfirmUnapproveOpen(false);
                onClose();
              }}>
              לא, רק בטל אישור
            </Button>
            <AlertDialogAction
              onClick={() => {
                onUnapprove(dateStr, true);
                setConfirmUnapproveOpen(false);
                onClose();
              }}>
              כן, אפס גם דיווחים
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </Dialog>
  );
}
