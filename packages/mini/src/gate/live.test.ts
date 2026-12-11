import {
  Decision,
  Escalation,
  type EventEnvelope,
  newUlid,
  type Projection,
  tasksProjection,
} from '@tacet/core';
import { type EventStore, openEventStore } from '@tacet/core/node';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { escalationGate } from './escalation-gate.js';
import {
  deterministicGate,
  findPrecedent,
  gateIndex,
  normalizeQuestion,
  precedentKey,
} from './gate.js';
import { ledgerProjection, liveReplay } from './live.js';

const NOW = '2026-12-10T12:00:00.000Z';
const OLD = '2026-01-01T00:00:00.000Z';

let store: EventStore;
beforeEach(() => {
  store = openEventStore(':memory:');
});
afterEach(() => store.close());

function envelope(taskId: string, type: string, data: unknown, ts = NOW): EventEnvelope {
  return {
    v: 1,
    id: newUlid(),
    ts,
    source: { kind: 'mini', id: 'mini' },
    taskId,
    type,
    data,
  } as EventEnvelope;
}
function append(taskId: string, type: string, data: unknown, ts = NOW) {
  store.append(envelope(taskId, type, data, ts));
}
function created(id: string, parentId?: string) {
  append(id, 'task.created', {
    id,
    goal: 'G',
    acceptanceCriteria: ['A'],
    createdAt: NOW,
    ...(parentId ? { parentId } : {}),
  });
}
function raised(taskId: string, over: Partial<Escalation> = {}): Escalation {
  const x: Escalation = {
    id: newUlid(),
    taskId,
    sessionId: 'w',
    question: 'Which database?',
    urgency: 'normal',
    blockedWorkers: 0,
    status: 'pending',
    createdAt: NOW,
    reescalations: 0,
    ...over,
  };
  append(taskId, 'escalation.raised', x);
  return x;
}
function decided(taskId: string, escalationId: string | undefined, decision: string, over = {}) {
  const id = newUlid();
  append(taskId, 'decision.recorded', {
    id,
    ...(escalationId ? { escalationId } : {}),
    taskId,
    topic: 'T',
    decision,
    scope: 'task',
    source: 'user',
    decidedAt: NOW,
    ...over,
  });
  return id;
}

/** A store that counts the events its queries return, to show what a call reads. */
function counting(s: EventStore): {
  store: EventStore;
  read: () => number;
  seqs: () => number[];
} {
  let n = 0;
  let seen = new Set<number>();
  const wrapped: EventStore = {
    ...s,
    query: (filter) => {
      const r = s.query(filter);
      n += r.length;
      for (const e of r) seen.add(e.seq);
      return r;
    },
    replay: <S>(p: Projection<S>, filter?: Parameters<EventStore['replay']>[1]) => {
      const r = s.query(filter);
      n += r.length;
      for (const e of r) seen.add(e.seq);
      let state = p.initial();
      for (const e of r) state = p.apply(state, e.envelope);
      return state;
    },
  };
  return {
    store: wrapped,
    read: () => {
      const r = n;
      n = 0;
      seen = new Set();
      return r;
    },
    seqs: () => [...seen].sort((a, b) => a - b),
  };
}

