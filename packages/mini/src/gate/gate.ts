import {
  type AutonomyLevel,
  Decision,
  Escalation,
  lowerAutonomy,
  type Projection,
  type TacetConfig,
  Task,
} from '@tacet/core';
import type { EventStore } from '@tacet/core/node';
import type { EscalationGate } from '../mcp/backend.js';
import { liveReplay } from './live.js';

/**
 * The deterministic part of the escalation gate (#25, ADR-004 A, C, E): an exact precedent of the
 * user's own, never `always_ask`, never `blocking`. The Mini-conductor's own reasoning (ADR-004 B)
 * comes later, behind the same `EscalationGate`.
 */

/**
 * A question as precedent compares it (ADR-004 A): Unicode NFKC, case-folded, punctuation
 * dropped, and runs of space collapsed. Symbols (`<`, `>=`, `+`, ...) are kept: they change what a
 * question asks.
 */
export function normalizeQuestion(text: string): string {
  return text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/\p{P}+/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
}

/** The exact-match key of a question and its options, sorted (ADR-004 A). Context is not in it. */
export function precedentKey(question: string, options?: readonly string[]): string {
  return JSON.stringify([
    normalizeQuestion(question),
    [...(options ?? [])].map(normalizeQuestion).sort(),
  ]);
}

/** Filler words an `always_ask` entry may carry that never have to appear (ADR-004 C). */
const FILLER = new Set(['a', 'an', 'the', 'and', 'or', 'to', 'of', 'anything', 'touching']);

/**
 * Words for `always_ask`: split on anything but letters, digits, `/`, `.` and `-`, lower-cased,
 * and with leading and trailing `.` and `-` trimmed, so a word that ends a sentence ("prod.") or
 * an ellipsis is still the word.
 */
function words(text: string): string[] {
  return text
    .normalize('NFKC')
    .toLowerCase()
    .split(/[^\p{L}\p{N}/.-]+/u)
    .map((w) => w.replace(/^[.-]+|[.-]+$/gu, ''))
    .filter((w) => w.length > 0);
}

/**
 * Whether the text's word `have` is the entry's word `need`: the same word, or, for a path entry
 * (one with a `/`), a path under it, so `/infra` covers `/infra/main.tf`. This only widens what
 * reaches the user.
 */
function covers(need: string, have: string): boolean {
  if (have === need) return true;
  if (!need.includes('/')) return false;
  return have.startsWith(need.endsWith('/') ? need : `${need}/`);
}

/**
 * The first `always_ask` entry the escalation matches, if any (ADR-004 C): one whose words, filler
 * dropped, all appear among the words of the question, its context or its options (a path entry
 * also covers the paths under it). An entry of filler alone matches nothing.
 */
export function alwaysAskMatch(
  entries: readonly string[],
  escalation: Pick<Escalation, 'question' | 'context' | 'options'>,
): string | undefined {
  const have = [
    ...new Set(
      words(
        [escalation.question, escalation.context ?? '', ...(escalation.options ?? [])].join(' '),
      ),
    ),
  ];
  return entries.find((entry) => {
    const need = words(entry).filter((w) => !FILLER.has(w));
    return need.length > 0 && need.every((n) => have.some((h) => covers(n, h)));
  });
}

/**
 * What the gate and the Worker tools read from the log, kept up to date incrementally (#342):
 * each task's parent and root task autonomy (`task.created`), the escalations raised, and the
 * Decisions recorded, with the Decisions superseded and the Worker questions by precedent key.
 * Built by `liveReplay` from `gateIndexProjection`; read it, never change it.
 */
export interface GateIndex {
  /** A task's `parentId`, by the last `task.created` that gave it one. */
  parent: Map<string, string>;
  /** A task's own `autonomy`, by its first `task.created` (filed under that task) that set one. */
  autonomy: Map<string, AutonomyLevel>;
  /** Escalations by id, the last `escalation.raised` of each. */
  raised: Map<string, Escalation>;
  /** Every Decision recorded, in log order. */
  decisions: Decision[];
  /** Ids of Decisions any Decision supersedes. */
  superseded: Set<string>;
  /** Positions in `decisions` of the user's Decisions that answer an escalation, by its id. */
  answers: Map<string, number[]>;
  /** A Worker question's precedent key, by escalation id (only Workers' own questions). */
  keyOf: Map<string, string>;
  /** Worker questions' escalation ids, by precedent key. */
  byKey: Map<string, Set<string>>;
}

