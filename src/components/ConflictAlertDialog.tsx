import { useSyncExternalStore } from "react";
import { AlertTriangle, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";

// A save conflict must not be missed like a toast can be: it opens a centered dialog
// that closes only with its X or the "הבנתי" button. Module-level so non-React code (useJobs) can open it.
let message: string | null = null;
const listeners = new Set<() => void>();
const setMessage = (next: string | null) => {
  message = next;
  listeners.forEach((l) => l());
};
const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => listeners.delete(l);
};

export const showConflictAlert = (text: string) => setMessage(text);

export function ConflictAlertDialog() {
  const text = useSyncExternalStore(subscribe, () => message);
  return (
    <Dialog open={text !== null} onOpenChange={(open) => !open && setMessage(null)}>
      <DialogContent
        dir="rtl"
        // The base X sits on the right, over an RTL title; hide it and place our own at the end.
        className="max-w-[calc(100%-2rem)] gap-0 overflow-hidden rounded-xl p-0 sm:max-w-md [&>button:last-child]:hidden"
        onInteractOutside={(e) => e.preventDefault()}
        onEscapeKeyDown={(e) => e.preventDefault()}
      >
        <div className="flex items-start gap-4 p-6 pe-14">
          <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-destructive/10 text-destructive">
            <AlertTriangle className="h-5 w-5" aria-hidden />
          </div>
          <div className="space-y-1.5 pt-0.5 text-start">
            <DialogTitle className="text-lg font-semibold leading-snug">השמירה לא בוצעה</DialogTitle>
            <DialogDescription className="text-[0.95rem] leading-relaxed text-foreground/75">{text}</DialogDescription>
          </div>
        </div>
        <div className="flex justify-end border-t bg-muted/40 px-6 py-3">
          <DialogClose asChild>
            <Button className="min-w-24">הבנתי</Button>
          </DialogClose>
        </div>
        <DialogClose
          aria-label="סגור"
          className="absolute end-3 top-3 inline-flex h-10 w-10 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <X className="h-5 w-5" aria-hidden />
        </DialogClose>
      </DialogContent>
    </Dialog>
  );
}
