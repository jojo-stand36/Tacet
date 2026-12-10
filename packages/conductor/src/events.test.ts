import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  type EventResumeParams,
  newUlid,
  TACET_EVENT,
  TACET_EVENT_RESUME,
  tasksProjection,
} from '@tacet/core';
import {
  type ClientContext,
  conductorRuntimePath,
  conductorStatePaths,
  connectRpc,
  openEventStore,
  type RpcClient,
  readRuntimeFile,
  repoStatePaths,
} from '@tacet/core/node';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type Conductor, startConductor } from './conductor.js';
import { replicaDir, replicas } from './replicas.js';

/** A replica whose `compactTasks` fails (#334): set to its repo id, cleared after each test. */
const failing = vi.hoisted(() => ({ repoId: undefined as string | undefined, calls: 0 }));
vi.mock('@tacet/core/node', async (importOriginal) => {
  const real = await importOriginal<typeof import('@tacet/core/node')>();
  return {
    ...real,
    openEventStore: (...args: Parameters<typeof real.openEventStore>) => {
      const s = real.openEventStore(...args);
      const compactTasks = s.compactTasks;
      s.compactTasks = (ids) => {
        if (failing.repoId !== undefined && args[0].includes(failing.repoId)) {
          failing.calls += 1;
          throw new Error('disk full');
        }
        return compactTasks(ids);
      };
      return s;
    },
  };
});

