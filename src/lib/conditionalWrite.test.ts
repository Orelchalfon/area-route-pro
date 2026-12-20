import { beforeEach, describe, expect, it } from "vitest";
import { ConflictError, conditionalWrite, resetConditionalWrites } from "./conditionalWrite";

// One row with a trigger-maintained updated_at (microsecond strings, as PostgREST returns).
let token = "";
let clock = 0;
let rowExists = true;
const bump = () => (token = `2026-12-20T10:00:00.${String(++clock).padStart(6, "0")}+00:00`);
const send = (sent: string) =>
  Promise.resolve(
    rowExists && sent === token
      ? { data: [{ updated_at: bump() }], error: null }
      : { data: [], error: null },
  );
const exists = () => Promise.resolve(rowExists);
const save = (copyToken: string | null) => conditionalWrite("malfunctions:m1", copyToken, send, exists);

beforeEach(() => {
  resetConditionalWrites();
  clock = 0;
  rowExists = true;
  bump();
});

describe("conditionalWrite", () => {
  it("saves one copy twice in a row: the second save chains", async () => {
    const loaded = token;
    const first = await save(loaded);
    expect(first).toBe(token);
    const second = await save(loaded);
    expect(second).toBe(token);
    expect(second).not.toBe(first);
  });

  it("conflicts when another client wrote between the two saves", async () => {
    const loaded = token;
    await save(loaded);
    bump(); // another admin, or a technician report
    await expect(save(loaded)).rejects.toEqual(new ConflictError(false));
  });

  it("conflicts when the copy predates another writer", async () => {
    const loaded = token;
    bump();
    await expect(save(loaded)).rejects.toBeInstanceOf(ConflictError);
  });

  it("a protected copy with no token is a conflict, never a blind write", async () => {
    await expect(save(null)).rejects.toBeInstanceOf(ConflictError);
    expect(clock).toBe(1);
  });

  it("reports a deleted row as deleted", async () => {
    const loaded = token;
    rowExists = false;
    await expect(save(loaded)).rejects.toEqual(new ConflictError(true));
  });

  it("queues saves of one row so both land in order", async () => {
    const loaded = token;
    const [a, b] = await Promise.all([save(loaded), save(loaded)]);
    expect(b).toBe(token);
    expect(a).not.toBe(b);
  });

  it("a conflict clears the chain", async () => {
    const loaded = token;
    await save(loaded);
    bump();
    await expect(save(loaded)).rejects.toBeInstanceOf(ConflictError);
    await expect(save(loaded)).rejects.toBeInstanceOf(ConflictError);
  });
});
