import { describe, expect, it } from "vitest";
import { showDayActions } from "./utils";

describe("showDayActions — the day window's action row", () => {
  it("shows for a day with stops, approved or not", () => {
    expect(showDayActions(2, false)).toBe(true);
    expect(showDayActions(2, true)).toBe(true);
  });

  // 2026-12-31: three approved days whose stops were all closed or removed could not be
  // unapproved, because "בטל אישור יום" lives only in this row's ⋯ menu.
  it("shows for an approved day with no stops left, so it can be unapproved", () => {
    expect(showDayActions(0, true)).toBe(true);
  });

  it("stays hidden on an unapproved day with no stops: nothing to approve", () => {
    expect(showDayActions(0, false)).toBe(false);
  });
});
