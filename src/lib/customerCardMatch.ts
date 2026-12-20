import { customerImportKey } from '@/hooks/useCustomers';
import { isDbCustomer, isOngoingCustomer } from '@/lib/idConventions';
import type { Customer } from '@/types';

// Exported because the customer-history lookup needs the SAME rule in reverse
// (customer -> their job rows) as resolveCustomerCard uses (job -> customer card);
// two subtly different rules would make a visit visible in one direction only.
// NOT the same as phoneKey9 in scripts/customerMatch.mjs (last 9 digits) — see
// scripts/customerMatch.mjs:44-60 for why those two must stay separate.
//
// Only digits matter when comparing phone numbers — the same line is written
// "052-123-4567", "0521234567" and "052 1234567" across the imported data.
export function phoneKey(phone: string | undefined | null): string {
  return (phone || '').replace(/\D/g, '');
}

/**
 * Which customer card a job's customer is (BUG_FIX_BRIEF Problem 2 step 1). Never by name
 * alone: two different people can share a name, and two people can share a phone.
 *
 *  - reuse:  a real `db-cust-*` customer is its own card; otherwise exactly one card has
 *            the same phone (at least 7 digits) AND the same normalised name.
 *  - ask:    one or more cards share the phone but not the name (`samePhone`), or share
 *            the name but not the phone (`sameName`). Only the admin can tell; a caller
 *            that cannot ask writes no card.
 *  - insert: nothing matches, so this is a new customer.
 *  - none:   a `db-ongoing-cust-*` customer (its "name" is a task title) with no unique
 *            phone, or a customer with neither a name nor a usable phone: write no card.
 */
export type CardDecision =
  | { kind: 'reuse'; card: Customer }
  | { kind: 'ask'; reason: 'samePhone' | 'sameName'; cards: Customer[] }
  | { kind: 'insert' }
  | { kind: 'none' };

export function decideCard(
  jobCustomer: Pick<Customer, 'id' | 'name' | 'phone'>,
  customersList: Customer[],
): CardDecision {
  if (isDbCustomer(jobCustomer.id)) {
    const self = customersList.find((c) => c.id === jobCustomer.id);
    return { kind: 'reuse', card: self ?? (jobCustomer as Customer) };
  }

  const phone = phoneKey(jobCustomer.phone);
  const hasPhone = phone.length >= MIN_PHONE_KEY_LENGTH;

  if (isOngoingCustomer(jobCustomer.id)) {
    const card = hasPhone ? buildUniquePhoneCardIndex(customersList).get(phone) : undefined;
    return card ? { kind: 'reuse', card } : { kind: 'none' };
  }

  const name = jobCustomer.name?.trim() ? customerImportKey(jobCustomer.name) : '';
  if (!hasPhone && !name) return { kind: 'none' };

  const cards = customersList.filter((c) => isDbCustomer(c.id));
  const samePhone = hasPhone ? cards.filter((c) => phoneKey(c.phone) === phone) : [];
  const both = name ? samePhone.filter((c) => customerImportKey(c.name || '') === name) : [];
  if (both.length === 1) return { kind: 'reuse', card: both[0] };
  if (samePhone.length > 0) return { kind: 'ask', reason: 'samePhone', cards: samePhone };

  const sameName = name ? cards.filter((c) => customerImportKey(c.name || '') === name) : [];
  if (sameName.length > 0) return { kind: 'ask', reason: 'sameName', cards: sameName };
  return { kind: 'insert' };
}

/** The card behind a job's customer, only when there is no doubt (see decideCard). */
export function resolveCustomerCard(
  jobCustomer: Customer | undefined,
  customersList: Customer[],
): Customer | null {
  if (!jobCustomer) return null;
  const decision = decideCard(jobCustomer, customersList);
  return decision.kind === 'reuse' ? decision.card : null;
}

/**
 * People indexed by exact normalised name. `get` answers only when exactly one has the
 * name; `has` says whether any does. For the calendar merge (BUG_FIX_BRIEF Problem 2
 * step 3), which has nothing but a name to go on.
 */
