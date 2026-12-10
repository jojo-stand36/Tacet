import { newUlid, type TacetConfig } from '@tacet/core';
import { type EventStore, openEventStore } from '@tacet/core/node';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { EventLogBackend } from '../mcp/backend.js';
import { budgetLeft, rootBudget } from './budget.js';

const NOW = '2026-12-10T12:00:00.000Z';

let store: EventStore;
beforeEach(() => {
  store = openEventStore(':memory:');
});
afterEach(() => store.close());

function append(taskId: string, type: string, data: unknown) {
  store.append({
    v: 1,
    id: newUlid(),
    ts: NOW,
    source: { kind: 'mini', id: 'mini' },
    taskId,
    type,
    data,
  });
}
function created(id: string, parentId?: string, extra: object = {}) {
  append(id, 'task.created', {
    id,
    goal: `goal of ${id}`,
    acceptanceCriteria: ['A'],
    createdAt: NOW,
    ...(parentId ? { parentId } : {}),
    ...extra,
  });
}
function spend(taskId: string, costUsd: number) {
  append(taskId, 'agent.usage', {
    t: 'usage',
    source: 'reported',
    inputTokens: 1,
    outputTokens: 1,
    costUsd,
  });
}
const b = (taskId: string) => ({ workerSessionId: 'w', taskId });

describe("read_task's budgetRemaining (#347)", () => {
  it("reads the root task's budget, spent by the root and all its sub-tasks", async () => {
    created('root', undefined, { budget: { usd: 1 } });
    created('root/1', 'root');
    created('root/2', 'root');
    spend('root/1', 0.4);
    const backend = new EventLogBackend({ store });
    expect((await backend.readTask(b('root/2'))).budgetRemaining).toBe(0.6);
    // The root's own spend counts too, and the sub-task's goal is still its own.
    spend('root', 0.1);
    const r = await backend.readTask(b('root/2'));
    expect(r.budgetRemaining).toBe(0.5);
    expect(r.goal).toBe('goal of root/2');
    expect((await backend.readTask(b('root'))).budgetRemaining).toBe(0.5);
  });

  it('reads null for a root without a budget, and never below 0', async () => {
    created('free');
    created('free/1', 'free');
    spend('free/1', 3);
    const backend = new EventLogBackend({ store });
    expect((await backend.readTask(b('free/1'))).budgetRemaining).toBeNull();
    created('over', undefined, { budget: { usd: 1 } });
    created('over/1', 'over');
    spend('over/1', 1.5);
    expect((await backend.readTask(b('over/1'))).budgetRemaining).toBe(0);
  });

  it('counts the cap as the hard caps do: the config cap, a raise, a cap recorded as spent', async () => {
    const config: Pick<TacetConfig, 'budget'> = { budget: { per_task_usd: 2 } };
    created('cfg');
    created('cfg/1', 'cfg');
    spend('cfg/1', 0.5);
    const backend = new EventLogBackend({ store, config });
    // No task budget: the config's per-task cap holds the task, so the Worker sees it.
    expect((await backend.readTask(b('cfg/1'))).budgetRemaining).toBe(1.5);
    append('cfg', 'budget.raised', { scope: 'task', key: 'cfg', capUsd: 5 });
    expect((await backend.readTask(b('cfg/1'))).budgetRemaining).toBe(4.5);
    created('done', undefined, { budget: { usd: 10 } });
    created('done/1', 'done');
    append('done', 'budget.exceeded', { scope: 'task', key: 'done', capUsd: 10, spentUsd: 10 });
    expect((await backend.readTask(b('done/1'))).budgetRemaining).toBe(0);
  });

  it('is the same computation as the gate uses', () => {
    created('root', undefined, { budget: { usd: 1 } });
    created('root/1', 'root');
    spend('root/1', 0.25);
    const r = rootBudget(store, undefined, 1, 'root/1');
    expect(r).toEqual({ cap: 1, spent: 0.25, exceeded: false });
    expect(budgetLeft(r)).toBe(0.75);
    expect(budgetLeft({ cap: undefined, spent: 9, exceeded: false })).toBeNull();
    // A cap recorded as spent reads 0 even after it left the config, as the gate treats it.
    expect(budgetLeft({ cap: undefined, spent: 9, exceeded: true })).toBe(0);
  });
});
