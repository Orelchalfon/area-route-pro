import { describe, expect, it } from 'vitest';
import {
  phoneKey,
  phoneVariants,
  decideCard,
  resolveCustomerCard,
  uniqueNameIndex,
} from './customerCardMatch';
import type { Customer } from '@/types';

const customer = (over: Partial<Customer> & Pick<Customer, 'id'>): Customer => ({
  name: 'ישראל ישראלי',
  phone: '',
  address: '',
  city: '',
  email: '',
  product: '',
  filterReplacementMonth: 1,
  ...over,
});

const card = customer({
  id: 'db-cust-11111111-1111-1111-1111-111111111111',
  name: 'ישראל ישראלי',
  phone: '052-123-4567',
});

describe('resolveCustomerCard', () => {
  it('returns a real customer as-is', () => {
    expect(resolveCustomerCard(card, [card])).toBe(card);
  });

  // A name alone is not an identity: two different people can share one
  // (BUG_FIX_BRIEF Problem 2 step 2). The admin decides instead.
  it('never matches a job-derived customer by name alone', () => {
    const derived = customer({ id: 'db-malf-cust-abc', name: 'ישראל ישראלי' });
    expect(resolveCustomerCard(derived, [card])).toBeNull();
  });

  it('matches on phone and name, ignoring case and extra whitespace in the name', () => {
    const derived = customer({ id: 'db-inst-cust-abc', name: '  ישראל   ישראלי ', phone: '0521234567' });
    expect(resolveCustomerCard(derived, [card])).toBe(card);
  });

  it('never matches on phone alone when the name differs', () => {
    const derived = customer({
      id: 'db-malf-cust-abc',
      name: 'ישראל י.',
      phone: '0521234567',
    });
    expect(resolveCustomerCard(derived, [card])).toBeNull();
  });

  // Calendar-derived ongoing rows put the task description in `name`, so matching on it
  // would attach the edit to a nonsense card.
  it('never matches an ongoing-service customer by its task-description name', () => {
    const taskNamed = customer({
      id: 'db-ongoing-cust-abc',
      name: 'ישראל ישראלי',
    });
    expect(resolveCustomerCard(taskNamed, [card])).toBeNull();
  });

  it('still matches an ongoing-service customer on phone', () => {
    const taskNamed = customer({
      id: 'db-ongoing-cust-abc',
      name: 'ביקור שירות',
      phone: '052 123 4567',
    });
    expect(resolveCustomerCard(taskNamed, [card])).toBe(card);
  });

  it('returns null when nothing matches', () => {
    const derived = customer({ id: 'db-malf-cust-abc', name: 'לקוח אחר' });
    expect(resolveCustomerCard(derived, [card])).toBeNull();
  });

  it('ignores a too-short phone rather than matching loosely', () => {
    const shortPhone = customer({ id: 'db-malf-cust-abc', name: 'לקוח אחר', phone: '1234' });
    const cardShort = customer({ id: 'db-cust-2', name: 'מישהו', phone: '1234' });
    expect(resolveCustomerCard(shortPhone, [cardShort])).toBeNull();
  });

  it('returns null for a missing customer', () => {
    expect(resolveCustomerCard(undefined, [card])).toBeNull();
  });
});

// Regression: useJobs.ensureCustomerInDb now calls resolveCustomerCard BEFORE writing,
// and the duplicate-customer bug lived exactly in the gap this closes. A follow-up task
// inherits its source installation's synthesized customer, which used to go straight to
// upsertCustomerByImportKey — and a card created inside the app has import_key NULL,
// which never conflicts on a unique index, so the upsert inserted a second identical
// customer instead of finding the first. Every real duplicate in the database had this
// exact shape: same name, same phone, one row keyed NULL and one keyed 'name:<name>'.
describe('resolveCustomerCard — duplicate-customer regression', () => {
  const inAppCard = customer({
    id: 'db-cust-be7cb0a2-d33d-4fdc-899a-aa1561570040',
    name: 'מיכאל ספר',
    phone: '0542278205',
  });

  it('finds the in-app card behind a follow-up task, so no second row is written', () => {
    // The installation row's free-text customer_name carried a trailing space.
    const fromFollowUp = customer({
      id: 'db-inst-cust-b334446e-a883-4ebe-afaf-dcecb114061b',
      name: 'מיכאל ספר ',
      phone: '0542278205',
    });
    expect(resolveCustomerCard(fromFollowUp, [inAppCard])).toBe(inAppCard);
  });

  // Word order changed, so the name differs: same phone, different name is a question
  // for the admin, not a match.
  it('does not match a word-swapped name on phone alone', () => {
    const fromFollowUp = customer({
      id: 'db-inst-cust-abc',
      name: 'ספר מיכאל',
      phone: '054-227-8205',
    });
    expect(resolveCustomerCard(fromFollowUp, [inAppCard])).toBeNull();
  });

  it('does not match an ics customer by name alone', () => {
    const ics = customer({ id: 'ics-c5', name: 'מיכאל ספר' });
    expect(resolveCustomerCard(ics, [inAppCard])).toBeNull();
  });

  // The other half of the contract: a genuinely new customer must NOT resolve, or the
  // guard would swallow real new cards instead of only preventing duplicates.
  it('returns null for a customer who really is new', () => {
    const brandNew = customer({
      id: 'db-inst-cust-abc',
      name: 'לקוח חדש לגמרי',
      phone: '0509999999',
    });
    expect(resolveCustomerCard(brandNew, [inAppCard])).toBeNull();
  });
});

