import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { followUpDueDate } from "@/lib/followUpOptions";
import { db, failing, resetDb, touch } from "@/test/fakeSupabase";
import { resetConditionalWrites } from "@/lib/conditionalWrite";
import { resetFilterServiceWrites } from "@/lib/filterServiceWrite";
import { CONFLICT_MESSAGE } from "./useJobs";
import type { CompletionStatus, Job } from "@/types";
import { useJobs } from "./useJobs";
import { generateFilterJobs } from "@/components/monthly-schedule/utils";

vi.mock("@/integrations/supabase/client", async () => ({
  supabase: (await import("@/test/fakeSupabase")).supabase,
}));
const auth = vi.hoisted(() => ({ user: { id: "u1", email: "admin@test" }, technicianId: null }));
vi.mock("@/contexts/AuthContext", () => ({ useAuth: () => auth }));
const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));
vi.mock("sonner", () => ({ toast }));
const showConflictAlert = vi.hoisted(() => vi.fn());
vi.mock("@/components/ConflictAlertDialog", () => ({ showConflictAlert }));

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
  resetConditionalWrites();
  resetFilterServiceWrites();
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

const previousVisits = () =>
  db.ongoing_services.filter((r) => String(r.task_description).startsWith("ביקור קודם"));

const approveAll = (jobs: Jobs, technicianId = "t1") =>
  run(() =>
    jobs.current.approveDaySchedule(
      ALL.map((jobId) => ({ jobId, technicianId, scheduledDate: DAY, scheduledTime: "10:00" })),
      [FILTER],
    ),
  );

