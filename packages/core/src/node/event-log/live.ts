import type { Projection } from '../../events/projection.js';
import type { EventStore } from './store.js';

/** A projection's state over a store, with the last `seq` it folded and the log's compactions. */
interface Folded {
  compactions: string;
  seq: number;
  state: unknown;
}

const folds = new WeakMap<EventStore, Map<Projection<unknown>, Folded>>();

/**
 * `store.replay(projection)`, kept up to date incrementally (#342, #334): the first call folds the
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