/** Whether `type` is `prefix` or a dotted sub-type of it, as `EventFilter.typePrefix` matches. */
function isType(type: string, prefix: string): boolean {
  return type === prefix || type.startsWith(`${prefix}.`);
}

/** Whether an escalation is a Worker's own question through `escalate` (ADR-004 A). */
function workerQuestion(x: Escalation): boolean {
  // A Worker's `escalate` sets no category and always names its session.
  return x.category === undefined && x.sessionId !== undefined && x.proposedDecision === undefined;
}

/**
 * The fold behind `GateIndex`. It changes its state in place, which is safe because only
 * `liveReplay` holds one, and stays deterministic: the same events give the same index.
 */
export const gateIndexProjection: Projection<GateIndex> = {
  name: 'gate-index',
  initial: () => ({
    parent: new Map(),
    autonomy: new Map(),
    raised: new Map(),
    decisions: [],
    superseded: new Set(),
    answers: new Map(),
    keyOf: new Map(),
    byKey: new Map(),
  }),
  apply(s, e) {
    if (isType(e.type, 'task.created')) {
      const t = Task.safeParse(e.data);
      if (!t.success) return s;
      if (t.data.parentId !== undefined) s.parent.set(t.data.id, t.data.parentId);
      if (e.taskId === t.data.id && t.data.autonomy !== undefined && !s.autonomy.has(t.data.id)) {
        s.autonomy.set(t.data.id, t.data.autonomy);
      }
    } else if (isType(e.type, 'escalation.raised')) {
      const x = Escalation.safeParse(e.data);
      if (!x.success) return s;
      s.raised.set(x.data.id, x.data);
      const was = s.keyOf.get(x.data.id);
      if (was !== undefined) {
        s.byKey.get(was)?.delete(x.data.id);
        s.keyOf.delete(x.data.id);
      }
      if (workerQuestion(x.data)) {
        const key = precedentKey(x.data.question, x.data.options);
        s.keyOf.set(x.data.id, key);
        let ids = s.byKey.get(key);
        if (!ids) {
          ids = new Set();
          s.byKey.set(key, ids);
        }
        ids.add(x.data.id);
      }
    } else if (isType(e.type, 'decision.recorded')) {
      const d = Decision.safeParse(e.data);
      if (!d.success) return s;
      const at = s.decisions.push(d.data) - 1;
      // Whoever supersedes a Decision: superseding only ever removes precedent, and a Worker
      // cannot set `supersedes` through Tacet's tools.
      if (d.data.supersedes !== undefined) s.superseded.add(d.data.supersedes);
      if (d.data.source === 'user' && d.data.escalationId !== undefined) {
        const list = s.answers.get(d.data.escalationId);
        if (list) list.push(at);
        else s.answers.set(d.data.escalationId, [at]);
      }
    }
    return s;
  },
};

/** The store's `GateIndex`, with the events appended since the last call folded in (#342). */
export function gateIndex(store: EventStore): GateIndex {
  return liveReplay(store, gateIndexProjection);
}

/**
 * The autonomy the gate works at for `taskId` (ADR-004 B): the config's (merged so that only the
 * user raises it), lowered by its root task's own `autonomy` when that is lower.
 */
export function effectiveAutonomy(
  store: EventStore,
  config: TacetConfig,
  taskId: string,
): AutonomyLevel {
  const configured: AutonomyLevel = config.escalation?.autonomy ?? 'medium';
  const own = gateIndex(store).autonomy.get(rootTasks(store)(taskId));
  return own !== undefined ? lowerAutonomy(configured, own) : configured;
}

/**
 * Each task's root: itself, or the top of its `parentId` chain, as `task.created` has it. The
 * function reads the live index, so a task created after it was made is found too.
 */
export function rootTasks(store: EventStore): (taskId: string) => string {
  return rootOfIn(gateIndex(store));
}