/** Events up the link, as the Conductor takes them (#24). A stand-in Mini-conductor sends them. */
describe('the Conductor taking forwarded events', () => {
  let root: string;
  let stateDir: string;
  let runDir: string;
  let repo: string;
  let repoId: string;
  let conductor: Conductor;
  const clients: RpcClient[] = [];

  beforeEach(async () => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'tacet-events-')));
    stateDir = join(root, 'state');
    runDir = join(root, 'run');
    repo = join(root, 'repo');
    mkdirSync(repo);
    execFileSync('git', ['init', '-q', repo]);
    repoId = repoStatePaths(repo).repoId;
    conductor = await startConductor({ stateDir, runDir, syncIntervalMs: 30 });
  });
  afterEach(async () => {
    await Promise.all(clients.splice(0).map((c) => c.close()));
    await conductor.close();
    rmSync(root, { recursive: true, force: true });
  });

  const registry = (type: 'registry.repo_added' | 'registry.repo_removed') => {
    const s = openEventStore(conductorStatePaths(stateDir).events);
    s.append({
      v: 1,
      id: newUlid(),
      ts: new Date().toISOString(),
      source: { kind: 'conductor', id: 'cli' },
      repo: repoId,
      type,
      data: type === 'registry.repo_added' ? { repoId, repoPath: repo } : { repoId },
    });
    s.close();
  };
  const env = (type: string, taskId = 't1', more: Record<string, unknown> = {}) => ({
    v: 1,
    id: newUlid(),
    ts: new Date().toISOString(),
    source: { kind: 'mini', id: 'standalone' },
    repo: repoId,
    taskId,
    type,
    data:
      type === 'task.created'
        ? {
            id: taskId,
            goal: 'g',
            acceptanceCriteria: ['ok'],
            priority: 'p2',
            createdAt: new Date().toISOString(),
          }
        : {},
    ...more,
  });

  interface MiniOptions {
    logId?: string;
    events?: string[];
    /** Runs in the resume handler: may wait, or throw. */
    onResume?: () => Promise<void> | void;
    /** Batches sent right behind the resume's answer, in the same read. */
    behind?: (ctx: ClientContext) => void;
  }
  /** A stand-in Mini-conductor of the repo: records each resume and sends batches by hand. */
  const mini = async (logIdOrOptions: string | MiniOptions = {}, events = ['resume']) => {
    const opts: MiniOptions =
      typeof logIdOrOptions === 'string' ? { logId: logIdOrOptions, events } : logIdOrOptions;
    const logId = opts.logId ?? 'log-a';
    const resumes: EventResumeParams[] = [];
    let link: ClientContext | undefined;
    const c = await connectRpc({
      port: conductor.port,
      token: readRuntimeFile(conductorRuntimePath(runDir)).token,
      clientInfo: { name: 'fake-mini', version: '0' },
      role: 'mini',
      card: { repoId, repoPath: repo, adapters: [], miniVersion: '0' },
      capabilities: { serves: [], events: opts.events ?? ['resume'] },
      handlers: {
        [TACET_EVENT_RESUME]: async (p, ctx) => {
          resumes.push(p as EventResumeParams);
          link = ctx;
          await opts.onResume?.();
          const q = p as EventResumeParams;
          // Its answer goes out in a microtask after this returns; these go right behind it.
          if (opts.behind) queueMicrotask(() => setImmediate(() => opts.behind?.(ctx)));
          return { logId, afterSeq: q.logId === logId ? (q.afterSeq ?? 0) : 0 };
        },
      },
    });
    clients.push(c);
    const send = (throughSeq: number, batch: unknown[], id = logId) =>
      c.notify(TACET_EVENT, { logId: id, throughSeq, events: batch });
    return { c, resumes, send, link: () => link };
  };

  it('resumes only a registered repo, and keeps its forwardable events in its replica', async () => {
    const m = await mini();
    await new Promise((r) => setTimeout(r, 100));
    // Connected, not registered: never asked, and what it sends anyway is not taken.
    expect(m.resumes).toEqual([]);
    await m.send(1, [env('task.created', 'unasked')]);
    await new Promise((r) => setTimeout(r, 100));
    registry('registry.repo_added');
    await vi.waitFor(() => expect(m.resumes).toEqual([{}]));
    await m.send(5, [
      env('task.created'),
      // Transcript-grade: never taken.
      env('agent.message.delta'),
      // A type this version does not know, in an allowlisted namespace: kept for a later one.
      env('task.from_the_future'),
    ]);
    await vi.waitFor(() =>
      expect(Object.keys(conductor.tasks(repoId)?.tasks ?? {})).toEqual(['t1']),
    );
    const replica = openEventStore(join(replicaDir(stateDir, repoId), 'events.db'), {
      readonly: true,
    });
    try {
      expect(replica.query({}).map((e) => e.envelope.type)).toEqual([
        'task.created',
        'task.from_the_future',
      ]);
      expect(replica.meta('x.cursor')).toBe(JSON.stringify({ logId: 'log-a', seq: 5 }));
    } finally {
      replica.close();
    }
  });

  it('resumes from where its replica stands after a reconnect', async () => {
    registry('registry.repo_added');
    const first = await mini();
    await vi.waitFor(() => expect(first.resumes).toHaveLength(1));
    await first.send(7, [env('task.created')]);
    await vi.waitFor(() => expect(conductor.tasks(repoId)?.tasks.t1).toBeDefined());
    await first.c.close();
    const again = await mini();
    await vi.waitFor(() => expect(again.resumes).toEqual([{ logId: 'log-a', afterSeq: 7 }]));
    // A batch from before the cursor changes nothing.
    await again.send(3, [env('task.created', 't-old')]);
    await new Promise((r) => setTimeout(r, 50));
    expect(conductor.tasks(repoId)?.tasks['t-old']).toBeUndefined();
  });

  it('begins the replica again for a log made again, so no task of the old one stays', async () => {
    registry('registry.repo_added');
    const first = await mini('log-a');
    await vi.waitFor(() => expect(first.resumes).toHaveLength(1));
    await first.send(4, [env('task.created', 'old-task')]);
    await vi.waitFor(() => expect(conductor.tasks(repoId)?.tasks['old-task']).toBeDefined());
    await first.c.close();
    const second = await mini('log-b');
    await vi.waitFor(() => expect(second.resumes).toHaveLength(1));
    await second.send(1, [env('task.created', 'new-task')]);
    await vi.waitFor(() =>
      expect(Object.keys(conductor.tasks(repoId)?.tasks ?? {})).toEqual(['new-task']),
    );
  });

  it('closes a Mini-conductor that forwards what it must not', async () => {
    registry('registry.repo_added');
    const cases: [string, (m: Awaited<ReturnType<typeof mini>>) => Promise<void>][] = [
      [
        'claims the Conductor',
        (m) => m.send(1, [env('task.created', 't', { source: { kind: 'conductor', id: 'x' } })]),
      ],
      ['a registry event', (m) => m.send(1, [env('registry.repo_added')])],
      ['another log', (m) => m.send(1, [env('task.created')], 'log-z')],
      ['not an envelope', (m) => m.send(1, [{ type: 'task.created' }])],
      [
        'too large',
        (m) => m.send(1, [env('task.created', 't', { data: { big: 'x'.repeat(300_000) } })]),
      ],
    ];
    for (const [what, act] of cases) {
      const m = await mini();
      await vi.waitFor(() => expect(m.resumes).toHaveLength(1));
      await act(m);
      expect((await m.c.closed).code, what).toBe(1008);
      clients.splice(clients.indexOf(m.c), 1);
    }
    expect(conductor.tasks(repoId)?.tasks ?? {}).toEqual({});
  });

  it('asks an older Mini-conductor for nothing', async () => {
    registry('registry.repo_added');
    const m = await mini('log-a', []);
    await new Promise((r) => setTimeout(r, 150));
    expect(m.resumes).toEqual([]);
  });

  it('on unregistering, closes the link and deletes the replica', async () => {
    registry('registry.repo_added');
    const m = await mini();
    await vi.waitFor(() => expect(m.resumes).toHaveLength(1));
    await m.send(2, [env('task.created')]);
    await vi.waitFor(() => expect(conductor.tasks(repoId)?.tasks.t1).toBeDefined());
    registry('registry.repo_removed');
    expect((await m.c.closed).code).toBe(1000);
    await vi.waitFor(() => expect(existsSync(replicaDir(stateDir, repoId))).toBe(false));
    expect(conductor.tasks(repoId)).toBeUndefined();
  });

  it('takes batches that come right behind the resume, in order, losing none', async () => {
    registry('registry.repo_added');
    const m = await mini({
      behind: (ctx) => {
        for (let n = 1; n <= 5; n++) {
          void ctx.notify(TACET_EVENT, {
            logId: 'log-a',
            throughSeq: n,
            events: [env('task.created', `t${n}`)],
          });
        }
      },
    });
    await vi.waitFor(() =>
      expect(Object.keys(conductor.tasks(repoId)?.tasks ?? {}).sort()).toEqual([
        't1',
        't2',
        't3',
        't4',
        't5',
      ]),
    );
    expect(m.resumes).toHaveLength(1);
  });

  it('closes the link when the resume fails, and resumes the next connection from the cursor', async () => {
    registry('registry.repo_added');
    const first = await mini({
      onResume: () => {
        throw new Error('no');
      },
    });
    expect((await first.c.closed).code).toBe(1011);
    // Asked once on that connection, never again on it.
    expect(first.resumes).toHaveLength(1);
    const again = await mini();
    await vi.waitFor(() => expect(again.resumes).toEqual([{}]));
  });

  it('takes nothing for a repo unregistered while its resume was on its way', async () => {
    registry('registry.repo_added');
    let release: () => void = () => {};
    const m = await mini({
      onResume: () =>
        new Promise<void>((r) => {
          release = r;
        }),
    });
    await vi.waitFor(() => expect(m.resumes).toHaveLength(1));
    registry('registry.repo_removed');
    await new Promise((r) => setTimeout(r, 80));
    release();
    expect((await m.c.closed).code).toBe(1000);
    expect(existsSync(replicaDir(stateDir, repoId))).toBe(false);
  });

  it('refuses a forged envelope even in a batch the cursor already covers', async () => {
    registry('registry.repo_added');
    const m = await mini();
    await vi.waitFor(() => expect(m.resumes).toHaveLength(1));
    await m.send(9, [env('task.created')]);
    await vi.waitFor(() => expect(conductor.tasks(repoId)?.tasks.t1).toBeDefined());
    await m.send(3, [env('task.created', 't', { source: { kind: 'conductor', id: 'x' } })]);
    expect((await m.c.closed).code).toBe(1008);
  });

  it('keeps its cursor across a Conductor restart', async () => {
    registry('registry.repo_added');
    const first = await mini();
    await vi.waitFor(() => expect(first.resumes).toHaveLength(1));
    await first.send(12, [env('task.created')]);
    await vi.waitFor(() => expect(conductor.tasks(repoId)?.tasks.t1).toBeDefined());
    await conductor.close();
    clients.splice(0);
    conductor = await startConductor({ stateDir, runDir, syncIntervalMs: 30 });
    const again = await mini();
    await vi.waitFor(() => expect(again.resumes).toEqual([{ logId: 'log-a', afterSeq: 12 }]));
    expect(conductor.tasks(repoId)?.tasks.t1).toBeDefined();
  });

  it('treats a repo removed and added again as a new registration', async () => {
    registry('registry.repo_added');
    const m = await mini();
    await vi.waitFor(() => expect(m.resumes).toHaveLength(1));
    await m.send(4, [env('task.created')]);
    await vi.waitFor(() => expect(conductor.tasks(repoId)?.tasks.t1).toBeDefined());
    // Both before the Conductor next looks.
    registry('registry.repo_removed');
    registry('registry.repo_added');
    expect((await m.c.closed).code).toBe(1000);
    const again = await mini();
    // Forwarded from the start, into a replica begun again.
    await vi.waitFor(() => expect(again.resumes).toEqual([{}]));
    expect(conductor.tasks(repoId)?.tasks ?? {}).toEqual({});
  });
});

