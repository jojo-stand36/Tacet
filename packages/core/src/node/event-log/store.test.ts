import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  type Projection,
  project,
  type TasksState,
  tasksProjection,
} from '../../events/projection.js';
import { EventEnvelope } from '../../schema/envelope.js';
import { newUlid } from '../../util/ulid.js';
import { repoStateDir } from '../state-dir.js';
import { liveReplay } from './live.js';
import { defaultEventDbPath, type EventStore, openEventStore } from './store.js';

const fixture: Record<string, unknown>[] = readFileSync(
  join(import.meta.dirname, 'fixtures', 'recorded-session.jsonl'),
  'utf8',
)
  .trim()
  .split('\n')
  .map((l) => JSON.parse(l));
const envelopes = fixture.map((e) => EventEnvelope.parse(e));
const idOf = (pred: (e: (typeof envelopes)[number]) => boolean) => {
  const found = [...envelopes].reverse().find(pred);
  if (!found) throw new Error('fixture event not found');
  return found.id;
};

const ESC = '01JCX6000000000000000000ZZ';
const DEC = '01JCX6000000000000000000ZY';
const HO = '01JCX6000000000000000000ZX';

/** The task state this recorded session must replay to, written out by hand. */
const expected: TasksState = {
  tasks: {
    'task-42': {
      task: {
        id: 'task-42',
        goal: 'Add rate limiting to the public API',
        acceptanceCriteria: ['429 after 100 requests per minute per key'],
        budget: { usd: 2 },
        priority: 'p1',
        createdAt: '2026-11-09T12:00:00.000Z',
      },
      state: 'completed',
      escalations: {
        [ESC]: { question: 'Redis or in-memory limiter?', status: 'resolved', decisionId: DEC },
      },
      decisions: [DEC],
      handoffs: [HO],
      activeWorkers: [],
      usage: { inputTokens: 5100, outputTokens: 320, costUsd: 0.0196 },
      lastEventId: idOf((e) => e.type === 'worker.ended' && e.taskId === 'task-42'),
    },
    'task-43': {
      task: {
        id: 'task-43',
        goal: 'Fix flaky login test',
        acceptanceCriteria: ['test passes 50 times in a row'],
        priority: 'p2',
        createdAt: '2026-11-09T12:00:00.000Z',
      },
      state: 'working',
      escalations: {},
      decisions: [],
      handoffs: [],
      activeWorkers: ['sess-9'],
      usage: { inputTokens: 10, outputTokens: 5, costUsd: 0 },
      lastEventId: idOf((e) => e.type === 'task.status' && e.taskId === 'task-43'),
    },
  },
  skipped: [idOf((e) => e.type === 'escalation.resolved' && e.taskId === 'task-43')],
};

