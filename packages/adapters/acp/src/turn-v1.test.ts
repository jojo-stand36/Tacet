import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { PermissionOption, SessionUpdate, StopReason } from '@agentclientprotocol/sdk';
import {
  type AgentEvent,
  BUILTIN_PRICES,
  costLedgerProjection,
  type EventEnvelope,
  project,
} from '@tacet/core';
import { describe, expect, it } from 'vitest';
import {
  approvalChoices,
  newTurnState,
  permissionOutcome,
  startTurn,
  stopState,
  turnUsage,
  updateToEvents,
} from './turn-v1.js';

/**
 * The v1 prompt-turn mappings against transcripts recorded from the real Gemini CLI 0.67.0
 * (docs/adapters/spikes/63-gemini): a tool call answered with allow, with reject, and cancelled.
 */
type Obj = Record<string, unknown>;
type Line = {
  dir: '>>' | '<<';
  msg: { method?: string; id?: unknown; params?: Obj; result?: Obj };
};
const transcript = (name: string): Line[] =>
  readFileSync(
    join(import.meta.dirname, '..', 'test', 'fixtures', `gemini-0.67.0-acp-${name}.jsonl`),
    'utf8',
  )
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l) as Line);

/** Replay a transcript's turn through the mappings, answering permissions with `kind`. */
function replay(name: string, kind: 'allow_once' | 'reject' | 'cancel') {
  const lines = transcript(name);
  const st = newTurnState();
  const events = lines
    .filter((l) => l.dir === '<<' && l.msg.method === 'session/update')
    .flatMap((l) => updateToEvents(l.msg.params?.update as SessionUpdate, st));
  const ask = lines.find((l) => l.msg.method === 'session/request_permission');
  const options = ask?.msg.params?.options as PermissionOption[];
  const recordedReply = lines.find((l) => l.dir === '>>' && l.msg.id === ask?.msg.id)?.msg.result;
  const response = lines.at(-1)?.msg.result as { stopReason: StopReason };
  return {
    events,
    options,
    ours: permissionOutcome(options, { kind, persist: false }),
    recorded: recordedReply?.outcome,
    end: stopState(response.stopReason),
    usage: turnUsage(response, st),
  };
}

