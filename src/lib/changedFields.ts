// Keeps only the fields the user actually changed (BUG_FIX_BRIEF Problem 1 step 7), so an
// edit form never rewrites a field another admin changed meanwhile with the value it
// loaded. Empty, null and undefined count as the same "no value". Keys absent from
// `before` (coords, derived extras) are always kept.
export function changedFields<T extends object>(
  next: T,
  before: Partial<Record<keyof T, unknown>>,
): Partial<T> {
  const blank = (v: unknown) => v === undefined || v === null || v === "";
  return Object.fromEntries(
    Object.entries(next).filter(([key, value]) => {
      if (!(key in before)) return true;
      const old = before[key as keyof T];
      return !(value === old || (blank(value) && blank(old)));
    }),
  ) as Partial<T>;
}