describe('event log', () => {
  let dir: string;
  let path: string;
  let store: EventStore;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'tacet-events-'));
    path = join(dir, 'events.db');
    store = openEventStore(path);
  });
  afterEach(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('replay of a recorded session reproduces task state exactly', () => {
    expect(store.append(fixture)).toEqual({ appended: 30, duplicates: 0 });
    expect(project(tasksProjection, envelopes)).toEqual(expected);
    expect(store.replay(tasksProjection)).toEqual(expected);
  });

  it('replays identically after reopening the database', () => {
    store.append(fixture);
    store.close();
    store = openEventStore(path);
    expect(store.count()).toBe(30);
    expect(store.replay(tasksProjection)).toEqual(expected);
  });

  it('opens read-only beside the writer: sees its appends, never writes (#21)', () => {
    store.append(fixture.slice(0, 10));
    const reader = openEventStore(path, { readonly: true });
    try {
      expect(reader.count()).toBe(10);
      store.append(fixture.slice(10));
      expect(reader.count()).toBe(30);
      expect(reader.replay(tasksProjection)).toEqual(expected);
      expect(reader.query({ afterSeq: 29 })).toHaveLength(1);
      expect(() => reader.append(fixture[0])).toThrow(/read-only/);
      expect(() => reader.compact({ before: '2100-01-01T00:00:00.000Z' })).toThrow(/read-only/);
    } finally {
      reader.close();
    }
  });

  it('reads a closed log read-only without changing it (#21)', () => {
    store.append(fixture);
    store.close();
    const reader = openEventStore(path, { readonly: true });
    try {
      expect(reader.replay(tasksProjection)).toEqual(expected);
    } finally {
      reader.close();
    }
    // Only SQLite's own sidecars may appear, beside the log.
    expect(readdirSync(dir).every((f) => /^events\.db(-wal|-shm)?$/.test(f))).toBe(true);
    store = openEventStore(path);
    expect(store.count()).toBe(30);
  });

  it('refuses to open a missing log read-only, and creates nothing (#21)', () => {
    const missing = join(dir, 'nope', 'events.db');
    expect(() => openEventStore(missing, { readonly: true })).toThrow();
    expect(() => statSync(join(dir, 'nope'))).toThrow();
  });

  it('replays identically when events arrive one at a time', () => {
    for (const e of fixture) store.append(e);
    expect(store.replay(tasksProjection)).toEqual(expected);
  });

  it('is idempotent on envelope id', () => {
    store.append(fixture);
    expect(store.append(fixture)).toEqual({ appended: 0, duplicates: 30 });
    expect(store.count()).toBe(30);
  });

  it('keeps fields this version does not know in the raw envelope', () => {
    store.append(fixture);
    const withExtra = store.query().find((e) => 'futureEnvelopeField' in e.raw);
    expect(withExtra?.raw.futureEnvelopeField).toBe('kept');
    expect(withExtra?.envelope).not.toHaveProperty('futureEnvelopeField');
  });

  it('filters by task, session, type prefix, sequence and limit', () => {
    store.append(fixture);
    expect(store.query({ taskId: 'task-43' }).map((e) => e.envelope.type)).toEqual([
      'task.created',
      'worker.started',
      'agent.usage',
      'task.status',
      'escalation.resolved',
    ]);
    expect(store.query({ sessionId: 'sess-2' })).toHaveLength(4);
    expect(store.query({ typePrefix: 'agent.usage' })).toHaveLength(4);
    expect(store.query({ typePrefix: 'agent' })).toHaveLength(12);
    expect(store.query({ typePrefix: 'agen' })).toHaveLength(0);
    const first = store.query({ limit: 2 });
    expect(first.map((e) => e.seq)).toEqual([1, 2]);
    expect(store.query({ afterSeq: 28 }).map((e) => e.seq)).toEqual([29, 30]);
  });

  it('rejects an invalid envelope and appends nothing from that batch', () => {
    const bad = { ...fixture[0], id: 'not-a-ulid' };
    expect(() => store.append([fixture[1], bad])).toThrow();
    expect(store.count()).toBe(0);
  });

  it('is append-only: UPDATE and DELETE fail outside compact()', () => {
    store.append(fixture);
    const raw = new Database(path);
    try {
      expect(() => raw.prepare(`UPDATE events SET type = 'x' WHERE seq = 1`).run()).toThrow(
        /append-only/,
      );
      expect(() => raw.prepare('DELETE FROM events WHERE seq = 1').run()).toThrow(/append-only/);
    } finally {
      raw.close();
    }
    expect(store.count()).toBe(30);
  });

  it('retention drops old transcript events but task state replays exactly', () => {
    store.append(fixture);
    const deleted = store.compact({ before: '2026-11-09T13:00:00.000Z' });
    expect(deleted).toBe(8);
    expect(store.query({ typePrefix: 'agent.message' })).toHaveLength(0);
    expect(store.query({ typePrefix: 'agent.usage' })).toHaveLength(4);
    expect(store.replay(tasksProjection)).toEqual(expected);
    // A compaction that deletes events is counted, for incremental readers (#342).
    expect(store.meta('compactions')).toBe('1');
    expect(store.compact({ before: '2026-11-09T13:00:00.000Z' })).toBe(0);
    expect(store.meta('compactions')).toBe('1');

    const raw = new Database(path);
    try {
      expect(() => raw.prepare('DELETE FROM events').run()).toThrow(/append-only/);
    } finally {
      raw.close();
    }
  });

  it('deletes every event of the tasks named, and nothing else, counted as a compaction (#334)', () => {
    store.append(fixture);
    const ids = [...new Set(fixture.map((e) => (e as { taskId?: string }).taskId))].filter(
      (t): t is string => t !== undefined,
    );
    const [gone, ...kept] = ids;
    expect(gone).toBeDefined();
    const before = store.query({ taskId: gone as string }).length;
    expect(store.compactTasks([])).toBe(0);
    expect(store.meta('compactions')).toBeUndefined();
    expect(store.compactTasks([gone as string, 'no-such-task'])).toBe(before);
    expect(store.query({ taskId: gone as string })).toHaveLength(0);
    expect(store.count()).toBe(30 - before);
    for (const t of kept) expect(store.query({ taskId: t }).length).toBeGreaterThan(0);
    expect(store.meta('compactions')).toBe('1');
    expect(store.compactTasks([gone as string])).toBe(0);
    expect(store.meta('compactions')).toBe('1');
    const reader = openEventStore(path, { readonly: true });
    try {
      expect(() => reader.compactTasks(['x'])).toThrow(/read-only/);
    } finally {
      reader.close();
    }
  });

  it('deletes the events of more tasks than SQLite binds parameters for, in one call (#334)', () => {
    // Over 32,766 (SQLite's default bound-parameter limit): the ids go as one JSON parameter.
    const n = 33_500;
    const ts = '2026-01-01T00:00:00.000Z';
    const ids = Array.from({ length: n }, (_, i) => `t${i}`);
    store.append(
      ids.map((taskId) => ({
        v: 1,
        id: newUlid(),
        ts,
        source: { kind: 'mini', id: 'mini' },
        taskId,
        type: 'task.status',
        data: { state: 'completed' },
      })),
    );
    expect(store.count()).toBe(n);
    // Every id but the last ten, and as many again that name no event.
    const gone = [...ids.slice(0, n - 10), ...ids.map((t) => `${t}-none`)];
    expect(gone.length).toBeGreaterThan(33_000);
    expect(store.compactTasks(gone)).toBe(n - 10);
    expect(store.count()).toBe(10);
    expect(store.query({}).map((e) => e.envelope.taskId)).toEqual(ids.slice(n - 10));
    expect(store.meta('compactions')).toBe('1');
  });

  it('keeps the worktree registry (workspace.*) through retention (#126)', () => {
    store.append({
      v: 1,
      id: '01J00000000000000000000W01',
      ts: '2026-01-01T00:00:00.000Z',
      source: { kind: 'mini', id: 'mini' },
      type: 'workspace.created',
      data: { workspaceId: 'w-1', workerId: 's-1', baseCommit: 'a'.repeat(40) },
    });
    store.compact({ before: '2100-01-01T00:00:00.000Z' });
    expect(store.query({ typePrefix: 'workspace' })).toHaveLength(1);
  });

  it('refuses a database with a newer schema version', () => {
    store.close();
    const raw = new Database(path);
    raw.prepare(`UPDATE meta SET value = '99' WHERE key = 'schema_version'`).run();
    raw.close();
    expect(() => openEventStore(path)).toThrow(/schema version 99/);
    store = openEventStore(join(dir, 'other.db'));
  });

  it('creates the DB directory with mode 0700, and defaults to a per-repo path outside the repo', () => {
    const nested = join(dir, 'state', 'abc', 'events.db');
    const s2 = openEventStore(nested);
    s2.close();
    expect(statSync(join(dir, 'state', 'abc')).mode & 0o777).toBe(0o700);
    const p = defaultEventDbPath('/src/api', join(dir, 'state'));
    expect(p).toBe(join(repoStateDir('/src/api', join(dir, 'state')), 'events.db'));
    expect(p).toBe(defaultEventDbPath('/src/api/', join(dir, 'state')));
    expect(p).not.toBe(defaultEventDbPath('/src/web', join(dir, 'state')));
    expect(p.startsWith(join(dir, 'state'))).toBe(true);
    expect(p.endsWith('events.db')).toBe(true);
  });
});

