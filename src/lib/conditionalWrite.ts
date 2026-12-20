// Conditional ("optimistic") writes for db-* job rows (BUG_FIX_BRIEF Problem 1 step 4).
//
// A protected save sends `.eq('updated_at', token)`, where the token is the raw string
// PostgREST returned when the copy being edited was loaded. Zero rows back means the row
// changed (or vanished) since then: a ConflictError, never a blind overwrite.
//
// Own-write chain: after a form saves, its copy still holds the token it loaded, so its
// next save would conflict with itself. Per row, this keeps the tokens of this browser's
// consecutive successful conditional writes; a caller whose token is in the chain is
// sent the newest one. Unconditional writes never enter the chain, so a copy that predates
// any other write (another admin's, a technician's, or this browser's drag) still
// conflicts. Writes to one row are queued so the swap sees the previous write's result.

export class ConflictError extends Error {
  constructor(readonly deleted: boolean) {
    super(deleted ? "row was deleted" : "row changed since it was read");
    this.name = "ConflictError";
  }
}

type UpdateResult = { data: { updated_at: string }[] | null; error: unknown };

const chains = new Map<string, string[]>();
const queues = new Map<string, Promise<unknown>>();

export function resetConditionalWrites() {
  chains.clear();
  queues.clear();
}

/**
 * Runs `send(token)` (an update filtered on that token that selects `updated_at`) in the
 * row's queue. Resolves to the row's new token; rejects with ConflictError on zero rows,
 * or with the request's own error. `token` null = a protected copy with no token: conflict.
 */
export function conditionalWrite(
  key: string,
  token: string | null,
  send: (token: string) => PromiseLike<UpdateResult>,
  exists: () => PromiseLike<boolean>,
): Promise<string> {
  const run = async () => {
    if (token === null) throw new ConflictError(false);
    const chain = chains.get(key);
    const sent = chain?.includes(token) ? chain[chain.length - 1] : token;
    const { data, error } = await send(sent);
    if (error) throw error;
    const next = data?.[0]?.updated_at;
    if (!next) {
      chains.delete(key);
      throw new ConflictError(!(await exists()));
    }
    if (chain && chain[chain.length - 1] === sent) chain.push(next);
    else chains.set(key, [sent, next]);
    return next;
  };
  const result = (queues.get(key) ?? Promise.resolve()).catch(() => {}).then(run);
  queues.set(key, result);
  return result;
}