export function uniqueNameIndex<T extends { name: string }>(people: T[]) {
  const byName = new Map<string, T | null>();
  for (const p of people) {
    const key = customerImportKey(p.name || '');
    byName.set(key, byName.has(key) ? null : p);
  }
  return {
    get: (name: string) => byName.get(customerImportKey(name || '')) ?? undefined,
    has: (name: string) => byName.has(customerImportKey(name || '')),
  };
}

/** A phone key is only trustworthy as an identity above this length. */
export const MIN_PHONE_KEY_LENGTH = 7;

/**
 * Real customer cards indexed by phone, keeping ONLY phones that identify exactly one card.
 *
 * A phone shared by several customers (spouses at one address are common in this data) is
 * dropped rather than resolved to whichever row happened to come first — showing a
 * confidently wrong name is worse than showing the row's own description.
 *
 * Only `db-cust-*` cards are indexed: job-derived customers carry the free-text name off a
 * job row, so matching against them would just move the guess one step back.
 *
 * Lives here rather than beside the picker because useJobs needs the same index when it
 * names an ongoing_services row at scheduling time — one rule, one implementation.
 */
export function buildUniquePhoneCardIndex(
  customersList: Customer[],
): Map<string, Customer> {
  const byPhone = new Map<string, Customer | null>();
  for (const customer of customersList) {
    if (!isDbCustomer(customer.id)) continue;
    const key = phoneKey(customer.phone);
    if (key.length < MIN_PHONE_KEY_LENGTH) continue;
    // null marks "ambiguous" — seen more than once, so it can never resolve.
    byPhone.set(key, byPhone.has(key) ? null : customer);
  }

  const unique = new Map<string, Customer>();
  for (const [key, customer] of byPhone) {
    if (customer) unique.set(key, customer);
  }
  return unique;
}

/**
 * The stored-string spellings of one phone number, for an equality filter against a
 * column holding raw human-entered text.
 *
 * Needed because malfunctions/installations have no customer_id to join on (until the
 * backfill runs) and Postgres cannot apply `phoneKey` inside a PostgREST filter — so
 * the query guesses the spellings and the caller re-filters with `phoneKey` after.
 * Covers the formats actually present in the imported Israeli data.
 */
export function phoneVariants(phone: string | undefined | null): string[] {
  const d = phoneKey(phone);
  if (d.length < MIN_PHONE_KEY_LENGTH) return [];

  // Normalise +972 / 972 international forms back to a local 0-prefixed number.
  const local = d.startsWith('972') ? `0${d.slice(3)}` : d;
  const out = new Set<string>([d, local]);
  const trimmed = (phone || '').trim();
  if (trimmed) out.add(trimmed);

  if (local.length === 10) {
    out.add(`${local.slice(0, 3)}-${local.slice(3)}`);
    out.add(`${local.slice(0, 3)}-${local.slice(3, 6)}-${local.slice(6)}`);
    out.add(`${local.slice(0, 3)} ${local.slice(3)}`);
    out.add(`+972${local.slice(1)}`);
  } else if (local.length === 9) {
    out.add(`${local.slice(0, 2)}-${local.slice(2)}`);
    out.add(`${local.slice(0, 2)}-${local.slice(2, 5)}-${local.slice(5)}`);
    out.add(`+972${local.slice(1)}`);
  }
  return [...out].filter(Boolean);
}

/**
 * Request-derived customers (db-malf-cust-, db-inst-cust-, db-ongoing-cust-) that are an
 * existing card: exactly one card has their phone, and it has their name. Maps derived id
 * → card id, so the row's job shows under the card instead of as a second customer.
 * `keep` ids stay separate (a scheduled filter job's id is built from the derived id).
 */
export function derivedCardLinks(
  derived: Customer[],
  customersList: Customer[],
  keep: Set<string>,
): Map<string, string> {
  const byPhone = buildUniquePhoneCardIndex(customersList);
  const links = new Map<string, string>();
  for (const c of derived) {
    if (keep.has(c.id) || !c.name?.trim()) continue;
    const card = byPhone.get(phoneKey(c.phone));
    if (card && customerImportKey(card.name || '') === customerImportKey(c.name)) {
      links.set(c.id, card.id);
    }
  }
  return links;
}
