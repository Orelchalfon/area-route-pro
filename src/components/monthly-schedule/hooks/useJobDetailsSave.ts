import { useJobsContext } from "@/contexts/JobsContext";
import { useGoogleMapsKey } from "@/hooks/useGoogleMapsKey";
import { geocodeAddress } from "@/lib/geocodeAddress";
import { changedFields } from "@/lib/changedFields";
import { decideCard } from "@/lib/customerCardMatch";
import { insertCustomer } from "@/hooks/useCustomers";
import { isFilterJob } from "@/lib/idConventions";
import { splitJobNotes } from "@/lib/jobNotes";
import { Customer, Job } from "@/types";
import { useCallback, useState } from "react";
import { toast } from "sonner";

export interface JobDetailsDraft {
  location: string;
  city: string;
  phone: string;
  /** First half of the displayed Job.notes — see src/lib/jobNotes.ts. */
  description: string;
  /**
   * The job's version token when the draft was filled. The form saves with the CURRENT
   * job prop, which realtime may have refreshed meanwhile; its token would let this
   * stale draft overwrite another admin's change.
   */
  updatedAt?: string;
}

export interface PlaceCoords {
  lat: number;
  lng: number;
  placeId?: string;
}

export interface PendingCustomerUpdate {
  customerId: string;
  customerName: string;
  patch: Partial<Customer>;
  /** Address changed, so the stored coordinates need re-geocoding on confirm. */
  needsGeocode: boolean;
  coords: PlaceCoords | null;
  /** No existing card matched this job, so confirming creates one. */
  isNewCard: boolean;
  /**
   * Cards that share only the phone or only the name (BUG_FIX_BRIEF Problem 2 step 1):
   * the admin says which one is this customer, or that it is someone else.
   */
  question?: "samePhone" | "sameName";
  candidates?: Customer[];
  /** A filter job has no row: declining the card loses the edit, so the dialog says so. */
  notSavedYet?: boolean;
}

/** Seed a draft from a job, falling back to the customer for a missing phone. */
export function jobDetailsDraft(job: Job, customer?: Customer): JobDetailsDraft {
  return {
    location: job.location || "",
    city: job.city || "",
    phone: job.phone || customer?.phone || "",
    description: splitJobNotes(job.notes).description,
    updatedAt: job.updatedAt,
  };
}

/**
 * Saving a job's contact details from the scheduling screens, plus the "update the
 * customer card too?" decision.
 *
 * Where an edit can actually land depends on the job's id prefix:
 *  - db-malf-* / db-inst-*  → the job row only. Their "customer" (db-malf-cust-*) is
 *    synthesized from that same row, so there is no customer card to offer.
 *  - db-ongoing-* with a real db-cust-* customer → job row, then offer the card.
 *  - db-ongoing-* calendar rows (db-ongoing-cust-*) → job row only; the derived
 *    "customer" name is the task description, so upserting it would mint a junk card.
 *  - filter-* → synthetic, no DB row at all (updateJob silently no-ops). The customer
 *    record IS the source — the board re-derives address/city from it — so the edit
 *    goes straight there and there is nothing to ask about.
 */
