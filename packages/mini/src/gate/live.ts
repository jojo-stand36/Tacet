import {
  type CostLedger,
  costLedgerProjection,
  type Projection,
  pricingTable,
  type TacetConfig,
} from '@tacet/core';
import type { EventStore } from '@tacet/core/node';

/** A projection's state over a store, with the last `seq` and event count it has folded. */
interface Folded {
  logId: string;
  seq: number;
  count: number;
  state: unknown;
}

const folds = new WeakMap<EventStore, Map<Projection<unknown>, Folded>>();

/**
 * `store.replay(projection)`, kept up to date incrementally (#342): the first call folds the
 * whole log; later calls fold only the events appended since (`afterSeq`). A projection is a pure
 * fold, so the result is the replay's. The state is shared by every caller of the same store and
 * projection: read it, never change it.
 *
 * It folds again from the start when the log is not the one it folded (another `logId`, or a
 * `lastSeq` below its own), or when events were deleted (`compact`): the count is then lower than
 * what it folded plus what was appended.
 */
export function liveReplay<S>(store: EventStore, projection: Projection<S>): S {
  let byProjection = folds.get(store);
  if (!byProjection) {
    byProjection = new Map();
    folds.set(store, byProjection);
  }
  const p = projection as Projection<unknown>;
  const prev = byProjection.get(p);
  const logId = store.logId();
  const fresh = !prev || prev.logId !== logId || store.lastSeq() < prev.seq;
  let state = fresh ? projection.initial() : (prev.state as S);
  let seq = fresh ? 0 : prev.seq;
  const events = store.query(fresh ? {} : { afterSeq: seq });
  for (const e of events) {
    state = projection.apply(state, e.envelope);
    seq = e.seq;
  }
  // Counted after the query, so an append in between only adds to it; a delete takes from it.
  const count = store.count();
  if (!fresh && count < prev.count + events.length) {
    byProjection.delete(p);
    return liveReplay(store, projection);
  }
  byProjection.set(p, { logId, seq, count, state });
  return state;
}

const ledgers = new WeakMap<object, Projection<CostLedger>>();
const builtinLedger = costLedgerProjection(pricingTable(undefined));

/**
 * The cost ledger projection for a config's `pricing`, the same object for the same `pricing`,
 * so `liveReplay` keeps one ledger per pricing table.
 */
export function ledgerProjection(pricing: TacetConfig['pricing']): Projection<CostLedger> {
  if (pricing === undefined) return builtinLedger;
  let p = ledgers.get(pricing);
  if (!p) {
    p = costLedgerProjection(pricingTable(pricing));
    ledgers.set(pricing, p);
  }
  return p;
}
