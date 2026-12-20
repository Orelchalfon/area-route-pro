// In-memory stand-in for the parts of supabase-js the app's hooks use. It implements
// only those filters; it knows nothing about RLS, triggers or constraints.
// Exceptions: the live set_updated_at() trigger (TRIGGER_TABLES) and the unique job_key
// index on scheduled_filter_services, which the conflict checks rely on.
type Row = Record<string, unknown>;
type Result = { data: unknown; error: { message: string; code?: string } | null; count?: number };

export const db: Record<string, Row[]> = {};
// "table:operation" entries (e.g. "malfunctions:update") that should return an error.
export const failing = new Set<string>();
let nextId = 0;

const TRIGGER_TABLES = new Set(["malfunctions", "installations", "ongoing_services"]);
let clock = 0;
// Postgres text form with microseconds, as PostgREST returns it.
export const nextToken = () =>
  `2026-12-20T10:00:00.${String(++clock).padStart(6, "0")}+00:00`;

export function resetDb(seed: Record<string, Row[]> = {}) {
  Object.keys(db).forEach((table) => delete db[table]);
  Object.entries(seed).forEach(
    ([table, rows]) =>
      (db[table] = rows.map((r) =>
        TRIGGER_TABLES.has(table) ? { updated_at: nextToken(), ...r } : { ...r },
      )),
  );
  failing.clear();
}

// Another client's write: what a second admin or a technician does to the same row.
export function touch(table: string, id: string, patch: Row = {}) {
  const row = db[table].find((r) => r.id === id)!;
  Object.assign(row, patch, TRIGGER_TABLES.has(table) ? { updated_at: nextToken() } : {});
}

function from(table: string) {
  const filters: ((r: Row) => boolean)[] = [];
  let op = "select";
  let payload: Row[] = [];
  let conflict = "id";
  let single = false;
  let range: [number, number] | null = null;

  const run = (): Result => {
    if (failing.has(`${table}:${op}`)) return { data: null, error: { message: `${op} failed` } };
    const rows = (db[table] ??= []);
    const insert = (r: Row) => {
      const row = {
        id: `uuid-${++nextId}`,
        created_at: new Date().toISOString(),
        ...(TRIGGER_TABLES.has(table) ? { updated_at: nextToken() } : {}),
        ...r,
      };
      rows.push(row);
      return row;
    };
    let out = rows.filter((r) => filters.every((f) => f(r)));
    if (
      op === "insert" &&
      table === "scheduled_filter_services" &&
      payload.some((p) => rows.some((r) => r.job_key === p.job_key))
    ) {
      return { data: null, error: { message: "duplicate key", code: "23505" } };
    }
    if (op === "insert") out = payload.map(insert);
    if (op === "update")
      out.forEach((r) =>
        Object.assign(r, payload[0], TRIGGER_TABLES.has(table) ? { updated_at: nextToken() } : {}),
      );
    if (op === "delete") db[table] = rows.filter((r) => !out.includes(r));
    if (op === "upsert") {
      out = payload.map((p) => {
        // NULL never conflicts, as in a Postgres unique index.
        const hit = p[conflict] != null && rows.find((r) => r[conflict] === p[conflict]);
        return hit ? Object.assign(hit, p) : insert(p);
      });
    }
    const count = out.length;
    if (range) out = out.slice(range[0], range[1] + 1);
    const data = out.map((r) => ({ ...r }));
    return { data: single ? (data[0] ?? null) : data, error: null, count };
  };

  const add = (f: (r: Row) => boolean) => {
    filters.push(f);
    return query;
  };
  const write = (name: string, value: Row | Row[]) => {
    op = name;
    payload = [value].flat();
    return query;
  };
  const query = {
    select: () => query,
    order: () => query,
    limit: () => query,
    insert: (v: Row | Row[]) => write("insert", v),
    update: (v: Row) => write("update", v),
    upsert: (v: Row | Row[], options?: { onConflict?: string }) => {
      conflict = options?.onConflict ?? "id";
      return write("upsert", v);
    },
    delete: () => write("delete", []),
    eq: (c: string, v: unknown) => add((r) => r[c] === v),
    neq: (c: string, v: unknown) => add((r) => r[c] !== v),
    in: (c: string, v: unknown[]) => add((r) => v.includes(r[c])),
    gte: (c: string, v: string) => add((r) => String(r[c] ?? "") >= v),
    lte: (c: string, v: string) => add((r) => r[c] != null && String(r[c]) <= v),
    not: (c: string) => add((r) => r[c] != null),
    // PostgREST "a.eq.x,b.in.(y,z),c.is.null,d.neq.w"; any other operator matches.
    or: (expr: string) =>
      add((r) =>
        expr.split(/,(?![^(]*\))/).some((part) => {
          const [c, op, ...rest] = part.split(".");
          const v = rest.join(".");
          if (op === "eq") return String(r[c]) === v;
          if (op === "neq") return r[c] != null && String(r[c]) !== v;
          if (op === "is") return r[c] == null;
          if (op === "in") return v.slice(1, -1).split(",").includes(String(r[c]));
          return true;
        }),
      ),
    range: (a: number, b: number) => {
      range = [a, b];
      return query;
    },
    single: () => {
      single = true;
      return query;
    },
    maybeSingle: () => query.single(),
    then: <T>(resolve: (value: Result) => T, reject?: (reason: unknown) => T) =>
      Promise.resolve().then(run).then(resolve, reject),
    catch: (reject: (reason: unknown) => unknown) => Promise.resolve().then(run).catch(reject),
  };
  return query;
}

const channel = { on: () => channel, subscribe: () => channel };

export const supabase = { from, channel: () => channel, removeChannel: () => {} };
