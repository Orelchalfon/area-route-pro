import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { followUpDueDate } from "@/lib/followUpOptions";
import { db, failing, resetDb } from "@/test/fakeSupabase";
import type { CompletionStatus, Job } from "@/types";
import { useJobs } from "./useJobs";

vi.mock("@/integrations/supabase/client", async () => ({
  supabase: (await import("@/test/fakeSupabase")).supabase,
}));
const auth = vi.hoisted(() => ({ user: { id: "u1", email: "admin@test" }, technicianId: null }));
vi.mock("@/contexts/AuthContext", () => ({ useAuth: () => auth }));
const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));
vi.mock("sonner", () => ({ toast }));

const DAY = "2026-12-01";
const request = (id: string, name: string, phone: string) => ({
  id, customer_name: name, phone, city: "נתניה", address: "הרצל 1", status: "draft",
  created_at: "2026-11-01T08:00:00Z",
});
const MALF = "db-malf-m1";
const INST = "db-inst-i1";
const ONGOING = "db-ongoing-o1";
const FILTER: Job = {
  id: "filter-2026-12-db-cust-c3", type: "filter_replacement", status: "draft",
  priority: "low", customerId: "db-cust-c3", estimatedDuration: 25,
  location: "", city: "נתניה", notes: "החלפת פילטר שנתית", createdAt: DAY,
};
const ALL = [MALF, INST, ONGOING, FILTER.id];

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, "error").mockImplementation(() => {});
  resetDb({
    customers: [
      { id: "c1", name: "דנה לוי", phone: "0501111111", import_key: null, is_active: true },
      { id: "c2", name: "משה כהן", phone: "0502222222", import_key: null, is_active: true },
      { id: "c3", name: "רות אדם", phone: "0503333333", import_key: null, is_active: true },
    ],
    malfunctions: [request("m1", "דנה לוי", "0501111111")],
    installations: [request("i1", "משה כהן", "0502222222")],
    ongoing_services: [
      {
        ...request("o1", "רות אדם", "0503333333"),
        customer_id: "c3", service_date: DAY, task_description: "ביקור שירות",
      },
    ],
  });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

type Jobs = { current: ReturnType<typeof useJobs> };

// A fresh mount is what a page reload sees: only what reached the database.
async function load() {
  const view = renderHook(() => useJobs());
  await waitFor(() => {
    expect(view.result.current.boardReady).toBe(true);
    expect(view.result.current.jobs.map((j) => j.id)).toEqual(
      expect.arrayContaining([MALF]),
    );
  });
  return view.result;
}
// Let the fire-and-forget writes land.
const run = (action: () => unknown) =>
  act(async () => {
    await action();
    await new Promise((r) => setTimeout(r, 0));
  });
const job = (jobs: Jobs, id: string) => jobs.current.jobs.find((j) => j.id === id)!;
const row = (table: string, key: string, value: string) =>
  db[table].find((r) => r[key] === value)!;
const rowOf = (id: string) =>
  id === MALF ? row("malfunctions", "id", "m1")
  : id === INST ? row("installations", "id", "i1")
  : id === ONGOING ? row("ongoing_services", "id", "o1")
  : row("scheduled_filter_services", "job_key", id);

const approveAll = (jobs: Jobs, technicianId = "t1") =>
  run(() =>
    jobs.current.approveDaySchedule(
      ALL.map((jobId) => ({ jobId, technicianId, scheduledDate: DAY, scheduledTime: "10:00" })),
      [FILTER],
    ),
  );

describe("manager assigns a job to a technician", () => {
  it.each([MALF, INST, ONGOING])("saves %s and keeps it after reload", async (id) => {
    const jobs = await load();
    await run(() => jobs.current.assignJob(id, "t2", DAY, "09:00"));

    expect(rowOf(id)).toMatchObject({ technician_id: "t2", scheduled_date: DAY, scheduled_time: "09:00" });
    cleanup();
    expect(job(await load(), id)).toMatchObject({ technicianId: "t2", scheduledDate: DAY });
  });

  it("approving a day confirms all four job kinds", async () => {
    const jobs = await load();
    await approveAll(jobs);

    ALL.forEach((id) =>
      expect(rowOf(id)).toMatchObject({ status: "confirmed", technician_id: "t1", scheduled_date: DAY }),
    );
  });

  it("approving the same day twice creates no second filter row", async () => {
    const jobs = await load();
    await approveAll(jobs);
    await approveAll(jobs);

    expect(db.scheduled_filter_services).toHaveLength(1);
    expect(jobs.current.jobs.filter((j) => j.id === FILTER.id)).toHaveLength(1);
  });

  it("unassigning returns the job to the waiting pool", async () => {
    const jobs = await load();
    await run(() => jobs.current.assignJob(MALF, "t2", DAY, "09:00"));
    await run(() => jobs.current.unassignJob(MALF));

    expect(rowOf(MALF)).toMatchObject({ technician_id: null, scheduled_date: null });
  });
});