describe('log identity and caller meta (#24)', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'tacet-store-id-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('keeps its id across reopening, and a log made again gets a new one', () => {
    const path = join(dir, 'events.db');
    const first = openEventStore(path);
    const id = first.logId();
    expect(id).toMatch(/^[0-9a-f-]{36}$/);
    first.close();
    const again = openEventStore(path);
    expect(again.logId()).toBe(id);
    again.close();
    const reader = openEventStore(path, { readonly: true });
    expect(reader.logId()).toBe(id);
    reader.close();
    rmSync(path);
    const remade = openEventStore(path);
    expect(remade.logId()).not.toBe(id);
    remade.close();
  });

  it('keeps a caller value with the events in one transaction, under its own keys only', () => {
    const s = openEventStore(join(dir, 'events.db'));
    try {
      s.append(fixture.slice(0, 2), { meta: { 'x.cursor': 'a:2' } });
      expect(s.meta('x.cursor')).toBe('a:2');
      expect(s.count()).toBe(2);
      // A bad envelope rolls the cursor back with it.
      expect(() =>
        s.append([fixture[2], { nope: true }], { meta: { 'x.cursor': 'a:4' } }),
      ).toThrow();
      expect(s.meta('x.cursor')).toBe('a:2');
      expect(s.count()).toBe(2);
      expect(() => s.append([], { meta: { log_id: 'mine' } })).toThrow(/must start with "x."/);
      expect(s.meta('log_id')).toBe(s.logId());
    } finally {
      s.close();
    }
  });
});

