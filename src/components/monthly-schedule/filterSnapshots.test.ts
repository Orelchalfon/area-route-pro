import { describe, expect, it } from "vitest";
import type { Job } from "@/types";
import { pruneFilterSnapshots } from "./filterSnapshots";

const job = (id: string, extra: Partial<Job> = {}): Job => ({
  id, type: "filter_replacement", status: "confirmed", priority: "low", customerId: "c",
  estimatedDuration: 20, location: "", city: "", notes: "", createdAt: "2026-12-01", ...extra,
});
const F = "filter-2026-12-db-cust-c1";
const G = "filter-2026-12-db-cust-c2";
const ONGOING = "db-ongoing-o1";

describe("pruneFilterSnapshots", () => {
  it("keeps a just-scheduled job whose row is not fetched yet", () => {
    const prev = new Map([["2026-12-01", [job(F)]]]);
    expect(pruneFilterSnapshots(prev, [job(F)])).toBe(prev);
  });

  it("drops a snapshot once its row is fetched (served live instead)", () => {
    const prev = new Map([["2026-12-01", [job(F), job(G)]]]);
    const next = pruneFilterSnapshots(prev, [job(F, { hasRow: true }), job(G)]);
    expect(next.get("2026-12-01")!.map((j) => j.id)).toEqual([G]);
  });

  it("drops a job that left `jobs` (archived or deleted by another admin)", () => {
    const prev = new Map([["2026-12-01", [job(F)]]]);
    expect(pruneFilterSnapshots(prev, []).has("2026-12-01")).toBe(false);
  });

  it("leaves db-ongoing entries alone", () => {
    const prev = new Map([["2026-12-01", [job(ONGOING)]]]);
    expect(pruneFilterSnapshots(prev, [])).toBe(prev);
  });
});
