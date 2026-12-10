import {
  type CostLedger,
  costLedgerProjection,
  type PricingTable,
  type Projection,
  pricingTable,
  type TacetConfig,
} from '@tacet/core';
import type { EventStore } from '@tacet/core/node';

/** A projection's state over a store, with the last `seq` it folded and the log's compactions. */
interface Folded {
  compactions: string;
  seq: number;
  state: unknown;
}

const folds = new WeakMap<EventStore, Map<Projection<unknown>, Folded>>();

/**
 * `store.replay(projection)`, kept up to date incrementally (#342): the first call folds the
 * whole log; later calls fold only the events appended since (`afterSeq`). A projection is a pure
 * fold, so the result is the replay's. The state is shared by every caller of the same store and
 * projection: read it, never change it.
 *
 * It folds again from the start after a compaction deleted events (the log's `compactions` meta
 * value changed), read before the events so a compaction in between is seen on the next call, and
 * after a fold that threw, since a projection may have changed its state in place.
 */
export function liveReplay<S>(store: EventStore, projection: Projection<S>): S {
  let byProjection = folds.get(store);
  if (!byProjection) {
    byProjection = new Map();
    folds.set(store, byProjection);
  }
  const p = projection as Projection<unknown>;
  const compactions = store.meta('compactions') ?? '0';
  const prev = byProjection.get(p);
  const fresh = !prev || prev.compactions !== compactions;
  let state = fresh ? projection.initial() : (prev.state as S);
  let seq = fresh ? 0 : prev.seq;
  byProjection.delete(p);
  for (const e of store.query(fresh ? {} : { afterSeq: seq })) {
    state = projection.apply(state, e.envelope);
    seq = e.seq;
  }
  byProjection.set(p, { compactions, seq, state });
  return state;
}

const ledgers = new WeakMap<object, Projection<CostLedger>>();
const builtinLedger = costLedgerProjection(pricingTable(undefined));

/**
 * The cost ledger projection for a config's `pricing`, the same object for the same `pricing`
 * object, so `liveReplay` keeps one ledger per config. A config is read once and never changed in
 * place; a changed `pricing` is a new object, and so a new ledger.
 */
export function ledgerProjection(pricing: TacetConfig['pricing']): Projection<CostLedger> {
  if (pricing === undefined) return builtinLedger;
  return ledgerForTable(pricing, () => pricingTable(pricing));
}

/** The cost ledger projection for a pricing table already built, the same for the same table. */
export function tableLedgerProjection(table: PricingTable): Projection<CostLedger> {
  return ledgerForTable(table, () => table);
}

function ledgerForTable(key: object, table: () => PricingTable): Projection<CostLedger> {
  let p = ledgers.get(key);
  if (!p) {
    p = costLedgerProjection(table());
    ledgers.set(key, p);
  }
  return p;
}
