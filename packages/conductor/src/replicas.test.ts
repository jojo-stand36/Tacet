import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { newUlid, type TaskState, type TasksState, tasksProjection } from '@tacet/core';
import { openEventStore } from '@tacet/core/node';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { expiredTaskIds, replicaDir, replicas } from './replicas.js';

const REPO = '0123456789abcdef';
const DAY = 86_400_000;
const T0 = Date.parse('2026-01-01T00:00:00.000Z');
const at = (day: number) => new Date(T0 + day * DAY);

/** The replica's events folded from scratch, from the file: the oracle the views must match. */
function oracle(stateDir: string): TasksState {
  const s = openEventStore(join(replicaDir(stateDir, REPO), 'events.db'), { readonly: true });
  try {
    return s.replay(tasksProjection);
  } finally {
    s.close();
  }
}

function replicaCount(stateDir: string): number {
  const s = openEventStore(join(replicaDir(stateDir, REPO), 'events.db'), { readonly: true });
  try {
    return s.count();
  } finally {
    s.close();
  }
}

/** The views of the tasks a state has as unfinished, by id. */
function unfinished(s: TasksState): TasksState['tasks'] {
  return Object.fromEntries(
    Object.entries(s.tasks).filter(
      ([, v]) => !['completed', 'failed', 'canceled', 'rejected'].includes(v.state),
    ),
  );
}