describe('ACP v1 prompt turn (recorded Gemini CLI 0.67.0 transcripts)', () => {
  it('allow: answers proceed_once; the tool runs and the turn ends idle', () => {
    const r = replay('allow_once', 'allow_once');
    expect(r.ours).toEqual(r.recorded);
    expect(r.ours).toEqual({ outcome: 'selected', optionId: 'proceed_once' });
    expect(approvalChoices(r.options)).toEqual(['allow_once', 'allow_always', 'reject', 'cancel']);
    const call = r.events.find((e) => e.t === 'tool.call');
    expect(call).toMatchObject({ t: 'tool.call', name: 'execute' });
    expect(r.events.filter((e) => e.t === 'tool.result')).toEqual([
      { t: 'tool.result', id: (call as { id: string }).id, ok: true },
    ]);
    expect(r.events.filter((e) => e.t === 'message.delta')).toEqual([
      { t: 'message.delta', text: 'Tool finished.' },
    ]);
    expect(r.events.filter((e) => e.t === 'usage')[0]).toMatchObject({
      contextUsed: 128,
      contextMax: 1048576,
      source: 'reported',
    });
    expect(r.end).toEqual({ state: 'idle' });
    expect(r.usage).toMatchObject({ inputTokens: 240, outputTokens: 16, contextMax: 1048576 });
    // Gemini names no model in `_meta` (#418): its usage maps as before, with none.
    expect([...r.events.filter((e) => e.t === 'usage'), r.usage]).not.toContainEqual(
      expect.objectContaining({ model: expect.anything() }),
    );
  });

  it('reject: answers Gemini’s reject option, whose id is `cancel`; the tool fails', () => {
    const r = replay('reject_once', 'reject');
    expect(r.ours).toEqual(r.recorded);
    expect(r.ours).toEqual({ outcome: 'selected', optionId: 'cancel' });
    expect(r.events.filter((e) => e.t === 'tool.result')).toMatchObject([{ ok: false }]);
    expect(r.end).toEqual({ state: 'idle' });
  });

  it('cancel: answers cancelled; the turn ends cancelled, not as an error', () => {
    const r = replay('cancel', 'cancel');
    expect(r.ours).toEqual(r.recorded);
    expect(r.ours).toEqual({ outcome: 'cancelled' });
    expect(r.end).toEqual({ state: 'cancelled' });
    // And the client did send session/cancel before answering, as the spec requires.
    const lines = transcript('cancel');
    const cancelAt = lines.findIndex((l) => l.dir === '>>' && l.msg.method === 'session/cancel');
    const answerAt = lines.findIndex((l) => l.dir === '>>' && l.msg.result?.outcome !== undefined);
    expect(cancelAt).toBeGreaterThan(-1);
    expect(cancelAt).toBeLessThan(answerAt);
  });

  it('refuses rather than allows when the agent offers no option of the asked kind', () => {
    const onlyAllow: PermissionOption[] = [{ optionId: 'a', name: 'Allow', kind: 'allow_once' }];
    expect(permissionOutcome(onlyAllow, { kind: 'reject', persist: false })).toEqual({
      outcome: 'cancelled',
    });
    expect(permissionOutcome(onlyAllow, { kind: 'allow_always', persist: false })).toEqual({
      outcome: 'selected',
      optionId: 'a',
    });
    expect(approvalChoices(onlyAllow)).toEqual(['allow_once', 'cancel']);
  });

  it('reports a finished tool once, and a USD cost total as deltas', () => {
    const st = newTurnState();
    const done = {
      sessionUpdate: 'tool_call_update',
      toolCallId: 't1',
      status: 'completed',
    } as SessionUpdate;
    expect(updateToEvents(done, st)).toHaveLength(1);
    expect(updateToEvents(done, st)).toHaveLength(0);
    const usage = (amount: number) =>
      updateToEvents(
        {
          sessionUpdate: 'usage_update',
          used: 10,
          size: 100,
          cost: { amount, currency: 'USD' },
        } as SessionUpdate,
        st,
      )[0];
    expect(usage(0.5)).toMatchObject({ costUsd: 0.5 });
    expect(usage(0.75)).toMatchObject({ costUsd: 0.25 });
    expect(stopState('max_tokens')).toEqual({ state: 'idle', message: 'turn ended: max_tokens' });
    expect(turnUsage({ stopReason: 'end_turn' }, newTurnState())).toBeUndefined();
  });

  it('adds the draft cache counts to the input and names them (#355)', () => {
    // As claude-agent-acp 0.101.0 sends them: Anthropic's `input_tokens`, which leaves the cache
    // out, and the cache reads and writes beside it.
    const r = {
      stopReason: 'end_turn',
      usage: {
        inputTokens: 5,
        outputTokens: 7,
        cachedReadTokens: 900,
        cachedWriteTokens: 95,
        totalTokens: 1007,
      },
    } as unknown as Parameters<typeof turnUsage>[0];
    expect(turnUsage(r, newTurnState())).toMatchObject({
      inputTokens: 1000,
      outputTokens: 7,
      cacheReadTokens: 900,
      cacheWriteTokens: 95,
    });
    // As Gemini CLI 0.67.0 sends them: its `promptTokenCount`, cache included, and a total of
    // input plus output. The cache is already in the input.
    const gemini = {
      stopReason: 'end_turn',
      usage: { inputTokens: 1000, outputTokens: 7, cachedReadTokens: 900, totalTokens: 1007 },
    } as unknown as Parameters<typeof turnUsage>[0];
    expect(turnUsage(gemini, newTurnState())).toMatchObject({
      inputTokens: 1000,
      outputTokens: 7,
      cacheReadTokens: 900,
    });
    // No total: taken as already in the input, and never more cache than input.
    const odd = {
      stopReason: 'end_turn',
      usage: { inputTokens: 10, outputTokens: 1, cachedReadTokens: 50 },
    } as unknown as Parameters<typeof turnUsage>[0];
    expect(turnUsage(odd, newTurnState())).toMatchObject({ inputTokens: 10, cacheReadTokens: 10 });
    // Without them, nothing changes.
    const plain = {
      stopReason: 'end_turn',
      usage: { inputTokens: 5, outputTokens: 7, totalTokens: 12 },
    } as unknown as Parameters<typeof turnUsage>[0];
    expect(turnUsage(plain, newTurnState())).not.toHaveProperty('cacheReadTokens');
  });
});