describe('liveReplay (#342)', () => {
  it("gives the replay's state, folding only what was appended since the last call", () => {
    const c = counting(store);
    created('root');
    created('root/1', 'root');
    expect(liveReplay(c.store, tasksProjection)).toEqual(store.replay(tasksProjection));
    expect(c.read()).toBe(2);
    created('root/2', 'root');
    expect(liveReplay(c.store, tasksProjection)).toEqual(store.replay(tasksProjection));
    expect(c.read()).toBe(1);
    expect(liveReplay(c.store, tasksProjection)).toEqual(store.replay(tasksProjection));
    expect(c.read()).toBe(0);
  });

  it('keeps one state per store and projection', () => {
    const other = openEventStore(':memory:');
    try {
      created('root');
      expect(Object.keys(liveReplay(store, tasksProjection).tasks)).toEqual(['root']);
      expect(liveReplay(other, tasksProjection).tasks).toEqual({});
      expect(ledgerProjection(undefined)).toBe(ledgerProjection(undefined));
      const pricing = { 'm-1': { input_per_mtok: 1, output_per_mtok: 2 } };
      expect(ledgerProjection(pricing)).toBe(ledgerProjection(pricing));
      expect(ledgerProjection(pricing)).not.toBe(ledgerProjection(undefined));
    } finally {
      other.close();
    }
  });

  it('folds again from the start after a compaction deletes events', () => {
    const counter: Projection<number> = {
      name: 'count-status',
      initial: () => 0,
      apply: (n, e) => (e.type === 'agent.status' ? n + 1 : n),
    };
    append('root', 'agent.status', { t: 'status', state: 'running' }, OLD);
    append('root', 'agent.status', { t: 'status', state: 'running' });
    expect(liveReplay(store, counter)).toBe(2);
    expect(store.compact({ before: '2026-06-01T00:00:00.000Z' })).toBe(1);
    append('root', 'agent.status', { t: 'status', state: 'running' });
    expect(liveReplay(store, counter)).toBe(store.replay(counter));
    expect(liveReplay(store, counter)).toBe(2);
  });
});

/** The scan the index replaced, kept as the oracle: the same answer on any log. */
function scanPrecedent(s: EventStore, escalation: Escalation, repo?: string) {
  if (escalation.taskId === undefined) return undefined;
  const parent = new Map<string, string>();
  for (const e of s.query({ typePrefix: 'task.created' })) {
    const t = e.envelope.data as { id: string; parentId?: string };
    if (t.parentId !== undefined) parent.set(t.id, t.parentId);
  }
  const rootOf = (id: string) => {
    let at = id;
    for (let p = parent.get(at); p !== undefined; p = parent.get(at)) at = p;
    return at;
  };
  const asked = new Map<string, Escalation>();
  for (const e of s.query({ typePrefix: 'escalation.raised' })) {
    const x = Escalation.safeParse(e.envelope.data);
    if (x.success) asked.set(x.data.id, x.data);
  }
  const decisions: Decision[] = [];
  const superseded = new Set<string>();
  for (const e of s.query({ typePrefix: 'decision.recorded' })) {
    const d = Decision.safeParse(e.envelope.data);
    if (!d.success) continue;
    decisions.push(d.data);
    if (d.data.supersedes !== undefined) superseded.add(d.data.supersedes);
  }
  const root = rootOf(escalation.taskId);
  const key = precedentKey(escalation.question, escalation.options);
  for (const d of decisions.reverse()) {
    if (d.source !== 'user' || superseded.has(d.id) || d.escalationId === undefined) continue;
    if (repo !== undefined && d.repo !== undefined && d.repo !== repo) continue;
    if (!(d.scope === 'repo' || (d.taskId !== undefined && rootOf(d.taskId) === root))) continue;
    const a = asked.get(d.escalationId);
    if (!a || a.category !== undefined || a.sessionId === undefined || a.proposedDecision) continue;
    if (precedentKey(a.question, a.options) !== key) continue;
    let answer = d.decision;
    if (escalation.options && escalation.options.length > 0) {
      const option = escalation.options.find(
        (o) => normalizeQuestion(o) === normalizeQuestion(d.decision),
      );
      if (option === undefined) continue;
      answer = option;
    }
    return { answer, decisionId: d.id, escalationId: a.id };
  }
  return undefined;
}