export function useJobDetailsSave() {
  const { customersList, updateJob, updateCustomer } = useJobsContext();
  const { fetchKey } = useGoogleMapsKey();

  const [isSaving, setIsSaving] = useState(false);
  const [pendingCustomerUpdate, setPendingCustomerUpdate] =
    useState<PendingCustomerUpdate | null>(null);

  const withCoords = useCallback(
    async (update: PendingCustomerUpdate) => {
      const patch = { ...update.patch };

      if (update.needsGeocode) {
        const geocoded =
          update.coords ??
          (await geocodeAddress(
            [patch.address, patch.city].filter(Boolean).join(", "),
            await fetchKey(),
          ));
        // A miss clears the stored coords rather than leaving the old pin behind.
        patch.lat = geocoded?.lat;
        patch.lng = geocoded?.lng;
        patch.placeId = geocoded?.placeId;
      }
      return patch;
    },
    [fetchKey],
  );

  const applyCustomerUpdate = useCallback(
    async (update: PendingCustomerUpdate) => {
      if (update.isNewCard) {
        await insertCustomer({ ...(await withCoords(update)), name: update.customerName });
      } else {
        updateCustomer(update.customerId, await withCoords(update));
      }
    },
    [updateCustomer, withCoords],
  );

  const saveJobDetails = useCallback(
    async (job: Job, draft: JobDetailsDraft, coords: PlaceCoords | null) => {
      if (isSaving) return;

      const location = draft.location.trim();
      const city = draft.city.trim();
      const phone = draft.phone.trim();
      const description = draft.description.trim();

      const jobCustomer = customersList.find((c) => c.id === job.customerId);
      // Malfunctions/installations don't reference a customer row at all, so the card
      // has to be identified by phone and name before we can offer to update it.
      // Decide on the phone being saved, not the one the job had: fixing a typo in the
      // phone must not offer the card of whoever owns the wrong number.
      const decision = jobCustomer
        ? decideCard({ ...jobCustomer, phone: phone || jobCustomer.phone }, customersList)
        : null;
      const card = decision?.kind === "reuse" ? decision.card : null;
      // Where a card update would land: the matched card, else (a new card, or one the
      // admin picks) the job's own customer. "none": no card at all.
      const cardTarget = card ?? (decision && decision.kind !== "none" ? jobCustomer : undefined);
      const question =
        decision?.kind === "ask"
          ? { question: decision.reason, candidates: decision.cards }
          : {};
      const addressChanged =
        !!cardTarget &&
        (location !== (cardTarget.address || "").trim() ||
          city !== (cardTarget.city || "").trim());
      const customerPatch: Partial<Customer> = { address: location, city, phone };

      setIsSaving(true);
      try {
        if (isFilterJob(job.id)) {
          if (!cardTarget) {
            toast.error("לא נמצא כרטיס לקוח למשימה זו");
            return;
          }
          const update = {
            customerId: cardTarget.id,
            customerName: cardTarget.name,
            patch: customerPatch,
            needsGeocode: addressChanged && !!(location || city),
            coords,
            isNewCard: !card,
            notSavedYet: true,
            ...question,
          };
          // Its own card: the edit IS the card edit. A new or uncertain card: ask first.
          if (!card) {
            setPendingCustomerUpdate(update);
            return;
          }
          await applyCustomerUpdate(update);
          toast.success("כרטיס הלקוח עודכן");
          return;
        }

        const jobPatch: Parameters<typeof updateJob>[1] = { location, city, phone };
        // Only touch the description column when it actually changed — an untouched
        // job keeps whatever split the loader produced.
        if (description !== splitJobNotes(job.notes).description) {
          jobPatch.description = description;
        }
        if (coords) {
          jobPatch.lat = coords.lat;
          jobPatch.lng = coords.lng;
        }
        // Only what changed. Compared with the live job: a field another admin changed
        // since the draft was filled differs here too and is sent — and then conflicts
        // on the draft's token instead of overwriting silently.
        const changed = changedFields(jobPatch, {
          location: (job.location || "").trim(),
          city: (job.city || "").trim(),
          phone: (job.phone || "").trim(),
        });
        if (Object.keys(changed).length > 0)
          updateJob(job.id, changed, draft.updatedAt ?? null);
        toast.success("פרטי המשימה עודכנו");

        // Ask wherever the contact details now differ from the card — for every job
        // type, not just ones that already point at a customer row. Editing only the
        // description never asks: there is nothing card-related to decide.
        const cardDiffers =
          !!cardTarget &&
          (addressChanged || phone !== (cardTarget.phone || "").trim());
        if (cardTarget && cardDiffers) {
          setPendingCustomerUpdate({
            customerId: cardTarget.id,
            customerName: cardTarget.name,
            patch: customerPatch,
            needsGeocode: addressChanged && !!(location || city),
            coords,
            isNewCard: !card,
            ...question,
          });
        }
      } finally {
        setIsSaving(false);
      }
    },
    [applyCustomerUpdate, customersList, isSaving, updateJob],
  );

  // `choice`, for a question: the id of the card the admin says is this customer, or
  // "new" for a different customer. "Same customer" updates that card's address, and its
  // phone only if the card has none.
  const confirmCustomerUpdate = useCallback(
    async (choice?: string) => {
      if (!pendingCustomerUpdate) return;
      let update = pendingCustomerUpdate;
      setPendingCustomerUpdate(null);
      const picked = update.candidates?.find((c) => c.id === choice);
      if (picked) {
        const { phone, ...rest } = update.patch;
        update = {
          ...update,
          customerId: picked.id,
          isNewCard: false,
          patch: picked.phone?.trim() ? rest : { ...rest, phone },
        };
      } else if (update.candidates) {
        update = { ...update, isNewCard: true };
      }
      try {
        await applyCustomerUpdate(update);
        toast.success(update.isNewCard ? "נפתח כרטיס לקוח חדש" : "כרטיס הלקוח עודכן");
      } catch (e) {
        console.error("Failed to save customer card:", e);
        toast.error("שמירת כרטיס הלקוח נכשלה");
      }
    },
    [applyCustomerUpdate, pendingCustomerUpdate],
  );

  const dismissCustomerUpdate = useCallback(() => {
    setPendingCustomerUpdate(null);
  }, []);

  return {
    isSaving,
    saveJobDetails,
    pendingCustomerUpdate,
    confirmCustomerUpdate,
    dismissCustomerUpdate,
  };
}