describe('Conductor replicas: incremental tasks view and retention (#334)', () => {
  let root: string;
  let copies: ReturnType<typeof replicas>;
  let seq: number;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'tacet-replicas-')));
    copies = replicas(root);
    seq = 0;
  });
  afterEach(() => {
    copies.close();
    vi.restoreAllMocks();
    rmSync(root, { recursive: true, force: true });
  });

  const env = (taskId: string | undefined, type: string, data: unknown, when: Date) => ({
    v: 1,
    id: newUlid(when.getTime()),
    ts: when.toISOString(),
    source: { kind: 'mini', id: 'standalone' },
    repo: REPO,
    ...(taskId !== undefined ? { taskId } : {}),
    type,
    data,
  });
  const created = (id: string, when: Date, parentId?: string) =>
    env(
      id,
      'task.created',
      {
        id,
        goal: 'g',
        acceptanceCriteria: ['ok'],
        createdAt: when.toISOString(),
        ...(parentId !== undefined ? { parentId } : {}),
      },
      when,
    );
  const status = (id: string, state: TaskState, when: Date) =>
    env(id, 'task.status', { state }, when);
  const usage = (id: string, when: Date) =>
    env(
      id,
      'agent.usage',
      { t: 'usage', inputTokens: 10, outputTokens: 5, source: 'reported' },
      when,
    );
  /** Forward a batch, as the link does, in batches under the link's limits. */
  const take = (events: unknown[]) => {
    for (let i = 0; i < events.length; i += 100) {
      const batch = events.slice(i, i + 100);
      seq += batch.length;
      const r = copies.take(REPO, 'log-a', { logId: 'log-a', throughSeq: seq, events: batch });
      expect(r).toMatchObject({ ok: true });
    }
  };
  /** A task that ran and ended on `day`. */
  const finishedTask = (
    id: string,
    day: number,
    end: TaskState = 'completed',
    parentId?: string,
  ) => [
    created(id, at(day), parentId),
    status(id, 'working', at(day)),
    usage(id, at(day)),
    status(id, end, at(day)),
  ];

  it('folds only the events forwarded since the last call', () => {
    // Events folded per call (the oracle's own fold, which is counted too, comes after).
    const apply = vi.spyOn(tasksProjection, 'apply');
    const folded = (read: () => unknown) => {
      apply.mockClear();
      const view = read();
      const n = apply.mock.calls.length;
      expect(view).toEqual(oracle(root));
      return n;
    };
    take([created('a', at(0)), status('a', 'working', at(0)), created('b', at(0))]);
    expect(folded(() => copies.tasks(REPO))).toBe(3);
    expect(folded(() => copies.tasks(REPO))).toBe(0);
    take([status('b', 'working', at(1)), usage('b', at(1))]);
    expect(folded(() => copies.tasks(REPO))).toBe(2);
    expect(folded(() => copies.tasks(REPO))).toBe(0);
    // The view of an unknown repo, or of one with no replica, is none.
    expect(copies.tasks('fedcba9876543210')).toBeUndefined();
    expect(copies.tasks('../x')).toBeUndefined();
  });

  it('folds the whole replica again after retention deleted events', () => {
    take([...finishedTask('old', 0), created('open', at(0))]);
    expect(Object.keys(copies.tasks(REPO)?.tasks ?? {}).sort()).toEqual(['old', 'open']);
    expect(copies.prune(REPO, at(10))).toBe(4);
    const apply = vi.spyOn(tasksProjection, 'apply');
    const view = copies.tasks(REPO);
    expect(Object.keys(copies.tasks(REPO)?.tasks ?? {})).toEqual(['open']);
    // The refold read the one event left; nothing more after.
    expect(apply).toHaveBeenCalledTimes(1);
    expect(view).toEqual(oracle(root));
  });

  it('deletes finished task trees past the cutoff, and nothing of unfinished work', () => {
    take([
      // Finished long ago: goes, with its sub-tasks.
      ...finishedTask('done', 0),
      ...finishedTask('done/1', 0, 'completed', 'done'),
      ...finishedTask('done/2', 0, 'failed', 'done'),
      // Failed, canceled and rejected are finished too.
      ...finishedTask('failed', 0, 'failed'),
      ...finishedTask('canceled', 0, 'canceled'),
      ...finishedTask('rejected', 0, 'rejected'),
      // Unfinished, however old.
      created('open', at(0)),
      status('open', 'input_required', at(0)),
      // A finished sub-task of unfinished work stays with it.
      created('busy', at(0)),
      status('busy', 'working', at(0)),
      ...finishedTask('busy/1', 0, 'completed', 'busy'),
      created('busy/2', at(0), 'busy'),
      // A finished root with a sub-task still running stays whole.
      ...finishedTask('ended', 0, 'canceled'),
      created('ended/1', at(0), 'ended'),
      status('ended/1', 'working', at(0)),
      // Finished, but recently: stays.
      ...finishedTask('recent', 8),
      // Finished long ago, then reopened (a new event after the end): stays, with every event.
      ...finishedTask('reopened', 0),
      status('reopened', 'working', at(8)),
      // Finished, reopened and finished again recently: its clock starts again at the last event.
      ...finishedTask('again', 0, 'failed'),
      status('again', 'working', at(7)),
      status('again', 'completed', at(8)),
      // A sub-task's late event keeps its whole tree.
      ...finishedTask('late', 0),
      ...finishedTask('late/1', 0, 'completed', 'late'),
      usage('late/1', at(9)),
      // Events no task holds: one with no task stays; an old one naming no known task goes.
      env(undefined, 'decision.recorded', { not: 'a task event' }, at(0)),
      usage('nobody', at(0)),
      usage('nobody-recent', at(9)),
    ]);
    const before = structuredClone(copies.tasks(REPO) as TasksState);
    // Skipped: the event with no task and the two naming no task.
    expect(before.skipped).toHaveLength(3);
    const reopenedEvents = before.tasks.reopened?.lastEventId;
    const deleted = copies.prune(REPO, at(5));
    expect(deleted).toBe(4 * 6 + 1);
    const after = copies.tasks(REPO) as TasksState;
    expect(after).toEqual(oracle(root));
    expect(after.skipped).toHaveLength(2);
    expect(Object.keys(after.tasks).sort()).toEqual(
      [
        'open',
        'busy',
        'busy/1',
        'busy/2',
        'ended',
        'ended/1',
        'recent',
        'reopened',
        'again',
        'late',
        'late/1',
      ].sort(),
    );
    // Every task kept folds exactly as before retention.
    for (const [id, view] of Object.entries(after.tasks))
      expect(view, id).toEqual(before.tasks[id]);
    expect(after.tasks.reopened?.lastEventId).toBe(reopenedEvents);
    expect(after.tasks.reopened?.state).toBe('working');
    // Nothing more to delete at the same cutoff, and the cursor is where it was.
    expect(copies.prune(REPO, at(5))).toBe(0);
    expect(copies.cursor(REPO)).toEqual({ logId: 'log-a', seq });
  });

  it('gives a reopened task its new events after its old ones went, as a task the view no longer has', () => {
    take(finishedTask('gone', 0));
    expect(copies.prune(REPO, at(5))).toBe(4);
    // A late event for it can no longer be folded: the projection skips it, and retention deletes
    // it in turn once it is as old, so it never keeps a replica growing.
    take([status('gone', 'working', at(6))]);
    expect(copies.tasks(REPO)?.tasks.gone).toBeUndefined();
    expect(copies.prune(REPO, at(6))).toBe(0);
    expect(copies.prune(REPO, at(12))).toBe(1);
  });

  it('keeps the tasks of unfinished work exact on random logs, against a full fold', () => {
    // A small deterministic generator, so a failure is reproducible.
    let x = 0x2545f491;
    const rand = (n: number) => {
      x ^= x << 13;
      x ^= x >>> 17;
      x ^= x << 5;
      return (x >>> 0) % n;
    };
    const states: TaskState[] = [
      'submitted',
      'working',
      'input_required',
      'auth_required',
      'completed',
      'failed',
      'canceled',
      'rejected',
    ];
    for (let round = 0; round < 5; round++) {
      const ids: string[] = [];
      const events: unknown[] = [];
      for (let i = 0; i < 60; i++) {
        const id = `r${round}-t${i}`;
        const parent = ids.length > 0 && rand(3) === 0 ? ids[rand(ids.length)] : undefined;
        const day = round * 20 + rand(20);
        events.push(created(id, at(day), parent));
        ids.push(id);
        for (let k = rand(4); k > 0; k--) {
          const target = ids[rand(ids.length)] as string;
          const when = at(round * 20 + rand(20));
          events.push(
            rand(2) === 0
              ? status(target, states[rand(states.length)] as TaskState, when)
              : usage(target, when),
          );
        }
      }
      take(events);
      const before = structuredClone(copies.tasks(REPO) as TasksState);
      copies.prune(REPO, at(round * 20 + rand(20)));
      const after = copies.tasks(REPO) as TasksState;
      expect(after).toEqual(oracle(root));
      const open = unfinished(before);
      expect(Object.keys(open).length).toBeGreaterThan(0);
      for (const [id, view] of Object.entries(open)) expect(after.tasks[id], id).toEqual(view);
    }
  });

  it("keeps a replica's size bounded under a steady stream of finished tasks", () => {
    const keepDays = 5;
    const perDay = 20;
    const sizes: number[] = [];
    take([created('forever', at(0)), status('forever', 'working', at(0))]);
    for (let day = 0; day < 40; day++) {
      const events: unknown[] = [];
      for (let i = 0; i < perDay; i++) events.push(...finishedTask(`d${day}-${i}`, day));
      events.push(usage('forever', at(day)));
      take(events);
      copies.prune(REPO, new Date(at(day).getTime() - keepDays * DAY));
      sizes.push(replicaCount(root));
    }
    // At most the last `keepDays + 1` days of finished tasks, and the unfinished one in full.
    const bound = (keepDays + 1) * perDay * 4 + 2 + 40;
    expect(Math.max(...sizes)).toBeLessThanOrEqual(bound);
    // Steady: the size stops growing once the first days are past the cutoff.
    expect(sizes.at(-1)).toBe((sizes[keepDays + 5] ?? 0) + (40 - (keepDays + 6)));
    expect(copies.tasks(REPO)?.tasks.forever?.usage.inputTokens).toBe(400);
    expect(copies.tasks(REPO)).toEqual(oracle(root));
  });

  it('keeps a task whose task.created this version cannot read, with every event (ADR-003)', () => {
    take([
      // A newer Mini-conductor's task: a `task.created` this version's schema refuses.
      env('newer', 'task.created', { id: 'newer', goal: { text: 'g' } }, at(0)),
      status('newer', 'completed', at(0)),
      env('newer', 'task.checkpoint', { future: true }, at(0)),
      // A readable, finished sub-task of it stays with it.
      ...finishedTask('newer/1', 0, 'completed', 'newer'),
      // An unreadable sub-task of a readable, finished root keeps the root too.
      ...finishedTask('root', 0),
      env('root/1', 'task.created', { id: 'root/1', parentId: 'root', goal: 7 }, at(0)),
      // An old event whose task has no `task.created` at all still goes.
      usage('stray', at(0)),
    ]);
    const view = copies.tasks(REPO);
    expect(view?.tasks.newer).toBeUndefined();
    expect(view?.tasks['root/1']).toBeUndefined();
    const count = replicaCount(root);
    expect(copies.prune(REPO, at(5))).toBe(1);
    expect(replicaCount(root)).toBe(count - 1);
    expect(Object.keys(copies.tasks(REPO)?.tasks ?? {}).sort()).toEqual(['newer/1', 'root']);
    expect(copies.prune(REPO, at(500))).toBe(0);
  });

  it('prunes nothing for a repo with no replica, or not a repo id', () => {
    expect(copies.prune(REPO, at(5))).toBe(0);
    expect(copies.prune('../escape', at(5))).toBe(0);
    expect(copies.list()).toEqual([]);
  });
});

