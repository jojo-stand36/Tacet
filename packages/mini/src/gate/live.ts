import {
  type CostLedger,
  costLedgerProjection,
  type PricingTable,
  type Projection,
  pricingTable,
  type TacetConfig,
} from '@tacet/core';

// Moved to `@tacet/core/node` (#334), where the Conductor's replicas use it too.
export { liveReplay } from '@tacet/core/node';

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
