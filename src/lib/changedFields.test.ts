import { describe, expect, it } from "vitest";
import { changedFields } from "./changedFields";

describe("changedFields", () => {
  it("drops unchanged fields and keeps changed ones", () => {
    expect(
      changedFields({ city: "אבני חפץ", phone: "050", estimatedDuration: 30 }, {
        city: "אבני חפץ", phone: "052", estimatedDuration: 30,
      }),
    ).toEqual({ phone: "050" });
  });

  it("treats empty, null and undefined as the same", () => {
    expect(changedFields({ phone: "", notes: undefined }, { phone: null, notes: "" })).toEqual({});
  });

  it("keeps keys the original does not track", () => {
    expect(changedFields({ city: "x", lat: 1 }, { city: "x" })).toEqual({ lat: 1 });
  });

  it("clearing a field is a change", () => {
    expect(changedFields({ phone: "" }, { phone: "050" })).toEqual({ phone: "" });
  });
});
