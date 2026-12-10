import { budgetKey, capOf, rootTaskId, type TacetConfig } from '@tacet/core';
import type { EventStore } from '@tacet/core/node';
import { ledgerProjection, liveReplay } from './live.js';

/** A root task's budget as the hard caps count it (#356): the cap, what was spent, and whether spent. */
export interface RootBudget {
  /** The cap: a raise, then the root task's `budget.usd`, then `budget.per_task_usd`. */
  cap: number | undefined;
  /** USD the root task and all its sub-tasks spent, by the cost ledger (table estimates included). */
  spent: number;
  /** The ledger recorded the cap as spent; it stays so until the user raises it. */
  exceeded: boolean;
}

/**
 * The budget a task spends from: its root task's (the user's), which every sub-task of that root
 * spends (#347). Spend and cap are the cost ledger's, as the hard caps count them (#356), so the
 * escalation gate's budget floor and `read_task` agree with what stops a Worker.
 *
 * The ledger keys a task by the part of its id before the first `/` (`rootTaskId`); the gate
 * finds the root by `parentId`. Sub-task ids are `<root>/<n>` and submitted ids may not hold a
 * `/`, so the two agree; the ledger's own rule is used for the ledger.
 */
export function rootBudget(
  store: EventStore,
  config: Pick<TacetConfig, 'budget' | 'pricing'> | undefined,
  rootTaskBudgetUsd: number | undefined,
  taskId: string,
): RootBudget {
  // Folded incrementally (#342): only what was appended since the last call is read.
  const ledger = liveReplay(store, ledgerProjection(config?.pricing));
  const key = rootTaskId(taskId);
  return {
    cap: capOf(ledger, 'task', key, config?.budget, rootTaskBudgetUsd),
    spent: ledger.tasks[key]?.usd ?? 0,
    exceeded: ledger.exceeded[budgetKey('task', key)] !== undefined,
  };
}

/**
 * USD left of a root budget, rounded to a millionth and never below 0; 0 once the cap is recorded
 * as spent; `null` without a cap. Only the task cap: the day and month caps are not counted.
 */
export function budgetLeft(b: RootBudget): number | null {
  // Spent stays spent until a raise, even if the cap has since left the config (as in the gate).
  if (b.exceeded) return 0;
  if (b.cap === undefined) return null;
  return Math.max(0, Math.round((b.cap - b.spent) * 1e6) / 1e6);
}
