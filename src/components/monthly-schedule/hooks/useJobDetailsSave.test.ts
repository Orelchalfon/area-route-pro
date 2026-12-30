import { act, renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Customer, Job } from "@/types";

const ctx = vi.hoisted(() => ({
  customersList: [] as Customer[],
  updateJob: vi.fn(),
  updateCustomer: vi.fn(),
}));
vi.mock("@/contexts/JobsContext", () => ({ useJobsContext: () => ctx }));
vi.mock("@/hooks/useGoogleMapsKey", () => ({ useGoogleMapsKey: () => ({ fetchKey: vi.fn() }) }));
vi.mock("@/hooks/useCustomers", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/hooks/useCustomers")>()),
  insertCustomer: vi.fn(),
}));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import { useJobDetailsSave } from "./useJobDetailsSave";

const card = (id: string, name: string, phone: string): Customer =>
  ({ id: `db-cust-${id}`, name, phone, address: "הרצל 1", city: "חדרה" }) as Customer;

const OWN = card("own", "דנה כהן", "0501111111");
const OTHER = card("other", "יוסי לוי", "0502222222");
// The request-derived customer of a malfunction whose phone was mistyped as OTHER's.
const DERIVED = {
  id: "db-malf-cust-m1", name: "דנה כהן", phone: "0502222222", address: "הרצל 1", city: "חדרה",
} as Customer;
const JOB = {
  id: "db-malf-m1", type: "malfunction", status: "draft", customerId: DERIVED.id,
  location: "הרצל 1", city: "חדרה", phone: "0502222222", notes: "", createdAt: "2026-12-30",
} as unknown as Job;

describe("useJobDetailsSave — which card the question is about", () => {
  beforeEach(() => {
    ctx.customersList = [OWN, OTHER, DERIVED];
    vi.clearAllMocks();
  });

  // Manual test 5 (2026-12-30): fixing the phone back to the card's own number asked
  // "same customer?" about the card that owns the OLD (mistyped) number.
  it("decides on the phone being saved, not the job's previous phone", async () => {
    const { result } = renderHook(() => useJobDetailsSave());
    await act(() =>
      result.current.saveJobDetails(
        JOB,
        { location: "הרצל 1", city: "חדרה", phone: "0501111111", description: "" },
        null,
      ),
    );
    expect(ctx.updateJob).toHaveBeenCalledWith(JOB.id, { phone: "0501111111" }, null);
    // Same name + same (new) phone = that card: nothing to ask about.
    expect(result.current.pendingCustomerUpdate).toBeNull();
  });

  it("still asks when the new phone belongs to a card with another name", async () => {
    const job = { ...JOB, phone: "0501111111" } as Job;
    ctx.customersList = [OWN, OTHER, { ...DERIVED, phone: "0501111111" }];
    const { result } = renderHook(() => useJobDetailsSave());
    await act(() =>
      result.current.saveJobDetails(
        job,
        { location: "הרצל 1", city: "חדרה", phone: "0502222222", description: "" },
        null,
      ),
    );
    expect(result.current.pendingCustomerUpdate).toMatchObject({
      question: "samePhone",
      candidates: [expect.objectContaining({ id: OTHER.id })],
    });
  });
});