describe("technician reports a result", () => {
  it.each<CompletionStatus>(["done", "not_done", "need_return"])(
    "saves %s on all four job kinds",
    async (status) => {
      const jobs = await load();
      await approveAll(jobs);
      for (const id of ALL) await run(() => jobs.current.markJobCompletion(id, status, "הערה"));

      ALL.forEach((id) =>
        expect(rowOf(id)).toMatchObject({ completion_status: status, completion_notes: "הערה" }),
      );
      cleanup();
      const reloaded = await load();
      ALL.forEach((id) => expect(job(reloaded, id).completionStatus).toBe(status));
    },
  );

  it("a returned call keeps its report until it is scheduled again", async () => {
    const jobs = await load();
    await approveAll(jobs);
    await run(() => jobs.current.markJobCompletion(MALF, "need_return", "חסר חלק"));
    await run(() => jobs.current.returnJob(MALF));
    expect(rowOf(MALF)).toMatchObject({ status: "draft", completion_status: "need_return" });

    await run(() => jobs.current.assignJob(MALF, "t2", "2026-12-06", "09:00"));
    expect(rowOf(MALF)).toMatchObject({ status: "confirmed", completion_status: null });
    // ...but the old visit stays on record in the log.
    expect(jobs.current.activityLogs).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ action: "ביקור קודם", details: expect.stringContaining("צריך לחזור") }),
      ]),
    );
  });
});

describe("manager ends the day: follow-up task for every job, then close", () => {
  const sources = [MALF, INST, ONGOING];

  async function endDay() {
    const jobs = await load();
    await approveAll(jobs);
    for (const id of sources) {
      await run(() => jobs.current.markJobCompletion(id, "done", ""));
    }
    for (const id of sources) {
      const source = job(jobs, id);
      const due = followUpDueDate(source.scheduledDate, 6);
      await run(() =>
        jobs.current.addJob({
          type: "filter_replacement", customerId: source.customerId, technicianId: "",
          scheduledDate: due, serviceDate: due, scheduledTime: "", notes: `המשך ${id}`,
        }),
      );
      await run(() => jobs.current.closeJob(id));
    }
    return jobs;
  }

  it("books one follow-up per job, dated from the visit", async () => {
    await endDay();
    const followUps = db.ongoing_services.filter((r) => r.id !== "o1");

    expect(followUps.map((r) => r.customer_name).sort()).toEqual(["דנה לוי", "משה כהן", "רות אדם"].sort());
    followUps.forEach((r) =>
      expect(r).toMatchObject({ service_date: followUpDueDate(DAY, 6), status: "draft" }),
    );
  });

  it("links follow-ups to the existing customer cards without duplicating them", async () => {
    await endDay();

    expect(db.customers).toHaveLength(3);
    const linked = db.ongoing_services.filter((r) => r.id !== "o1").map((r) => r.customer_id);
    expect(linked.sort()).toEqual(["c1", "c2", "c3"]);
  });

  it("removes closed jobs from the board and keeps done services as history", async () => {
    await endDay();
    sources.forEach((id) => expect(rowOf(id).status).toBe("archived"));

    cleanup();
    const jobs = renderHook(() => useJobs()).result;
    await waitFor(() => expect(jobs.current.closedOngoingServices).toHaveLength(1));
    expect(jobs.current.jobs.map((j) => j.id)).not.toContain(ONGOING);
    expect(jobs.current.ongoingServices.map((s) => s.id)).not.toContain("o1");
  });
});