describe("version token (updated_at)", () => {
  it.each([MALF, INST, ONGOING])("%s carries its row's raw updated_at", async (id) => {
    const jobs = await load();
    expect(job(jobs, id).updatedAt).toBe(rowOf(id).updated_at);
  });

  it("a new request carries the token its insert returned", async () => {
    const jobs = await load();
    let created: Job | undefined;
    await run(async () => {
      created = await jobs.current.addJob({
        type: "malfunction", customerId: "db-cust-c1", technicianId: "",
        scheduledDate: "", scheduledTime: "", notes: "נזילה",
      });
    });
    const inserted = db.malfunctions.find((r) => `db-malf-${r.id}` === created!.id)!;
    expect(created!.updatedAt).toBe(inserted.updated_at);
  });
});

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
    expect(rowOf(MALF)).toMatchObject({
      status: "confirmed", scheduled_date: "2026-12-06", completion_status: null, completion_notes: null,
    });
    // ...the old visit is kept as its own archived row...
    expect(previousVisits()).toEqual([
      expect.objectContaining({
        scheduled_date: DAY, service_date: DAY, technician_id: "t1",
        completion_status: "need_return", completion_notes: "חסר חלק",
        // The malfunction's customer is card c1 (same unique phone and name).
        customer_name: "דנה לוי", phone: "0501111111", customer_id: "c1",
        task_description: "ביקור קודם — תקלה",
      }),
    ]);
    // ...and stays on record in the log.
    expect(jobs.current.activityLogs).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ action: "ביקור קודם", details: expect.stringContaining("צריך לחזור") }),
      ]),
    );
    // An archived visit row never comes back as a board or waiting-pool job.
    cleanup();
    const reloaded = await load();
    expect(reloaded.current.jobs.filter((j) => j.id.startsWith("db-ongoing-"))).toHaveLength(1);
    expect(job(reloaded, MALF).completionStatus).toBeUndefined();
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

  // A derived customer comes from a job row (a malfunction here) and has no card of its own.
  const derivedFrom = async (name: string, phone: string) => {
    db.malfunctions.push(request("m2", name, phone));
    const jobs = await load();
    await waitFor(() => expect(jobs.current.customersList.some((c) => c.id === "db-malf-cust-m2")).toBe(true));
    return jobs;
  };
  const requestFor = (jobs: Jobs, customerId: string) =>
    run(() =>
      jobs.current.addJob({
        type: "malfunction", customerId, technicianId: "",
        scheduledDate: "", scheduledTime: "", notes: "נזילה",
      }),
    );
  const newestMalfunction = () => db.malfunctions[db.malfunctions.length - 1];

  it("several requests at once for one new customer create one card", async () => {
    const jobs = await derivedFrom("נועה בר", "0504444444");
    await requestFor(jobs, "db-malf-cust-m2");
    await requestFor(jobs, "db-malf-cust-m2"); // same stale customer list, as in a loop

    const created = db.customers.filter((c) => c.name === "נועה בר");
    expect(created).toHaveLength(1);
    expect(newestMalfunction().customer_id).toBe(created[0].id);
  });

  it("a request links its row to the customer's card", async () => {
    const jobs = await load();
    await requestFor(jobs, "db-cust-c1");
    expect(newestMalfunction().customer_id).toBe("c1");
  });

  it("two different people with the same name keep two cards", async () => {
    const jobs = await derivedFrom("דנה לוי", "0509999999");
    await requestFor(jobs, "db-malf-cust-m2");

    // Not merged into דנה לוי's card, and no card written: the admin decides later.
    expect(db.customers).toHaveLength(3);
    expect(row("customers", "id", "c1").phone).toBe("0501111111");
    expect(newestMalfunction()).toMatchObject({ customer_name: "דנה לוי", customer_id: null });
  });

  it("a brand-new customer gets one new card, with no name key", async () => {
    const jobs = await derivedFrom("נועה בר", "0504444444");
    await requestFor(jobs, "db-malf-cust-m2");

    const created = db.customers.filter((c) => c.name === "נועה בר");
    expect(created).toHaveLength(1);
    expect(created[0].import_key ?? null).toBeNull();
    expect(newestMalfunction().customer_id).toBe(created[0].id);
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

  it.each(CASES)("failed %s of %s is rolled back on screen", failedWrite);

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

describe("two admins: a stale copy never overwrites (BUG_FIX_BRIEF Problem 1)", () => {
  const dayOf = (jobs: Jobs) =>
    ALL.map((id) => job(jobs, id) ?? FILTER);
  const saveDay = async (jobs: Jobs, copies: Job[]) => {
    let unsaved: string[] = [];
    await run(async () => {
      unsaved = await jobs.current.approveDaySchedule(
        copies.map((j, i) => ({ jobId: j.id, technicianId: "t1", scheduledDate: DAY, scheduledTime: `1${i}:00` })),
        copies,
        { protect: true },
      );
    });
    return unsaved;
  };

  it("S7: a form opened before the other admin's change gets a conflict, not an overwrite", async () => {
    const jobs = await load();
    const copy = job(jobs, MALF);
    touch("malfunctions", "m1", { address: "ויצמן 5" }); // admin B
    await run(() => jobs.current.updateJob(MALF, { location: "הרצל 1", notes: "x" }, copy.updatedAt ?? null));

    expect(rowOf(MALF).address).toBe("ויצמן 5");
    expect(showConflictAlert).toHaveBeenCalledWith(CONFLICT_MESSAGE);
  });

  it("one form saved twice: both saves land", async () => {
    const jobs = await load();
    const copy = job(jobs, MALF);
    await run(() => jobs.current.updateJob(MALF, { notes: "ראשון" }, copy.updatedAt ?? null));
    await run(() => jobs.current.updateJob(MALF, { notes: "שני" }, copy.updatedAt ?? null));

    expect(rowOf(MALF).notes).toBe("שני");
    expect(toast.error).not.toHaveBeenCalled();
  });

  it("S6: a technician report just before a day save is kept, and the stop is reported unsaved", async () => {
    const jobs = await load();
    await approveAll(jobs);
    const copies = dayOf(jobs);
    touch("malfunctions", "m1", { status: "completed", completion_status: "done" });

    const unsaved = await saveDay(jobs, [...copies].reverse());
    expect(unsaved).toEqual([MALF]);
    expect(rowOf(MALF)).toMatchObject({ status: "completed", completion_status: "done" });
    expect(rowOf(INST).scheduled_time).not.toBe("10:00");
  });

  it("the dialog can save the order twice from the same copies", async () => {
    const jobs = await load();
    await approveAll(jobs);
    const copies = dayOf(jobs);
    expect(await saveDay(jobs, copies)).toEqual([]);
    expect(await saveDay(jobs, [...copies].reverse())).toEqual([]);
  });
});

describe("filter rows: no blind upsert (BUG_FIX_BRIEF Problem 1 step 5)", () => {
  it("S3: two admins schedule the same generated job; the second gets a conflict", async () => {
    const jobs = await load();
    await run(() => jobs.current.assignFilterService(FILTER, "t1", DAY, ""));
    resetFilterServiceWrites(); // admin B: another browser, which never saw A's row
    await run(() => jobs.current.assignFilterService(FILTER, "t2", "2026-12-02", ""));

    expect(db.scheduled_filter_services).toHaveLength(1);
    expect(rowOf(FILTER.id)).toMatchObject({ technician_id: "t1", scheduled_date: DAY });
    expect(showConflictAlert).toHaveBeenCalled();
  });

  it("moving a job this browser scheduled updates its row in place", async () => {
    const jobs = await load();
    await run(() => jobs.current.assignFilterService(FILTER, "t1", DAY, ""));
    await run(() => jobs.current.assignFilterService(FILTER, "t1", "2026-12-03", ""));

    expect(db.scheduled_filter_services).toHaveLength(1);
    expect(rowOf(FILTER.id).scheduled_date).toBe("2026-12-03");
    expect(toast.error).not.toHaveBeenCalled();
  });

  it("return, then reschedule: the old visit gets its own row, the job starts clean", async () => {
    const jobs = await load();
    await approveAll(jobs);
    await run(() => jobs.current.markJobCompletion(FILTER.id, "need_return", "חסר"));
    await run(() => jobs.current.returnJob(FILTER.id));
    expect(rowOf(FILTER.id).status).toBe("returned");

    await run(() => jobs.current.assignFilterService(FILTER, "t2", "2026-12-08", ""));
    expect(rowOf(FILTER.id)).toMatchObject({
      status: "confirmed", scheduled_date: "2026-12-08", technician_id: "t2",
      completion_status: null, completion_notes: null,
    });
    expect(previousVisits()).toEqual([
      expect.objectContaining({
        status: "archived", source: "app", scheduled_date: DAY, service_date: DAY,
        technician_id: "t1", completion_status: "need_return", completion_notes: "חסר",
        customer_name: "רות אדם", phone: "0503333333", customer_id: "c3", city: "נתניה",
        task_description: "ביקור קודם — החלפת פילטר",
      }),
    ]);
    expect(toast.error).not.toHaveBeenCalled();
  });

  it("rescheduling from a copy loaded before the return revives the row", async () => {
    const jobs = await load();
    await approveAll(jobs);
    const stale = { ...job(jobs, FILTER.id), hasRow: true };
    await run(() => jobs.current.returnJob(FILTER.id));
    await run(() => jobs.current.assignFilterService(stale, "t2", "2026-12-09", ""));

    expect(rowOf(FILTER.id)).toMatchObject({ status: "confirmed", scheduled_date: "2026-12-09" });
    expect(toast.error).not.toHaveBeenCalled();
  });

  it("scheduling again after another admin removed the job inserts a fresh row", async () => {
    const jobs = await load();
    await run(() => jobs.current.assignFilterService(FILTER, "t1", DAY, ""));
    db.scheduled_filter_services.length = 0; // admin B removed it from the schedule
    await run(() => jobs.current.assignFilterService(FILTER, "t1", "2026-12-04", ""));

    expect(rowOf(FILTER.id)).toMatchObject({ status: "confirmed", scheduled_date: "2026-12-04" });
    expect(toast.error).not.toHaveBeenCalled();
  });

  it("S4: a day save from a stale copy never brings back a job another admin closed", async () => {
    const jobs = await load();
    await approveAll(jobs);
    cleanup();
    const fresh = await load(); // A's board, loaded while the row was live
    const copy = job(fresh, FILTER.id);
    expect(copy.hasRow).toBe(true);
    row("scheduled_filter_services", "job_key", FILTER.id).status = "archived"; // admin B

    let unsaved: string[] = [];
    await run(async () => {
      unsaved = await fresh.current.approveDaySchedule(
        [{ jobId: FILTER.id, technicianId: "t1", scheduledDate: DAY, scheduledTime: "11:00" }],
        [copy],
        { protect: true },
      );
    });
    expect(unsaved).toEqual([FILTER.id]);
    expect(rowOf(FILTER.id).status).toBe("archived");
  });

  it("a late technician report does not revive an archived filter row", async () => {
    const jobs = await load();
    await approveAll(jobs);
    row("scheduled_filter_services", "job_key", FILTER.id).status = "archived";
    await run(() => jobs.current.markJobCompletion(FILTER.id, "done", ""));

    expect(rowOf(FILTER.id).status).toBe("archived");
    expect(showConflictAlert).toHaveBeenCalled();
  });
});

describe("filter merge (BUG_FIX_BRIEF Problem 1 step 6)", () => {
  it("S4: a filter job another admin archived leaves this board without a reload", async () => {
    const jobs = await load();
    await approveAll(jobs);
    cleanup();
    const board = await load();
    await waitFor(() => expect(job(board, FILTER.id)?.hasRow).toBe(true));
    row("scheduled_filter_services", "job_key", FILTER.id).status = "archived"; // admin B

    await run(() => board.current.refreshAll());
    await waitFor(() => expect(job(board, FILTER.id)).toBeUndefined());
  });

  it("a generated job that never had a row is kept by the refetch", async () => {
    const jobs = await load();
    await run(() => jobs.current.assignFilterService(FILTER, "t1", DAY, ""));
    db.scheduled_filter_services.length = 0; // its insert is not visible to this refetch yet
    await run(() => jobs.current.refreshAll());
    expect(job(jobs, FILTER.id)).toBeDefined();
  });
});

// 2026-12-31: a regular customer's January filter job, done and closed in December, came
// back to the picker as waiting — the board regenerates it from the customer's month.
describe("a closed filter job of a regular customer is not generated again", () => {
  const generate = (jobs: Jobs) =>
    generateFilterJobs(
      12, 2026, jobs.current.customersList, jobs.current.jobs,
      jobs.current.reportedFilterKeys, jobs.current.closedFilterKeys,
    ).map((j) => j.id);
  beforeEach(() => {
    row("customers", "id", "c3").filter_replacement_month = 12;
  });

  it("close it, reload: that month's job is gone; a deleted or returned row comes back", async () => {
    let jobs = await load();
    expect(generate(jobs)).toContain(FILTER.id);

    await approveAll(jobs);
    await run(() => jobs.current.markJobCompletion(FILTER.id, "done", ""));
    await run(() => jobs.current.closeJob(FILTER.id));
    expect(rowOf(FILTER.id).status).toBe("archived");
    cleanup();
    jobs = await load();
    await waitFor(() => expect(jobs.current.closedFilterKeys.has(FILTER.id)).toBe(true));
    expect(generate(jobs)).not.toContain(FILTER.id);

    // Returned (החזר קריאה) comes back to reschedule.
    rowOf(FILTER.id).status = "returned";
    cleanup();
    jobs = await load();
    await waitFor(() => expect(jobs.current.reportedFilterKeys.has(FILTER.id)).toBe(true));
    expect(generate(jobs)).toContain(FILTER.id);

    // Removed from the schedule (row deleted): back in the pool.
    db.scheduled_filter_services = [];
    cleanup();
    jobs = await load();
    await waitFor(() => expect(jobs.current.reportedFilterKeys.size).toBe(0));
    expect(generate(jobs)).toContain(FILTER.id);
  });
});

describe("request-derived customers get no filter cycle (phantom January jobs)", () => {
  const DERIVED = "db-malf-cust-m9";
  beforeEach(() => {
    db.malfunctions.push(request("m9", "לקוח בלי כרטיס", "0509999999"));
  });
  const JANUARY = `filter-2027-1-${DERIVED}`;

  it("a customer built from a request row has month 0 and no January filter job", async () => {
    const jobs = await load();
    const derived = jobs.current.customersList.find((c) => c.id === DERIVED)!;
    expect(derived.filterReplacementMonth).toBe(0);
    const january = generateFilterJobs(1, 2027, jobs.current.customersList, jobs.current.jobs);
    expect(january.map((j) => j.customerId)).not.toContain(DERIVED);
  });

  it("a filter job already scheduled for such a customer stays on the board", async () => {
    db.scheduled_filter_services = [
      {
        id: "s1", job_key: JANUARY, customer_id: DERIVED, scheduled_date: "2026-12-21",
        scheduled_time: "13:20", technician_id: "t2", status: "confirmed",
        estimated_duration: 20, location: "הרצל 1", city: "נתניה", notes: "",
      },
    ];
    const jobs = await load();
    await waitFor(() => expect(job(jobs, JANUARY)).toBeDefined());
    const january = generateFilterJobs(1, 2027, jobs.current.customersList, jobs.current.jobs);
    expect(january.map((j) => j.id)).toEqual([JANUARY]);
  });

  // Manual test 3ב (2026-12-30): "החזר קריאה" archives the row, and with month 0 the job
  // vanished from the picker, so it could never be rescheduled.
  it("a returned job of such a customer comes back to reschedule, with its customer", async () => {
    db.scheduled_filter_services = [
      {
        id: "s1", job_key: JANUARY, customer_id: DERIVED, scheduled_date: "2027-01-06",
        scheduled_time: null, technician_id: "t1", status: "returned",
        completion_status: "need_return", completion_notes: "חסר",
        estimated_duration: 20, location: "הרצל 1", city: "נתניה", notes: "",
      },
    ];
    const jobs = await load();
    await waitFor(() => expect(jobs.current.reportedFilterKeys.has(JANUARY)).toBe(true));
    expect(job(jobs, JANUARY)).toBeUndefined();
    expect(jobs.current.customersList.some((c) => c.id === DERIVED)).toBe(true);
    const january = generateFilterJobs(
      1, 2027, jobs.current.customersList, jobs.current.jobs, jobs.current.reportedFilterKeys,
    );
    expect(january.map((j) => j.id)).toEqual([JANUARY]);
    expect(january[0]).toMatchObject({ status: "draft", customerId: DERIVED });
  });

  // Manual test 3ג (2026-12-30): a CLOSED job came back to the picker, because close and
  // return both wrote 'archived'. Closed stays 'archived'; only 'returned' comes back.
  it("a closed job of such a customer does not come back to the picker", async () => {
    db.scheduled_filter_services = [
      {
        id: "s1", job_key: JANUARY, customer_id: DERIVED, scheduled_date: "2027-01-07",
        scheduled_time: null, technician_id: "t1", status: "archived",
        completion_status: "done", completion_notes: "",
        estimated_duration: 20, location: "הרצל 1", city: "נתניה", notes: "",
      },
      // A returned row in the same load proves the rows were read before asserting.
      {
        id: "s2", job_key: "filter-2027-2-other", customer_id: "other", scheduled_date: "2027-02-01",
        scheduled_time: null, technician_id: "t1", status: "returned",
        completion_status: "not_done", completion_notes: "",
        estimated_duration: 20, location: "", city: "", notes: "",
      },
    ];
    const jobs = await load();
    await waitFor(() => expect(jobs.current.reportedFilterKeys.has("filter-2027-2-other")).toBe(true));
    expect(jobs.current.reportedFilterKeys.has(JANUARY)).toBe(false);
    const january = generateFilterJobs(
      1, 2027, jobs.current.customersList, jobs.current.jobs, jobs.current.reportedFilterKeys,
    );
    expect(january).toEqual([]);
  });
});

describe("a request row whose customer is a card shows under the card", () => {
  it("unique phone + same name: the job uses the card, no second customer", async () => {
    const jobs = await load();
    expect(job(jobs, MALF).customerId).toBe("db-cust-c1");
    expect(job(jobs, INST).customerId).toBe("db-cust-c2");
    const ids = jobs.current.customersList.map((c) => c.id);
    expect(ids).not.toContain("db-malf-cust-m1");
    expect(ids).not.toContain("db-inst-cust-i1");
  });

  it("same phone, other name (home and business): stays a separate customer", async () => {
    db.malfunctions.push(request("m2", "דנה לוי - העסק", "0501111111"));
    const jobs = await load();
    await waitFor(() => expect(job(jobs, "db-malf-m2")).toBeDefined());
    expect(job(jobs, "db-malf-m2").customerId).toBe("db-malf-cust-m2");
    expect(jobs.current.customersList.map((c) => c.id)).toContain("db-malf-cust-m2");
  });

  it("a phone two cards share links to neither", async () => {
    db.customers.push({ id: "c4", name: "יוסי לוי", phone: "0501111111", import_key: null, is_active: true });
    const jobs = await load();
    expect(job(jobs, MALF).customerId).toBe("db-malf-cust-m1");
  });

  it("a customer with a scheduled filter job keeps its own id", async () => {
    db.scheduled_filter_services = [
      {
        id: "s1", job_key: "filter-2027-1-db-malf-cust-m1", customer_id: "db-malf-cust-m1",
        scheduled_date: "2026-12-21", technician_id: "t2", status: "confirmed",
        estimated_duration: 20, location: "", city: "נתניה", notes: "",
      },
    ];
    const jobs = await load();
    await waitFor(() => expect(job(jobs, "filter-2027-1-db-malf-cust-m1")).toBeDefined());
    expect(job(jobs, MALF).customerId).toBe("db-malf-cust-m1");
  });
});

describe("review fixes: linked history, filter move", () => {
  it("a card's history shows the logs written under its linked request id", async () => {
    db.activity_logs = [
      { id: "l1", customer_key: "db-malf-cust-m1", customer_id: null, job_key: MALF,
        action: "החזרת קריאה", details: "ישן", created_at: "2026-11-02T08:00:00Z" },
      { id: "l2", customer_key: "db-malf-cust-m7", customer_id: null, job_key: "db-malf-m7",
        action: "אחר", details: "לא שלו", created_at: "2026-11-02T08:00:00Z" },
    ];
    const jobs = await load();
    expect(job(jobs, MALF).customerId).toBe("db-cust-c1");
    const logs = await jobs.current.fetchCustomerLogs("db-cust-c1");
    expect(logs.map((l) => l.details)).toEqual(["ישן"]);
  });

  it("moving a reported filter job keeps its report on screen, as in the database", async () => {
    const jobs = await load();
    await approveAll(jobs);
    await run(() => jobs.current.markJobCompletion(FILTER.id, "done", ""));
    await run(() => jobs.current.assignFilterService(job(jobs, FILTER.id), "t1", "2026-12-03", ""));
    expect(rowOf(FILTER.id).completion_status).toBe("done");
    expect(job(jobs, FILTER.id).completionStatus).toBe("done");
  });
});

describe("calendar rows linked to a card stay history", () => {
  it("a linked calendar row (source 'calendar') is not a waiting job; a request still is", async () => {
    db.ongoing_services.push(
      { id: "cal1", customer_id: "c2", source: "calendar", service_date: "2025-05-01",
        task_description: "החלפת פילטר - משה כהן", phone: "0502222222", status: "draft",
        created_at: "2025-05-01T08:00:00Z" },
      { id: "cal2", customer_id: "c2", source: "calendar", service_date: "2025-06-01",
        task_description: "ביקור", phone: "0502222222", status: "draft",
        scheduled_date: DAY, technician_id: "t1", created_at: "2025-06-01T08:00:00Z" },
    );
    const jobs = await load();
    await waitFor(() => expect(job(jobs, ONGOING)).toBeDefined());
    const ids = jobs.current.jobs.map((j) => j.id);
    expect(ids).not.toContain("db-ongoing-cal1");
    // A calendar row already on a day is still a board job.
    expect(ids).toContain("db-ongoing-cal2");
  });
});