describe('phoneKey', () => {
  it('collapses the spellings the imported data actually uses', () => {
    const keys = ['052-123-4567', '0521234567', '052 1234567'].map(phoneKey);
    expect(new Set(keys).size).toBe(1);
  });

  it('is empty for a missing phone', () => {
    expect(phoneKey(null)).toBe('');
    expect(phoneKey(undefined)).toBe('');
  });
});

describe('phoneVariants', () => {
  it('includes the dashed and undashed spellings of a 10-digit mobile', () => {
    const v = phoneVariants('0544653216');
    expect(v).toContain('0544653216');
    expect(v).toContain('054-4653216');
    expect(v).toContain('054-465-3216');
  });

  it('normalises an international number back to the local form', () => {
    expect(phoneVariants('+972544653216')).toContain('0544653216');
  });

  it('refuses to guess from too few digits — a short key is not an identity', () => {
    expect(phoneVariants('1234')).toEqual([]);
    expect(phoneVariants('')).toEqual([]);
  });
});

describe('decideCard (BUG_FIX_BRIEF Problem 2 step 1)', () => {
  const other = customer({ id: 'db-cust-2', name: 'שרה ישראלי', phone: '052-123-4567' });
  const namesake = customer({ id: 'db-cust-3', name: 'ישראל ישראלי', phone: '0509999999' });
  const derived = (over: Partial<Customer>) => customer({ id: 'db-malf-cust-x', ...over });

  it('reuses the one card with the same phone and name', () => {
    expect(decideCard(derived({ phone: '0521234567' }), [card, namesake])).toEqual({ kind: 'reuse', card });
  });

  it('asks when the phone matches a card with another name (spouse, parent)', () => {
    expect(decideCard(derived({ name: 'רחל כהן', phone: '0521234567' }), [card])).toEqual({
      kind: 'ask', reason: 'samePhone', cards: [card],
    });
  });

  it('asks, never picks, when several cards share the phone', () => {
    const d = decideCard(derived({ name: 'רחל כהן', phone: '0521234567' }), [card, other]);
    expect(d).toEqual({ kind: 'ask', reason: 'samePhone', cards: [card, other] });
  });

  it('asks when the name matches a card with another or no phone', () => {
    expect(decideCard(derived({ phone: '0501111111' }), [namesake])).toEqual({
      kind: 'ask', reason: 'sameName', cards: [namesake],
    });
    expect(decideCard(derived({ phone: '' }), [card])).toEqual({
      kind: 'ask', reason: 'sameName', cards: [card],
    });
  });

  it('inserts a new card when nothing matches', () => {
    expect(decideCard(derived({ name: 'לקוח חדש', phone: '0507777777' }), [card])).toEqual({ kind: 'insert' });
  });

  it('a phone under 7 digits is no identity', () => {
    const short = customer({ id: 'db-cust-9', name: 'מישהו', phone: '1234' });
    expect(decideCard(derived({ name: 'לקוח חדש', phone: '1234' }), [short])).toEqual({ kind: 'insert' });
  });

  it('writes no card for a customer with neither name nor phone', () => {
    expect(decideCard(derived({ name: ' ', phone: '' }), [card])).toEqual({ kind: 'none' });
  });

  it('db-ongoing-cust: a unique phone reuses, anything else writes no card', () => {
    const ongoing = (phone: string) => customer({ id: 'db-ongoing-cust-1', name: 'ביקור שירות', phone });
    expect(decideCard(ongoing('0521234567'), [card])).toEqual({ kind: 'reuse', card });
    expect(decideCard(ongoing('0521234567'), [card, other])).toEqual({ kind: 'none' });
    expect(decideCard(ongoing(''), [card])).toEqual({ kind: 'none' });
  });
});

describe('uniqueNameIndex (calendar merge, BUG_FIX_BRIEF Problem 2 step 3)', () => {
  const a = { id: 'a', name: 'דנה לוי' };
  const b = { id: 'b', name: 'דנה לוי אברהם' };
  it('matches the exact normalised name only, never a substring', () => {
    const index = uniqueNameIndex([a, b]);
    expect(index.get('  דנה   לוי ')).toBe(a);
    expect(index.get('לוי')).toBeUndefined();
  });
  it('a name two people share matches neither, but still counts as existing', () => {
    const index = uniqueNameIndex([a, { id: 'c', name: 'דנה לוי' }]);
    expect(index.get('דנה לוי')).toBeUndefined();
    expect(index.has('דנה לוי')).toBe(true);
  });
});