/** `rootTasks` over an index already read. */
export function rootOfIn(index: GateIndex): (taskId: string) => string {
  const { parent } = index;
  return (taskId) => {
    let at = taskId;
    // A cycle cannot come from Tacet's own writes; stop at one anyway.
    const seen = new Set<string>();
    for (let p = parent.get(at); p !== undefined && !seen.has(p); p = parent.get(at)) {
      seen.add(at);
      at = p;
    }
    return at;
  };
}

/** What an exact precedent gives: the answer, and the Decision and escalation it came from. */
export interface Precedent {
  answer: string;
  decision: Decision;
  escalationId: string;
}

/**
 * The newest exact precedent for `escalation` (ADR-004 A): a Decision of the user's (`source:
 * user`), not superseded, of scope `repo` or of a task with the same root task, recorded for an
 * escalation whose question and options have the same key. When the new question has options,
 * the decision must be one of them, and the answer is that option as the new question spells it.
 * Only answers to questions Workers asked through `escalate` are precedent: never approval
 * requests (the user's verdict on a proposal) nor the Mini-conductor's own escalations (a blocked
 * Worker, a merge conflict), whose answers are about that situation, not a Worker's question. A
 * Decision of another repo never is (ADR-004 A). It looks only at the Decisions answering
 * questions with the same key, from the incremental index (#342).
 */
export function findPrecedent(
  store: EventStore,
  escalation: Escalation,
  repo?: string,
): Precedent | undefined {
  if (escalation.taskId === undefined) return undefined;
  const index = gateIndex(store);
  const key = precedentKey(escalation.question, escalation.options);
  const asked = index.byKey.get(key);
  if (!asked || asked.size === 0) return undefined;
  // The user's answers to those questions, newest first, as the log has them.
  const positions = [...asked].flatMap((id) => index.answers.get(id) ?? []).sort((a, b) => b - a);
  const rootOf = rootOfIn(index);
  const root = rootOf(escalation.taskId);
  for (const at of positions) {
    const d = index.decisions[at];
    if (d === undefined || d.escalationId === undefined || index.superseded.has(d.id)) continue;
    if (repo !== undefined && d.repo !== undefined && d.repo !== repo) continue;
    const inScope = d.scope === 'repo' || (d.taskId !== undefined && rootOf(d.taskId) === root);
    if (!inScope) continue;
    let answer = d.decision;
    if (escalation.options && escalation.options.length > 0) {
      const want = normalizeQuestion(d.decision);
      const option = escalation.options.find((o) => normalizeQuestion(o) === want);
      if (option === undefined) continue;
      answer = option;
    }
    return { answer, decision: d, escalationId: d.escalationId };
  }
  return undefined;
}

/**
 * Whether the escalation always goes to the user, whatever precedent or reasoning would say
 * (ADR-004 B, C, E): `blocking` urgency, an approval request, or an `always_ask` match.
 */
export function forUser(escalation: Escalation, alwaysAsk: readonly string[]): boolean {
  if (escalation.urgency === 'blocking') return true;
  if (escalation.category === 'decision' || escalation.proposedDecision !== undefined) return true;
  return alwaysAskMatch(alwaysAsk, escalation) !== undefined;
}

export interface DeterministicGateOptions {
  store: EventStore;
  /** `escalation.always_ask` from the merged config. */
  alwaysAsk?: readonly string[];
  /** The repo id, so another repo's Decisions are never precedent. */
  repo?: string;
}

/**
 * The escalation gate without a model (ADR-004): answers only with an exact precedent of the
 * user's, at every autonomy level and every urgency but `blocking`. `blocking` questions, approval
 * requests and `always_ask` matches are left to the user. It reads the log synchronously, which the
 * backend's time limit cannot bound, so it reads only what was appended since its last call
 * (#342); it yields once first, so the call is asynchronous.
 */
export function deterministicGate(o: DeterministicGateOptions): EscalationGate {
  return async (escalation) => {
    await Promise.resolve();
    if (forUser(escalation, o.alwaysAsk ?? [])) return undefined;
    const p = findPrecedent(o.store, escalation, o.repo);
    if (!p) return undefined;
    return {
      answer: p.answer,
      source: 'precedent',
      rationale: `The user answered the same question before (escalation ${p.escalationId}, decision ${p.decision.id}).`,
    };
  };
}