/** Replica retention and the incremental tasks view, through the running Conductor (#334). */
describe('the Conductor keeping its replicas bounded (#334)', () => {
  let root: string;
  let stateDir: string;
  let runDir: string;
  let repo: string;
  let repoId: string;
  let clock: number;
  const running: Conductor[] = [];
  const clients: RpcClient[] = [];
  const DAY = 86_400_000;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'tacet-retention-')));
    stateDir = join(root, 'state');
    runDir = join(root, 'run');
    repo = join(root, 'repo');
    mkdirSync(repo);
    execFileSync('git', ['init', '-q', repo]);
    repoId = repoStatePaths(repo).repoId;
    clock = Date.now();
    const s = openEventStore(conductorStatePaths(stateDir).events);
    s.append({
      v: 1,
      id: newUlid(),
      ts: new Date().toISOString(),
      source: { kind: 'conductor', id: 'cli' },
      repo: repoId,
      type: 'registry.repo_added',
      data: { repoId, repoPath: repo },
    });
    s.close();
  });
  afterEach(async () => {
    failing.repoId = undefined;
    failing.calls = 0;
    await Promise.all(clients.splice(0).map((c) => c.close()));
    await Promise.all(running.splice(0).map((c) => c.close()));
    vi.restoreAllMocks();
    rmSync(root, { recursive: true, force: true });
  });

  const start = async (retention?: { finishedTaskDays?: number; intervalMs?: number }) => {
    const c = await startConductor({
      stateDir,
      runDir,
      syncIntervalMs: 30,
      now: () => new Date(clock),
      ...(retention ? { retention } : {}),
    });
    running.push(c);
    return c;
  };
  const stop = async (c: Conductor) => {
    await Promise.all(clients.splice(0).map((x) => x.close()));
    running.splice(running.indexOf(c), 1);
    await c.close();
  };
  // Stamped by the same clock the Conductor reads, as a Mini-conductor on the same machine would.
  const env = (taskId: string, type: string, data: unknown) => ({
    v: 1,
    id: newUlid(clock),
    ts: new Date(clock).toISOString(),
    source: { kind: 'mini', id: 'standalone' },
    repo: repoId,
    taskId,
    type,
    data,
  });
  const created = (id: string) =>
    env(id, 'task.created', {
      id,
      goal: 'g',
      acceptanceCriteria: ['ok'],
      createdAt: new Date(clock).toISOString(),
    });
  /** A stand-in Mini-conductor that forwards batches, numbering them from `from`. */
  const mini = async (c: Conductor, from = 0) => {
    let resumed = false;
    const link = await connectRpc({
      port: c.port,
      token: readRuntimeFile(conductorRuntimePath(runDir)).token,
      clientInfo: { name: 'fake-mini', version: '0' },
      role: 'mini',
      card: { repoId, repoPath: repo, adapters: [], miniVersion: '0' },
      capabilities: { serves: [], events: ['resume'] },
      handlers: {
        [TACET_EVENT_RESUME]: (p) => {
          resumed = true;
          const q = p as EventResumeParams;
          return { logId: 'log-a', afterSeq: q.logId === 'log-a' ? (q.afterSeq ?? 0) : 0 };
        },
      },
    });
    clients.push(link);
    await vi.waitFor(() => expect(resumed).toBe(true));
    let seq = from;
    return (events: unknown[]) => {
      seq += events.length;
      return link.notify(TACET_EVENT, { logId: 'log-a', throughSeq: seq, events });
    };
  };

  it('reads only new events on a repeated tasks() call', async () => {
    const c = await start();
    const send = await mini(c);
    await send([created('a'), env('a', 'task.status', { state: 'working' })]);
    await vi.waitFor(() => expect(c.tasks(repoId)?.tasks.a?.state).toBe('working'));
    const apply = vi.spyOn(tasksProjection, 'apply');
    expect(c.tasks(repoId)?.tasks.a?.state).toBe('working');
    expect(apply).toHaveBeenCalledTimes(0);
    await send([created('b')]);
    await vi.waitFor(() => expect(c.tasks(repoId)?.tasks.b).toBeDefined());
    // One event folded however many calls it took to see it: each call reads only what is new.
    expect(apply).toHaveBeenCalledTimes(1);
    expect(c.tasks(repoId)?.tasks.b).toBeDefined();
    expect(apply).toHaveBeenCalledTimes(1);
  });

  it('prunes finished tasks past the retention days at start and then periodically', async () => {
    let c = await start({ finishedTaskDays: 3, intervalMs: 3_600_000 });
    const send = await mini(c);
    await send([
      created('done'),
      env('done', 'task.status', { state: 'completed' }),
      created('open'),
      env('open', 'task.status', { state: 'input_required' }),
    ]);
    await vi.waitFor(() => expect(Object.keys(c.tasks(repoId)?.tasks ?? {})).toHaveLength(2));
    const open = structuredClone(c.tasks(repoId)?.tasks.open);
    await stop(c);

    // Started again two days on: still within the days kept.
    clock += 2 * DAY;
    c = await start({ finishedTaskDays: 3, intervalMs: 3_600_000 });
    expect(Object.keys(c.tasks(repoId)?.tasks ?? {}).sort()).toEqual(['done', 'open']);
    await stop(c);

    // Started again past them: pruned at start, before any interval.
    clock += 2 * DAY;
    c = await start({ finishedTaskDays: 3, intervalMs: 3_600_000 });
    expect(Object.keys(c.tasks(repoId)?.tasks ?? {})).toEqual(['open']);
    expect(c.tasks(repoId)?.tasks.open).toEqual(open);

    // While it runs: a task finished now goes once the clock passes the days kept.
    const more = await mini(c, 4);
    await more([created('later'), env('later', 'task.status', { state: 'failed' })]);
    await vi.waitFor(() => expect(c.tasks(repoId)?.tasks.later).toBeDefined());
    await stop(c);
    c = await start({ finishedTaskDays: 3, intervalMs: 1000 });
    expect(c.tasks(repoId)?.tasks.later).toBeDefined();
    clock += 4 * DAY;
    await vi.waitFor(() => expect(Object.keys(c.tasks(repoId)?.tasks ?? {})).toEqual(['open']), {
      timeout: 3000,
    });
    expect(c.tasks(repoId)?.tasks.open).toEqual(open);
  });

  it('keeps finished tasks forever with 0 days, and 30 days by default', async () => {
    let c = await start();
    const send = await mini(c);
    await send([created('done'), env('done', 'task.status', { state: 'canceled' })]);
    await vi.waitFor(() => expect(c.tasks(repoId)?.tasks.done).toBeDefined());
    await stop(c);
    clock += 29 * DAY;
    c = await start();
    expect(c.tasks(repoId)?.tasks.done).toBeDefined();
    await stop(c);
    clock += 365 * DAY;
    c = await start({ finishedTaskDays: 0, intervalMs: 1000 });
    await new Promise((r) => setTimeout(r, 1200));
    expect(c.tasks(repoId)?.tasks.done).toBeDefined();
    await stop(c);
    c = await start();
    expect(c.tasks(repoId)?.tasks ?? {}).toEqual({});
  });

  it('refuses a retention interval under a second or not finite, taking nothing', async () => {
    for (const intervalMs of [999, 0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      await expect(start({ intervalMs }), String(intervalMs)).rejects.toThrow(RangeError);
    }
    // Nothing was taken: a Conductor starts as before.
    const c = await start({ intervalMs: 1000 });
    expect(c.port).toBeGreaterThan(0);
  });

  it('reports a replica that cannot be pruned and still prunes the others, never throwing', async () => {
    // Two more registered repos, each with a replica holding one finished task.
    const repos = ['a', 'b'].map((name) => {
      const path = join(root, `repo-${name}`);
      mkdirSync(path);
      execFileSync('git', ['init', '-q', path]);
      return { id: repoStatePaths(path).repoId, path, registration: newUlid() };
    });
    const log = openEventStore(conductorStatePaths(stateDir).events);
    const seed = replicas(stateDir);
    try {
      for (const r of repos) {
        log.append({
          v: 1,
          id: r.registration,
          ts: new Date(clock).toISOString(),
          source: { kind: 'conductor', id: 'cli' },
          repo: r.id,
          type: 'registry.repo_added',
          data: { repoId: r.id, repoPath: r.path },
        });
        seed.adopt(r.id, r.registration);
        const events = [created('done'), env('done', 'task.status', { state: 'completed' })];
        expect(seed.take(r.id, 'log-a', { logId: 'log-a', throughSeq: 2, events })).toMatchObject({
          ok: true,
        });
      }
    } finally {
      seed.close();
      log.close();
    }
    const [a, b] = repos as [(typeof repos)[0], (typeof repos)[0]];
    failing.repoId = a.id;
    const errors: string[] = [];
    clock += 4 * DAY;
    const c = await startConductor({
      stateDir,
      runDir,
      syncIntervalMs: 30,
      now: () => new Date(clock),
      retention: { finishedTaskDays: 3, intervalMs: 1000 },
      onError: (m) => errors.push(m),
    });
    running.push(c);
    // At start: the failing replica is reported and keeps its events; the other is pruned.
    expect(errors).toEqual(['disk full']);
    expect(c.tasks(a.id)?.tasks.done).toBeDefined();
    expect(c.tasks(b.id)?.tasks ?? {}).toEqual({});
    // On the interval too, reported again and never thrown (an uncaught throw fails the run).
    await vi.waitFor(() => expect(failing.calls).toBeGreaterThanOrEqual(2), { timeout: 3000 });
    expect(errors.every((m) => m === 'disk full')).toBe(true);
    expect(c.tasks(b.id)?.tasks ?? {}).toEqual({});
    // Once the disk is back, the next run prunes it.
    failing.repoId = undefined;
    await vi.waitFor(() => expect(c.tasks(a.id)?.tasks ?? {}).toEqual({}), { timeout: 3000 });
  });
});