describe('expiredTaskIds (#334)', () => {
  /** A `created` index for tasks whose `task.created` was read (their parents are in the view). */
  const index = (ids: string[]) =>
    new Map<string, string | undefined>(ids.map((id) => [id, undefined]));
  const view = (id: string, state: TaskState, parentId?: string) => ({
    task: {
      id,
      goal: 'g',
      acceptanceCriteria: ['ok'],
      priority: 'p2' as const,
      createdAt: '2026-01-01T00:00:00.000Z',
      ...(parentId !== undefined ? { parentId } : {}),
    },
    state,
    escalations: {},
    decisions: [],
    handoffs: [],
    activeWorkers: [],
    usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 },
    lastEventId: id,
  });

  it('keeps a tree whose parent links make a cycle unless all of it is finished and old', () => {
    const tasks: TasksState = {
      tasks: {
        a: view('a', 'completed', 'b'),
        b: view('b', 'completed', 'a'),
        c: view('c', 'working', 'd'),
        d: view('d', 'completed', 'c'),
      },
      skipped: [],
    };
    const lastEventAt = new Map([
      ['a', 1],
      ['b', 1],
      ['c', 1],
      ['d', 1],
    ]);
    const created = index(['a', 'b', 'c', 'd']);
    expect(expiredTaskIds(tasks, { lastEventAt, created }, 2).sort()).toEqual(['a', 'b']);
    expect(expiredTaskIds(tasks, { lastEventAt, created }, 1)).toEqual([]);
  });

  it('never deletes a task it has no time for', () => {
    const tasks: TasksState = { tasks: { a: view('a', 'completed') }, skipped: [] };
    const idx = { lastEventAt: new Map(), created: index(['a']) };
    expect(expiredTaskIds(tasks, idx, Number.MAX_SAFE_INTEGER)).toEqual([]);
  });

  it('treats a created task missing from the view as unfinished, and reaps only ids never created', () => {
    const tasks: TasksState = {
      tasks: { a: view('a', 'completed'), 'u/1': view('u/1', 'completed', 'u') },
      skipped: [],
    };
    const lastEventAt = new Map([
      ['a', 1],
      ['u', 1],
      ['u/1', 1],
      ['stray', 1],
    ]);
    const created = new Map<string, string | undefined>([
      ['a', undefined],
      ['u', undefined],
      ['u/1', 'u'],
    ]);
    expect(expiredTaskIds(tasks, { lastEventAt, created }, 2).sort()).toEqual(['a', 'stray']);
    // An unreadable child named by its raw `parentId` keeps a readable root too.
    created.set('a/x', 'a');
    lastEventAt.set('a/x', 1);
    expect(expiredTaskIds(tasks, { lastEventAt, created }, 2)).toEqual(['stray']);
  });
});