describe('the gate index (#342)', () => {
  it("finds the scan's precedent on a mixed log, read between appends", () => {
    // A small deterministic generator, so a failure replays.
    let seed = 42;
    const rand = (n: number) => {
      seed = (seed * 1103515245 + 12345) % 2 ** 31;
      return seed % n;
    };
    const roots = ['r1', 'r2', 'r3'];
    for (const r of roots) {
      created(r);
      created(`${r}/1`, r);
    }
    const tasks = roots.flatMap((r) => [r, `${r}/1`]);
    const questions = ['Which database?', 'which DATABASE', 'Which cache?', 'Use tabs?'];
    const options = [undefined, ['SQLite', 'Postgres'], ['Postgres', 'sqlite']];
    const asked: Escalation[] = [];
    const decisions: string[] = [];
    for (let i = 0; i < 300; i++) {
      const task = tasks[rand(tasks.length)] as string;
      const kind = rand(10);
      if (kind < 4) {
        const opts = options[rand(options.length)];
        asked.push(
          raised(task, {
            question: questions[rand(questions.length)] as string,
            ...(opts ? { options: opts } : {}),
            ...(rand(6) === 0 ? { category: 'blocked' as const } : {}),
            ...(rand(8) === 0 ? { sessionId: undefined } : {}),
          }),
        );
      } else if (kind < 8 && asked.length > 0) {
        const x = asked[rand(asked.length)] as Escalation;
        const over = {
          ...(rand(4) === 0 ? { scope: 'repo' } : {}),
          ...(rand(5) === 0 ? { repo: rand(2) === 0 ? 'a' : 'b' } : {}),
          ...(rand(6) === 0 ? { source: 'worker' } : {}),
          ...(rand(7) === 0 && decisions.length > 0
            ? { supersedes: decisions[rand(decisions.length)] }
            : {}),
        };
        decisions.push(
          decided(task, x.id, ['SQLite', 'postgres', 'Redis'][rand(3)] as string, over),
        );
      } else if (kind === 8) {
        // An answer recorded before its question is raised: the scan still pairs them.
        const id = newUlid();
        decisions.push(decided(task, id, 'SQLite'));
        asked.push(raised(task, { id }));
      } else {
        created(`${task.split('/')[0]}/${i}`, task.split('/')[0]);
      }
      if (i % 30 === 29) {
        for (const t of ['r1', 'r1/1', 'r2']) {
          for (const q of questions) {
            for (const opts of options) {
              const x: Escalation = {
                id: newUlid(),
                taskId: t,
                sessionId: 'w',
                question: q,
                ...(opts ? { options: opts } : {}),
                urgency: 'normal',
                blockedWorkers: 0,
                status: 'pending',
                createdAt: NOW,
                reescalations: 0,
              };
              for (const repo of [undefined, 'a']) {
                const got = findPrecedent(store, x, repo);
                const want = scanPrecedent(store, x, repo);
                expect(
                  got && {
                    answer: got.answer,
                    decisionId: got.decision.id,
                    escalationId: got.escalationId,
                  },
                ).toEqual(want);
              }
            }
          }
        }
      }
    }
    expect(gateIndex(store).decisions.length).toBe(decisions.length);
  });

  it('takes a re-raised question and a superseding Decision into account on the next call', () => {
    created('root');
    const x = raised('root');
    const first = decided('root', x.id, 'SQLite');
    const ask = (question: string): Escalation => ({ ...x, id: newUlid(), question });
    expect(findPrecedent(store, ask('Which database?'))?.decision.id).toBe(first);
    // A newer user Decision supersedes it: no precedent left for that question.
    decided('root', undefined, 'Postgres', { supersedes: first });
    expect(findPrecedent(store, ask('Which database?'))).toBeUndefined();
    const second = decided('root', x.id, 'Postgres');
    expect(findPrecedent(store, ask('Which database?'))?.decision.id).toBe(second);
    // The same escalation raised again under another question moves its answers with it.
    append('root', 'escalation.raised', { ...x, question: 'Which cache?' });
    expect(findPrecedent(store, ask('Which database?'))).toBeUndefined();
    expect(findPrecedent(store, ask('Which cache?'))?.decision.id).toBe(second);
    // And as the Mini-conductor's own escalation, it is no precedent at all.
    append('root', 'escalation.raised', { ...x, question: 'Which cache?', category: 'blocked' });
    expect(findPrecedent(store, ask('Which cache?'))).toBeUndefined();
  });

  it('reads only what was appended since its last call on the reasoning path too', async () => {
    append('root', 'task.created', {
      id: 'root',
      goal: 'G',
      acceptanceCriteria: ['A'],
      createdAt: NOW,
      budget: { usd: 10 },
    });
    created('root/1', 'root');
    const batch: EventEnvelope[] = [];
    for (let i = 0; i < 10_000; i++) {
      batch.push(envelope('root', 'agent.status', { t: 'status', state: 'running' }));
    }
    store.append(batch);
    const earlier = raised('root', { question: 'Which database engine to use here?' });
    decided('root', earlier.id, 'SQLite for the database engine', { topic: 'database engine' });
    const c = counting(store);
    let reasoned = 0;
    const gate = escalationGate({
      store: c.store,
      config: { escalation: { autonomy: 'high' }, budget: { per_task_usd: 5 } },
      reasoner: {
        reason: async () => {
          reasoned++;
          return {
            verdict: {
              verdict: 'answer',
              answer: 'yes',
              rationale: 'r',
              cites: [],
              alwaysAsk: false,
            },
            usage: { inputTokens: 1, outputTokens: 1 },
          };
        },
      },
      aside: async (_taskId, _label, fn) =>
        fn({ marker: 'm', signal: new AbortController().signal, charge: () => {} }),
      timeoutMs: () => 30_000,
      budgetSpent: () => false,
    });
    const ask = (): Escalation => ({
      id: newUlid(),
      taskId: 'root/1',
      sessionId: 'w',
      question: 'Use the database engine cache?',
      options: ['yes', 'no'],
      urgency: 'normal',
      blockedWorkers: 0,
      status: 'pending',
      createdAt: NOW,
      reescalations: 0,
    });
    const binding = { workerSessionId: 'w', taskId: 'root/1' };
    expect(await gate(ask(), binding)).toMatchObject({ source: 'mini', answer: 'yes' });
    expect(c.read()).toBeGreaterThan(10_000);
    append('root/1', 'agent.usage', {
      t: 'usage',
      source: 'reported',
      inputTokens: 1,
      outputTokens: 1,
      costUsd: 1,
    });
    expect(await gate(ask(), binding)).toMatchObject({ source: 'mini', answer: 'yes' });
    // The one new event, once for each index it is folded into, and nothing older.
    expect(c.seqs()).toEqual([store.lastSeq()]);
    expect(c.read()).toBeLessThanOrEqual(3);
    expect(reasoned).toBe(2);
  });

  it('reads only what was appended since its last call, on a log of 100k events', async () => {
    created('root');
    const first = raised('root');
    decided('root', first.id, 'SQLite');
    const batch: EventEnvelope[] = [];
    for (let i = 0; i < 100_000; i++) {
      batch.push(envelope('root', 'agent.status', { t: 'status', state: 'running' }));
    }
    store.append(batch);
    const c = counting(store);
    const gate = deterministicGate({ store: c.store });
    const ask = (question: string): Escalation => ({
      id: newUlid(),
      taskId: 'root',
      sessionId: 'w',
      question,
      urgency: 'normal',
      blockedWorkers: 0,
      status: 'pending',
      createdAt: NOW,
      reescalations: 0,
    });
    const binding = { workerSessionId: 'w', taskId: 'root' };
    expect((await gate(ask('Which database?'), binding))?.answer).toBe('SQLite');
    expect(c.read()).toBeGreaterThan(100_000);
    // Then one question and its answer are appended: the next call reads those two.
    const second = raised('root', { question: 'Which cache?' });
    decided('root', second.id, 'Redis');
    expect((await gate(ask('Which cache?'), binding))?.answer).toBe('Redis');
    expect(c.read()).toBe(2);
    expect(await gate(ask('Use tabs?'), binding)).toBeUndefined();
    expect(c.read()).toBe(0);
  }, 60_000);
});