/**
 * claude-agent-acp's usage as it sends it: two turns recorded from the pinned 0.101.0 against the
 * mock Messages API (the `vendor-acp.conformance.test.ts` setup, a session started with no model),
 * on 2026-12-31. Kept: the prompts, the `usage_update` and message chunks, and the prompt responses.
 */
describe('claude-agent-acp 0.101.0 usage (recorded)', () => {
  const lines = readFileSync(
    join(import.meta.dirname, '..', 'test', 'fixtures', 'claude-agent-acp-0.101.0-usage.jsonl'),
    'utf8',
  )
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l) as Line);

  /** Each turn's events, as the adapter emits them: its updates, then the response's counts. */
  function turns() {
    // As the adapter makes it for `CLAUDE_ACP_AGENT`, which sets `costCoversTurnUsage`.
    const st = newTurnState({ costCoversTurnUsage: true });
    const out: ReturnType<typeof updateToEvents>[] = [];
    let cur: ReturnType<typeof updateToEvents> = [];
    for (const l of lines) {
      if (l.msg.method === 'session/prompt') startTurn(st);
      else if (l.msg.method === 'session/update') {
        cur.push(...updateToEvents(l.msg.params?.update as SessionUpdate, st));
      } else if (l.dir === '<<' && l.msg.result) {
        const u = turnUsage(l.msg.result as unknown as Parameters<typeof turnUsage>[0], st);
        if (u) cur.push(u);
        out.push(cur);
        cur = [];
      }
    }
    return out;
  }

  it('names the model from `_meta["_claude/model"]` on every usage event (#418)', () => {
    const all = turns();
    expect(all).toHaveLength(2);
    for (const events of all) {
      const usage = events.filter((e) => e.t === 'usage');
      expect(usage.length).toBeGreaterThan(0);
      for (const u of usage) expect(u).toMatchObject({ model: 'claude-opus-5-5' });
      // The prompt response's token counts, which name no model of their own, carry it too.
      expect(usage.at(-1)).toMatchObject({
        inputTokens: 100,
        outputTokens: 10,
        model: 'claude-opus-5-5',
      });
    }
  });

  it('marks the token counts that follow a turn’s reported cost as covered (#420)', () => {
    const all = turns();
    for (const events of all) {
      const usage = events.filter((e) => e.t === 'usage');
      // The cost comes first, at the turn's result; the response's counts after it, covered.
      const cost = usage.findIndex((u) => u.t === 'usage' && (u.costUsd ?? 0) > 0);
      const tokens = usage.findIndex((u) => u.t === 'usage' && u.inputTokens > 0);
      expect(cost).toBeGreaterThanOrEqual(0);
      expect(tokens).toBeGreaterThan(cost);
      expect(usage[tokens]).toMatchObject({ inputTokens: 100, outputTokens: 10, costUsd: 0 });
    }
    // The deltas of the session total, 0.0006 then 0.001215.
    const costs = all.map((events) =>
      events.reduce((sum, e) => sum + (e.t === 'usage' ? (e.costUsd ?? 0) : 0), 0),
    );
    expect(costs[0]).toBeCloseTo(0.0006, 9);
    expect(costs[1]).toBeCloseTo(0.000615, 9);
  });

  /** The ledger over the recorded turns, as one Worker session on task T. */
  function ledgerOf(events: AgentEvent[], model?: string) {
    let seq = 0;
    const env = (type: string, data: unknown): EventEnvelope => ({
      v: 1,
      id: `01J${String(++seq).padStart(23, '0')}`,
      ts: '2026-12-31T06:30:00.000Z',
      source: { kind: 'adapter', id: 'acp:claude-acp' },
      type,
      data,
      taskId: 'T/1',
      sessionId: 'W1',
    });
    return project(costLedgerProjection(BUILTIN_PRICES), [
      env('worker.started', { sessionId: 'W1', ...(model ? { model } : {}) }),
      ...events.filter((e) => e.t === 'usage').map((e) => env('agent.usage', e)),
    ]);
  }

  it('counts each turn’s cost once in the ledger, the last turn included (#420)', () => {
    const events = turns().flat();
    // With no model (Claude Code's default) and with a priced one: the same reported total.
    for (const model of [undefined, 'claude-opus-5-5']) {
      const l = ledgerOf(events, model);
      expect(l.tasks.T, String(model)).toEqual({
        usd: 0.001215,
        estimatedUsd: 0,
        unpricedTokens: 0,
        unpricedModels: [],
      });
      expect(l.provisional).toEqual({});
    }
    // Control: without the covered mark, the last turn's tokens stay priced on top of the cost.
    const unmarked = events.map((e) => {
      if (e.t !== 'usage' || e.inputTokens === 0) return e;
      const { costUsd: _covered, ...rest } = e;
      return rest;
    });
    const l = ledgerOf(unmarked);
    expect(l.tasks.T?.usd).toBeGreaterThan(0.001215);
    expect(l.tasks.T?.estimatedUsd).toBeGreaterThan(0);
  });

  it('leaves a turn that reported no cost to be priced, until a later cost (#420)', () => {
    const st = newTurnState({ costCoversTurnUsage: true });
    const r = {
      stopReason: 'end_turn',
      usage: { inputTokens: 5, outputTokens: 7, totalTokens: 12 },
    } as unknown as Parameters<typeof turnUsage>[0];
    const cost = (amount: number) =>
      updateToEvents(
        {
          sessionUpdate: 'usage_update',
          used: 1,
          size: 10,
          cost: { amount, currency: 'USD' },
        } as SessionUpdate,
        st,
      )[0];
    startTurn(st);
    expect(turnUsage(r, st)).not.toHaveProperty('costUsd');
    startTurn(st);
    expect(cost(0.5)).toMatchObject({ costUsd: 0.5 });
    expect(turnUsage(r, st)).toMatchObject({ costUsd: 0 });
    // The mark is the turn's: the next turn's counts, with no cost of their own, are not covered.
    startTurn(st);
    expect(turnUsage(r, st)).not.toHaveProperty('costUsd');
    // A total that did not grow is still a report that covers the turn.
    startTurn(st);
    expect(cost(0.5)).toMatchObject({ costUsd: 0 });
    expect(turnUsage(r, st)).toMatchObject({ costUsd: 0 });
    // An agent whose order is not known to be claude-agent-acp's: never marked, always priced.
    const other = newTurnState();
    startTurn(other);
    updateToEvents(
      { sessionUpdate: 'usage_update', used: 1, size: 10, cost: { amount: 1, currency: 'USD' } },
      other,
    );
    expect(turnUsage(r, other)).not.toHaveProperty('costUsd');
  });

  it('keeps the model for the turn, and ignores one that is not a string', () => {
    const st = newTurnState();
    const update = (meta?: unknown) =>
      updateToEvents(
        { sessionUpdate: 'usage_update', used: 1, size: 10, _meta: meta } as SessionUpdate,
        st,
      )[0];
    expect(update()).not.toHaveProperty('model');
    expect(update({ '_claude/model': 'claude-sonnet-5-5' })).toMatchObject({
      model: 'claude-sonnet-5-5',
    });
    // An update without it, or with one that is no model id, keeps the last one named.
    expect(update({ '_claude/origin': { kind: 'human' } })).toMatchObject({
      model: 'claude-sonnet-5-5',
    });
    expect(update({ '_claude/model': 7 })).toMatchObject({ model: 'claude-sonnet-5-5' });
    expect(update({ '_claude/model': '' })).toMatchObject({ model: 'claude-sonnet-5-5' });
    expect(update(null)).toMatchObject({ model: 'claude-sonnet-5-5' });
    // A later model replaces it (a model switch).
    expect(update({ '_claude/model': 'claude-opus-5-5' })).toMatchObject({
      model: 'claude-opus-5-5',
    });
    const r = {
      stopReason: 'end_turn',
      usage: { inputTokens: 5, outputTokens: 7, totalTokens: 12 },
    } as unknown as Parameters<typeof turnUsage>[0];
    expect(turnUsage(r, st)).toMatchObject({ model: 'claude-opus-5-5' });
    expect(turnUsage(r, newTurnState())).not.toHaveProperty('model');
    // The next turn names its own: one that names none falls back to the session's model.
    startTurn(st);
    expect(turnUsage(r, st)).not.toHaveProperty('model');
    expect(update()).not.toHaveProperty('model');
    // And the rest of the turn state stays.
    expect(update()).toMatchObject({ contextUsed: 1, contextMax: 10 });
  });
});
