# Tal Hermon CRM: redesign brainstorm (moved)

The brainstorm moved to the new app's repo on 2026-12-16:
`C:\Users\orelc\programming\Github\Projects\TalHermon\docs\brainstorm_redesign.md`

This repo (area-route) is now the reference for the rebuild.

## Addendum 2026-12-20: customers vs. work (to merge into the moved brainstorm)

Written here because the moved file is not reachable from this machine. Copy it there.

### The model

Keep four things apart that today are mixed: who the customer is, where the system is,
what has to be done, and what actually happened.

```
customer ──< site ──< system ── service plan
                        │
                        └──< work order ──< visit
```

1. **Customer**: one person or business, one card. The only place that holds identity
   (name, phones). No work row keeps its own copy of name and phone.
2. **Site**: an address of a customer. Home and business are one customer with two sites,
   not two cards with the same phone.
3. **System**: what is installed at a site (e.g. a filter unit). The **service plan**
   (annual filter, external filter, ...) and the next due date belong to the system, not
   to the customer. An installation creates the system and starts its cycle.
4. **Work order**: one table for all work: malfunction, installation, ongoing service.
   It has a type, customer, site, system and an explicit status (waiting, scheduled,
   returned, closed). When a system's service is due, a real row is created. No synthetic,
   in-memory filter jobs.
5. **Visit**: every technician trip is its own row (date, technician, report, notes).
   A work order can have many visits; "needs return" adds a visit and never overwrites the
   old one. The monthly board is a list of visits by date.

### What it fixes (seen in area-route on 2026-12-20)

| Today | In this model |
|---|---|
| Rescheduling a returned job overwrote its report | Each visit is its own row |
| Phantom January filter jobs (derived customers had month 1) | Service work comes only from a system with a plan |
| "Customer derived from a request" and duplicate cards | Work rows point at a card; no copied identity |
| An ongoing_services row becomes a job when it has a customer_id | An explicit status says what is waiting; calendar history is old visits |
| 7,212 of 7,234 cards have no service track | The plan lives on the system, set at installation |
| Three work tables plus scheduled_filter_services | One work-order table and one visits table |
| Same phone, other name, other address | One customer, two sites |

### Rules from day one

- **Imports go through a review queue**: a row that does not match one card for sure waits
  for an admin to assign it; it never creates a customer silently.
- **No deletes, only close**: every change goes to the activity log, linked to the work
  order and the visit.
- **A version on every row**: a second admin editing the same row gets a conflict, not an
  overwrite (area-route already has this for most rows).

### Getting there from area-route without breaking data

Only **add**; do not change or drop existing columns until the app no longer reads them.

1. Separate visits: started (a rescheduled job's previous visit is saved as its own row).
2. Link work rows to cards: 208 malfunction/installation rows and ~2,450 ongoing rows
   match one card for sure. Before linking ongoing rows, change the rule that turns an
   ongoing row with a customer_id into a waiting job, or ~2,300 old calendar rows flood
   "ממתינים לשיבוץ".
3. Tell calendar history apart from new requests with an explicit marker, not customer_id.
4. Later: add sites and systems tables, backfill them from cards and installations, and
   move the service plan to the system.