describe("no duplicate customers", () => {
  it("two requests for one customer keep one card", async () => {
    const jobs = await load();
    for (let i = 0; i < 2; i++) {
      await run(() =>
        jobs.current.addJob({
          type: "malfunction", customerId: "db-cust-c1", technicianId: "",
          scheduledDate: "", scheduledTime: "", notes: "נזילה",
        }),
      );
    }
    expect(db.customers).toHaveLength(3);
    expect(db.malfunctions).toHaveLength(3);
  });

  it("adding the same new customer twice creates one card", async () => {
    const jobs = await load();
    const person = { name: "נועה בר", phone: "0504444444", address: "", city: "נתניה", email: "", product: "" };
    await run(() => jobs.current.addCustomer(person));
    await run(() => jobs.current.addCustomer(person));

    expect(db.customers.filter((c) => c.name === "נועה בר")).toHaveLength(1);
  });

  // KNOWN BUG (REVIEW.md D1): the upsert key is the name alone.
  it.fails("two different people with the same name keep two cards", async () => {
    const jobs = await load();
    const person = { name: "יוסי", phone: "0505555555", address: "", city: "נתניה", email: "", product: "" };
    await run(() => jobs.current.addCustomer(person));
    await run(() => jobs.current.addCustomer({ ...person, phone: "0506666666" }));

    expect(db.customers.filter((c) => c.name === "יוסי")).toHaveLength(2);
  });
});

describe("when something fails", () => {
  const tables: Record<string, string> = {
    [MALF]: "malfunctions", [INST]: "installations",
    [ONGOING]: "ongoing_services", [FILTER.id]: "scheduled_filter_services",
  };
  const actions = {
    assigning: (j: Jobs, id: string) => j.current.assignJob(id, "t2", "2026-12-06", "09:00"),
    reporting: (j: Jobs, id: string) => j.current.markJobCompletion(id, "done", ""),
    closing: (j: Jobs, id: string) => j.current.closeJob(id),
  };
  const seen = (jobs: Jobs, id: string) => {
    const j = job(jobs, id);
    return j && [j.status, j.technicianId, j.scheduledDate, j.completionStatus];
  };

  // After the error toast the screen must show what the database holds, not the lost change.
  async function failedWrite(name: keyof typeof actions, id: string) {
    const jobs = await load();
    await approveAll(jobs);
    // Closing needs a report first (see the guard test below).
    if (name === "closing") await run(() => jobs.current.markJobCompletion(id, "done", ""));
    const before = seen(jobs, id);
    failing.add(`${tables[id]}:${name === "assigning" && id === FILTER.id ? "upsert" : "update"}`);
    await run(() => actions[name](jobs, id));

    expect(toast.error).toHaveBeenCalled();
    expect(seen(jobs, id)).toEqual(before);
  }

  // Filter jobs have their own assign path (assignFilterService), so assignJob is not theirs.
  const CASES = (Object.keys(actions) as (keyof typeof actions)[])
    .flatMap((name) => ALL.map((id) => [name, id] as const))
    .filter(([name, id]) => !(name === "assigning" && id === FILTER.id));

  it.each(CASES.filter(([, id]) => id !== ONGOING))("failed %s of %s is rolled back on screen", failedWrite);

  // KNOWN BUG: handlePersistFailure refetches every source except ongoing_services,
  // so the screen keeps showing a service change that was never saved.
  it.fails.each(CASES.filter(([, id]) => id === ONGOING))("failed %s of %s is rolled back on screen", failedWrite);

  it.each(ALL)("closing %s without a technician report is refused and writes nothing", async (id) => {
    const jobs = await load();
    await approveAll(jobs);
    const before = seen(jobs, id);
    await run(() => jobs.current.closeJob(id));

    expect(toast.error).toHaveBeenCalled();
    expect(seen(jobs, id)).toEqual(before);
    expect(rowOf(id).status).not.toBe("archived");
  });

  it("a request that cannot be saved warns and writes no row", async () => {
    const jobs = await load();
    failing.add("malfunctions:insert");
    await run(() =>
      jobs.current.addJob({
        type: "malfunction", customerId: "db-cust-c1", technicianId: "",
        scheduledDate: "", scheduledTime: "", notes: "נזילה",
      }),
    );
    expect(toast.error).toHaveBeenCalled();
    expect(db.malfunctions).toHaveLength(1);
  });

  it("approving a day again keeps a reported job as completed", async () => {
    const jobs = await load();
    await approveAll(jobs);
    await run(() => jobs.current.markJobCompletion(MALF, "done", ""));
    await approveAll(jobs);

    expect(rowOf(MALF).status).toBe("completed");
    expect(job(jobs, MALF)?.completionStatus).toBe("done");
  });

  it("moving a reported job to another slot re-opens it", async () => {
    const jobs = await load();
    await approveAll(jobs);
    await run(() => jobs.current.markJobCompletion(MALF, "not_done", ""));
    const j = job(jobs, MALF)!;
    await run(() =>
      jobs.current.approveDaySchedule([
        { jobId: MALF, technicianId: j.technicianId!, scheduledDate: "2026-12-07", scheduledTime: j.scheduledTime! },
      ]),
    );

    expect(rowOf(MALF).status).toBe("confirmed");
  });
});