describe('liveReplay (#342, #334)', () => {
  let store: EventStore;
  beforeEach(() => {
    store = openEventStore(':memory:');
  });
  afterEach(() => store.close());

  /** `tasksProjection`, counting the events it folds. */
  const counting = () => {
    const counter = { folded: 0 };
    const projection: Projection<TasksState> = {
      name: 'counting-tasks',
      initial: tasksProjection.initial,
      apply(state, e) {
        counter.folded += 1;
        return tasksProjection.apply(state, e);
      },
    };
    return { counter, projection };
  };

  it('folds only the events appended since the last call', () => {
    const { counter, projection } = counting();
    store.append(fixture.slice(0, 10));
    expect(liveReplay(store, projection)).toEqual(project(tasksProjection, envelopes.slice(0, 10)));
    expect(counter.folded).toBe(10);
    expect(liveReplay(store, projection)).toEqual(project(tasksProjection, envelopes.slice(0, 10)));
    expect(counter.folded).toBe(10);
    store.append(fixture.slice(10));
    expect(liveReplay(store, projection)).toEqual(expected);
    expect(counter.folded).toBe(30);
    // Kept per store: another store's state is its own.
    const other = openEventStore(':memory:');
    try {
      expect(liveReplay(other, projection)).toEqual(tasksProjection.initial());
    } finally {
      other.close();
    }
  });

  it('folds the whole log again after a compaction deleted events', () => {
    const { counter, projection } = counting();
    store.append(fixture);
    expect(liveReplay(store, projection)).toEqual(expected);
    expect(counter.folded).toBe(30);
    const kept = store.query({ taskId: 'task-43' }).length;
    const others = store.count() - store.query({ taskId: 'task-42' }).length;
    expect(store.compactTasks(['task-42'])).toBeGreaterThan(0);
    counter.folded = 0;
    const after = liveReplay(store, projection);
    expect(after).toEqual(store.replay(tasksProjection));
    expect(after.tasks['task-42']).toBeUndefined();
    expect(after.tasks['task-43']).toEqual(expected.tasks['task-43']);
    expect(kept).toBeGreaterThan(0);
    // The refold read every event left, once; then nothing more.
    expect(counter.folded).toBe(others);
    liveReplay(store, projection);
    expect(counter.folded).toBe(others);
    // And folds incrementally again from there.
    store.append({
      v: 1,
      id: newUlid(),
      ts: '2026-11-09T12:30:00.000Z',
      source: { kind: 'mini', id: 'mini' },
      taskId: 'task-43',
      type: 'task.status',
      data: { state: 'completed' },
    });
    expect(liveReplay(store, projection).tasks['task-43']?.state).toBe('completed');
    expect(counter.folded).toBe(others + 1);
    expect(liveReplay(store, projection)).toEqual(store.replay(tasksProjection));
  });
});
