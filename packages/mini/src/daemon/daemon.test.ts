import { spawn } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  BUILTIN_PRICES,
  costLedgerProjection,
  type Decision,
  type EventEnvelope,
  escalationStats,
  newUlid,
  type PolicyRule,
  ProfileRefusedError,
  type SessionOptions,
  type TacetConfig,
  tasksProjection,
} from '@tacet/core';
import {
  type EventStore,
  isProcessRunning,
  markedProcesses,
  newWorkerMarker,
  type OrphanProbe,
  openEventStore,
  WORKER_MARKER_VAR,
} from '@tacet/core/node';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { deterministicGate } from '../gate/gate.js';
import { EventLogBackend } from '../mcp/backend.js';
import {
  cancelStopped,
  forgetUnpriced,
  isApproval,
  isOwnMcpTool,
  isYes,
  MiniConductor,
  type MiniConductorOptions,
  miniLockHolder,
  parseUsd,
  VERIFY_CODEX_WORKERS,
} from './daemon.js';
import { AdapterPlanner, parseProposal, SingleStepPlanner } from './planner.js';
import {
  type Integrator,
  PlanFailed,
  type Planner,
  type ProposedSubtask,
  type ReviewContext,
  type Reviewer,
  type ReviewResult,
  type Verifier,
  type VerifyContext,
  type WorkerMcp,
} from './ports.js';
import {
  type Script,
  ScriptedAdapter,
  ScriptedTerminalAdapter,
  TempWorkspaces,
} from './testing.js';

const CONFIG: TacetConfig = {
  tiers: { worker: { adapter: 'fake', model: 'cheap' }, review: { adapter: 'other', model: 'x' } },
  workers: { max: 4, max_attempts: 2 },
  verify: [],
};

/** Behaviour keyed by markers in the sub-task goal (the prompt contains it). */
const script = (input: string): Script => {
  if (input.includes('[fail]')) return { do: 'error', message: 'boom' };
  if (input.includes('[hold]')) return { do: 'hold' };
  if (input.includes('[approval]')) return { do: 'approval' };
  if (input.includes('[mcp-claude]')) return { do: 'approval', toolName: 'mcp__tacet__escalate' };
  if (input.includes('[mcp-other]')) return { do: 'approval', toolName: 'mcp__evil__run' };
  if (input.includes('[mcp-codex]')) {
    return { do: 'approval', toolName: 'mcp_elicitation', grant: { serverName: 'tacet' } };
  }
  if (input.includes('[mcp-spoof1]')) return { do: 'approval', toolName: 'mcp__tacet___run' };
  if (input.includes('[mcp-spoof2]')) return { do: 'approval', toolName: 'mcp__tacet__x__run' };
  return { do: 'reply', text: `Did: ${input.split('\n')[0]}` };
};

class FixedPlanner implements Planner {
  constructor(readonly subtasks: ProposedSubtask[]) {}
  async plan() {
    return { subtasks: this.subtasks, rationale: 'fixed', planner: { adapter: 'test' } };
  }
}

let dir: string;
let store: EventStore;
let ws: TempWorkspaces;
let fake: ScriptedAdapter;
let other: ScriptedAdapter;
let revoked: string[];
let minted: string[];
const daemons: MiniConductor[] = [];

const mcp: WorkerMcp = {
  workerConfig: (b) => {
    minted.push(b.workerSessionId);
    return {
      config: {
        name: 'tacet',
        url: 'http://127.0.0.1:1/mcp',
        // One token per Worker session, so a test can tell which minting a session got.
        headers: { authorization: `Bearer token-for-${b.workerSessionId}` },
      },
      revoke: () => revoked.push(b.workerSessionId),
    };
  },
};

function make(over: Partial<MiniConductorOptions> = {}): MiniConductor {
  const d = new MiniConductor({
    store,
    config: CONFIG,
    adapters: {
      fake: { adapter: fake, authRoute: 'api_key' },
      other: { adapter: other, authRoute: 'api_key' },
    },
    workspaces: ws,
    planner: new SingleStepPlanner(),
    mcp,
    lockPath: join(dir, 'mini.lock'),
    pollMs: 20,
    ...over,
  });
  daemons.push(d);
  return d;
}

const types = (taskId?: string) =>
  store.query(taskId ? { taskId } : {}).map((e) => e.envelope.type);
const tasks = () => store.replay(tasksProjection).tasks;
const ofType = (type: string, taskId?: string) =>
  store
    .query({ typePrefix: type, ...(taskId ? { taskId } : {}) })
    .map((e) => e.envelope)
    .filter((e) => e.type === type);

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'tacet-mini-daemon-'));
  store = openEventStore(':memory:');
  ws = new TempWorkspaces();
  fake = new ScriptedAdapter('fake', script);
  other = new ScriptedAdapter('other', script);
  revoked = [];
  minted = [];
});

afterEach(async () => {
  for (const d of daemons.splice(0)) await d.stop().catch(() => {});
  store.close();
  ws.dispose();
  rmSync(dir, { recursive: true, force: true });
});

describe('MiniConductor', () => {
  describe('review (#19)', () => {
    const COMMIT = 'c'.repeat(40);
    /** Every turn's end integrates a commit, so there is something to review. */
    const integrator: Integrator = {
      integrate: async (subtaskId) => ({ commit: COMMIT, ref: `refs/heads/tacet/${subtaskId}` }),
      combine: async () => undefined,
      publish: async (taskId) => `refs/heads/tacet/result/${taskId}`,
    };
    const REVIEW: TacetConfig = {
      ...CONFIG,
      tiers: {
        worker: { adapter: 'fake', model: 'cheap' },
        review: { adapter: 'other', model: 'x', cross_vendor: false },
      },
      review: { enabled: true },
      workers: { ...CONFIG.workers, max_attempts: 1, verify_fix_attempts: 1 },
    };
    /** A reviewer that answers from `results`, in turn, recording what it was given. */
    function scriptedReviewer(results: ReviewResult['status'][]) {
      const calls: ReviewContext[] = [];
      const reviewer: Reviewer = {
        async review(_task, ctx) {
          calls.push(ctx);
          const status = results[Math.min(calls.length - 1, results.length - 1)] ?? 'passed';
          return {
            status,
            adapter: 'other',
            model: 'x',
            sessionId: `rev-${calls.length}`,
            findings:
              status === 'failed'
                ? [{ severity: 'blocker', file: 'a.ts', line: 2, message: 'wrong answer' }]
                : [{ severity: 'minor', message: 'style' }],
            ...(status === 'error' ? { notes: 'the reviewer timed out' } : {}),
            usage: { inputTokens: 10, outputTokens: 2, model: 'x' },
          };
        },
      };
      return { reviewer, calls };
    }
    const reviews = () =>
      ofType('worker.review').map(
        (e) => e.data as { round: number; status: string; sessionId: string; blockers: number },
      );
    const result = (id: string) =>
      ofType('task.result', `${id}/1`).map(
        (e) =>
          e.data as {
            outcome: string;
            verification: {
              status: string;
              notes?: string;
              review?: { status: string; blocking: number };
            };
          },
      );

    it("completes approved work, recording the verdict and the reviewer's usage", async () => {
      const { reviewer, calls } = scriptedReviewer(['passed']);
      const d = make({ config: REVIEW, reviewer, integrator });
      await d.start();
      const id = d.submit({ goal: 'Do it', acceptanceCriteria: ['ok'], priority: 'p1' });
      await d.settled();
      expect(tasks()[id]?.state).toBe('completed');
      expect(calls).toHaveLength(1);
      expect(calls[0]?.commit).toBe(COMMIT);
      // No checkout is made for it (it gets the change in its prompt), and it has a marker of its
      // own.
      expect(ws.created).toHaveLength(1);
      expect(calls[0]?.marker).toMatch(/\S/);
      expect(reviews()).toEqual([
        expect.objectContaining({ round: 0, status: 'passed', blockers: 0, minors: 1 }),
      ]);
      expect(JSON.stringify(ofType('worker.review'))).not.toContain('style');
      expect(result(id)[0]?.verification).toMatchObject({
        status: 'passed',
        review: { status: 'passed', adapter: 'other', blocking: 0 },
      });
      expect(ofType('agent.usage', `${id}/1`).length).toBeGreaterThan(0);
    });

    it('sends blocking findings back to the same session, then completes', async () => {
      const { reviewer } = scriptedReviewer(['failed', 'passed']);
      const d = make({ config: REVIEW, reviewer, integrator });
      await d.start();
      const id = d.submit({ goal: 'Do it', acceptanceCriteria: ['ok'], priority: 'p1' });
      await d.settled();
      expect(tasks()[id]?.state).toBe('completed');
      expect(fake.sessions).toHaveLength(1);
      const fix = fake.sessions[0]?.inputs.at(-1) ?? '';
      expect(fix).toMatch(/^Review failed:/);
      expect(fix).toContain('[blocker] a.ts:2: wrong answer');
      expect(reviews().map((r) => [r.round, r.status])).toEqual([
        [0, 'failed'],
        [1, 'passed'],
      ]);
    });

    it('caps review rounds without verify commands, and fails the attempt with the findings', async () => {
      const { reviewer, calls } = scriptedReviewer(['failed']);
      const d = make({ config: REVIEW, reviewer, integrator });
      await d.start();
      const id = d.submit({ goal: 'Do it', acceptanceCriteria: ['ok'], priority: 'p1' });
      await d.settled();
      expect(tasks()[`${id}/1`]?.state).toBe('failed');
      // One check, one fix round (verify_fix_attempts: 1), then the attempt fails.
      expect(calls).toHaveLength(2);
      const r = result(id)[0];
      expect(r?.outcome).toBe('failed');
      expect(r?.verification.status).toBe('failed');
      expect(r?.verification.review).toMatchObject({ status: 'failed', blocking: 1 });
      expect(r?.verification.notes).toBe(
        'Review requested changes: 1 blocking finding(s), 0 minor.',
      );
      expect(Object.keys(r?.verification ?? {})).not.toContain('feedback');
    });

    it('keeps the findings out of every event: only the Worker sees them (coordinator requirement)', async () => {
      const SECRET = 'sk-ant-reviewfinding0123456789';
      const TEXT = 'FINDING-TEXT-7f3a';
      const reviewer: Reviewer = {
        async review() {
          return {
            status: 'failed',
            adapter: 'other',
            findings: [
              {
                severity: 'blocker',
                file: 'secret/path.ts',
                line: 9,
                message: `${TEXT} leaks ${SECRET}`,
              },
              { severity: 'minor', message: `${TEXT} minor` },
            ],
          };
        },
      };
      const d = make({ config: REVIEW, reviewer, integrator });
      await d.start();
      const id = d.submit({ goal: 'Do it', acceptanceCriteria: ['ok'], priority: 'p1' });
      await d.settled();
      expect(tasks()[`${id}/1`]?.state).toBe('failed');
      // The Worker got them, redacted.
      const fix = fake.sessions[0]?.inputs.find((x) => x.startsWith('Review failed')) ?? '';
      expect(fix).toContain(TEXT);
      expect(fix).toContain('secret/path.ts:9');
      expect(fix).not.toContain(SECRET);
      // Nothing in the log carries their text, the file they name, or the secret: counts only.
      const log = JSON.stringify(store.query({}).map((e) => e.envelope));
      expect(log).not.toContain(TEXT);
      expect(log).not.toContain('secret/path.ts');
      expect(log).not.toContain(SECRET);
      expect(reviews()[0]).toMatchObject({ blockers: 1, majors: 0, minors: 1 });
      expect(JSON.stringify(d.errors)).not.toContain(TEXT);
    });

    it('does not review work whose commands failed', async () => {
      const { reviewer, calls } = scriptedReviewer(['passed']);
      const verifier: Verifier = {
        async verify(_t, _w, ctx) {
          ctx.onCommand?.({ command: 'pnpm test', status: 'failed', exitCode: 1, durationMs: 1 });
          return {
            status: 'failed',
            commands: ['pnpm test'],
            notes: 'red',
            feedback: 'tests failed',
          };
        },
      };
      const d = make({
        config: { ...REVIEW, verify: ['pnpm test'] },
        reviewer,
        verifier,
        integrator,
      });
      await d.start();
      const id = d.submit({ goal: 'Do it', acceptanceCriteria: ['ok'], priority: 'p1' });
      await d.settled();
      expect(tasks()[`${id}/1`]?.state).toBe('failed');
      expect(calls).toHaveLength(0);
    });

    it('leaves the work partial when the reviewer gives no verdict', async () => {
      const { reviewer } = scriptedReviewer(['error']);
      const d = make({ config: REVIEW, reviewer, integrator });
      await d.start();
      const id = d.submit({ goal: 'Do it', acceptanceCriteria: ['ok'], priority: 'p1' });
      await d.settled();
      expect(tasks()[id]?.state).toBe('completed');
      expect(result(id)[0]?.verification).toMatchObject({
        status: 'partial',
        notes: 'Review did not finish: the reviewer timed out.',
        review: { status: 'error' },
      });
    });

    it('reviews a commit whatever the sub-task kind (review, explore)', async () => {
      const { reviewer, calls } = scriptedReviewer(['passed']);
      const d = make({
        config: REVIEW,
        reviewer,
        integrator,
        planner: new FixedPlanner([
          { key: 'r', goal: 'Review it', acceptanceCriteria: ['ok'], kind: 'review' },
          { key: 'e', goal: 'Explore it', acceptanceCriteria: ['ok'], kind: 'explore' },
        ]),
      });
      await d.start();
      const id = d.submit({ goal: 'Do it', acceptanceCriteria: ['ok'], priority: 'p1' });
      await d.settled();
      expect(tasks()[id]?.state).toBe('completed');
      // The planner chooses the kind: a code-writing "explore" sub-task gets no pass on it.
      expect(calls).toHaveLength(2);
    });

    it('has nothing to review when no commit was integrated', async () => {
      const { reviewer, calls } = scriptedReviewer(['failed']);
      const d = make({ config: REVIEW, reviewer });
      await d.start();
      const id = d.submit({ goal: 'Do it', acceptanceCriteria: ['ok'], priority: 'p1' });
      await d.settled();
      expect(tasks()[id]?.state).toBe('completed');
      expect(calls).toHaveLength(0);
    });

    it('aborts a review in progress when the Mini-conductor stops, its marker recorded meanwhile', async () => {
      let fileHadIt = false;
      let aborted = false;
      let marker = '';
      const reviewer: Reviewer = {
        review: (_t, ctx) =>
          new Promise((resolve) => {
            marker = ctx.marker;
            fileHadIt = readFileSync(`${join(dir, 'mini.lock')}.workers`, 'utf8').includes(
              ctx.marker,
            );
            ctx.signal.addEventListener('abort', () => {
              aborted = true;
              resolve({
                status: 'error',
                adapter: 'other',
                findings: [],
                notes: 'the review was stopped',
              });
            });
          }),
      };
      const d = make({ config: REVIEW, reviewer, integrator });
      await d.start();
      d.submit({ goal: 'Do it', acceptanceCriteria: ['ok'], priority: 'p1' });
      await expect.poll(() => fileHadIt).toBe(true);
      await d.stop();
      expect(aborted).toBe(true);
      expect(readFileSync(`${join(dir, 'mini.lock')}.workers`, 'utf8')).not.toContain(marker);
      // A stopped review judged nothing: no verdict recorded, so the restart keeps its fix round.
      expect(reviews()).toEqual([]);
    });

    it('refuses to start with review on and no reviewer, or a reviewer of the same vendor', () => {
      expect(() => make({ config: REVIEW })).toThrow(/no reviewer was given/);
      const { reviewer } = scriptedReviewer(['passed']);
      expect(() =>
        make({
          config: {
            ...REVIEW,
            tiers: {
              worker: { adapter: 'fake', model: 'cheap', vendor: 'anthropic' },
              review: { adapter: 'other', model: 'x', vendor: 'anthropic' },
            },
          },
          reviewer,
        }),
      ).toThrow(/runs anthropic models like the Worker/);
    });
  });

  describe('verification (#19)', () => {
    const VERIFY: TacetConfig = {
      ...CONFIG,
      verify: ['pnpm test'],
      workers: { ...CONFIG.workers, verify_fix_attempts: 1 },
    };
    /** A verifier that answers from `results`, in turn, recording what it was given. */
    function scripted(results: ('passed' | 'failed')[]) {
      const calls: VerifyContext[] = [];
      const verifier: Verifier = {
        async verify(_task, _ws, ctx) {
          calls.push(ctx);
          const status = results[Math.min(calls.length - 1, results.length - 1)] ?? 'passed';
          ctx.onCommand?.({
            command: 'pnpm test',
            status,
            exitCode: status === 'passed' ? 0 : 1,
            durationMs: 5,
          });
          return status === 'failed'
            ? {
                status,
                commands: ['pnpm test'],
                notes: 'tests failed',
                feedback: `Verification failed (call ${calls.length}).`,
              }
            : { status, commands: ['pnpm test'] };
        },
      };
      return { verifier, calls };
    }
    const verifications = () =>
      ofType('worker.verification').map(
        (e) => e.data as { round: number; status: string; sessionId: string },
      );

    it('records what a verify sweep ended without a marker, or could not end (#367)', async () => {
      const verifier: Verifier = {
        async verify(_task, _ws, ctx) {
          ctx.onCommand?.({ command: 'pnpm test', status: 'passed', exitCode: 0, durationMs: 5 });
          ctx.onLeftovers?.({ orphans: [{ pid: 4242, command: '/bin/sleep 600' }], left: [77] });
          return { status: 'passed', commands: ['pnpm test'] };
        },
      };
      const d = make({ config: VERIFY, verifier });
      await d.start();
      const id = d.submit({ goal: 'Do it', acceptanceCriteria: ['tests pass'] });
      await d.settled();
      expect(tasks()[id]?.state).toBe('completed');
      const problems = ofType('maintenance.problem').map((e) => ({
        taskId: e.taskId,
        ...(e.data as { op: string; message: string; workspaceId?: string }),
      }));
      expect(problems).toEqual([
        expect.objectContaining({
          taskId: `${id}/1`,
          op: 'workers',
          message: expect.stringMatching(
            /^ended pid 4242 \(\/bin\/sleep 600\), which a `verify` command left/,
          ),
          workspaceId: expect.any(String),
        }),
        expect.objectContaining({
          taskId: `${id}/1`,
          op: 'workers',
          message: 'processes a `verify` command started still running after SIGKILL: 77',
        }),
      ]);
    });

    it('sends a failure back to the same session to fix, then completes', async () => {
      const { verifier, calls } = scripted(['failed', 'passed']);
      const d = make({ config: VERIFY, verifier });
      await d.start();
      const id = d.submit({ goal: 'Do it', acceptanceCriteria: ['tests pass'], priority: 'p1' });
      await d.settled();
      expect(tasks()[id]?.state).toBe('completed');
      expect(fake.sessions).toHaveLength(1);
      expect(fake.sessions[0]?.inputs.at(-1)).toBe('Verification failed (call 1).');
      expect(calls).toHaveLength(2);
      expect(verifications().map((v) => [v.round, v.status])).toEqual([
        [0, 'failed'],
        [1, 'passed'],
      ]);
      // Rounds go to the log; a failed round is not a failed attempt.
      expect(
        ofType('task.result', `${id}/1`).map((e) => (e.data as { outcome: string }).outcome),
      ).toEqual(['completed']);
    });

    it('fails the attempt once its fix rounds are used, and retries afresh', async () => {
      const { verifier } = scripted(['failed']);
      const d = make({
        config: { ...VERIFY, workers: { ...VERIFY.workers, max_attempts: 2 } },
        verifier,
      });
      await d.start();
      const id = d.submit({ goal: 'Do it', acceptanceCriteria: ['tests pass'], priority: 'p1' });
      await d.settled();
      expect(tasks()[`${id}/1`]?.state).toBe('failed');
      // Two attempts (sessions), each with one fix round: two checks each.
      expect(fake.sessions).toHaveLength(2);
      for (const s of fake.sessions) {
        expect(s.inputs.filter((x) => x.startsWith('Verification failed'))).toHaveLength(1);
      }
      const bySession = Map.groupBy(verifications(), (v) => v.sessionId);
      expect([...bySession.values()].map((vs) => vs.map((v) => v.round))).toEqual([
        [0, 1],
        [0, 1],
      ]);
      const results = ofType('task.result', `${id}/1`).map(
        (e) => e.data as { outcome: string; verification: { notes?: string } },
      );
      expect(results.map((r) => r.outcome)).toEqual(['failed', 'failed']);
      expect(results[0]?.verification.notes).toBe('tests failed');
      // The feedback meant for the Worker never goes up (review B2).
      for (const e of ofType('task.result', `${id}/1`)) {
        expect(Object.keys((e.data as { verification: object }).verification)).not.toContain(
          'feedback',
        );
      }
      // The fresh attempt is told why the last one failed (review S3).
      expect(fake.sessions[1]?.inputs[0]).toContain('Verification of that attempt: tests failed');
    });

    it('keeps the fix-round budget across a restart in the middle of a fix (review S2)', async () => {
      const { verifier } = scripted(['failed']);
      // The fix turn holds, so the Mini-conductor restarts while the Worker is fixing.
      fake = new ScriptedAdapter('fake', (input) =>
        input.startsWith('Verification failed') ? { do: 'hold' } : script(input),
      );
      const RETRY = { ...VERIFY, workers: { ...VERIFY.workers, max_attempts: 2 } };
      const d1 = make({ config: RETRY, verifier });
      await d1.start();
      const id = d1.submit({ goal: 'Do it', acceptanceCriteria: ['tests pass'], priority: 'p1' });
      await expect
        .poll(() => fake.sessions[0]?.inputs.some((x) => x.startsWith('Verification failed')))
        .toBe(true);
      await d1.stop();
      fake = new ScriptedAdapter('fake', (input) =>
        input.startsWith('The Mini-conductor restarted')
          ? { do: 'reply', text: 'fixed' }
          : script(input),
      );
      const d2 = make({ config: RETRY, verifier });
      await d2.start();
      await d2.settled();
      // One fix round in all (verify_fix_attempts: 1): the resumed session's failure fails the
      // attempt instead of buying another round.
      const resumed = fake.sessions.find((s) => s.opts.resume);
      expect(resumed).toBeDefined();
      expect(resumed?.inputs.filter((x) => x.startsWith('Verification failed'))).toEqual([]);
      expect(
        ofType('task.result', `${id}/1`).map((e) => (e.data as { outcome: string }).outcome)[0],
      ).toBe('failed');
      // The next attempt reuses the checkout but not the spent budget (re-review S2).
      const retry = fake.sessions.find((s) => s !== resumed && !s.opts.resume);
      expect(retry?.inputs.filter((x) => x.startsWith('Verification failed'))).toHaveLength(1);
    });

    it('records the process marker while it runs, and stops a run when the Mini-conductor stops', async () => {
      let markerSeen: string | undefined;
      let fileHadIt = false;
      let aborted = false;
      const verifier: Verifier = {
        verify: (_task, _ws, ctx) =>
          new Promise((resolve) => {
            markerSeen = ctx.marker;
            fileHadIt = readFileSync(`${join(dir, 'mini.lock')}.workers`, 'utf8').includes(
              ctx.marker,
            );
            ctx.signal.addEventListener('abort', () => {
              aborted = true;
              resolve({ status: 'not_run', commands: ['pnpm test'] });
            });
          }),
      };
      const d = make({ config: VERIFY, verifier });
      await d.start();
      d.submit({ goal: 'Do it', acceptanceCriteria: ['tests pass'], priority: 'p1' });
      await expect.poll(() => markerSeen).toBeDefined();
      expect(fileHadIt).toBe(true);
      await d.stop();
      expect(aborted).toBe(true);
      // Stopped, not failed: nothing counts against the sub-task, and the marker is dropped.
      expect(ofType('task.result')).toEqual([]);
      expect(readFileSync(`${join(dir, 'mini.lock')}.workers`, 'utf8')).not.toContain(markerSeen);
    });

    it('does not verify Codex Workers until the sandbox decision, and says so', async () => {
      expect(VERIFY_CODEX_WORKERS).toBe(false);
      const { verifier, calls } = scripted(['passed']);
      const codex = new ScriptedAdapter('codex-app-server', script);
      const d = make({
        config: {
          ...VERIFY,
          tiers: { ...CONFIG.tiers, worker: { adapter: 'codex-app-server', model: 'm' } },
        },
        adapters: {
          'codex-app-server': { adapter: codex, authRoute: 'api_key' },
          other: { adapter: other, authRoute: 'api_key' },
        },
        verifier,
      });
      await d.start();
      const id = d.submit({ goal: 'Do it', acceptanceCriteria: ['tests pass'], priority: 'p1' });
      await d.settled();
      expect(calls).toHaveLength(0);
      const result = ofType('task.result', `${id}/1`)[0]?.data as {
        verification: { status: string; notes?: string };
      };
      expect(result.verification).toMatchObject({
        status: 'not_run',
        notes: 'codex verify pending sandbox decision',
      });
    });
  });

  it('plans, runs sub-tasks in dependency order, and rolls the result up', async () => {
    const d = make({
      planner: new FixedPlanner([
        { key: 'api', goal: 'Write the API', acceptanceCriteria: ['compiles'] },
        { key: 'ui', goal: 'Write the UI', acceptanceCriteria: ['renders'], dependsOn: ['api'] },
        { key: 'docs', goal: 'Write the docs', acceptanceCriteria: ['exists'] },
        {
          key: 'review',
          goal: 'Review it',
          acceptanceCriteria: ['checked'],
          kind: 'review',
          dependsOn: ['ui', 'docs'],
        },
      ]),
    });
    await d.start();
    const id = d.submit({
      goal: 'Ship the feature',
      acceptanceCriteria: ['works'],
      priority: 'p1',
    });
    await d.settled();

    const all = tasks();
    expect(all[id]?.state).toBe('completed');
    expect(all[id]?.result?.outcome).toBe('completed');
    for (const n of [1, 2, 3, 4]) expect(all[`${id}/${n}`]?.state).toBe('completed');
    // The planned task carries the dependency graph; sub-tasks point at their parent.
    expect(all[id]?.plan?.map((p) => p.dependsOn)).toEqual([
      [],
      [`${id}/1`],
      [],
      [`${id}/2`, `${id}/3`],
    ]);
    expect(all[`${id}/2`]?.task.parentId).toBe(id);
    // ui started only after api completed; review only after ui and docs.
    const log = store.query({}).map((e) => e.envelope);
    const at = (pred: (e: EventEnvelope) => boolean) => log.findIndex(pred);
    const completedAt = (t: string) =>
      at(
        (e) =>
          e.taskId === t &&
          e.type === 'task.status' &&
          (e.data as { state: string }).state === 'completed',
      );
    const startedAt = (t: string) => at((e) => e.taskId === t && e.type === 'worker.started');
    expect(startedAt(`${id}/2`)).toBeGreaterThan(completedAt(`${id}/1`));
    expect(startedAt(`${id}/4`)).toBeGreaterThan(completedAt(`${id}/2`));
    expect(startedAt(`${id}/4`)).toBeGreaterThan(completedAt(`${id}/3`));
    // The review ran on the review tier's adapter (another vendor), the rest on the worker tier.
    expect(other.sessions).toHaveLength(1);
    expect(fake.sessions).toHaveLength(3);
    // Every Worker got its own MCP token, revoked when it ended; Workers were told their task.
    expect(revoked.sort()).toEqual(minted.sort());
    expect(fake.sessions[0]?.opts.mcpServers?.[0]?.url).toBe('http://127.0.0.1:1/mcp');
    expect(fake.sessions[0]?.inputs[0]).toContain('Sub-task: Write the API');
    // Streamed text is stored as one coalesced event per message, not one per delta.
    const texts = ofType('agent.message.delta', `${id}/1`).map(
      (e) => (e.data as { text: string }).text,
    );
    expect(texts).toEqual(['Did: Sub-task: Write the API']);
    // Worker lifecycle: started → vendor session → ended (finished), with a result.
    expect(types(`${id}/1`)).toEqual(
      expect.arrayContaining([
        'worker.started',
        'worker.vendor_session',
        'worker.ended',
        'task.result',
      ]),
    );
    expect(ofType('worker.ended', `${id}/1`)[0]?.data).toMatchObject({ reason: 'finished' });
    expect(d.errors).toEqual([]);
  });

  it('keeps to the capacity limits', async () => {
    const d = make({
      config: { ...CONFIG, workers: { max: 2, max_attempts: 2 } },
      planner: new FixedPlanner(
        ['a', 'b', 'c', 'd', 'e'].map((k) => ({
          key: k,
          goal: `do ${k}`,
          acceptanceCriteria: ['ok'],
        })),
      ),
    });
    await d.start();
    const id = d.submit({ goal: 'many', acceptanceCriteria: ['ok'] });
    await d.settled();
    expect(tasks()[id]?.state).toBe('completed');
    expect(fake.maxConcurrent).toBe(2);
  });

  it('applies a per-adapter cap', async () => {
    const d = make({
      config: { ...CONFIG, workers: { max: 4, per_adapter: { fake: 1 }, max_attempts: 2 } },
      planner: new FixedPlanner(
        ['a', 'b', 'c'].map((k) => ({ key: k, goal: `do ${k}`, acceptanceCriteria: ['ok'] })),
      ),
    });
    await d.start();
    d.submit({ goal: 'many', acceptanceCriteria: ['ok'] });
    await d.settled();
    expect(fake.maxConcurrent).toBe(1);
  });

  it('retries a failed Worker, then fails the sub-task and everything behind it', async () => {
    let first = true;
    fake = new ScriptedAdapter('fake', (input) => {
      if (input.includes('flaky') && first) {
        first = false;
        return { do: 'error', message: 'transient' };
      }
      return script(input);
    });
    const d = make({
      planner: new FixedPlanner([
        { key: 'flaky', goal: 'flaky step', acceptanceCriteria: ['ok'] },
        { key: 'bad', goal: 'bad step [fail]', acceptanceCriteria: ['ok'] },
        { key: 'after', goal: 'after bad', acceptanceCriteria: ['ok'], dependsOn: ['bad'] },
      ]),
    });
    await d.start();
    const id = d.submit({ goal: 'mixed', acceptanceCriteria: ['ok'] });
    await d.settled();
    const all = tasks();
    expect(all[`${id}/1`]?.state).toBe('completed');
    expect(
      ofType('worker.started', `${id}/1`).map((e) => (e.data as { attempt: number }).attempt),
    ).toEqual([1, 2]);
    // The retry continued in the same checkout.
    expect(
      new Set(
        ofType('worker.started', `${id}/1`).map(
          (e) => (e.data as { workspaceId: string }).workspaceId,
        ),
      ).size,
    ).toBe(1);
    expect(all[`${id}/2`]?.state).toBe('failed');
    expect(ofType('worker.started', `${id}/2`)).toHaveLength(2);
    expect(all[`${id}/3`]?.state).toBe('failed');
    expect(ofType('worker.started', `${id}/3`)).toHaveLength(0);
    expect(all[id]?.state).toBe('failed');
    expect(all[id]?.result?.outcome).toBe('failed');
  });

  it('chooses each session profile within the tier bounds and logs it as worker.profile (#110)', async () => {
    let first = true;
    fake = new ScriptedAdapter('fake', (input) => {
      if (input.includes('flaky') && first) {
        first = false;
        return { do: 'error', message: 'transient' };
      }
      return script(input);
    });
    const d = make({
      config: {
        ...CONFIG,
        tiers: {
          worker: {
            adapter: 'fake',
            model: 'cheap',
            effort: 'medium',
            max_effort: 'high',
            escalate_effort_on_retry: true,
            max_context_window: 1_000_000,
          },
        },
      },
      planner: new FixedPlanner([
        { key: 'flaky', goal: 'flaky step', acceptanceCriteria: ['ok'] },
        { key: 'read', goal: 'one long read', acceptanceCriteria: ['ok'], indivisible: true },
      ]),
    });
    await d.start();
    const id = d.submit({ goal: 'profiles', acceptanceCriteria: ['ok'] });
    await d.settled();
    expect(tasks()[id]?.state).toBe('completed');
    const opts = (goal: string) =>
      fake.sessions
        .filter((x) => x.inputs.some((i) => i.includes(goal)))
        .map(({ opts: o }) => ({
          model: o.model,
          effort: o.effort,
          contextWindow: o.contextWindow,
        }));
    // The retry runs one effort level higher; only the indivisible sub-task gets the large window.
    expect(opts('flaky step')).toEqual([
      { model: 'cheap', effort: 'medium', contextWindow: undefined },
      { model: 'cheap', effort: 'high', contextWindow: undefined },
    ]);
    expect(opts('one long read')).toEqual([
      { model: 'cheap', effort: 'medium', contextWindow: 1_000_000 },
    ]);
    // Every session has its profile, with the reasons, in the log, after its worker.started.
    const profiles = ofType('worker.profile', `${id}/2`);
    expect(profiles).toHaveLength(1);
    expect(profiles[0]?.data).toMatchObject({
      contextWindow: 1_000_000,
      reasons: { contextWindow: expect.stringMatching(/cannot be handed off cleanly/) },
    });
    expect(
      ofType('worker.profile', `${id}/1`).map((e) => (e.data as { effort: string }).effort),
    ).toEqual(['medium', 'high']);
  });

  it('raises no effort and opens no larger window with little budget left, and logs why (#356)', async () => {
    let first = true;
    fake = new ScriptedAdapter('fake', (input) => {
      if (input.includes('flaky') && first) {
        first = false;
        return { do: 'error', message: 'transient' };
      }
      return script(input);
    });
    const plan = new FixedPlanner([
      { key: 'flaky', goal: 'flaky step', acceptanceCriteria: ['ok'] },
      { key: 'read', goal: 'one long read', acceptanceCriteria: ['ok'], indivisible: true },
    ]);
    const d = make({
      config: {
        ...CONFIG,
        tiers: {
          worker: {
            adapter: 'fake',
            model: 'cheap',
            effort: 'medium',
            max_effort: 'high',
            escalate_effort_on_retry: true,
            max_context_window: 1_000_000,
          },
        },
        budget: { per_task_usd: 10 },
      },
      // The planner spent $9 of the task's $10.
      planner: {
        plan: async () => ({
          ...(await plan.plan()),
          usage: { inputTokens: 1, outputTokens: 1, costUsd: 9 },
        }),
      },
    });
    await d.start();
    const id = d.submit({ goal: 'profiles', acceptanceCriteria: ['ok'] });
    await d.settled();
    expect(tasks()[id]?.state).toBe('completed');
    const profiles = (sub: string) =>
      ofType('worker.profile', `${id}/${sub}`).map(
        (e) =>
          e.data as {
            effort?: string;
            contextWindow?: number;
            reasons: { effort: string; contextWindow: string };
          },
      );
    // The retry keeps the tier's effort; the indivisible sub-task keeps the default window.
    expect(profiles('1').map((p) => p.effort)).toEqual(['medium', 'medium']);
    expect(profiles('1')[1]?.reasons.effort).toMatch(
      /not raised after 1 failed attempt\(s\): \$1\.00 of the task's \$10\.00 budget left/,
    );
    expect(profiles('2')[0]?.contextWindow).toBeUndefined();
    expect(profiles('2')[0]?.reasons.contextWindow).toMatch(/budget left/);
  });

  it('runs at the default effort, and logs why, when the adapter refuses the effort (#110)', async () => {
    class NoHigh extends ScriptedAdapter {
      override async start(opts: SessionOptions) {
        if (opts.effort === 'high') throw new ProfileRefusedError('effort', 'no high here');
        return super.start(opts);
      }
    }
    fake = new NoHigh('fake', script);
    const d = make({
      config: { ...CONFIG, tiers: { worker: { adapter: 'fake', model: 'cheap', effort: 'high' } } },
    });
    await d.start();
    const id = d.submit({ goal: 'refused effort', acceptanceCriteria: ['ok'] });
    await d.settled();
    expect(tasks()[id]?.state).toBe('completed');
    expect(fake.sessions.map((x) => x.opts.effort)).toEqual([undefined]);
    const profiles = ofType('worker.profile').map((e) => e.data as Record<string, unknown>);
    // Chosen, then the same profile marked refused, then the one the session ran on.
    expect(profiles).toHaveLength(3);
    expect(profiles[0]).toMatchObject({ effort: 'high' });
    expect(profiles[0]).not.toHaveProperty('refused');
    expect(profiles[1]).toMatchObject({
      effort: 'high',
      refused: { field: 'effort', message: 'no high here' },
    });
    expect(profiles[2]).not.toHaveProperty('effort');
    expect(profiles[2]).toMatchObject({
      reasons: { effort: expect.stringMatching(/^the model's default; the adapter refused high/) },
    });
    // Not a failed attempt.
    expect(ofType('worker.ended').map((e) => (e.data as { reason: string }).reason)).not.toContain(
      'failed',
    );
  });

  it('drops a refused context window and fails at once on a refused model (#110)', async () => {
    class Picky extends ScriptedAdapter {
      starts = 0;
      override async start(opts: SessionOptions) {
        this.starts++;
        if (opts.model === 'nope') throw new ProfileRefusedError('model', 'no such model');
        if (opts.contextWindow !== undefined) {
          throw new ProfileRefusedError('contextWindow', 'not for this model');
        }
        return super.start(opts);
      }
    }
    const picky = new Picky('fake', script);
    fake = picky;
    const window = make({
      config: {
        ...CONFIG,
        tiers: { worker: { adapter: 'fake', model: 'cheap', max_context_window: 1_000_000 } },
      },
      planner: new FixedPlanner([
        { key: 'read', goal: 'one long read', acceptanceCriteria: ['ok'], indivisible: true },
      ]),
    });
    await window.start();
    const id = window.submit({ goal: 'window', acceptanceCriteria: ['ok'] });
    await window.settled();
    expect(tasks()[id]?.state).toBe('completed');
    expect(picky.sessions.map((x) => x.opts.contextWindow)).toEqual([undefined]);
    const last = ofType('worker.profile').at(-1)?.data as { reasons: { contextWindow: string } };
    expect(last.reasons.contextWindow).toMatch(/refused 1000000; hand off at the threshold/);
    await window.stop();

    // A refused model: one start, then the sub-task fails without using up its retries.
    picky.starts = 0;
    const model = make({
      config: { ...CONFIG, tiers: { worker: { adapter: 'fake', model: 'nope' } } },
    });
    await model.start();
    const id2 = model.submit({ goal: 'bad model', acceptanceCriteria: ['ok'] });
    await model.settled();
    expect(picky.starts).toBe(1);
    expect(tasks()[`${id2}/1`]?.state).toBe('failed');
    expect(ofType('task.status', `${id2}/1`).at(-1)?.data).toMatchObject({
      message: expect.stringMatching(/session profile refused: the adapter refused the model/),
    });
    expect(
      ofType('worker.profile', `${id2}/1`).map((e) => (e.data as { refused?: unknown }).refused),
    ).toEqual([undefined, { field: 'model', message: 'no such model' }]);
  });

  it('fails a sub-task whose profile is outside the bounds, before any session (#110)', async () => {
    const d = make({
      config: {
        ...CONFIG,
        tiers: { worker: { adapter: 'fake', effort: 'max', max_effort: 'high' } },
      },
    });
    await d.start();
    const id = d.submit({ goal: 'out of bounds', acceptanceCriteria: ['ok'] });
    await d.settled();
    expect(tasks()[`${id}/1`]?.state).toBe('failed');
    expect(ofType('task.status', `${id}/1`).at(-1)?.data).toMatchObject({
      message: expect.stringMatching(/session profile refused: effort max is above/),
    });
    expect(fake.sessions).toHaveLength(0);
  });

  it('marks a Worker that ends its turn on an open escalation input_required, then delivers the answer', async () => {
    const escId = newUlid();
    fake = new ScriptedAdapter('fake', (input, s) => {
      if (input.includes('[ask]') && !s.inputs.some((x) => x.startsWith('Answer'))) {
        // What the MCP escalate tool would write for this Worker.
        const sessionId = store
          .query({ typePrefix: 'worker.started' })
          .map((e) => e.envelope)
          .at(-1)?.data as { sessionId: string };
        store.append({
          v: 1,
          id: newUlid(),
          ts: new Date().toISOString(),
          source: { kind: 'worker', id: sessionId.sessionId },
          taskId: store.query({ typePrefix: 'worker.started' }).at(-1)?.envelope.taskId,
          sessionId: sessionId.sessionId,
          type: 'escalation.raised',
          data: {
            id: escId,
            taskId: store.query({ typePrefix: 'worker.started' }).at(-1)?.envelope.taskId,
            question: 'Which database?',
            urgency: 'normal',
            createdAt: new Date().toISOString(),
            status: 'pending',
          },
        });
        return { do: 'reply', text: 'Escalated; waiting.' };
      }
      return script(input);
    });
    const d = make({
      planner: new FixedPlanner([
        { key: 'q', goal: 'needs a decision [ask]', acceptanceCriteria: ['ok'] },
      ]),
    });
    await d.start();
    const id = d.submit({ goal: 'g', acceptanceCriteria: ['ok'] });
    const sub = `${id}/1`;
    await expect.poll(() => tasks()[sub]?.state, { timeout: 5000 }).toBe('input_required');
    // Waiting on a person is not completion, and the session stays open for the answer.
    expect(ofType('task.result', sub)).toHaveLength(0);
    expect(fake.open).toBe(1);
    store.append({
      v: 1,
      id: newUlid(),
      ts: new Date().toISOString(),
      source: { kind: 'mini', id: 'gate' },
      taskId: sub,
      type: 'escalation.resolved',
      data: { escalationId: escId, answer: 'Postgres' },
    });
    await d.settled();
    expect(tasks()[sub]?.state).toBe('completed');
    expect(fake.sessions[0]?.inputs.at(-1)).toBe(`Answer to your escalation ${escId}: Postgres`);
    expect(ofType('escalation.delivered', sub)).toHaveLength(1);
  });

  it("answer() records the user's answer and delivers it (#21)", async () => {
    const escId = newUlid();
    fake = new ScriptedAdapter('fake', (input, s) => {
      if (input.includes('[ask]') && !s.inputs.some((x) => x.startsWith('Answer'))) {
        // What the MCP escalate tool would write for this Worker.
        const sessionId = store
          .query({ typePrefix: 'worker.started' })
          .map((e) => e.envelope)
          .at(-1)?.data as { sessionId: string };
        store.append({
          v: 1,
          id: newUlid(),
          ts: new Date().toISOString(),
          source: { kind: 'worker', id: sessionId.sessionId },
          taskId: store.query({ typePrefix: 'worker.started' }).at(-1)?.envelope.taskId,
          sessionId: sessionId.sessionId,
          type: 'escalation.raised',
          data: {
            id: escId,
            taskId: store.query({ typePrefix: 'worker.started' }).at(-1)?.envelope.taskId,
            question: 'Which database?',
            urgency: 'normal',
            createdAt: new Date().toISOString(),
            status: 'pending',
          },
        });
        return { do: 'reply', text: 'Escalated; waiting.' };
      }
      return script(input);
    });
    const d = make({
      planner: new FixedPlanner([
        { key: 'q', goal: 'needs a decision [ask]', acceptanceCriteria: ['ok'] },
      ]),
    });
    await d.start();
    const id = d.submit({ goal: 'g', acceptanceCriteria: ['ok'] });
    const sub = `${id}/1`;
    await expect.poll(() => tasks()[sub]?.state, { timeout: 5000 }).toBe('input_required');
    // Waiting on a person is not completion, and the session stays open for the answer.
    expect(ofType('task.result', sub)).toHaveLength(0);
    expect(fake.open).toBe(1);
    expect(() => d.answer(newUlid(), 'x')).toThrow(/unknown escalation/);
    expect(() => d.answer(escId, '  ')).toThrow(/empty/);
    d.answer(escId, 'Postgres');
    expect(() => d.answer(escId, 'MySQL')).toThrow(/already resolved/);
    // Recorded as the user's decision (#25, ARCHITECTURE §2.2), and the answer names it.
    const [decision] = ofType('decision.recorded', sub).map((e) => e.data) as Decision[];
    expect(decision).toMatchObject({
      escalationId: escId,
      taskId: sub,
      topic: 'Which database?',
      decision: 'Postgres',
      scope: 'task',
      source: 'user',
    });
    expect(ofType('escalation.resolved', sub).map((e) => e.data)).toEqual([
      { escalationId: escId, answer: 'Postgres', source: 'user', decisionId: decision?.id },
    ]);
    await d.settled();
    expect(tasks()[sub]?.state).toBe('completed');
    expect(fake.sessions[0]?.inputs.at(-1)).toBe(`Answer to your escalation ${escId}: Postgres`);
    expect(ofType('escalation.delivered', sub)).toHaveLength(1);
  });

  describe("the user's answers as decisions (#25)", () => {
    /** A Worker that escalates once with `fields`, then finishes when answered. */
    const asking = (escId: string, fields: Record<string, unknown>) =>
      new ScriptedAdapter('fake', (input, s) => {
        if (input.includes('[ask]') && !s.inputs.some((x) => x.startsWith('Answer'))) {
          const started = store.query({ typePrefix: 'worker.started' }).at(-1)?.envelope;
          if (!started) throw new Error('no Worker started');
          const sessionId = (started.data as { sessionId: string }).sessionId;
          store.append({
            v: 1,
            id: newUlid(),
            ts: new Date().toISOString(),
            source: { kind: 'worker', id: sessionId },
            taskId: started.taskId,
            sessionId,
            type: 'escalation.raised',
            data: {
              id: escId,
              taskId: started.taskId,
              // As the MCP backend raises it: the Worker's session is on the escalation.
              sessionId,
              question: 'Approve a repo-wide decision on "db": Postgres',
              urgency: 'normal',
              createdAt: new Date().toISOString(),
              status: 'pending',
              ...fields,
            },
          });
          return { do: 'reply', text: 'Escalated; waiting.' };
        }
        return script(input);
      });
    const run = async (escId: string, fields: Record<string, unknown>) => {
      fake = asking(escId, fields);
      const d = make({
        planner: new FixedPlanner([{ key: 'q', goal: 'decide [ask]', acceptanceCriteria: ['ok'] }]),
      });
      await d.start();
      const id = d.submit({ goal: 'g', acceptanceCriteria: ['ok'] });
      const sub = `${id}/1`;
      await expect.poll(() => tasks()[sub]?.state, { timeout: 5000 }).toBe('input_required');
      return { d, sub };
    };
    const proposal = (decisionId: string) => ({
      category: 'decision',
      options: ['approve', 'reject'],
      proposedDecision: {
        decisionId,
        topic: 'db',
        decision: 'Postgres',
        rationale: 'one store',
        scope: 'repo',
      },
    });

    it("records an approved proposal as the user's, under the id the Worker was given", async () => {
      const escId = newUlid();
      const decisionId = newUlid();
      const { d, sub } = await run(escId, proposal(decisionId));
      d.answer(escId, 'Approve');
      const [decision] = ofType('decision.recorded', sub).map((e) => e.data) as Decision[];
      expect(decision).toMatchObject({
        id: decisionId,
        escalationId: escId,
        topic: 'db',
        decision: 'Postgres',
        scope: 'repo',
        source: 'user',
      });
      // The Worker's rationale is not made the user's.
      expect(decision?.rationale).toBeUndefined();
      await d.settled();
    });

    it('takes only a plain approval as one', () => {
      for (const yes of ['approve', 'Approve.', ' APPROVED ', 'yes', 'Y', 'y.']) {
        expect(isApproval(yes), yes).toBe(true);
      }
      for (const no of ['yes, but use SQLite', 'approve it', 'ok', 'reject', 'no', '', 'yess']) {
        expect(isApproval(no), no).toBe(false);
      }
    });

    it("turns a Worker's approved proposal into the user's repo precedent, end to end", async () => {
      let proposed: { decisionId?: string | undefined; escalationId?: string | undefined } = {};
      fake = new ScriptedAdapter('fake', (input, s) => {
        if (input.includes('[ask]') && !s.inputs.some((x) => x.startsWith('Answer'))) {
          const started = store.query({ typePrefix: 'worker.started' }).at(-1)?.envelope;
          if (!started?.taskId) throw new Error('no Worker started');
          const sessionId = (started.data as { sessionId: string }).sessionId;
          // What the Worker's MCP record_decision does, through the real backend.
          void new EventLogBackend({ store })
            .recordDecision(
              { workerSessionId: sessionId, taskId: started.taskId },
              { topic: 'db', decision: 'Postgres', rationale: 'one store', scope: 'repo' },
            )
            .then((r) => {
              proposed = r;
            });
          return { do: 'reply', text: 'Proposed; waiting.' };
        }
        return script(input);
      });
      const d = make({
        planner: new FixedPlanner([{ key: 'q', goal: 'decide [ask]', acceptanceCriteria: ['ok'] }]),
      });
      await d.start();
      const id = d.submit({ goal: 'g', acceptanceCriteria: ['ok'] });
      const sub = `${id}/1`;
      await expect.poll(() => tasks()[sub]?.state, { timeout: 5000 }).toBe('input_required');
      d.answer(proposed.escalationId as string, 'yes');
      await d.settled();
      // Another task's Worker finds it as repo precedent.
      const found = await new EventLogBackend({ store }).searchDecisions(
        { workerSessionId: 'other', taskId: 'other-task' },
        { query: 'db' },
      );
      expect(found.decisions).toEqual([
        expect.objectContaining({
          id: proposed.decisionId,
          decision: 'Postgres',
          scope: 'repo',
          source: 'user',
        }),
      ]);
    });

    it('records anything but an approval as a task answer, never the proposal', async () => {
      const escId = newUlid();
      const decisionId = newUlid();
      const { d, sub } = await run(escId, proposal(decisionId));
      // Even asked for repo-wide: the reply to an approval request is for this task only.
      d.answer(escId, 'reject: use SQLite', { scope: 'repo' });
      const decisions = ofType('decision.recorded', sub).map((e) => e.data) as Decision[];
      expect(decisions).toHaveLength(1);
      expect(decisions[0]).toMatchObject({ decision: 'reject: use SQLite', scope: 'task' });
      expect(decisions[0]?.id).not.toBe(decisionId);
      await d.settled();
    });

    it('keeps a plain answer as repo precedent when the user says so', async () => {
      const escId = newUlid();
      const { d, sub } = await run(escId, { question: 'Which database?' });
      d.answer(escId, 'Postgres', { scope: 'repo', rationale: 'we run it already' });
      expect(ofType('decision.recorded', sub).map((e) => e.data)).toEqual([
        expect.objectContaining({
          decision: 'Postgres',
          scope: 'repo',
          rationale: 'we run it already',
          source: 'user',
        }),
      ]);
      await d.settled();
    });

    /** A new root task with one sub-task, as the daemon records them. */
    const otherRoot = (root: string) => {
      const sub = `${root}/1`;
      for (const [id, parentId] of [
        [root, undefined],
        [sub, root],
      ] as const) {
        store.append({
          v: 1,
          id: newUlid(),
          ts: new Date().toISOString(),
          source: { kind: 'mini', id: 'test' },
          taskId: id,
          type: 'task.created',
          data: {
            id,
            goal: 'g',
            acceptanceCriteria: ['ok'],
            ...(parentId ? { parentId } : {}),
            createdAt: new Date().toISOString(),
          },
        });
      }
      return sub;
    };

    it("answers the next Worker that asks the same question from the user's answer (#25)", async () => {
      const escId = newUlid();
      const { d, sub } = await run(escId, { question: 'Which database?' });
      d.answer(escId, 'Postgres');
      const root = tasks()[sub]?.task.parentId as string;
      const sibling = `${root}/9`;
      store.append({
        v: 1,
        id: newUlid(),
        ts: new Date().toISOString(),
        source: { kind: 'mini', id: 'test' },
        taskId: sibling,
        type: 'task.created',
        data: {
          id: sibling,
          goal: 'g',
          acceptanceCriteria: ['ok'],
          parentId: root,
          createdAt: new Date().toISOString(),
        },
      });
      // Another sub-task of the same root task asks again, through the MCP backend and the gate.
      const backend = new EventLogBackend({ store, gate: deterministicGate({ store }) });
      const r = await backend.escalate(
        { workerSessionId: 'w-later', taskId: sibling },
        { question: 'which database', urgency: 'normal' },
      );
      expect(r).toMatchObject({ status: 'resolved', answer: 'Postgres', source: 'precedent' });
      // Another root task gets no task-scope precedent: it asks the user.
      const other = await backend.escalate(
        { workerSessionId: 'w-other', taskId: otherRoot('another-root') },
        { question: 'which database', urgency: 'normal' },
      );
      expect(other.status).toBe('pending');
      await d.settled();
    });

    it('answers any root task from a repo-wide answer (#25)', async () => {
      const escId = newUlid();
      const { d } = await run(escId, { question: 'Which database?' });
      d.answer(escId, 'Postgres', { scope: 'repo' });
      const backend = new EventLogBackend({ store, gate: deterministicGate({ store }) });
      const r = await backend.escalate(
        { workerSessionId: 'w-other', taskId: otherRoot('another-root') },
        { question: 'Which database?', urgency: 'low' },
      );
      expect(r).toMatchObject({ status: 'resolved', answer: 'Postgres', source: 'precedent' });
      await d.settled();
    });

    it('never answers from an approved proposal or the verdict on one (#25)', async () => {
      const escId = newUlid();
      const { d, sub } = await run(escId, proposal(newUlid()));
      d.answer(escId, 'yes');
      // The proposal is now the user's repo-wide Decision, but it answered an approval request.
      expect(ofType('decision.recorded', sub).map((e) => e.data)).toEqual([
        expect.objectContaining({ source: 'user', scope: 'repo' }),
      ]);
      const backend = new EventLogBackend({ store, gate: deterministicGate({ store }) });
      const r = await backend.escalate(
        { workerSessionId: 'w-other', taskId: otherRoot('another-root') },
        {
          question: 'Approve a repo-wide decision on "db": Postgres',
          options: ['approve', 'reject'],
          urgency: 'low',
        },
      );
      expect(r.status).toBe('pending');
      await d.settled();
    });
  });

  describe('cancel (#202)', () => {
    const plan3 = () =>
      new FixedPlanner([
        { key: 'a', goal: 'a [hold]', acceptanceCriteria: ['ok'] },
        { key: 'b', goal: 'b [hold]', acceptanceCriteria: ['ok'] },
        { key: 'c', goal: 'c', acceptanceCriteria: ['ok'], dependsOn: ['a'] },
      ]);
    const endReasons = (id: string) =>
      store
        .query({ typePrefix: 'worker.ended' })
        .filter((e) => e.envelope.taskId?.startsWith(`${id}/`))
        .map((e) => (e.envelope.data as { reason: string }).reason);

    it('ends the running Workers, cancels every unfinished sub-task, and starts nothing more', async () => {
      const d = make({ planner: plan3() });
      await d.start();
      const id = d.submit({ goal: 'g', acceptanceCriteria: ['ok'] });
      await expect.poll(() => fake.open, { timeout: 5000 }).toBe(2);
      const vendors = fake.sessions.map((x) => x.handle.vendorSessionId);

      expect(await d.cancel(id)).toEqual([`${id}/1`, `${id}/2`, `${id}/3`, id]);
      await d.settled();
      for (const t of [id, `${id}/1`, `${id}/2`, `${id}/3`])
        expect(tasks()[t]?.state).toBe('canceled');
      expect(fake.open).toBe(0);
      expect(fake.sessions).toHaveLength(2);
      expect(endReasons(id)).toEqual(['canceled', 'canceled']);
      // A canceled session is never resumed, so its vendor state is let go.
      expect(fake.discarded.map((x) => x.vendorSessionId).sort()).toEqual(vendors.sort());
      expect(revoked).toHaveLength(2);

      // A restart does not pick it up again.
      await d.stop();
      const again = make({ planner: plan3() });
      await again.start();
      await again.settled();
      expect(fake.sessions).toHaveLength(2);
      expect(tasks()[id]?.state).toBe('canceled');
    });

    it('stops a task being planned and drops its plan', async () => {
      let aborted = false;
      const planner: Planner = {
        plan: (_task, opts) =>
          new Promise((_resolve, reject) => {
            opts?.signal?.addEventListener('abort', () => {
              aborted = true;
              reject(new Error('planner aborted'));
            });
          }),
      };
      const d = make({ planner });
      await d.start();
      const id = d.submit({ goal: 'g', acceptanceCriteria: ['ok'] });
      expect(await d.cancel(id)).toEqual([id]);
      await d.settled();
      expect(aborted).toBe(true);
      expect(tasks()[id]?.state).toBe('canceled');
      expect(types(id)).not.toContain('task.planned');
      expect(ofType('task.status', id).map((e) => (e.data as { state: string }).state)).toEqual([
        'canceled',
      ]);
    });

    it('starts nothing for a Worker whose start was under way when it was canceled', async () => {
      let open = () => {};
      fake.startGate = new Promise<void>((r) => {
        open = r;
      });
      const d = make({
        planner: new FixedPlanner([{ key: 'a', goal: 'a [hold]', acceptanceCriteria: ['ok'] }]),
      });
      await d.start();
      const id = d.submit({ goal: 'g', acceptanceCriteria: ['ok'] });
      // Recorded and launching, not yet registered.
      await expect
        .poll(() => ofType('worker.started', `${id}/1`).length, { timeout: 5000 })
        .toBe(1);
      expect(fake.open).toBe(0);
      await d.cancel(id);
      open();
      await expect.poll(() => fake.sessions.length, { timeout: 5000 }).toBe(1);
      await d.settled();
      // Its vendor state goes too: a canceled session is never resumed.
      await expect
        .poll(() => fake.discarded.map((x) => x.vendorSessionId), { timeout: 5000 })
        .toEqual([fake.sessions[0]?.handle.vendorSessionId]);
      expect(fake.open).toBe(0);
      expect(fake.sessions[0]?.inputs).toEqual([]);
      expect(endReasons(id)).toEqual(['canceled']);
      for (const t of [id, `${id}/1`]) expect(tasks()[t]?.state).toBe('canceled');
      // Nothing about it is recorded after the cancellation.
      const statuses = ofType('task.status', `${id}/1`).map(
        (e) => (e.data as { state: string }).state,
      );
      expect(statuses.at(-1)).toBe('canceled');
      expect(statuses.filter((x) => x === 'canceled')).toHaveLength(1);
    });

    it('records nothing more for a run whose integration was under way when it was canceled', async () => {
      let release = () => {};
      let integrating = false;
      const verified: string[] = [];
      const integrator: Integrator = {
        integrate: async (subtaskId) => {
          integrating = true;
          await new Promise<void>((r) => {
            release = r;
          });
          return { commit: 'c'.repeat(40), ref: `refs/heads/tacet/${subtaskId}` };
        },
        combine: async () => undefined,
        publish: async (taskId) => `refs/heads/tacet/result/${taskId}`,
      };
      const verifier: Verifier = {
        verify: async (task) => {
          verified.push(task.id);
          return { status: 'passed', commands: [] };
        },
      };
      const d = make({
        planner: new FixedPlanner([{ key: 'a', goal: 'a', acceptanceCriteria: ['ok'] }]),
        integrator,
        verifier,
      });
      await d.start();
      const id = d.submit({ goal: 'g', acceptanceCriteria: ['ok'] });
      await expect.poll(() => integrating, { timeout: 5000 }).toBe(true);
      await d.cancel(id);
      release();
      await d.settled();
      expect(verified).toEqual([]);
      expect(types(`${id}/1`)).not.toContain('worker.integrated');
      expect(types(`${id}/1`)).not.toContain('task.result');
      for (const t of [id, `${id}/1`]) expect(tasks()[t]?.state).toBe('canceled');
      expect(endReasons(id)).toEqual(['canceled']);
    });

    it.skipIf(process.platform === 'win32')(
      'records in the log, and reports, an unmarked orphan the cancel ended (#367)',
      async () => {
        const d1 = make({
          planner: new FixedPlanner([{ key: 'a', goal: 'a [hold]', acceptanceCriteria: ['ok'] }]),
        });
        await d1.start();
        const id = d1.submit({ goal: 'g', acceptanceCriteria: ['ok'] });
        await expect.poll(() => fake.open, { timeout: 5000 }).toBe(1);
        d1.crashForTest();
        const marker = newWorkerMarker();
        const wt = join(realpathSync(dir), 'wt-cancel');
        mkdirSync(wt);
        writeFileSync(join(wt, '.git'), 'gitdir: /nowhere\n');
        writeFileSync(join(dir, 'mini.lock.workers'), `${JSON.stringify([marker])}\n`);
        writeFileSync(
          join(dir, 'mini.lock.workers.scopes'),
          `${JSON.stringify({ [marker]: { since: Date.now() - 5000, dir: wt } })}\n`,
        );
        const orphan = spawn('/bin/sleep', ['60'], { detached: true, stdio: 'ignore' });
        orphan.unref();
        const pid = orphan.pid as number;
        const orphanProbe: OrphanProbe = {
          platform: 'darwin',
          candidates: () => [
            { pid, ppid: 1, startMs: Date.now(), envHidden: true, command: '/bin/sleep 60' },
          ],
          cwdOf: () => new Map([[pid, wt]]),
        };
        try {
          const r = await cancelStopped(id, {
            store,
            lockPath: join(dir, 'mini.lock'),
            orphanProbe,
          });
          expect(r.errors.map((e) => (e as Error).message)).toEqual([
            expect.stringMatching(new RegExp(`^ended pid ${pid} \\(/bin/sleep 60\\)`)),
          ]);
          await expect.poll(() => isProcessRunning(pid)).toBe(false);
          expect(ofType('maintenance.problem').map((e) => (e.data as { op: string }).op)).toEqual([
            'workers',
          ]);
          expect(readFileSync(join(dir, 'mini.lock.workers.scopes'), 'utf8')).toBe('{}\n');
          expect(tasks()[id]?.state).toBe('canceled');
        } finally {
          try {
            process.kill(pid, 'SIGKILL');
          } catch {
            // Gone.
          }
        }
      },
    );

    it.skipIf(process.platform === 'win32')(
      'ends the Worker processes a crashed run left behind before recording the cancel',
      async () => {
        const d1 = make({
          planner: new FixedPlanner([{ key: 'a', goal: 'a [hold]', acceptanceCriteria: ['ok'] }]),
        });
        await d1.start();
        const id = d1.submit({ goal: 'g', acceptanceCriteria: ['ok'] });
        await expect.poll(() => fake.open, { timeout: 5000 }).toBe(1);
        d1.crashForTest();
        // What the crashed run's Worker left: a process carrying its marker, listed in the file.
        const marker = newWorkerMarker();
        const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
          env: { PATH: process.env.PATH ?? '/usr/bin:/bin', [WORKER_MARKER_VAR]: marker },
          stdio: 'ignore',
        });
        try {
          await expect.poll(() => markedProcesses([marker]).size, { timeout: 5000 }).toBe(1);
          writeFileSync(join(dir, 'mini.lock.workers'), `${JSON.stringify([marker])}\n`);
          const r = await cancelStopped(id, { store, lockPath: join(dir, 'mini.lock') });
          expect(r.errors).toEqual([]);
          expect(markedProcesses([marker]).size).toBe(0);
          expect(readFileSync(join(dir, 'mini.lock.workers'), 'utf8')).toBe('[]\n');
          expect(tasks()[id]?.state).toBe('canceled');
        } finally {
          child.kill('SIGKILL');
        }
      },
    );

    /** A question a Worker asked, written to the log as the MCP server would. */
    const ask = (taskId: string, id: string) =>
      store.append({
        v: 1,
        id,
        ts: new Date().toISOString(),
        source: { kind: 'worker', id: 'w-test' },
        type: 'escalation.raised',
        taskId,
        data: {
          id,
          taskId,
          question: 'which way?',
          urgency: 'normal',
          createdAt: new Date().toISOString(),
        },
      });
    const resolutions = (taskId: string) =>
      ofType('escalation.resolved', taskId).map(
        (e) => e.data as { escalationId: string; source?: string; answer?: string },
      );

    it('withdraws the questions still open on the task and its sub-tasks (#362)', async () => {
      const d = make({ planner: plan3() });
      await d.start();
      const id = d.submit({ goal: 'g', acceptanceCriteria: ['ok'] });
      await expect.poll(() => fake.open, { timeout: 5000 }).toBe(2);
      ask(`${id}/1`, '01JZZZZZZZZZZZZZZZZZZZZZA1');
      ask(`${id}/2`, '01JZZZZZZZZZZZZZZZZZZZZZA2');
      ask(id, '01JZZZZZZZZZZZZZZZZZZZZZA3');
      // One already answered stays as it was.
      ask(`${id}/1`, '01JZZZZZZZZZZZZZZZZZZZZZA4');
      d.answer('01JZZZZZZZZZZZZZZZZZZZZZA4', 'left');
      await d.cancel(id);
      await d.settled();
      for (const [task, x] of [
        [`${id}/1`, '01JZZZZZZZZZZZZZZZZZZZZZA1'],
        [`${id}/2`, '01JZZZZZZZZZZZZZZZZZZZZZA2'],
        [id, '01JZZZZZZZZZZZZZZZZZZZZZA3'],
      ] as const) {
        expect(resolutions(task).find((r) => r.escalationId === x)).toEqual({
          escalationId: x,
          answer: 'no longer needed: the task was canceled',
          source: 'canceled',
        });
        // Delivered: no Worker, and no budget check, reads it as an answer.
        expect(
          ofType('escalation.delivered', task).some(
            (e) => (e.data as { escalationId: string }).escalationId === x,
          ),
        ).toBe(true);
      }
      expect(
        resolutions(`${id}/1`).filter((r) => r.escalationId === '01JZZZZZZZZZZZZZZZZZZZZZA4'),
      ).toHaveLength(1);
      // The task view, as `tacet status` and the Conductor's replica read it, has none pending.
      for (const t of [id, `${id}/1`, `${id}/2`]) {
        expect(
          Object.values(tasks()[t]?.escalations ?? {}).filter((x) => x.status === 'pending'),
        ).toEqual([]);
      }
      // Counted as withdrawn, not as answered by the gate.
      const stats = escalationStats(store.query({}).map((e) => e.envelope));
      expect(stats).toMatchObject({ withdrawn: 3, resolvedLocally: { mini: 0 }, open: 0 });
    });

    it('withdraws the open questions when no Mini-conductor is running (cancelStopped, #362)', async () => {
      const d = make({ planner: plan3() });
      await d.start();
      const id = d.submit({ goal: 'g', acceptanceCriteria: ['ok'] });
      await expect.poll(() => fake.open, { timeout: 5000 }).toBe(2);
      await d.stop();
      ask(`${id}/2`, '01JZZZZZZZZZZZZZZZZZZZZZB1');
      const r = await cancelStopped(id, { store, lockPath: join(dir, 'mini.lock') });
      expect(r.errors).toEqual([]);
      expect(resolutions(`${id}/2`)).toEqual([
        {
          escalationId: '01JZZZZZZZZZZZZZZZZZZZZZB1',
          answer: 'no longer needed: the task was canceled',
          source: 'canceled',
        },
      ]);
      expect(
        ofType('escalation.delivered', `${id}/2`).map(
          (e) => (e.data as { escalationId: string }).escalationId,
        ),
      ).toEqual(['01JZZZZZZZZZZZZZZZZZZZZZB1']);
      expect(
        Object.values(tasks()[`${id}/2`]?.escalations ?? {}).filter((x) => x.status === 'pending'),
      ).toEqual([]);
    });

    it('withdraws a question raised on a canceled task after the cancel, and says so on an answer (#362)', async () => {
      const d = make({ planner: plan3() });
      await d.start();
      const id = d.submit({ goal: 'g', acceptanceCriteria: ['ok'] });
      await expect.poll(() => fake.open, { timeout: 5000 }).toBe(2);
      await d.cancel(id);
      await d.settled();
      // As a gated `escalate` that timed out after the cancel would write it.
      ask(`${id}/1`, '01JZZZZZZZZZZZZZZZZZZZZZC1');
      await expect
        .poll(() => resolutions(`${id}/1`).map((r) => r.source), { timeout: 5000 })
        .toEqual(['canceled']);
      expect(() => d.answer('01JZZZZZZZZZZZZZZZZZZZZZC1', 'left')).toThrow(
        'was withdrawn: its task was canceled',
      );
    });

    it('refuses an unknown task, a sub-task and a task that has ended', async () => {
      const d = make();
      await d.start();
      await expect(d.cancel('nope')).rejects.toThrow('unknown task nope');
      const id = d.submit({ goal: 'quick', acceptanceCriteria: ['ok'] });
      await d.settled();
      await expect(d.cancel(`${id}/1`)).rejects.toThrow(`cancel its task ${id}`);
      await expect(d.cancel(id)).rejects.toThrow('has already ended (completed)');
    });

    it('cancels with no Mini-conductor running, ending what a crash left open (cancelStopped)', async () => {
      const d1 = make({ planner: plan3() });
      await d1.start();
      const id = d1.submit({ goal: 'g', acceptanceCriteria: ['ok'] });
      await expect.poll(() => fake.open, { timeout: 5000 }).toBe(2);
      // While one runs, the lock refuses.
      await expect(cancelStopped(id, { store, lockPath: join(dir, 'mini.lock') })).rejects.toThrow(
        'already running',
      );
      d1.crashForTest();

      const r = await cancelStopped(id, { store, lockPath: join(dir, 'mini.lock') });
      expect(r.canceled).toEqual([`${id}/1`, `${id}/2`, `${id}/3`, id]);
      expect(r.errors).toEqual([]);
      expect(endReasons(id)).toEqual(['canceled', 'canceled']);
      expect(tasks()[id]?.state).toBe('canceled');
      expect(miniLockHolder(join(dir, 'mini.lock'))).toBeUndefined();
      await expect(cancelStopped(id, { store, lockPath: join(dir, 'mini.lock') })).rejects.toThrow(
        'has already ended (canceled)',
      );

      // Refused, it leaves the marker file and the lock as they were.
      writeFileSync(join(dir, 'mini.lock.workers'), '["keep"]\n');
      await expect(
        cancelStopped('nope', { store, lockPath: join(dir, 'mini.lock') }),
      ).rejects.toThrow('unknown task nope');
      expect(readFileSync(join(dir, 'mini.lock.workers'), 'utf8')).toBe('["keep"]\n');
      expect(miniLockHolder(join(dir, 'mini.lock'))).toBeUndefined();

      // The next start records no restart for those sessions and runs nothing of the task.
      const before = fake.sessions.length;
      const d2 = make({ planner: plan3() });
      await d2.start();
      await d2.settled();
      expect(fake.sessions).toHaveLength(before);
      expect(endReasons(id)).toEqual(['canceled', 'canceled']);
    });
  });

  it.runIf(process.platform !== 'win32')(
    'ends, at start, an orphan a crashed session left in its checkout with no marker, and records it (#367)',
    async () => {
      // What a crashed run left: its marker and where its session ran, and an orphan there whose
      // environment shows no marker (`env -i`, as macOS hides a platform binary's).
      const marker = newWorkerMarker();
      // A Worker checkout: a linked worktree, whose `.git` is a `gitdir:` file.
      const wt = join(realpathSync(dir), 'wt-crashed');
      mkdirSync(wt);
      writeFileSync(join(wt, '.git'), `gitdir: ${join(dir, 'repo.git', 'worktrees', 'x')}\n`);
      const orphan = spawn('env', ['-i', '/bin/sleep', '60'], {
        cwd: wt,
        detached: true,
        stdio: 'ignore',
      });
      orphan.unref();
      const bystander = spawn('/bin/sleep', ['60'], { detached: true, stdio: 'ignore' });
      bystander.unref();
      const since = Date.now() - 5000;
      writeFileSync(join(dir, 'mini.lock.workers'), `${JSON.stringify([marker])}\n`);
      writeFileSync(
        join(dir, 'mini.lock.workers.scopes'),
        `${JSON.stringify({ [marker]: { since, dir: wt } })}\n`,
      );
      const pids = [orphan.pid as number, bystander.pid as number];
      const orphanProbe: OrphanProbe = {
        platform: 'darwin',
        candidates: () =>
          pids.map((pid) => ({
            pid,
            ppid: 1,
            startMs: Date.now(),
            envHidden: true,
            command: '/bin/sleep 60',
          })),
        cwdOf: (asked) =>
          new Map(asked.map((p) => [p, p === orphan.pid ? wt : tmpdir()] as [number, string])),
      };
      try {
        const d = make({ orphanProbe });
        await d.start();
        await expect.poll(() => isProcessRunning(orphan.pid as number)).toBe(false);
        expect(isProcessRunning(bystander.pid as number)).toBe(true);
        expect(ofType('maintenance.problem').map((e) => e.data)).toEqual([
          {
            op: 'workers',
            message: expect.stringMatching(
              new RegExp(
                `^ended pid ${orphan.pid} \\(/bin/sleep 60\\), which a crashed Worker session left`,
              ),
            ),
          },
        ]);
        expect(readFileSync(join(dir, 'mini.lock.workers'), 'utf8')).toBe('[]\n');
        expect(readFileSync(join(dir, 'mini.lock.workers.scopes'), 'utf8')).toBe('{}\n');
      } finally {
        for (const p of pids) {
          try {
            process.kill(p, 'SIGKILL');
          } catch {
            // Gone.
          }
        }
      }
    },
  );

  it.runIf(process.platform !== 'win32')(
    'takes no orphan for a recorded scope that is not a Worker checkout (#367)',
    async () => {
      // As a Worker that wrote the file could (until #53): scopes on the temp dir itself, on a
      // plain directory, and on a link to a checkout. None is used.
      const plain = join(realpathSync(dir), 'plain');
      mkdirSync(plain);
      const wt = join(realpathSync(dir), 'wt-real');
      mkdirSync(wt);
      writeFileSync(join(wt, '.git'), 'gitdir: /nowhere\n');
      const link = join(realpathSync(dir), 'wt-link');
      symlinkSync(wt, link);
      const markers = [newWorkerMarker(), newWorkerMarker(), newWorkerMarker()];
      const since = Date.now() - 5000;
      writeFileSync(join(dir, 'mini.lock.workers'), `${JSON.stringify(markers)}\n`);
      writeFileSync(
        join(dir, 'mini.lock.workers.scopes'),
        `${JSON.stringify({
          [markers[0] as string]: { since, dir: realpathSync(tmpdir()) },
          [markers[1] as string]: { since, dir: plain },
          [markers[2] as string]: { since, dir: link },
        })}\n`,
      );
      const victim = spawn('/bin/sleep', ['60'], { detached: true, stdio: 'ignore' });
      victim.unref();
      const pid = victim.pid as number;
      let asked = 0;
      const orphanProbe: OrphanProbe = {
        platform: 'darwin',
        candidates: () => {
          asked++;
          return [{ pid, ppid: 1, startMs: Date.now(), envHidden: true, command: '/bin/sleep 60' }];
        },
        cwdOf: () => new Map([[pid, wt]]),
      };
      try {
        const d = make({ orphanProbe });
        await d.start();
        expect(asked).toBe(0);
        expect(isProcessRunning(pid)).toBe(true);
        expect(ofType('maintenance.problem')).toEqual([]);
      } finally {
        try {
          process.kill(pid, 'SIGKILL');
        } catch {
          // Gone.
        }
      }
    },
  );

  it('runs a session of its own under a recorded marker, and charges its usage (#25)', async () => {
    const d = make();
    await expect(d.aside('t', 'gate', async () => 1)).rejects.toThrow(/not running/);
    await d.start();
    const id = d.submit({ goal: 'g', acceptanceCriteria: ['ok'] });
    let seen: string[] = [];
    const out = await d.aside(id, 'gate', async ({ marker, charge }) => {
      seen = JSON.parse(readFileSync(join(dir, 'mini.lock.workers'), 'utf8')) as string[];
      expect(seen).toContain(marker);
      charge({ inputTokens: 5, outputTokens: 1, costUsd: 0.01 });
      return 'ok';
    });
    expect(out).toBe('ok');
    // What it used is charged even when it fails.
    await expect(
      d.aside(id, 'gate', async ({ charge }) => {
        charge({ inputTokens: 7, outputTokens: 0 });
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    expect(ofType('agent.usage', id).map((e) => e.data)).toContainEqual({
      t: 'usage',
      source: 'reported',
      inputTokens: 7,
      outputTokens: 0,
    });
    // The cache split is summed over what it charged (#355), with the 1-hour writes (#371).
    await d.aside(id, 'gate', async ({ charge }) => {
      charge({ inputTokens: 100, outputTokens: 1, cacheReadTokens: 50, cacheWriteTokens: 30 });
      charge({
        inputTokens: 100,
        outputTokens: 1,
        cacheWriteTokens: 40,
        cacheWrite1hTokens: 25,
      });
      return 'ok';
    });
    expect(ofType('agent.usage', id).map((e) => e.data)).toContainEqual({
      t: 'usage',
      source: 'reported',
      inputTokens: 200,
      outputTokens: 2,
      cacheReadTokens: 50,
      cacheWriteTokens: 70,
      cacheWrite1hTokens: 25,
    });
    // stop() waits for a session of its own and aborts it.
    let aborted = false;
    let marker = '';
    const pending = d.aside(id, 'gate', ({ signal, marker: m, charge }) => {
      marker = m;
      return new Promise<string>((resolve) =>
        signal.addEventListener('abort', () => {
          aborted = true;
          // Finishing takes a while after the abort: stop() must wait for it.
          setTimeout(() => {
            charge({ inputTokens: 3, outputTokens: 0 });
            resolve('stopped');
          }, 30);
        }),
      );
    });
    await d.stop();
    expect(aborted).toBe(true);
    // By the time stop() returns, its marker is gone and its usage charged.
    expect(readFileSync(join(dir, 'mini.lock.workers'), 'utf8')).not.toContain(marker);
    expect(ofType('agent.usage', id).map((e) => e.data)).toContainEqual(
      expect.objectContaining({ inputTokens: 3 }),
    );
    await expect(pending).resolves.toBe('stopped');
    const left = JSON.parse(readFileSync(join(dir, 'mini.lock.workers'), 'utf8')) as string[];
    expect(left).not.toContain(seen.at(-1));
    expect(ofType('agent.usage', id).map((e) => e.data)).toContainEqual({
      t: 'usage',
      source: 'reported',
      inputTokens: 5,
      outputTokens: 1,
      costUsd: 0.01,
    });
  });

  it('miniLockHolder names the running holder only (#21)', async () => {
    const lock = join(dir, 'mini.lock');
    expect(miniLockHolder(lock)).toBeUndefined();
    const d = make();
    await d.start();
    expect(miniLockHolder(lock)).toBe(process.pid);
    await d.stop();
    expect(miniLockHolder(lock)).toBeUndefined();
    // A stale lock from a process that is gone.
    writeFileSync(lock, '2147483646\n');
    expect(miniLockHolder(lock)).toBeUndefined();
  });

  it('refuses every approval an unattended Worker asks for', async () => {
    const d = make({
      planner: new FixedPlanner([
        { key: 'a', goal: 'risky [approval]', acceptanceCriteria: ['ok'] },
      ]),
    });
    await d.start();
    d.submit({ goal: 'g', acceptanceCriteria: ['ok'] });
    await d.settled();
    expect(fake.approvalsAnswered.map((x) => x.kind)).toEqual(['reject']);
  });

  it('allows a Claude Worker file tools inside its own checkout only, and records each answer (#200)', async () => {
    let wtPath = '';
    const claude = new ScriptedAdapter('claude-sdk', (input, s) => {
      wtPath = s.opts.cwd;
      const m = /\[tool (\w+) (\S+)\]/.exec(input);
      if (!m) return { do: 'reply', text: 'done' };
      const step: Script = { do: 'approval', grant: { input: { file_path: m[2] } } };
      if (m[1]) step.toolName = m[1];
      return step;
    });
    const d = make({
      config: { ...CONFIG, tiers: { worker: { adapter: 'claude-sdk', model: 'cheap' } } },
      adapters: { 'claude-sdk': { adapter: claude, authRoute: 'api_key' } },
      planner: new FixedPlanner(
        [
          'Edit src/a.ts',
          'Write ../escape.txt',
          'Write .git/config',
          'Bash ls',
          'Read /etc/passwd',
          'Write [redacted]',
        ].map((call, i) => ({
          key: `k${i}`,
          goal: `do [tool ${call}]`,
          acceptanceCriteria: ['ok'],
          dependsOn: i > 0 ? [`k${i - 1}`] : [],
        })),
      ),
    });
    await d.start();
    d.submit({ goal: 'g', acceptanceCriteria: ['ok'] });
    await d.settled();
    expect(wtPath).not.toBe('');
    expect(claude.approvalsAnswered.map((x) => x.kind)).toEqual([
      'allow_once',
      'reject',
      'reject',
      'reject',
      'reject',
      'reject',
    ]);
    expect(claude.approvalsAnswered[1]?.message).toMatch(/leaves the worktree.*escalate/);
    // Owner decision: allows are transcript-grade, refusals summary-grade.
    const allowed = ofType('agent.approval.decision').map((e) => e.data as Record<string, unknown>);
    expect(allowed.map((x) => [x.toolName, x.decision])).toEqual([['Edit', 'allowed']]);
    const recorded = ofType('worker.approval').map((e) => e.data as Record<string, unknown>);
    expect(recorded.map((x) => [x.toolName, x.decision])).toEqual([
      ['Write', 'refused'],
      ['Write', 'refused'],
      ['Bash', 'refused'],
      ['Read', 'refused'],
      ['Write', 'refused'],
    ]);
    // No path outside the checkout in the summary-grade record.
    expect(JSON.stringify(recorded)).not.toContain('/etc/passwd');
  });

  describe('policies (#25, ADR-004 D)', () => {
    /** A Claude Worker that asks for `tool` on `path` for each `[tool NAME PATH]` in its input. */
    const claudeWorker = (mcp = true) => {
      class Claude extends ScriptedAdapter {
        override capabilities() {
          return { ...super.capabilities(), mcp };
        }
      }
      return new Claude('claude-sdk', (input) => {
        const m = /\[tool (\w+) (\S+)\]/.exec(input);
        if (!m || input.startsWith('Answer')) return { do: 'reply', text: 'done' };
        return { do: 'approval', toolName: m[1] as string, grant: { input: { file_path: m[2] } } };
      });
    };
    const withPolicies = (claude: ScriptedAdapter, policies: PolicyRule[], calls: string[]) =>
      make({
        config: {
          ...CONFIG,
          policies,
          tiers: { worker: { adapter: 'claude-sdk', model: 'cheap' } },
        },
        adapters: { 'claude-sdk': { adapter: claude, authRoute: 'api_key' } },
        planner: new FixedPlanner(
          calls.map((call, i) => ({
            key: `k${i}`,
            goal: `do [tool ${call}]`,
            acceptanceCriteria: ['ok'],
            dependsOn: i > 0 ? [`k${i - 1}`] : [],
          })),
        ),
      });

    it('refuses what a policy denies, with its reason, and grants nothing for allow', async () => {
      const claude = claudeWorker();
      const d = withPolicies(
        claude,
        [
          { tool: 'Read', match: 'secrets/**', decision: 'deny', reason: 'keys stay local' },
          // An allow grants nothing beyond the interim policy.
          { decision: 'allow' },
        ],
        ['Read secrets/key.pem', 'Read src/a.ts', 'Read /etc/passwd'],
      );
      await d.start();
      d.submit({ goal: 'g', acceptanceCriteria: ['ok'] });
      await d.settled();
      expect(claude.approvalsAnswered.map((x) => x.kind)).toEqual([
        'reject',
        'allow_once',
        'reject',
      ]);
      expect(claude.approvalsAnswered[0]?.message).toMatch(
        /a policy denies it: keys stay local\. A repo policy refuses this; use the escalate tool/,
      );
      const refused = ofType('worker.approval').map((e) => e.data as { reason: string });
      expect(refused[0]?.reason).toBe('a policy denies it: keys stay local');
      // Nothing to ask the user about.
      expect(ofType('escalation.raised')).toEqual([]);
    });

    it('refuses what a policy asks about, and escalates once per session and rule', async () => {
      const claude = new (class extends ScriptedAdapter {})('claude-sdk', (input, s) => {
        if (input.startsWith('Answer')) {
          // After the answer, the same rule again: refused, not escalated again.
          return { do: 'approval', toolName: 'Edit', grant: { input: { file_path: 'src/b.ts' } } };
        }
        if (s.inputs.length > 1) return { do: 'reply', text: 'done' };
        return { do: 'approval', toolName: 'Edit', grant: { input: { file_path: 'src/a.ts' } } };
      });
      const d = withPolicies(
        claude,
        [{ tool: 'Edit', match: 'src/**', decision: 'ask', reason: 'src is reviewed' }],
        ['Edit src/a.ts'],
      );
      await d.start();
      const id = d.submit({ goal: 'g', acceptanceCriteria: ['ok'] });
      const sub = `${id}/1`;
      await expect.poll(() => tasks()[sub]?.state, { timeout: 5000 }).toBe('input_required');
      expect(claude.approvalsAnswered[0]).toMatchObject({ kind: 'reject' });
      expect(claude.approvalsAnswered[0]?.message).toMatch(/The user has been asked \(escalation /);
      const raised = ofType('escalation.raised', sub);
      expect(raised).toHaveLength(1);
      const x = raised[0]?.data as { id: string; question: string; category: string };
      expect(x.category).toBe('help');
      expect(x.question).toContain('Edit on src/a.ts');
      expect(x.question).toContain('src is reviewed');
      // The Worker's turn ended without the call: the sub-task waits for the answer, not done.
      expect(ofType('task.result', sub)).toHaveLength(0);
      // Raised by the Mini-conductor, so the escalation gate never sees it.
      expect(raised[0]?.source.kind).toBe('mini');
      d.answer(x.id, 'Leave src alone; put it in lib/.');
      await d.settled();
      expect(claude.approvalsAnswered.map((a) => a.kind)).toEqual(['reject', 'reject']);
      expect(claude.approvalsAnswered[0]?.message).toContain(x.id);
      // Asked again after the answer: refused, pointed at the answer, not escalated again.
      expect(claude.approvalsAnswered[1]?.message).toMatch(
        new RegExp(`already answered about this \\(escalation ${x.id}\\)`),
      );
      expect(ofType('escalation.raised', sub)).toHaveLength(1);
    });

    it('leaves what the interim policy refuses to it, with no escalation', async () => {
      const claude = new ScriptedAdapter('claude-sdk', (_input, s) =>
        s.inputs.length > 1 ? { do: 'reply', text: 'done' } : { do: 'approval', toolName: 'Bash' },
      );
      const d = withPolicies(claude, [{ tool: 'Bash', decision: 'ask' }], ['Bash x']);
      await d.start();
      d.submit({ goal: 'g', acceptanceCriteria: ['ok'] });
      await d.settled();
      expect(claude.approvalsAnswered[0]?.message).toMatch(/not a file tool/);
      expect(ofType('escalation.raised')).toEqual([]);
    });

    it('refuses a search of the whole checkout under a deny rule', async () => {
      const claude = new ScriptedAdapter('claude-sdk', (_input, s) =>
        s.inputs.length > 1
          ? { do: 'reply', text: 'done' }
          : { do: 'approval', toolName: 'Grep', grant: { input: { pattern: 'key' } } },
      );
      const d = withPolicies(claude, [{ match: 'secrets/**', decision: 'deny' }], ['Grep x']);
      await d.start();
      d.submit({ goal: 'g', acceptanceCriteria: ['ok'] });
      await d.settled();
      expect(claude.approvalsAnswered[0]).toMatchObject({ kind: 'reject' });
      expect(claude.approvalsAnswered[0]?.message).toMatch(/a policy denies it/);
      // A search of a directory the rule cannot reach is allowed.
      const scoped = new ScriptedAdapter('claude-sdk', (_input, s) =>
        s.inputs.length > 1
          ? { do: 'reply', text: 'done' }
          : { do: 'approval', toolName: 'Grep', grant: { input: { pattern: 'key', path: 'src' } } },
      );
      await d.stop();
      const d2 = withPolicies(scoped, [{ match: 'secrets/**', decision: 'deny' }], ['Grep y']);
      await d2.start();
      d2.submit({ goal: 'g', acceptanceCriteria: ['ok'] });
      await d2.settled();
      expect(scoped.approvalsAnswered[0]).toMatchObject({ kind: 'allow_once' });
    });

    it('raises no second escalation for a Worker without MCP tools (#184)', async () => {
      const claude = claudeWorker(false);
      const d = withPolicies(
        claude,
        [{ tool: 'Edit', decision: 'ask', reason: 'ask first' }],
        ['Edit src/a.ts'],
      );
      await d.start();
      const id = d.submit({ goal: 'g', acceptanceCriteria: ['ok'] });
      const sub = `${id}/1`;
      await expect.poll(() => ofType('escalation.raised', sub).length, { timeout: 5000 }).toBe(1);
      // Only its blocked-turn escalation, which lists the refusal.
      const x = ofType('escalation.raised', sub)[0]?.data as { category: string; question: string };
      expect(x.category).toBe('blocked');
      expect(x.question).toContain('a policy asks the user first: ask first');
      await d.cancel(id);
    });
  });

  it('allows only the exact names of its own MCP tools', async () => {
    const d = make({
      planner: new FixedPlanner(
        ['[mcp-claude]', '[mcp-other]', '[mcp-codex]', '[mcp-spoof1]', '[mcp-spoof2]'].map(
          (m, i) => ({
            key: `k${i}`,
            goal: `call ${m}`,
            acceptanceCriteria: ['ok'],
            dependsOn: i > 0 ? [`k${i - 1}`] : [],
          }),
        ),
      ),
    });
    await d.start();
    d.submit({ goal: 'g', acceptanceCriteria: ['ok'] });
    await d.settled();
    // Only the exact name of one of its own tools passes. Codex calls MCP tools without asking
    // (verified live), so an elicitation is refused like anything else.
    expect(fake.approvalsAnswered.map((x) => x.kind)).toEqual([
      'allow_once',
      'reject',
      'reject',
      'reject',
      'reject',
    ]);
  });

  it('discards a session stopped for a restart that is then not resumed (#153)', async () => {
    const d1 = make({
      planner: new FixedPlanner([{ key: 'long', goal: 'long [hold]', acceptanceCriteria: ['ok'] }]),
    });
    await d1.start();
    const id = d1.submit({ goal: 'g', acceptanceCriteria: ['ok'] });
    await expect
      .poll(() => ofType('worker.vendor_session', `${id}/1`).length, { timeout: 5000 })
      .toBe(1);
    const vendor = (
      ofType('worker.vendor_session', `${id}/1`)[0]?.data as { vendorSessionId: string } | undefined
    )?.vendorSessionId;
    d1.crashForTest();
    expect(fake.discarded).toEqual([]);
    // Restarted with Workers on another adapter: the old session is never resumed.
    const oldFake = fake;
    other = new ScriptedAdapter('other', () => ({ do: 'reply', text: 'done elsewhere' }));
    const d2 = make({
      config: { ...CONFIG, tiers: { worker: { adapter: 'other', model: 'x' } } },
      adapters: {
        fake: { adapter: oldFake, authRoute: 'api_key' },
        other: { adapter: other, authRoute: 'api_key' },
      },
    });
    await d2.start();
    await d2.settled();
    expect(tasks()[id]?.state).toBe('completed');
    expect(oldFake.discarded.map((x) => x.vendorSessionId)).toEqual([vendor]);
    expect(other.sessions.some((s) => s.opts.resume)).toBe(false);
  });

  it('discards a session whose resume failed (#153)', async () => {
    const d1 = make({
      planner: new FixedPlanner([{ key: 'long', goal: 'long [hold]', acceptanceCriteria: ['ok'] }]),
    });
    await d1.start();
    const id = d1.submit({ goal: 'g', acceptanceCriteria: ['ok'] });
    await expect
      .poll(() => ofType('worker.vendor_session', `${id}/1`).length, { timeout: 5000 })
      .toBe(1);
    const vendor = (
      ofType('worker.vendor_session', `${id}/1`)[0]?.data as { vendorSessionId: string } | undefined
    )?.vendorSessionId;
    d1.crashForTest();
    fake = new ScriptedAdapter('fake', () => ({ do: 'reply', text: 'done afresh' }));
    fake.failResumes = true;
    const d2 = make();
    await d2.start();
    await d2.settled();
    expect(tasks()[id]?.state).toBe('completed');
    // The failed resume's session, then the fresh one once it finished. (This scripted adapter
    // numbers its sessions afresh, so the fresh one reuses the id: count both.)
    expect(fake.discarded.map((x) => x.vendorSessionId)).toEqual([vendor, vendor]);
  });

  it('resumes after a crash mid-task without redoing finished work', async () => {
    const d1 = make({
      planner: new FixedPlanner([
        { key: 'quick', goal: 'quick one', acceptanceCriteria: ['ok'] },
        { key: 'long', goal: 'long one [hold]', acceptanceCriteria: ['ok'] },
        { key: 'last', goal: 'last one', acceptanceCriteria: ['ok'], dependsOn: ['long'] },
      ]),
    });
    await d1.start();
    const id = d1.submit({ goal: 'g', acceptanceCriteria: ['ok'] });
    await expect.poll(() => tasks()[`${id}/1`]?.state, { timeout: 5000 }).toBe('completed');
    await expect
      .poll(() => ofType('worker.vendor_session', `${id}/2`).length, { timeout: 5000 })
      .toBe(1);
    const dataOf = <T>(type: string, taskId: string) =>
      ofType(type, taskId)[0]?.data as T | undefined;
    const vendor = dataOf<{ vendorSessionId: string }>(
      'worker.vendor_session',
      `${id}/2`,
    )?.vendorSessionId;
    const crashed = dataOf<{ sessionId: string }>('worker.started', `${id}/2`)?.sessionId;

    // The process dies: nothing is closed or recorded.
    d1.crashForTest();
    fake = new ScriptedAdapter('fake', (input) =>
      input.startsWith('The Mini-conductor restarted')
        ? { do: 'reply', text: 'resumed and done' }
        : script(input),
    );
    const d2 = make();
    await d2.start();
    await d2.settled();

    const all = tasks();
    for (const n of [1, 2, 3]) expect(all[`${id}/${n}`]?.state).toBe('completed');
    expect(all[id]?.state).toBe('completed');
    // The crashed session is recorded as a restart, which does not count as a failed attempt.
    expect(ofType('worker.ended', `${id}/2`)[0]?.data).toMatchObject({
      sessionId: crashed,
      reason: 'restart',
    });
    // It resumed the same vendor session in the same checkout, told that it restarted.
    const resumed = fake.sessions.find((s) => s.opts.resume);
    expect(resumed?.opts.resume?.vendorSessionId).toBe(vendor);
    // Once it finished, it will never be resumed again: discarded (#153), the crash's restart not.
    // (This scripted adapter numbers its sessions afresh, so match the checkout too.)
    expect(
      fake.discarded.filter((x) => x.vendorSessionId === vendor && x.cwd === resumed?.opts.cwd),
    ).toHaveLength(1);
    // With the restarted Mini-conductor's MCP config: a token minted for the new session (#128).
    const resumedSession = (
      ofType('worker.started', `${id}/2`).at(-1)?.data as { sessionId: string } | undefined
    )?.sessionId;
    expect(resumedSession).not.toBe(crashed);
    expect(resumed?.opts.mcpServers?.[0]?.headers).toEqual({
      authorization: `Bearer token-for-${resumedSession}`,
    });
    const firstWs = ofType('worker.started', `${id}/2`)[0]?.data as
      | { workspaceId: string }
      | undefined;
    expect(resumed?.opts.cwd).toBe(join(ws.root, firstWs?.workspaceId ?? '?'));
    expect(ofType('worker.started', `${id}/2`).map((e) => e.data)).toEqual([
      expect.objectContaining({ attempt: 1 }),
      expect.objectContaining({ attempt: 1, previousSessionId: crashed }),
    ]);
    // Finished work was not redone, and the plan was not made again.
    expect(ofType('worker.started', `${id}/1`)).toHaveLength(1);
    expect(ofType('task.planned', id)).toHaveLength(1);
    // One checkout for that sub-task, reused by the resumed session.
    expect(
      new Set(
        ofType('worker.started', `${id}/2`).map(
          (e) => (e.data as { workspaceId: string }).workspaceId,
        ),
      ).size,
    ).toBe(1);
  });

  it('re-plans a task whose plan was never written', async () => {
    store.append({
      v: 1,
      id: newUlid(),
      ts: new Date().toISOString(),
      source: { kind: 'mini', id: 'mini' },
      taskId: 'orphan',
      type: 'task.created',
      data: {
        id: 'orphan',
        goal: 'planned before a crash',
        acceptanceCriteria: ['ok'],
        createdAt: new Date().toISOString(),
      },
    });
    const d = make();
    await d.start();
    await d.settled();
    expect(tasks().orphan?.state).toBe('completed');
  });

  it('fails a task whose planning fails', async () => {
    const d = make({
      planner: {
        plan: async () => {
          throw new Error('no plan');
        },
      },
    });
    await d.start();
    const id = d.submit({ goal: 'g', acceptanceCriteria: ['ok'] });
    await d.settled();
    expect(tasks()[id]?.state).toBe('failed');
  });

  it('runs one Mini-conductor per repo', async () => {
    const d1 = make();
    await d1.start();
    await expect(make().start()).rejects.toThrow(/already running|another Mini-conductor/);
    await d1.stop();
    // A clean stop releases the lock.
    await make().start();
  });

  it('refuses an adapter that may not run Workers, here or in the planner (#183)', () => {
    const refusing = Object.assign(new ScriptedAdapter('fake', script), {
      workerRefused: 'not for Workers (#183)',
    });
    expect(() => make({ adapters: { fake: { adapter: refusing, authRoute: 'api_key' } } })).toThrow(
      /adapter fake: refused for Workers: not for Workers \(#183\)/,
    );
    expect(
      () =>
        new AdapterPlanner({
          worker: { adapter: refusing, authRoute: 'api_key' },
          adapterId: 'acp:codex-acp',
          cwd: dir,
        }),
    ).toThrow(/refused for the planner: not for Workers/);
  });

  it('refuses a Worker adapter that is not on the api_key route', () => {
    expect(() =>
      make({
        adapters: {
          fake: { adapter: fake, authRoute: 'subscription' as unknown as 'api_key' },
        },
      }),
    ).toThrow(/api_key/);
  });
});

describe('planning', () => {
  it('parses a planner reply and rejects invalid ones', () => {
    expect(
      parseProposal(
        '```json\n{"subtasks":[{"key":"a","goal":"g","acceptanceCriteria":["c"]},{"key":"b","goal":"h","acceptanceCriteria":["d"],"dependsOn":["a"]}]}\n```',
      ).subtasks.map((s) => s.key),
    ).toEqual(['a', 'b']);
    expect(() => parseProposal('Here is my plan')).toThrow(/not JSON/);
    // A hostile reply (a long whitespace run) is refused in linear time; an over-long one at once (#203).
    const t0 = performance.now();
    expect(() => parseProposal(`x${' '.repeat(200_000)}y`)).toThrow(/not JSON/);
    expect(() => parseProposal(' '.repeat(300 * 1024))).toThrow(/longer than/);
    expect(performance.now() - t0).toBeLessThan(5000);
    // `indivisible` is kept only when true (#110).
    expect(
      parseProposal(
        '{"subtasks":[{"key":"a","goal":"g","acceptanceCriteria":["c"],"indivisible":true},{"key":"b","goal":"h","acceptanceCriteria":["d"],"indivisible":false}]}',
      ).subtasks.map((s) => s.indivisible),
    ).toEqual([true, undefined]);
    expect(() =>
      parseProposal(
        '{"subtasks":[{"key":"a","goal":"g","acceptanceCriteria":["c"],"dependsOn":["a"]}]}',
      ),
    ).toThrow(/itself/);
    expect(() => parseProposal('{"subtasks":[]}')).toThrow();
  });

  it('plans with a session on the mini tier, retrying once on an invalid reply', async () => {
    const replies = [
      'Sure! Let me think.',
      '{"rationale":"r","subtasks":[{"key":"x","goal":"X","acceptanceCriteria":["done"]}]}',
    ];
    const planner = new ScriptedAdapter('planner', () => ({
      do: 'reply',
      text: replies.shift() ?? '',
    }));
    planner.replyUsage = { cacheReadTokens: 8 };
    const p = new AdapterPlanner({
      worker: { adapter: planner, authRoute: 'api_key' },
      adapterId: 'planner',
      model: 'mid',
      cwd: '/repo',
    });
    const plan = await p.plan({
      id: 't',
      goal: 'Do X',
      acceptanceCriteria: ['X done'],
      priority: 'p2',
      createdAt: new Date().toISOString(),
    });
    expect(plan.subtasks).toEqual([{ key: 'x', goal: 'X', acceptanceCriteria: ['done'] }]);
    expect(plan.planner).toMatchObject({ adapter: 'planner', model: 'mid' });
    // Each of the two turns reported 10 input tokens, 8 of them read from the cache (#355).
    expect(plan.usage).toMatchObject({ inputTokens: 20, outputTokens: 4, cacheReadTokens: 16 });
    expect(plan.usage).not.toHaveProperty('cacheWriteTokens');
    expect(planner.sessions[0]?.inputs).toHaveLength(2);
    expect(planner.sessions[0]?.opts.systemPrompt).toContain('never write or change code');
    expect(planner.open).toBe(0);
    // Never resumed: its session is discarded once closed (#237).
    expect(planner.discarded).toEqual([
      { vendorSessionId: planner.sessions[0]?.handle.vendorSessionId, cwd: '/repo' },
    ]);
  });

  it('sums the 1-hour cache writes over its turns (#371)', async () => {
    const replies = [
      'Sure! Let me think.',
      '{"rationale":"r","subtasks":[{"key":"x","goal":"X","acceptanceCriteria":["done"]}]}',
    ];
    const planner = new ScriptedAdapter('planner', () => ({
      do: 'reply',
      text: replies.shift() ?? '',
    }));
    planner.replyUsage = { cacheReadTokens: 4, cacheWriteTokens: 3, cacheWrite1hTokens: 2 };
    const p = new AdapterPlanner({
      worker: { adapter: planner, authRoute: 'api_key' },
      adapterId: 'planner',
      model: 'mid',
      cwd: '/repo',
    });
    const plan = await p.plan({
      id: 't',
      goal: 'Do X',
      acceptanceCriteria: ['X done'],
      priority: 'p2',
      createdAt: new Date().toISOString(),
    });
    expect(plan.usage).toMatchObject({
      inputTokens: 20,
      cacheReadTokens: 8,
      cacheWriteTokens: 6,
      cacheWrite1hTokens: 4,
    });
  });
});

describe('AdapterPlanner reads (#206)', () => {
  it('allows reads and searches inside its checkout, and nothing else', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'tacet-planner-reads-'));
    try {
      writeFileSync(join(cwd, 'a.ts'), 'x');
      // The planner asks twice per plan (one retry), so two plans of two requests each.
      const answered: string[] = [];
      for (const steps of [
        [
          { do: 'approval', toolName: 'Read', grant: { input: { file_path: join(cwd, 'a.ts') } } },
          { do: 'approval', toolName: 'Read', grant: { input: { file_path: '/etc/passwd' } } },
        ],
        [
          { do: 'approval', toolName: 'Grep', grant: { input: { pattern: 'x' } } },
          {
            do: 'approval',
            toolName: 'Write',
            grant: { input: { file_path: 'b.ts', content: '' } },
          },
        ],
      ] as Script[][]) {
        const planner = new ScriptedAdapter(
          'claude-sdk',
          () => steps.shift() ?? { do: 'reply', text: '' },
        );
        const p = new AdapterPlanner({
          worker: { adapter: planner, authRoute: 'api_key' },
          adapterId: 'claude-sdk',
          model: 'mid',
          cwd,
        });
        await p
          .plan({
            id: 't',
            goal: 'Do X',
            acceptanceCriteria: ['X'],
            priority: 'p2',
            createdAt: new Date().toISOString(),
          })
          .catch(() => undefined);
        answered.push(...planner.approvalsAnswered.map((d) => d.kind));
      }
      expect(answered).toEqual(['allow_once', 'reject', 'allow_once', 'reject']);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('refuses reads a policy denies or asks about (#25)', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'tacet-planner-policy-'));
    try {
      const steps: Script[] = [
        { do: 'approval', toolName: 'Read', grant: { input: { file_path: 'secrets/k.pem' } } },
        { do: 'approval', toolName: 'Read', grant: { input: { file_path: 'docs/a.md' } } },
      ];
      const planner = new ScriptedAdapter(
        'claude-sdk',
        () => steps.shift() ?? { do: 'reply', text: '' },
      );
      await new AdapterPlanner({
        worker: { adapter: planner, authRoute: 'api_key' },
        adapterId: 'claude-sdk',
        model: 'mid',
        cwd,
        policies: [
          { match: 'secrets/**', decision: 'deny' },
          { match: 'docs/**', decision: 'ask' },
        ],
      })
        .plan({
          id: 't',
          goal: 'Do X',
          acceptanceCriteria: ['X'],
          priority: 'p2',
          createdAt: new Date().toISOString(),
        })
        .catch(() => undefined);
      expect(planner.approvalsAnswered.map((d) => d.kind)).toEqual(['reject', 'reject']);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});

describe('MiniConductor review fixes', () => {
  const env = (taskId: string, type: string, data: unknown, sessionId?: string): EventEnvelope =>
    ({
      v: 1,
      id: newUlid(),
      ts: new Date().toISOString(),
      source: { kind: 'mini', id: 'test' },
      taskId,
      ...(sessionId ? { sessionId } : {}),
      type,
      data,
    }) as EventEnvelope;
  const lastSession = (taskId: string) =>
    (ofType('worker.started', taskId).at(-1)?.data as { sessionId: string } | undefined)?.sessionId;
  const raise = (taskId: string, escId: string) =>
    store.append(
      env(
        taskId,
        'escalation.raised',
        {
          id: escId,
          taskId,
          question: 'Which database?',
          urgency: 'normal',
          createdAt: new Date().toISOString(),
          status: 'pending',
        },
        lastSession(taskId),
      ),
    );

  it('settles only once the parent is rolled up, even when sessions close slowly', async () => {
    fake.closeDelayMs = 300;
    const d = make({ pollMs: 60_000 });
    await d.start();
    const id = d.submit({ goal: 'g', acceptanceCriteria: ['ok'] });
    await d.settled();
    expect(tasks()[id]?.state).toBe('completed');
  });

  it('ends a run whose session vanishes without an error, revokes its token and retries', async () => {
    let first = true;
    fake = new ScriptedAdapter('fake', (input) => {
      if (first) {
        first = false;
        return { do: 'vanish' };
      }
      return script(input);
    });
    const d = make();
    await d.start();
    const id = d.submit({ goal: 'g', acceptanceCriteria: ['ok'] });
    await d.settled();
    expect(tasks()[`${id}/1`]?.state).toBe('completed');
    expect(
      ofType('worker.ended', `${id}/1`).map((e) => (e.data as { reason: string }).reason),
    ).toEqual(['failed', 'finished']);
    expect(revoked.sort()).toEqual(minted.sort());
  });

  it('retries when the first message cannot be sent', async () => {
    fake.failSends = 1;
    const d = make();
    await d.start();
    const id = d.submit({ goal: 'g', acceptanceCriteria: ['ok'] });
    await d.settled();
    expect(tasks()[`${id}/1`]?.state).toBe('completed');
    expect(ofType('worker.started', `${id}/1`)).toHaveLength(2);
    expect(revoked.sort()).toEqual(minted.sort());
  });

  it('delivers an answer that arrives before the turn ends, once, instead of completing', async () => {
    const escId = newUlid();
    fake = new ScriptedAdapter('fake', (input, s) => {
      if (input.includes('[late]') && s.inputs.length === 1) {
        const sub = ofType('worker.started').at(-1)?.taskId as string;
        raise(sub, escId);
        // The gate answers after the tool returned `pending`, before the turn ends.
        store.append(env(sub, 'escalation.resolved', { escalationId: escId, answer: 'Postgres' }));
        return { do: 'reply', text: 'waiting for the answer' };
      }
      return script(input);
    });
    const d = make({
      planner: new FixedPlanner([
        { key: 'a', goal: 'pick a db [late]', acceptanceCriteria: ['ok'] },
      ]),
    });
    await d.start();
    const id = d.submit({ goal: 'g', acceptanceCriteria: ['ok'] });
    await d.settled();
    expect(tasks()[`${id}/1`]?.state).toBe('completed');
    expect(fake.sessions[0]?.inputs).toEqual([
      expect.stringContaining('Sub-task: pick a db'),
      `Answer to your escalation ${escId}: Postgres`,
    ]);
    expect(ofType('escalation.delivered', `${id}/1`)).toHaveLength(1);
  });

  it('does not resend an answer the Worker got in the tool result', async () => {
    const escId = newUlid();
    fake = new ScriptedAdapter('fake', (input, s) => {
      if (input.includes('[inline]') && s.inputs.length === 1) {
        const sub = ofType('worker.started').at(-1)?.taskId as string;
        raise(sub, escId);
        store.append([
          env(sub, 'escalation.resolved', { escalationId: escId, answer: 'Postgres' }),
          env(sub, 'escalation.delivered', { escalationId: escId, inline: true }),
        ]);
        return { do: 'reply', text: 'used Postgres' };
      }
      return script(input);
    });
    const d = make({
      planner: new FixedPlanner([{ key: 'a', goal: 'db [inline]', acceptanceCriteria: ['ok'] }]),
    });
    await d.start();
    const id = d.submit({ goal: 'g', acceptanceCriteria: ['ok'] });
    await d.settled();
    expect(tasks()[`${id}/1`]?.state).toBe('completed');
    expect(fake.sessions[0]?.inputs).toHaveLength(1);
  });

  it('answers with the decision text when an escalation is resolved by a decision', async () => {
    const escId = newUlid();
    fake = new ScriptedAdapter('fake', (input, s) => {
      if (input.includes('[decide]') && s.inputs.length === 1) {
        raise(ofType('worker.started').at(-1)?.taskId as string, escId);
        return { do: 'reply', text: 'waiting' };
      }
      return script(input);
    });
    const d = make({
      planner: new FixedPlanner([{ key: 'a', goal: 'db [decide]', acceptanceCriteria: ['ok'] }]),
    });
    await d.start();
    const id = d.submit({ goal: 'g', acceptanceCriteria: ['ok'] });
    const sub = `${id}/1`;
    await expect.poll(() => tasks()[sub]?.state, { timeout: 5000 }).toBe('input_required');
    // The parent shows that it waits on the user (ADR-003 §4).
    await expect.poll(() => tasks()[id]?.state, { timeout: 5000 }).toBe('input_required');
    const decisionId = newUlid();
    store.append([
      env(sub, 'decision.recorded', {
        id: decisionId,
        escalationId: escId,
        taskId: sub,
        topic: 'database',
        decision: 'SQLite',
        scope: 'task',
        source: 'user',
        decidedAt: new Date().toISOString(),
      }),
      env(sub, 'escalation.resolved', { escalationId: escId, decisionId }),
    ]);
    await d.settled();
    expect(tasks()[sub]?.state).toBe('completed');
    expect(tasks()[id]?.state).toBe('completed');
    expect(fake.sessions[0]?.inputs.at(-1)).toBe(`Answer to your escalation ${escId}: SQLite`);
  });

  it('retries after failed verification, with the feedback in the first message', async () => {
    let calls = 0;
    const d = make({
      verifier: {
        verify: async () => {
          calls += 1;
          return calls === 1
            ? { status: 'failed', commands: ['pnpm test'], notes: 'tests red' }
            : { status: 'passed', commands: ['pnpm test'] };
        },
      },
    });
    await d.start();
    const id = d.submit({ goal: 'g', acceptanceCriteria: ['ok'] });
    await d.settled();
    expect(tasks()[`${id}/1`]?.state).toBe('completed');
    expect(fake.sessions[1]?.inputs[0]).toContain('The previous attempt did not succeed');
    expect(revoked.sort()).toEqual(minted.sort());
  });

  it('treats a login problem as auth_required, without spending attempts', async () => {
    fake = new ScriptedAdapter('fake', () => ({ do: 'auth' }));
    const d = make();
    await d.start();
    const id = d.submit({ goal: 'g', acceptanceCriteria: ['ok'] });
    await d.settled();
    expect(tasks()[`${id}/1`]?.state).toBe('auth_required');
    expect(tasks()[id]?.state).toBe('auth_required');
    expect(ofType('worker.started', `${id}/1`)).toHaveLength(1);
  });

  it('fails a sub-task whose checkout cannot be made, and runs the others', async () => {
    const create = ws.create.bind(ws);
    let calls = 0;
    // The first checkout (sub-task 1, scheduled first) cannot be made.
    ws.create = async (workerId: string) => {
      calls += 1;
      if (calls === 1) throw new Error('disk full');
      return create(workerId);
    };
    const d = make({
      planner: new FixedPlanner([
        { key: 'a', goal: 'one', acceptanceCriteria: ['ok'] },
        { key: 'b', goal: 'two', acceptanceCriteria: ['ok'] },
      ]),
    });
    await d.start();
    const id = d.submit({ goal: 'g', acceptanceCriteria: ['ok'] });
    await d.settled();
    expect(tasks()[`${id}/1`]?.state).toBe('failed');
    expect(tasks()[`${id}/2`]?.state).toBe('completed');
    expect(tasks()[id]?.state).toBe('failed');
  });

  it('resumes after a clean stop as well as after a crash', async () => {
    const d1 = make({
      planner: new FixedPlanner([{ key: 'a', goal: 'long [hold]', acceptanceCriteria: ['ok'] }]),
    });
    await d1.start();
    const id = d1.submit({ goal: 'g', acceptanceCriteria: ['ok'] });
    await expect
      .poll(() => ofType('worker.vendor_session', `${id}/1`).length, { timeout: 5000 })
      .toBe(1);
    await d1.stop();
    expect(ofType('worker.ended', `${id}/1`)[0]?.data).toMatchObject({ reason: 'restart' });
    expect(revoked.sort()).toEqual(minted.sort());
    fake = new ScriptedAdapter('fake', (input) =>
      input.startsWith('The Mini-conductor restarted')
        ? { do: 'reply', text: 'done' }
        : script(input),
    );
    const d2 = make();
    await d2.start();
    await d2.settled();
    expect(tasks()[id]?.state).toBe('completed');
    expect(fake.sessions[0]?.opts.resume).toBeDefined();
  });

  it('takes over a lock left by a process that is gone', async () => {
    writeFileSync(join(dir, 'mini.lock'), '2147483646\n');
    await make().start();
  });

  it('charges the planner session to the planned task', async () => {
    const d = make({
      planner: {
        plan: async () => ({
          subtasks: [{ key: 'a', goal: 'g', acceptanceCriteria: ['ok'] }],
          usage: { inputTokens: 1200, outputTokens: 300 },
        }),
      },
    });
    await d.start();
    const id = d.submit({ goal: 'g', acceptanceCriteria: ['ok'] });
    await d.settled();
    expect(tasks()[id]?.usage).toMatchObject({ inputTokens: 1200, outputTokens: 300 });
  });

  it('refuses sub-task ids, duplicate ids and parentId from outside', async () => {
    const d = make();
    await d.start();
    expect(() => d.submit({ goal: 'g', acceptanceCriteria: ['ok'], id: 'a/1' })).toThrow(/"\/"/);
    d.submit({ goal: 'g', acceptanceCriteria: ['ok'], id: 'same' });
    expect(() => d.submit({ goal: 'g', acceptanceCriteria: ['ok'], id: 'same' })).toThrow(/exists/);
    expect(() =>
      d.submit({ goal: 'g', acceptanceCriteria: ['ok'], parentId: 'x' } as never),
    ).toThrow(/sub-tasks/);
  });

  for (const how of ['stop', 'crash'] as const) {
    it(`runs a waiting sub-task again after a ${how} once its escalation is answered`, async () => {
      const escId = newUlid();
      fake = new ScriptedAdapter('fake', (input, sess) => {
        if (input.includes('[wait]') && sess.inputs.length === 1) {
          raise(ofType('worker.started').at(-1)?.taskId as string, escId);
          return { do: 'reply', text: 'waiting' };
        }
        return script(input);
      });
      const d1 = make({
        planner: new FixedPlanner([{ key: 'a', goal: 'db [wait]', acceptanceCriteria: ['ok'] }]),
      });
      await d1.start();
      const id = d1.submit({ goal: 'g', acceptanceCriteria: ['ok'] });
      const sub = `${id}/1`;
      await expect.poll(() => tasks()[sub]?.state, { timeout: 5000 }).toBe('input_required');
      if (how === 'stop') await d1.stop();
      else d1.crashForTest();
      // The answer arrives while no Mini-conductor is running.
      store.append(env(sub, 'escalation.resolved', { escalationId: escId, answer: 'Postgres' }));
      fake = new ScriptedAdapter('fake', script);
      const d2 = make();
      await d2.start();
      await d2.settled();
      expect(tasks()[sub]?.state).toBe('completed');
      expect(tasks()[id]?.state).toBe('completed');
      // The answer went into the first message of the new session, once.
      const first = fake.sessions[0]?.inputs[0] ?? '';
      expect(first).toContain(`Answer to your escalation ${escId}: Postgres`);
      expect(ofType('escalation.delivered', sub)).toHaveLength(1);
    });
  }

  it('retries an auth_required sub-task after a restart', async () => {
    fake = new ScriptedAdapter('fake', () => ({ do: 'auth' }));
    const d1 = make();
    await d1.start();
    const id = d1.submit({ goal: 'g', acceptanceCriteria: ['ok'] });
    await d1.settled();
    expect(tasks()[id]?.state).toBe('auth_required');
    await d1.stop();
    // The user fixed the key.
    fake = new ScriptedAdapter('fake', script);
    const d2 = make();
    await d2.start();
    await d2.settled();
    expect(tasks()[`${id}/1`]?.state).toBe('completed');
    expect(tasks()[id]?.state).toBe('completed');
  });

  it('writes nothing more after a crash while a session is starting', async () => {
    fake.startDelayMs = 200;
    const d = make();
    await d.start();
    const id = d.submit({ goal: 'g', acceptanceCriteria: ['ok'] });
    await expect.poll(() => ofType('worker.started', `${id}/1`).length, { timeout: 5000 }).toBe(1);
    d.crashForTest();
    const before = store.count();
    await new Promise((r) => setTimeout(r, 400));
    expect(store.count()).toBe(before);
    // The session that finished starting was given back, and its token revoked.
    expect(fake.open).toBe(0);
    expect(revoked.sort()).toEqual(minted.sort());
  });

  describe('Worker health', () => {
    let t = Date.parse('2026-11-09T12:00:00.000Z');
    const now = () => new Date(t);
    const advance = (seconds: number) => {
      t += seconds * 1000;
    };
    const health = {
      ...CONFIG,
      workers: { max: 4, max_attempts: 3, stuck_after_s: 300, nudge_grace_s: 900 },
    };

    it('nudges a silent Worker, then replaces it, and the retry carries on', async () => {
      let sessions = 0;
      fake = new ScriptedAdapter('fake', (input) => {
        if (input.startsWith('Sub-task')) {
          sessions += 1;
          if (sessions === 1) return { do: 'hold' };
        }
        return script(input);
      });
      const d = make({ config: health, now });
      await d.start();
      const id = d.submit({ goal: 'g', acceptanceCriteria: ['ok'] });
      const sub = `${id}/1`;
      await expect
        .poll(() => ofType('worker.vendor_session', sub).length, { timeout: 5000 })
        .toBe(1);
      advance(299);
      await new Promise((r) => setTimeout(r, 100));
      expect(ofType('worker.nudged', sub)).toHaveLength(0);
      advance(2);
      await expect.poll(() => ofType('worker.nudged', sub).length, { timeout: 5000 }).toBe(1);
      // Recorded, not sent: real adapters would queue it as the next turn.
      expect(fake.sessions[0]?.inputs).toHaveLength(1);
      advance(899);
      await new Promise((r) => setTimeout(r, 100));
      expect(ofType('worker.ended', sub)).toHaveLength(0);
      advance(2);
      await d.settled();
      expect(ofType('worker.ended', sub).map((e) => (e.data as { reason: string }).reason)).toEqual(
        ['stuck', 'finished'],
      );
      expect(tasks()[sub]?.state).toBe('completed');
      expect(
        ofType('worker.started', sub).map((e) => (e.data as { attempt: number }).attempt),
      ).toEqual([1, 2]);
    });

    it('takes progress reports as signs of life, whatever the backend clock says', async () => {
      fake = new ScriptedAdapter('fake', (input) =>
        input.startsWith('Sub-task') ? { do: 'hold' } : script(input),
      );
      // The MCP backend's clock runs an hour ahead of the daemon's.
      const backend = new EventLogBackend({ store, now: () => new Date(t + 3_600_000) });
      const d = make({ config: health, now });
      await d.start();
      const id = d.submit({ goal: 'g', acceptanceCriteria: ['ok'] });
      const sub = `${id}/1`;
      await expect
        .poll(() => ofType('worker.vendor_session', sub).length, { timeout: 5000 })
        .toBe(1);
      const binding = { workerSessionId: minted[0] ?? '', taskId: sub };
      for (let i = 0; i < 4; i++) {
        advance(200);
        await backend.reportProgress(binding, { summary: `step ${i}` });
        await new Promise((r) => setTimeout(r, 60));
      }
      expect(ofType('worker.progress', sub)).toHaveLength(4);
      expect(ofType('worker.nudged', sub)).toHaveLength(0);
      // Then silence: the skewed timestamps must not push the heartbeat into the future.
      advance(301);
      await expect.poll(() => ofType('worker.nudged', sub).length, { timeout: 5000 }).toBe(1);
    });

    it('leaves a Worker in a long tool call alone, but not forever', async () => {
      fake = new ScriptedAdapter('fake', (input) =>
        input.startsWith('Sub-task') ? { do: 'tool-hold' } : script(input),
      );
      const d = make({ config: health, now });
      await d.start();
      const id = d.submit({ goal: 'g', acceptanceCriteria: ['ok'] });
      const sub = `${id}/1`;
      await expect.poll(() => ofType('agent.tool.call', sub).length, { timeout: 5000 }).toBe(1);
      advance(1199);
      await new Promise((r) => setTimeout(r, 150));
      expect(ofType('worker.nudged', sub)).toHaveLength(0);
      // Open for stuck_after_s + nudge_grace_s: a hung watcher or prompt, not a long test run.
      advance(2);
      await expect.poll(() => ofType('worker.nudged', sub).length, { timeout: 5000 }).toBe(1);
      advance(901);
      await expect
        .poll(() => ofType('worker.ended', sub).map((e) => (e.data as { reason: string }).reason), {
          timeout: 5000,
        })
        .toEqual(['stuck']);
      await expect.poll(() => ofType('worker.started', sub).length, { timeout: 5000 }).toBe(2);
    });

    it('leaves a Worker waiting on an answer alone', async () => {
      const escId = newUlid();
      fake = new ScriptedAdapter('fake', (_input, sess) => {
        if (sess.inputs.length === 1) {
          const started = ofType('worker.started').at(-1);
          store.append({
            v: 1,
            id: newUlid(t),
            ts: now().toISOString(),
            source: { kind: 'worker', id: 'w' },
            taskId: started?.taskId as string,
            sessionId: (started?.data as { sessionId: string } | undefined)?.sessionId ?? '',
            type: 'escalation.raised',
            data: {
              id: escId,
              taskId: started?.taskId,
              question: 'q?',
              urgency: 'normal',
              createdAt: now().toISOString(),
              status: 'pending',
            },
          } as EventEnvelope);
          return { do: 'reply', text: 'waiting' };
        }
        // The answer starts a long, quiet turn.
        return { do: 'hold' };
      });
      const d = make({ config: health, now });
      await d.start();
      const id = d.submit({ goal: 'g', acceptanceCriteria: ['ok'] });
      const sub = `${id}/1`;
      await expect.poll(() => tasks()[sub]?.state, { timeout: 5000 }).toBe('input_required');
      advance(3600);
      await new Promise((r) => setTimeout(r, 150));
      expect(ofType('worker.nudged', sub)).toHaveLength(0);
      // The answer after an hour starts a new turn: the wait is not silence.
      store.append(env(sub, 'escalation.resolved', { escalationId: escId, answer: 'yes' }));
      await expect
        .poll(() => ofType('escalation.delivered', sub).length, { timeout: 5000 })
        .toBe(1);
      await new Promise((r) => setTimeout(r, 150));
      expect(ofType('worker.nudged', sub)).toHaveLength(0);
      advance(301);
      await expect.poll(() => ofType('worker.nudged', sub).length, { timeout: 5000 }).toBe(1);
    });

    it('starts the heartbeat afresh after a restart', async () => {
      fake = new ScriptedAdapter('fake', (input) =>
        input.startsWith('Sub-task') ? { do: 'hold' } : script(input),
      );
      const d1 = make({ config: health, now });
      await d1.start();
      const id = d1.submit({ goal: 'g', acceptanceCriteria: ['ok'] });
      const sub = `${id}/1`;
      await expect
        .poll(() => ofType('worker.vendor_session', sub).length, { timeout: 5000 })
        .toBe(1);
      d1.crashForTest();
      // Hours pass before the Mini-conductor comes back.
      advance(5 * 3600);
      fake = new ScriptedAdapter('fake', () => ({ do: 'hold' }));
      const d2 = make({ config: health, now });
      await d2.start();
      await expect.poll(() => ofType('worker.started', sub).length, { timeout: 5000 }).toBe(2);
      await new Promise((r) => setTimeout(r, 150));
      expect(ofType('worker.nudged', sub)).toHaveLength(0);
    });
  });
});

describe('terminalStream (#201)', () => {
  const text = (b: Uint8Array) => new TextDecoder().decode(b);

  it('is there only for a running session whose adapter has a terminal', async () => {
    fake = new ScriptedAdapter('fake', () => ({ do: 'hold' }));
    const d = make();
    await d.start();
    const id = d.submit({ goal: 'g', acceptanceCriteria: ['ok'] });
    await expect.poll(() => ofType('worker.vendor_session', `${id}/1`).length).toBe(1);
    expect(d.terminalStream(minted[0] ?? '')).toBeUndefined();
    expect(d.terminalStream('no-such-session')).toBeUndefined();
  });

  /** A running session on a terminal adapter, and its terminal. */
  async function running(endOnClose = true) {
    const term = new ScriptedTerminalAdapter('fake', () => ({ do: 'hold' }));
    term.endOnClose = endOnClose;
    fake = term;
    const d = make();
    await d.start();
    const id = d.submit({ goal: 'g', acceptanceCriteria: ['ok'] });
    await expect.poll(() => ofType('worker.vendor_session', `${id}/1`).length).toBe(1);
    const handle = fake.sessions[0]?.handle;
    if (!handle) throw new Error('no session');
    return { d, id, t: term.terminal(handle), session: minted[0] ?? '' };
  }
  const open = (d: MiniConductor, session: string, signal?: AbortSignal) => {
    const stream = d.terminalStream(session, signal);
    if (!stream) throw new Error('no terminal stream');
    return stream[Symbol.asyncIterator]();
  };

  it('draws the screen, follows the output, and redraws a viewer that fell behind', async () => {
    const { d, t, session } = await running();
    t.push('$ before\r\n');
    const it = open(d, session);
    expect(text((await it.next()).value)).toBe('$ before\r\n');
    t.push('live 1');
    expect(text((await it.next()).value)).toBe('live 1');
    // Dropped for falling behind: a reset, then the whole screen again.
    t.lag();
    t.push('live 2');
    expect(text((await it.next()).value)).toBe('\x1bc$ before\r\nlive 1live 2');
    await it.return?.();
    expect(t.viewers).toBe(0);
  });

  it('does not take a viewer dropped before it read anything for the end of the session', async () => {
    const { d, t, session } = await running();
    t.push('screen');
    const it = open(d, session);
    expect(text((await it.next()).value)).toBe('screen');
    // Dropped while its first frame was still being sent: its stream ends with nothing read.
    t.lag();
    t.push(' more');
    const next = await it.next();
    expect(next.done).toBe(false);
    expect(text(next.value)).toBe('\x1bcscreen more');
    await it.return?.();
  });

  it('lets the terminal go as soon as the viewer leaves, while the Worker prints nothing', async () => {
    const { d, t, session } = await running();
    const left = new AbortController();
    const it = open(d, session, left.signal);
    t.push('x');
    expect(text((await it.next()).value)).toBe('x');
    // Waiting for output that may not come for hours.
    const pending = it.next();
    await expect.poll(() => t.viewers).toBe(1);
    left.abort();
    expect((await pending).done).toBe(true);
    expect(t.viewers).toBe(0);
  });

  it('ends when the session stops running here, even if its terminal does not end', async () => {
    const { d, id, t, session } = await running(false);
    const it = open(d, session);
    t.push('x');
    expect(text((await it.next()).value)).toBe('x');
    const pending = it.next();
    await d.cancel(id);
    expect((await pending).done).toBe(true);
    expect(t.viewers).toBe(0);
    // A session that is no longer running has no terminal to open.
    expect(d.terminalStream(session)).toBeUndefined();
  });
});

describe('handoff reseed (#129)', () => {
  const packet = (next: string) => ({
    goal: 'g',
    acceptanceCriteria: ['ok'],
    stateSummary: 'half done',
    decisions: [],
    filesTouched: ['a.ts'],
    commandsRun: [],
    openQuestions: [],
    nextAction: next,
    verification: { status: 'partial', commands: [] },
  });
  /** The backend as standalone wires it: the Mini-conductor decides and reseeds. */
  const backendFor = (d: MiniConductor) =>
    new EventLogBackend({
      store,
      canHandoff: (b) => d.handoffRefusal(b.workerSessionId),
      onHandoff: (b) => d.handoff(b.workerSessionId),
    });
  const reasons = (sub: string) =>
    ofType('worker.ended', sub).map((e) => (e.data as { reason: string }).reason);

  it('ends the session and seeds a successor from the packet, in the same checkout, with the same restrictions', async () => {
    // The first session holds its turn and hands off; the successor finishes.
    fake = new ScriptedAdapter('fake', (input) =>
      input.includes('handed off') ? { do: 'reply', text: 'done' } : { do: 'hold' },
    );
    const d = make();
    const backend = backendFor(d);
    await d.start();
    const id = d.submit({ goal: 'g', acceptanceCriteria: ['ok'] });
    const sub = `${id}/1`;
    await expect.poll(() => ofType('worker.vendor_session', sub).length, { timeout: 5000 }).toBe(1);
    const first = { workerSessionId: minted[0] ?? '', taskId: sub };
    await expect(
      backend.requestHandoff(first, { reason: 'context', packet: packet('write the burst test') }),
    ).resolves.toMatchObject({ accepted: true });
    await d.settled();
    expect(reasons(sub)).toEqual(['handoff', 'finished']);
    expect(tasks()[sub]?.state).toBe('completed');
    const [a, b] = fake.sessions;
    // Not resumed: a new vendor session, seeded by its first message and read_task.
    expect(b?.opts.resume).toBeUndefined();
    expect(b?.inputs[0]).toContain('handed off');
    expect(b?.inputs[0]).toContain('read_task');
    const successor = { workerSessionId: minted[1] ?? '', taskId: sub };
    expect((await backend.readTask(successor)).handoff?.nextAction).toBe('write the burst test');
    // The same checkout, the same Worker restrictions, a fresh MCP token; the old one revoked.
    expect(b?.opts.cwd).toBe(a?.opts.cwd);
    const { mcpServers: ma, env: ea, ...restA } = a?.opts ?? {};
    const { mcpServers: mb, env: eb, ...restB } = b?.opts ?? {};
    expect(restB).toEqual(restA);
    expect(Object.keys(eb ?? {})).toEqual(Object.keys(ea ?? {}));
    expect(mb?.[0]?.headers).not.toEqual(ma?.[0]?.headers);
    expect(revoked).toContain(minted[0]);
    // Not an attempt: the successor is attempt 1 again, and it records taking the handoff up.
    const started = ofType('worker.started', sub).map(
      (e) => e.data as { attempt: number; previousSessionId?: string },
    );
    expect(started.map((x) => x.attempt)).toEqual([1, 1]);
    expect(started[1]?.previousSessionId).toBe(minted[0]);
    expect(ofType('handoff.accepted', sub).map((e) => e.data)).toEqual([
      expect.objectContaining({ sessionId: minted[1] }),
    ]);
  });

  it('starts the successor from the packet after a crash, never resuming the old session', async () => {
    fake = new ScriptedAdapter('fake', (input) =>
      input.includes('handed off') ? { do: 'reply', text: 'done' } : { do: 'hold' },
    );
    // A Mini-conductor that records the packet but crashes before acting on it.
    const first = make();
    const backend = new EventLogBackend({ store });
    await first.start();
    const id = first.submit({ goal: 'g', acceptanceCriteria: ['ok'] });
    const sub = `${id}/1`;
    await expect.poll(() => ofType('worker.vendor_session', sub).length, { timeout: 5000 }).toBe(1);
    await backend.requestHandoff(
      { workerSessionId: minted[0] ?? '', taskId: sub },
      { reason: 'context', packet: packet('carry on') },
    );
    const vendor = (
      ofType('worker.vendor_session', sub)[0]?.data as { vendorSessionId: string } | undefined
    )?.vendorSessionId;
    // The process dies: nothing is closed or recorded.
    first.crashForTest();
    fake = new ScriptedAdapter('fake', (input) =>
      input.includes('handed off') ? { do: 'reply', text: 'done' } : { do: 'hold' },
    );
    const second = make();
    await second.start();
    await second.settled();
    expect(reasons(sub)).toEqual(['handoff', 'finished']);
    const successor = fake.sessions.at(-1);
    expect(fake.sessions).toHaveLength(1);
    expect(successor?.opts.resume).toBeUndefined();
    expect(successor?.inputs[0]).toContain('read_task');
    expect(ofType('handoff.accepted', sub)).toHaveLength(1);
    // The session that handed off is dropped before its successor starts, as one that is never
    // resumed is (#153); the successor is dropped when it finishes.
    expect(fake.discarded.map((x) => x.vendorSessionId)).toEqual([
      vendor,
      successor?.handle.vendorSessionId,
    ]);
  });

  it('gives a successor without MCP tools the packet itself, redacted (#184)', async () => {
    // The first session has the tools and hands off; its successor's adapter has none.
    class Switching extends ScriptedAdapter {
      mcp = true;
      override capabilities() {
        return { ...super.capabilities(), mcp: this.mcp };
      }
    }
    const sw = new Switching('fake', (input) =>
      input.includes('handed off') ? { do: 'reply', text: 'done' } : { do: 'hold' },
    );
    fake = sw;
    const d = make();
    const backend = backendFor(d);
    await d.start();
    const id = d.submit({ goal: 'g', acceptanceCriteria: ['ok'] });
    const sub = `${id}/1`;
    await expect.poll(() => ofType('worker.vendor_session', sub).length, { timeout: 5000 }).toBe(1);
    sw.mcp = false;
    const secret = `sk-ant-api03-${'x'.repeat(40)}`;
    await backend.requestHandoff(
      { workerSessionId: minted[0] ?? '', taskId: sub },
      {
        reason: 'context',
        packet: { ...packet('wire the parser'), stateSummary: `key ${secret}` },
      },
    );
    await d.settled();
    expect(tasks()[sub]?.state).toBe('completed');
    const first = sw.sessions.at(-1)?.inputs[0] ?? '';
    expect(first).not.toContain('read_task');
    expect(first).toContain('"nextAction":"wire the parser"');
    expect(first).toContain('"filesTouched":["a.ts"]');
    expect(first).not.toContain(secret);
    expect(minted).toHaveLength(1);
  });

  it('keeps the seed for a retry when the successor fails to start', async () => {
    let starts = 0;
    fake = new ScriptedAdapter('fake', (input) =>
      input.includes('handed off') ? { do: 'reply', text: 'done' } : { do: 'hold' },
    );
    const start = fake.start.bind(fake);
    fake.start = async (o) => {
      starts += 1;
      // The second start, the first successor, fails before its first message.
      if (starts === 2) throw new Error('vendor down');
      return start(o);
    };
    const d = make();
    const backend = backendFor(d);
    await d.start();
    const id = d.submit({ goal: 'g', acceptanceCriteria: ['ok'] });
    const sub = `${id}/1`;
    await expect.poll(() => ofType('worker.vendor_session', sub).length, { timeout: 5000 }).toBe(1);
    await backend.requestHandoff(
      { workerSessionId: minted[0] ?? '', taskId: sub },
      { reason: 'context', packet: packet('carry on') },
    );
    await d.settled();
    expect(tasks()[sub]?.state).toBe('completed');
    expect(fake.sessions.at(-1)?.inputs[0]).toContain('read_task');
    expect(ofType('handoff.accepted', sub)).toHaveLength(1);
  });

  it('refuses a handoff while the turn is being checked, recording nothing', async () => {
    let release: () => void = () => {};
    let checking = false;
    const verifier: Verifier = {
      async verify() {
        checking = true;
        await new Promise<void>((r) => {
          release = r;
        });
        return { status: 'passed', commands: ['pnpm test'], notes: '' };
      },
    };
    fake = new ScriptedAdapter('fake', () => ({ do: 'reply', text: 'done' }));
    const d = make({ config: { ...CONFIG, verify: ['pnpm test'] }, verifier });
    const backend = backendFor(d);
    await d.start();
    const id = d.submit({ goal: 'g', acceptanceCriteria: ['ok'] });
    const sub = `${id}/1`;
    await expect.poll(() => checking, { timeout: 5000 }).toBe(true);
    await expect(
      backend.requestHandoff(
        { workerSessionId: minted[0] ?? '', taskId: sub },
        { reason: 'context', packet: packet('late') },
      ),
    ).rejects.toThrow(/being checked/);
    expect(ofType('handoff.requested', sub)).toHaveLength(0);
    release();
    await d.settled();
    expect(reasons(sub)).toEqual(['finished']);
  });

  it('refuses a handoff from a session that is not running, or past max_handoffs', async () => {
    fake = new ScriptedAdapter('fake', () => ({ do: 'hold' }));
    const d = make({ config: { ...CONFIG, workers: { ...CONFIG.workers, max_handoffs: 1 } } });
    const backend = backendFor(d);
    await d.start();
    const id = d.submit({ goal: 'g', acceptanceCriteria: ['ok'] });
    const sub = `${id}/1`;
    await expect.poll(() => ofType('worker.vendor_session', sub).length, { timeout: 5000 }).toBe(1);
    expect(d.handoffRefusal('not-a-session')).toMatch(/not running/);
    await backend.requestHandoff(
      { workerSessionId: minted[0] ?? '', taskId: sub },
      { reason: 'context', packet: packet('one') },
    );
    await expect.poll(() => fake.sessions.length, { timeout: 5000 }).toBe(2);
    await expect.poll(() => ofType('handoff.accepted', sub).length, { timeout: 5000 }).toBe(1);
    // The limit: refused before anything is recorded.
    const second = { workerSessionId: minted[1] ?? '', taskId: sub };
    await expect(
      backend.requestHandoff(second, { reason: 'context', packet: packet('two') }),
    ).rejects.toThrow(/handoff limit reached \(1 for this sub-task\)/);
    expect(ofType('handoff.requested', sub)).toHaveLength(1);
    // A canceled task's session is gone at once.
    await d.cancel(id);
    expect(d.handoffRefusal(minted[1] ?? '')).toMatch(/not running/);
  });
});

describe('Workers without the Mini-conductor MCP tools (#184)', () => {
  /** As Gemini CLI in an untrusted checkout: approvals round-trip, no MCP client. */
  class NoMcp extends ScriptedAdapter {
    override capabilities() {
      return { ...super.capabilities(), mcp: false };
    }
  }

  it('mints no MCP token, passes no server, and prompts without Tacet tools', async () => {
    const gemini = new NoMcp('fake', script);
    const d = make({
      adapters: { fake: { adapter: gemini, authRoute: 'api_key' } },
      config: { ...CONFIG, tiers: { worker: { adapter: 'fake', model: 'cheap' } } },
    });
    await d.start();
    d.submit({ goal: 'g', acceptanceCriteria: ['ok'] });
    await d.settled();
    expect(minted).toEqual([]);
    const opts = gemini.sessions[0]?.opts;
    expect(opts?.mcpServers).toBeUndefined();
    expect(opts?.systemPrompt).not.toMatch(/escalate|report_progress|record_decision|MCP/);
    expect(opts?.systemPrompt).toMatch(/no Tacet tools/);
  });

  it('asks the user for a Worker that was refused and stopped with nothing done, in the same session', async () => {
    const gemini = new NoMcp('fake', (input) =>
      input.includes('answer to what you said you needed')
        ? { do: 'reply', text: 'Done with the answer.' }
        : { do: 'approval', toolName: 'run_shell_command' },
    );
    const d = make({
      adapters: { fake: { adapter: gemini, authRoute: 'api_key' } },
      config: { ...CONFIG, tiers: { worker: { adapter: 'fake', model: 'cheap' } } },
      planner: new FixedPlanner([{ key: 'a', goal: 'needs a shell', acceptanceCriteria: ['ok'] }]),
    });
    await d.start();
    const id = d.submit({ goal: 'g', acceptanceCriteria: ['ok'] });
    const sub = `${id}/1`;
    await expect.poll(() => tasks()[sub]?.state, { timeout: 5000 }).toBe('input_required');
    // Refused, and told to say what it needs rather than call a tool it does not have.
    expect(gemini.approvalsAnswered).toEqual([
      expect.objectContaining({ kind: 'reject', message: expect.not.stringMatching(/escalate/) }),
    ]);
    const raised = ofType('escalation.raised', sub);
    expect(raised).toHaveLength(1);
    const x = raised[0]?.data as { id: string; question: string; category: string };
    expect(x.category).toBe('blocked');
    expect(x.question).toContain('run_shell_command');
    expect(ofType('task.result', sub)).toHaveLength(0);
    expect(gemini.open).toBe(1);
    d.answer(x.id, 'Skip the shell; edit the file directly.');
    await d.settled();
    expect(gemini.sessions).toHaveLength(1);
    expect(gemini.sessions[0]?.inputs.at(-1)).toBe(
      "The user's answer to what you said you needed: Skip the shell; edit the file directly.",
    );
    expect(tasks()[sub]?.state).toBe('completed');
  });

  it('asks the user when a fix turn after an earlier commit is refused with nothing done', async () => {
    const COMMIT = 'c'.repeat(40);
    let checks = 0;
    const gemini = new NoMcp('fake', (input) =>
      input.startsWith('Verification failed')
        ? { do: 'approval', toolName: 'run_shell_command' }
        : { do: 'reply', text: 'done' },
    );
    const d = make({
      adapters: { fake: { adapter: gemini, authRoute: 'api_key' } },
      config: {
        ...CONFIG,
        tiers: { worker: { adapter: 'fake', model: 'cheap' } },
        verify: ['pnpm test'],
        workers: { ...CONFIG.workers, verify_fix_attempts: 2 },
      },
      // The first turn committed; the fix turn adds nothing, so the branch stays where it was.
      integrator: {
        integrate: async (subtaskId) => ({ commit: COMMIT, ref: `refs/heads/tacet/${subtaskId}` }),
        combine: async () => undefined,
        publish: async (taskId) => `refs/heads/tacet/result/${taskId}`,
      },
      verifier: {
        async verify() {
          checks += 1;
          return checks === 1
            ? {
                status: 'failed',
                commands: ['pnpm test'],
                notes: 'x',
                feedback: 'Verification failed.',
              }
            : { status: 'passed', commands: ['pnpm test'] };
        },
      },
    });
    await d.start();
    const id = d.submit({ goal: 'g', acceptanceCriteria: ['ok'] });
    const sub = `${id}/1`;
    await expect.poll(() => tasks()[sub]?.state, { timeout: 5000 }).toBe('input_required');
    expect(checks).toBe(1);
    const raised = ofType('escalation.raised', sub);
    expect(raised.map((e) => (e.data as { category: string }).category)).toEqual(['blocked']);
    expect(raised[0]?.data).toMatchObject({ urgency: 'high' });
  });

  it('stops the Worker after 2 blocked turns in a row and waits for the user (#324)', async () => {
    const gemini = new NoMcp('fake', (input) =>
      input.includes('FINISH')
        ? { do: 'reply', text: 'done' }
        : { do: 'approval', toolName: 'run_shell_command' },
    );
    const d = make({
      adapters: { fake: { adapter: gemini, authRoute: 'api_key' } },
      config: { ...CONFIG, tiers: { worker: { adapter: 'fake', model: 'cheap' } } },
    });
    await d.start();
    const id = d.submit({ goal: 'g', acceptanceCriteria: ['ok'] });
    const sub = `${id}/1`;
    const raised = () =>
      ofType('escalation.raised', sub).map((e) => e.data as { id: string; question: string });
    await expect.poll(() => raised().length, { timeout: 5000 }).toBe(1);
    expect(raised()[0]?.question).not.toMatch(/has been stopped/);
    // The first answer goes to the same session; its next turn is blocked again.
    d.answer(raised()[0]?.id ?? '', 'try again');
    await expect.poll(() => raised().length, { timeout: 5000 }).toBe(2);
    await expect.poll(() => ofType('worker.ended', sub).length, { timeout: 5000 }).toBe(1);
    expect(raised()[1]?.question).toMatch(/blocked 2 turns in a row, so it has been stopped/);
    expect(JSON.stringify(ofType('worker.ended', sub))).toContain('2 blocked turns in a row');
    expect(tasks()[sub]?.state).toBe('input_required');
    expect(gemini.sessions).toHaveLength(1);
    // Nothing starts until the user answers; then a fresh session gets the answer.
    await new Promise((r) => setTimeout(r, 100));
    expect(gemini.sessions).toHaveLength(1);
    d.answer(raised()[1]?.id ?? '', 'FINISH it without a shell');
    await d.settled();
    expect(gemini.sessions).toHaveLength(2);
    expect(gemini.sessions[1]?.inputs[0]).toContain('FINISH it without a shell');
    expect(tasks()[sub]?.state).toBe('completed');
  });

  it('lets a review that was refused something finish as before', async () => {
    const gemini = new NoMcp('fake', () => ({ do: 'approval', toolName: 'run_shell_command' }));
    const d = make({
      adapters: { fake: { adapter: gemini, authRoute: 'api_key' } },
      config: { ...CONFIG, tiers: { worker: { adapter: 'fake', model: 'cheap' } } },
      planner: new FixedPlanner([
        { key: 'a', goal: 'review it', acceptanceCriteria: ['ok'], kind: 'review' },
      ]),
    });
    await d.start();
    const id = d.submit({ goal: 'g', acceptanceCriteria: ['ok'] });
    await d.settled();
    expect(ofType('escalation.raised', `${id}/1`)).toHaveLength(0);
    expect(tasks()[`${id}/1`]?.state).toBe('completed');
  });

  it('refuses a Worker with neither MCP tools nor approval requests', async () => {
    class Mute extends ScriptedAdapter {
      override capabilities() {
        return { ...super.capabilities(), mcp: false, approvals: 'none' as const };
      }
    }
    const mute = new Mute('fake', script);
    // Refused at construction, once, rather than on every attempt.
    expect(() =>
      make({
        adapters: { fake: { adapter: mute, authRoute: 'api_key' } },
        config: { ...CONFIG, tiers: { worker: { adapter: 'fake', model: 'cheap' } } },
      }),
    ).toThrow(/fake has neither Tacet's MCP tools nor approval requests/);
    expect(mute.sessions).toHaveLength(0);
  });

  it('never takes a tool on an empty server name for its own', () => {
    expect(isOwnMcpTool({ toolName: 'mcp____escalate' }, '')).toBe(false);
    expect(isOwnMcpTool({ toolName: 'mcp__tacet__escalate' }, 'tacet')).toBe(true);
  });
});

describe('budgets (#35)', () => {
  const lastEscalation = (taskId: string) =>
    ofType('escalation.raised', taskId).at(-1)?.data as
      | { id: string; question: string }
      | undefined;
  const reasonsOf = (sub: string) =>
    ofType('worker.ended', sub).map((e) => (e.data as { reason: string }).reason);

  it('stops the Worker at the task cap, starts none, and resumes once the user raises it', async () => {
    let turns = 0;
    fake = new ScriptedAdapter('fake', () =>
      ++turns === 1 ? { do: 'spend', costUsd: 1.5 } : { do: 'reply', text: 'done' },
    );
    const d = make({ config: { ...CONFIG, budget: { per_task_usd: 1 } } });
    await d.start();
    const id = d.submit({ goal: 'g', acceptanceCriteria: ['ok'] });
    const sub = `${id}/1`;
    await expect.poll(() => ofType('budget.exceeded', sub).length, { timeout: 5000 }).toBe(1);
    await expect.poll(() => reasonsOf(sub)).toEqual(['budget']);
    expect(ofType('budget.exceeded', sub)[0]?.data).toMatchObject({
      scope: 'task',
      key: id,
      capUsd: 1,
      spentUsd: 1.5,
    });
    expect(lastEscalation(sub)?.question).toMatch(/has spent \$1\.50 of its \$1\.00 budget/);
    expect(ofType('escalation.raised', sub)[0]?.data).toMatchObject({
      urgency: 'high',
      category: 'blocked',
    });
    expect(tasks()[sub]?.state).toBe('input_required');
    await new Promise((r) => setTimeout(r, 100));
    expect(fake.sessions).toHaveLength(1);

    // Not a bare amount: the cap stays, and it asks again.
    for (const no of ["don't raise past 5", '1,000', 'raise it to $5']) {
      const before = ofType('escalation.raised', sub).length;
      d.answer(lastEscalation(sub)?.id ?? '', no);
      await expect
        .poll(() => ofType('escalation.raised', sub).length, { timeout: 5000 })
        .toBe(before + 1);
    }
    // A cap at or below the spend is not a raise either.
    const before = ofType('escalation.raised', sub).length;
    d.answer(lastEscalation(sub)?.id ?? '', '1.25');
    await expect
      .poll(() => ofType('escalation.raised', sub).length, { timeout: 5000 })
      .toBe(before + 1);
    expect(ofType('budget.raised', sub)).toHaveLength(0);
    expect(fake.sessions).toHaveLength(1);

    // A raise: consumed by the Mini-conductor, never sent to the Worker, which resumes.
    d.answer(lastEscalation(sub)?.id ?? '', '$5');
    await d.settled();
    expect(ofType('budget.raised', sub)[0]?.data).toMatchObject({
      scope: 'task',
      key: id,
      capUsd: 5,
    });
    expect(fake.sessions).toHaveLength(2);
    expect(fake.sessions[1]?.opts.resume).toBeDefined();
    expect(fake.sessions[1]?.inputs.join('\n')).not.toMatch(/\$5/);
    expect(tasks()[sub]?.state).toBe('completed');
    // A budget stop is not a failed attempt.
    expect(
      ofType('worker.started', sub).map((e) => (e.data as { attempt?: number }).attempt),
    ).toEqual([1, 1]);
  });

  it("takes the task's own budget over the config default", async () => {
    fake = new ScriptedAdapter('fake', () => ({ do: 'spend', costUsd: 0.6 }));
    const d = make({ config: { ...CONFIG, budget: { per_task_usd: 100 } } });
    await d.start();
    const id = d.submit({ goal: 'g', acceptanceCriteria: ['ok'], budget: { usd: 0.5 } });
    await expect
      .poll(() => ofType('budget.exceeded', `${id}/1`)[0]?.data, { timeout: 5000 })
      .toMatchObject({ scope: 'task', capUsd: 0.5, spentUsd: 0.6 });
  });

  it("holds every task's Workers and planners once today's cap is spent, and asks for each cap", async () => {
    let turns = 0;
    fake = new ScriptedAdapter('fake', () =>
      ++turns === 1 ? { do: 'spend', costUsd: 2 } : { do: 'reply', text: 'done' },
    );
    let planned = 0;
    const planner: Planner = {
      async plan() {
        planned += 1;
        return {
          subtasks: [{ key: 'a', goal: 'a', acceptanceCriteria: ['ok'] }],
          rationale: 'r',
          planner: { adapter: 'test' },
        };
      },
    };
    const d = make({ config: { ...CONFIG, budget: { per_day_usd: 2 } }, planner });
    await d.start();
    const first = d.submit({ goal: 'g', acceptanceCriteria: ['ok'] });
    await expect
      .poll(() => ofType('budget.exceeded', `${first}/1`)[0]?.data, { timeout: 5000 })
      .toMatchObject({ scope: 'day', capUsd: 2, spentUsd: 2 });
    // A task submitted now is not even planned.
    const second = d.submit({ goal: 'h', acceptanceCriteria: ['ok'] });
    await new Promise((r) => setTimeout(r, 150));
    expect(planned).toBe(1);
    expect(fake.sessions).toHaveLength(1);
    expect(ofType('task.planned', second)).toHaveLength(0);
    // One question for the day's cap, not one per task.
    expect(ofType('budget.exceeded')).toHaveLength(1);
    // Raised: the waiting task is planned and runs.
    d.answer(lastEscalation(`${first}/1`)?.id ?? '', '10');
    await d.settled();
    expect(planned).toBe(2);
    expect(tasks()[`${second}/1`]?.state).toBe('completed');
  });

  it("stops a planner whose usage spends the task's cap, without failing the task", async () => {
    const planner: Planner = {
      async plan() {
        return {
          subtasks: [{ key: 'a', goal: 'a', acceptanceCriteria: ['ok'] }],
          rationale: 'r',
          planner: { adapter: 'test' },
          usage: { inputTokens: 10, outputTokens: 10, costUsd: 3 },
        };
      },
    };
    const d = make({ config: { ...CONFIG, budget: { per_task_usd: 2 } }, planner });
    await d.start();
    const id = d.submit({ goal: 'g', acceptanceCriteria: ['ok'] });
    await expect
      .poll(() => ofType('budget.exceeded')[0]?.data, { timeout: 5000 })
      .toMatchObject({ scope: 'task', key: id, spentUsd: 3 });
    await new Promise((r) => setTimeout(r, 100));
    expect(fake.sessions).toHaveLength(0);
    expect(tasks()[id]?.state).not.toBe('failed');
  });

  it('reports a spent cap to the gate, and runs no session of its own against it (#356)', async () => {
    let turns = 0;
    fake = new ScriptedAdapter('fake', () =>
      ++turns === 1 ? { do: 'spend', costUsd: 2 } : { do: 'reply', text: 'done' },
    );
    const d = make({ config: { ...CONFIG, budget: { per_day_usd: 2 } } });
    await d.start();
    const id = d.submit({ goal: 'g', acceptanceCriteria: ['ok'] });
    expect(d.budgetSpent(id)).toBe(false);
    await expect.poll(() => ofType('budget.exceeded').length, { timeout: 5000 }).toBe(1);
    // Today's cap: spent for this task and any other.
    expect(d.budgetSpent(`${id}/1`)).toBe(true);
    expect(d.budgetSpent('another')).toBe(true);
    let ran = false;
    await expect(
      d.aside(`${id}/1`, 'gate', async () => {
        ran = true;
      }),
    ).rejects.toThrow(/is spent/);
    expect(ran).toBe(false);
  });

  it('checks the caps for the gate from what was appended since the last check (#342)', async () => {
    const seqs = new Set<number>();
    const watched: EventStore = {
      ...store,
      query: (filter) => {
        const r = store.query(filter);
        for (const e of r) seqs.add(e.seq);
        return r;
      },
      replay: (projection, filter) => {
        let state = projection.initial();
        for (const e of store.query(filter)) {
          seqs.add(e.seq);
          state = projection.apply(state, e.envelope);
        }
        return state;
      },
    };
    const d = make({ store: watched, config: { ...CONFIG, budget: { per_day_usd: 100 } } });
    await d.start();
    const id = d.submit({ goal: 'g', acceptanceCriteria: ['ok'] });
    expect(d.budgetSpent(id)).toBe(false);
    const before = store.lastSeq();
    store.append({
      v: 1,
      id: newUlid(),
      ts: new Date().toISOString(),
      source: { kind: 'mini', id: 'mini' },
      taskId: id,
      type: 'agent.usage',
      data: { t: 'usage', source: 'reported', inputTokens: 1, outputTokens: 1, costUsd: 1 },
    });
    seqs.clear();
    expect(d.budgetSpent(id)).toBe(false);
    expect([...seqs].every((s) => s > before)).toBe(true);
    expect(seqs.size).toBeGreaterThan(0);
  });

  it('lets the month cap shape the session profile too (#356)', async () => {
    let first = true;
    fake = new ScriptedAdapter('fake', () => {
      if (first) {
        first = false;
        return { do: 'error', message: 'transient' };
      }
      return { do: 'reply', text: 'done' };
    });
    const d = make({
      config: {
        ...CONFIG,
        tiers: {
          worker: {
            adapter: 'fake',
            model: 'cheap',
            effort: 'medium',
            max_effort: 'high',
            escalate_effort_on_retry: true,
          },
        },
        budget: { api_key_per_month_usd: 200 },
      },
      // Other repos spent $190 of the month's $200.
      monthSpendElsewhere: () => 190,
    });
    await d.start();
    const id = d.submit({ goal: 'g', acceptanceCriteria: ['ok'] });
    await d.settled();
    const reasons = ofType('worker.profile', `${id}/1`).map(
      (e) => e.data as { effort?: string; reasons: { effort: string } },
    );
    expect(reasons.map((r) => r.effort)).toEqual(['medium', 'medium']);
    expect(reasons[1]?.reasons.effort).toMatch(/\$10\.00 of this month's \$200\.00 budget left/);
  });

  it('enforces the month cap across the repos registered with the Conductor', async () => {
    fake = new ScriptedAdapter('fake', () => ({ do: 'spend', costUsd: 1 }));
    const months: string[] = [];
    const d = make({
      config: { ...CONFIG, budget: { api_key_per_month_usd: 200 } },
      monthSpendElsewhere: (month) => {
        months.push(month);
        return 199.5;
      },
    });
    await d.start();
    const id = d.submit({ goal: 'g', acceptanceCriteria: ['ok'] });
    await expect
      .poll(() => ofType('budget.exceeded', `${id}/1`)[0]?.data, { timeout: 5000 })
      .toMatchObject({ scope: 'month', capUsd: 200, spentUsd: 200.5 });
    expect(months[0]).toMatch(/^\d{4}-\d{2}$/);
    expect(lastEscalation(`${id}/1`)?.question).toMatch(/monthly API-key budget/);
  });

  it('retires a question about a day that has passed, and the work goes on', async () => {
    let clock = new Date('2026-11-16T23:59:00.000Z');
    let turns = 0;
    fake = new ScriptedAdapter('fake', () =>
      ++turns === 1 ? { do: 'spend', costUsd: 2 } : { do: 'reply', text: 'done' },
    );
    const d = make({ config: { ...CONFIG, budget: { per_day_usd: 2 } }, now: () => clock });
    await d.start();
    const id = d.submit({ goal: 'g', acceptanceCriteria: ['ok'] });
    await expect.poll(() => ofType('budget.exceeded').length, { timeout: 5000 }).toBe(1);
    clock = new Date('2026-11-17T00:00:30.000Z');
    await expect
      .poll(() => ofType('escalation.resolved', `${id}/1`).length, { timeout: 5000 })
      .toBe(1);
    await d.settled();
    expect(ofType('escalation.resolved', `${id}/1`)[0]?.data).toMatchObject({
      source: 'mini',
      answer: expect.stringMatching(/the day \(2026-11-16\) is over/),
    });
    expect(tasks()[`${id}/1`]?.state).toBe('completed');
  });

  it('tells the user when a task passes a soft threshold, and stops nothing', async () => {
    fake = new ScriptedAdapter('fake', () => ({ do: 'spend', costUsd: 1.5 }));
    const d = make({ config: { ...CONFIG, budget: { ask_thresholds_usd: [2, 1] } } });
    await d.start();
    const id = d.submit({ goal: 'g', acceptanceCriteria: ['ok'] });
    await expect
      .poll(() => ofType('budget.threshold', id).map((e) => e.data), { timeout: 5000 })
      .toEqual([{ scope: 'task', key: id, thresholdUsd: 1, spentUsd: 1.5 }]);
    expect(reasonsOf(`${id}/1`)).toEqual([]);
    expect(ofType('escalation.raised')).toHaveLength(0);
  });

  describe('a model whose cost cannot be known', () => {
    class NoCost extends ScriptedAdapter {
      override capabilities() {
        const c = super.capabilities();
        return { ...c, usage: { ...c.usage, cost: 'none' as const } };
      }
    }
    const nocost = (overrides: Partial<TacetConfig> = {}) => {
      fake = new NoCost('fake', script);
      return make({
        adapters: { fake: { adapter: fake, authRoute: 'api_key' } },
        config: { ...CONFIG, tiers: { worker: { adapter: 'fake', model: 'cheap' } }, ...overrides },
      });
    };

    it('asks once per model before running it, and runs every sub-task on a yes', async () => {
      const d = nocost({ budget: { per_day_usd: 10 } });
      await d.start();
      const a = d.submit({ goal: 'a', acceptanceCriteria: ['ok'] });
      const b = d.submit({ goal: 'b', acceptanceCriteria: ['ok'] });
      await expect.poll(() => ofType('budget.unpriced').length, { timeout: 5000 }).toBe(1);
      expect(ofType('budget.unpriced')[0]?.data).toMatchObject({ model: 'cheap' });
      await new Promise((r) => setTimeout(r, 100));
      expect(fake.sessions).toHaveLength(0);
      const x = ofType('escalation.raised')[0]?.data as { id: string; question: string };
      expect(x.question).toMatch(/run on cheap, whose cost Tacet cannot know/);
      d.answer(x.id, 'yes');
      await d.settled();
      expect(tasks()[`${a}/1`]?.state).toBe('completed');
      expect(tasks()[`${b}/1`]?.state).toBe('completed');
      expect(ofType('escalation.raised')).toHaveLength(1);
    });

    it('fails its sub-tasks on anything but a yes, without asking again', async () => {
      const d = nocost({ budget: { per_day_usd: 10 } });
      await d.start();
      const a = d.submit({ goal: 'a', acceptanceCriteria: ['ok'] });
      await expect.poll(() => ofType('escalation.raised').length, { timeout: 5000 }).toBe(1);
      const asked = ofType('escalation.raised')[0]?.data as { id: string } | undefined;
      d.answer(asked?.id ?? '', 'yes, but only once');
      await d.settled();
      expect(tasks()[`${a}/1`]?.state).toBe('failed');
      expect(fake.sessions).toHaveLength(0);
      const b = d.submit({ goal: 'b', acceptanceCriteria: ['ok'] });
      await d.settled();
      expect(tasks()[`${b}/1`]?.state).toBe('failed');
      expect(ofType('escalation.raised')).toHaveLength(1);
    });

    it('asks again, and runs on a yes, after a refusal is forgotten (#361)', async () => {
      const lockPath = join(dir, 'mini.lock');
      const d1 = nocost({ budget: { per_day_usd: 10 } });
      await d1.start();
      const a = d1.submit({ goal: 'a', acceptanceCriteria: ['ok'] });
      await expect.poll(() => ofType('escalation.raised').length, { timeout: 5000 }).toBe(1);
      d1.answer(lastEscalation(`${a}/1`)?.id ?? '', 'no');
      await d1.settled();
      expect(tasks()[`${a}/1`]?.state).toBe('failed');
      // Not while a run holds the lock.
      expect(() => forgetUnpriced('cheap', { store, lockPath })).toThrow('already running');
      await d1.stop();

      const before = store.count();
      expect(forgetUnpriced('cheap', { store, lockPath })).toEqual({ forgotten: 'refused' });
      expect(miniLockHolder(lockPath)).toBeUndefined();
      // One event, and the ledger's fold of it is the only state: no record is left.
      expect(store.count()).toBe(before + 1);
      const withdrawal = ofType('budget.unpriced').at(-1);
      expect(withdrawal?.data).toEqual({ model: 'cheap', withdrawn: true });
      expect(withdrawal?.taskId).toBeUndefined();
      expect(store.replay(costLedgerProjection(BUILTIN_PRICES)).unpriced).toEqual({});
      // Nothing more to forget.
      expect(() => forgetUnpriced('cheap', { store, lockPath })).toThrow(
        'no answer about cheap is recorded',
      );

      const d2 = nocost({ budget: { per_day_usd: 10 } });
      await d2.start();
      const b = d2.submit({ goal: 'b', acceptanceCriteria: ['ok'] });
      await expect.poll(() => ofType('escalation.raised').length, { timeout: 5000 }).toBe(2);
      expect(lastEscalation(`${b}/1`)?.question).toMatch(
        /run on cheap, whose cost Tacet cannot know/,
      );
      d2.answer(lastEscalation(`${b}/1`)?.id ?? '', 'yes');
      await d2.settled();
      expect(tasks()[`${b}/1`]?.state).toBe('completed');
      expect(tasks()[`${a}/1`]?.state).toBe('failed');
      await d2.stop();
      // An allowance can be forgotten too.
      expect(forgetUnpriced('cheap', { store, lockPath })).toEqual({ forgotten: 'allowed' });
    });

    it('refuses to forget while the question about the model is open (#361)', async () => {
      const lockPath = join(dir, 'mini.lock');
      const d = nocost({ budget: { per_day_usd: 10 } });
      await d.start();
      d.submit({ goal: 'a', acceptanceCriteria: ['ok'] });
      await expect.poll(() => ofType('escalation.raised').length, { timeout: 5000 }).toBe(1);
      await d.stop();
      const before = store.count();
      expect(() => forgetUnpriced('cheap', { store, lockPath })).toThrow(
        /a question about cheap is open \(escalation \w+\): answer it/,
      );
      expect(() => forgetUnpriced('other', { store, lockPath })).toThrow(
        'no answer about other is recorded',
      );
      expect(store.count()).toBe(before);
      expect(miniLockHolder(lockPath)).toBeUndefined();
      // Answered while no run was live: the next run records the answer, so it cannot be
      // forgotten before then.
      const x = ofType('escalation.raised').at(-1)?.data as { id: string; taskId: string };
      store.append({
        v: 1,
        id: newUlid(),
        ts: new Date().toISOString(),
        source: { kind: 'mini', id: 'test' },
        taskId: x.taskId,
        type: 'escalation.resolved',
        data: { escalationId: x.id, answer: 'no', source: 'user' },
      } as EventEnvelope);
      const answered = store.count();
      expect(() => forgetUnpriced('cheap', { store, lockPath })).toThrow(
        /cheap was answered \(escalation \w+\) and the answer is recorded when a run next starts/,
      );
      expect(store.count()).toBe(answered);
    });

    it('asks again on a waiting task when the task it asked on was canceled', async () => {
      const d = nocost({ budget: { per_day_usd: 10 } });
      await d.start();
      const a = d.submit({ goal: 'a', acceptanceCriteria: ['ok'] });
      await expect.poll(() => ofType('budget.unpriced').length, { timeout: 5000 }).toBe(1);
      await d.cancel(a);
      const b = d.submit({ goal: 'b', acceptanceCriteria: ['ok'] });
      await expect.poll(() => ofType('budget.unpriced').length, { timeout: 5000 }).toBe(2);
      expect(ofType('budget.unpriced').map((e) => e.taskId)).toEqual([`${a}/1`, `${b}/1`]);
      // The first question is retired, so it is not left open on a canceled task.
      // The cancel withdrew it (#362), which neither allows nor refuses the model; it is asked
      // again on b.
      expect(ofType('escalation.resolved', `${a}/1`)[0]?.data).toMatchObject({
        source: 'canceled',
      });
      expect(
        ofType('budget.unpriced').filter(
          (e) => (e.data as { allowed?: boolean }).allowed !== undefined,
        ),
      ).toEqual([]);
      d.answer(lastEscalation(`${b}/1`)?.id ?? '', 'yes');
      await d.settled();
      expect(tasks()[`${b}/1`]?.state).toBe('completed');
    });

    it("asks about the planner's model before planning, and fails the task on a no", async () => {
      let planned = 0;
      const planner: Planner = {
        async plan() {
          planned += 1;
          return { subtasks: [{ key: 'a', goal: 'a', acceptanceCriteria: ['ok'] }] };
        },
      };
      fake = new NoCost('fake', script);
      const d = make({
        adapters: { fake: { adapter: fake, authRoute: 'api_key' } },
        config: {
          ...CONFIG,
          tiers: { worker: { adapter: 'fake', model: 'cheap' } },
          budget: { per_day_usd: 10 },
        },
        planner,
        plannerTier: { adapter: 'fake', model: 'thinker' },
      });
      await d.start();
      const a = d.submit({ goal: 'a', acceptanceCriteria: ['ok'] });
      await expect
        .poll(() => ofType('budget.unpriced', a)[0]?.data, { timeout: 5000 })
        .toMatchObject({ model: 'thinker' });
      await new Promise((r) => setTimeout(r, 100));
      expect(planned).toBe(0);
      d.answer(lastEscalation(a)?.id ?? '', 'yes');
      // Planned; then its Worker's model is asked about in turn.
      await expect
        .poll(() => ofType('budget.unpriced', `${a}/1`)[0]?.data, { timeout: 5000 })
        .toMatchObject({ model: 'cheap' });
      expect(planned).toBe(1);
      d.answer(lastEscalation(`${a}/1`)?.id ?? '', 'yes');
      await d.settled();
      expect(tasks()[`${a}/1`]?.state).toBe('completed');

      // A no for the planner's model: a task is never planned on it.
      store.append({
        v: 1,
        id: '01JZZZZZZZZZZZZZZZZZZZZZZZ',
        ts: new Date().toISOString(),
        source: { kind: 'mini', id: 'test' },
        type: 'budget.unpriced',
        data: { model: 'thinker', allowed: false },
      });
      const b = d.submit({ goal: 'b', acceptanceCriteria: ['ok'] });
      await d.settled();
      expect(tasks()[b]?.state).toBe('failed');
      expect(planned).toBe(1);
    });

    it("asks about the reviewer's model and the gate's reasoning before a sub-task runs", async () => {
      fake = new NoCost('fake', script);
      const reviewer: Reviewer = {
        async review() {
          return { status: 'passed', adapter: 'fake', model: 'judge', findings: [] };
        },
      };
      const d = make({
        adapters: { fake: { adapter: fake, authRoute: 'api_key' } },
        config: {
          ...CONFIG,
          tiers: {
            worker: { adapter: 'fake', model: 'cheap' },
            review: { adapter: 'fake', model: 'judge', cross_vendor: false },
          },
          review: { enabled: true },
          budget: { per_day_usd: 10 },
        },
        reviewer,
        reasonerTier: { adapter: 'fake', model: 'gatekeeper' },
      });
      await d.start();
      const a = d.submit({ goal: 'a', acceptanceCriteria: ['ok'] });
      await expect.poll(() => ofType('budget.unpriced').length, { timeout: 5000 }).toBe(3);
      expect(ofType('budget.unpriced').map((e) => (e.data as { model: string }).model)).toEqual([
        'cheap',
        'gatekeeper',
        'judge',
      ]);
      await new Promise((r) => setTimeout(r, 100));
      expect(fake.sessions).toHaveLength(0);
      for (const e of ofType('escalation.raised', `${a}/1`)) {
        d.answer((e.data as { id: string }).id, 'yes');
      }
      await expect.poll(() => fake.sessions.length, { timeout: 5000 }).toBeGreaterThan(0);
    });

    it('asks by the price in force today: a model billed as another is not asked about (#363)', async () => {
      fake = new NoCost('fake', script);
      const d = make({
        adapters: { fake: { adapter: fake, authRoute: 'api_key' } },
        config: {
          ...CONFIG,
          tiers: { worker: { adapter: 'fake', model: 'gemini-2.5-pro' } },
          budget: { per_day_usd: 10 },
        },
        // Past 2.5 Pro's own price: it is billed as 3.8 Flash, whose price is known.
        now: () => new Date('2026-12-05T12:00:00.000Z'),
      });
      await d.start();
      const a = d.submit({ goal: 'a', acceptanceCriteria: ['ok'] });
      await d.settled();
      expect(tasks()[`${a}/1`]?.state).toBe('completed');
      expect(ofType('budget.unpriced')).toHaveLength(0);
    });

    it('runs without asking when no cap applies, or a price is configured', async () => {
      const d = nocost({
        pricing: { cheap: { input_per_mtok: 1, output_per_mtok: 1 } },
        budget: { per_day_usd: 10 },
      });
      await d.start();
      const a = d.submit({ goal: 'a', acceptanceCriteria: ['ok'] });
      await d.settled();
      expect(tasks()[`${a}/1`]?.state).toBe('completed');
      expect(ofType('budget.unpriced')).toHaveLength(0);
    });
  });

  it('asks on a task not yet planned when the task the day cap asked on was canceled', async () => {
    let turns = 0;
    fake = new ScriptedAdapter('fake', () =>
      ++turns === 1 ? { do: 'spend', costUsd: 2 } : { do: 'reply', text: 'done' },
    );
    const d = make({ config: { ...CONFIG, budget: { per_day_usd: 2 } } });
    await d.start();
    const a = d.submit({ goal: 'a', acceptanceCriteria: ['ok'] });
    await expect.poll(() => ofType('budget.exceeded').length, { timeout: 5000 }).toBe(1);
    await d.cancel(a);
    const b = d.submit({ goal: 'b', acceptanceCriteria: ['ok'] });
    // b is held before planning, and the question is asked again, on b itself.
    await expect.poll(() => ofType('budget.exceeded').length, { timeout: 5000 }).toBe(2);
    expect(ofType('budget.exceeded')[1]?.taskId).toBe(b);
    expect(ofType('task.planned', b)).toHaveLength(0);
    // The cancel withdrew it (#362), which raises nothing; it is asked again on b.
    expect(ofType('escalation.resolved', `${a}/1`)[0]?.data).toMatchObject({ source: 'canceled' });
    expect(ofType('budget.raised')).toEqual([]);
    d.answer(lastEscalation(b)?.id ?? '', '10');
    await d.settled();
    expect(tasks()[`${b}/1`]?.state).toBe('completed');
  });

  it('keeps holding the work across a restart while a cap is spent, without asking twice', async () => {
    let turns = 0;
    const steps = (): Script =>
      ++turns === 1 ? { do: 'spend', costUsd: 2 } : { do: 'reply', text: 'done' };
    fake = new ScriptedAdapter('fake', steps);
    const first = make({ config: { ...CONFIG, budget: { per_task_usd: 1 } } });
    await first.start();
    const id = first.submit({ goal: 'g', acceptanceCriteria: ['ok'] });
    await expect.poll(() => reasonsOf(`${id}/1`), { timeout: 5000 }).toEqual(['budget']);
    await first.stop();
    fake = new ScriptedAdapter('fake', steps);
    const second = make({ config: { ...CONFIG, budget: { per_task_usd: 1 } } });
    await second.start();
    await new Promise((r) => setTimeout(r, 150));
    expect(fake.sessions).toHaveLength(0);
    expect(ofType('escalation.raised')).toHaveLength(1);
    second.answer(lastEscalation(`${id}/1`)?.id ?? '', '5');
    await second.settled();
    expect(tasks()[`${id}/1`]?.state).toBe('completed');
  });

  it("charges the reviewer's usage, and starts no more work once it spends the cap", async () => {
    const reviewer: Reviewer = {
      async review() {
        return {
          status: 'passed',
          adapter: 'other',
          findings: [],
          usage: { inputTokens: 1, outputTokens: 1, costUsd: 5 },
        };
      },
    };
    const planner: Planner = {
      async plan() {
        return {
          subtasks: [
            { key: 'a', goal: 'a', acceptanceCriteria: ['ok'] },
            { key: 'b', goal: 'b', acceptanceCriteria: ['ok'], dependsOn: ['a'] },
          ],
        };
      },
    };
    const integrator: Integrator = {
      integrate: async (subtaskId) => ({
        commit: 'c'.repeat(40),
        ref: `refs/heads/tacet/${subtaskId}`,
      }),
      combine: async () => undefined,
      publish: async (taskId) => `refs/heads/tacet/result/${taskId}`,
    };
    const d = make({
      config: {
        ...CONFIG,
        tiers: {
          worker: { adapter: 'fake', model: 'cheap' },
          review: { adapter: 'other', model: 'x', cross_vendor: false },
        },
        review: { enabled: true },
        budget: { per_task_usd: 2 },
      },
      planner,
      reviewer,
      integrator,
    });
    await d.start();
    const id = d.submit({ goal: 'g', acceptanceCriteria: ['ok'] });
    await expect
      .poll(() => ofType('budget.exceeded')[0]?.data, { timeout: 5000 })
      .toMatchObject({ scope: 'task', key: id, spentUsd: 5 });
    await new Promise((r) => setTimeout(r, 150));
    expect(ofType('worker.started', `${id}/2`)).toHaveLength(0);
  });

  it("charges a planner's spend when its plan is dropped or fails", async () => {
    const spent = { inputTokens: 7, outputTokens: 3, costUsd: 0.25 };
    let calls = 0;
    const planner: Planner = {
      plan: (_task, opts) =>
        new Promise((_resolve, reject) => {
          calls += 1;
          if (calls === 1) {
            reject(new PlanFailed('planner reply invalid: no JSON', spent));
            return;
          }
          opts?.signal?.addEventListener('abort', () => reject(new PlanFailed('aborted', spent)));
        }),
    };
    const d = make({ planner });
    await d.start();
    const failed = d.submit({ goal: 'a', acceptanceCriteria: ['ok'] });
    await expect.poll(() => tasks()[failed]?.state, { timeout: 5000 }).toBe('failed');
    expect(ofType('agent.usage', failed).map((e) => e.data)).toEqual([
      { t: 'usage', source: 'reported', ...spent },
    ]);
    const dropped = d.submit({ goal: 'b', acceptanceCriteria: ['ok'] });
    await expect.poll(() => calls, { timeout: 5000 }).toBe(2);
    await d.cancel(dropped);
    await expect
      .poll(() => ofType('agent.usage', dropped).map((e) => e.data), { timeout: 5000 })
      .toEqual([{ t: 'usage', source: 'reported', ...spent }]);
  });

  describe('a cap spent while a session starts', () => {
    /** Spends the month cap (from elsewhere) while a session starts, when `armed`. */
    class SpendsOnStart extends ScriptedAdapter {
      armed = false;
      onStart: () => void = () => {};
      override async start(opts: SessionOptions) {
        const h = await super.start(opts);
        if (this.armed) this.onStart();
        return h;
      }
    }

    it('ends a fresh session before its first message and gives its vendor state back', async () => {
      let elsewhere = 0;
      const a = new SpendsOnStart('fake', script);
      a.armed = true;
      a.onStart = () => {
        elsewhere = 1000;
      };
      fake = a;
      const d = make({
        config: { ...CONFIG, budget: { api_key_per_month_usd: 200 } },
        monthSpendElsewhere: () => elsewhere,
      });
      await d.start();
      const id = d.submit({ goal: 'g', acceptanceCriteria: ['ok'] });
      await expect.poll(() => reasonsOf(`${id}/1`), { timeout: 5000 }).toEqual(['budget']);
      await expect.poll(() => a.discarded.length, { timeout: 5000 }).toBe(1);
      expect(a.sessions[0]?.inputs ?? []).toHaveLength(0);
      expect(ofType('budget.exceeded', `${id}/1`)).toHaveLength(1);
    });

    it('keeps the conversation a resumed session carries, for the run after a raise', async () => {
      let elsewhere = 0;
      let turns = 0;
      const a = new SpendsOnStart('fake', () =>
        ++turns === 1 ? { do: 'spend', costUsd: 2 } : { do: 'reply', text: 'done' },
      );
      a.onStart = () => {
        elsewhere = 1000;
      };
      fake = a;
      const d = make({
        config: { ...CONFIG, budget: { per_task_usd: 1, api_key_per_month_usd: 200 } },
        monthSpendElsewhere: () => elsewhere,
      });
      await d.start();
      const id = d.submit({ goal: 'g', acceptanceCriteria: ['ok'] });
      const sub = `${id}/1`;
      await expect.poll(() => reasonsOf(sub), { timeout: 5000 }).toEqual(['budget']);
      const vendor = a.sessions[0]?.handle.vendorSessionId;
      // The task cap is raised, and the month cap is spent while the resumed session starts.
      a.armed = true;
      d.answer(lastEscalation(sub)?.id ?? '', '5');
      await expect.poll(() => reasonsOf(sub), { timeout: 5000 }).toEqual(['budget', 'budget']);
      expect(a.sessions[1]?.opts.resume?.vendorSessionId).toBe(vendor);
      await new Promise((r) => setTimeout(r, 100));
      expect(a.discarded).toEqual([]);
      // Raised again: the next run resumes the same conversation.
      a.armed = false;
      elsewhere = 0;
      await expect
        .poll(() => ofType('budget.exceeded', sub).length, { timeout: 5000 })
        .toBeGreaterThan(1);
      d.answer(lastEscalation(sub)?.id ?? '', '5000');
      await d.settled();
      expect(a.sessions.at(-1)?.opts.resume?.vendorSessionId).toBe(vendor);
      expect(tasks()[sub]?.state).toBe('completed');
    });
  });

  it('leaves a task waiting when a stale day question is retired but another question is open', async () => {
    let clock = new Date('2026-11-16T23:59:00.000Z');
    let turns = 0;
    fake = new ScriptedAdapter('fake', () =>
      ++turns === 1 ? { do: 'spend', costUsd: 2 } : { do: 'reply', text: 'done' },
    );
    const d = make({ config: { ...CONFIG, budget: { per_day_usd: 2 } }, now: () => clock });
    await d.start();
    const id = d.submit({ goal: 'g', acceptanceCriteria: ['ok'] });
    const sub = `${id}/1`;
    await expect.poll(() => ofType('budget.exceeded').length, { timeout: 5000 }).toBe(1);
    // Another question, open on the same sub-task.
    store.append({
      v: 1,
      id: '01JZZZZZZZZZZZZZZZZZZZZZZY',
      ts: clock.toISOString(),
      source: { kind: 'mini', id: 'test' },
      type: 'escalation.raised',
      taskId: sub,
      data: {
        id: 'other-question',
        taskId: sub,
        question: 'which way?',
        urgency: 'normal',
        createdAt: clock.toISOString(),
      },
    });
    clock = new Date('2026-11-17T00:00:30.000Z');
    await expect.poll(() => ofType('escalation.resolved', sub).length, { timeout: 5000 }).toBe(1);
    await new Promise((r) => setTimeout(r, 100));
    expect(tasks()[sub]?.state).toBe('input_required');
    expect(fake.sessions).toHaveLength(1);
  });

  it('reads only a bare dollar amount, and only a plain yes', () => {
    expect(parseUsd('5')).toBe(5);
    expect(parseUsd(' $12.50 ')).toBe(12.5);
    expect(parseUsd('7.25 USD')).toBe(7.25);
    for (const no of [
      "don't raise past 5",
      '.5',
      'no, keep it at 2 tasks',
      '1,000',
      '$1k',
      'raise by 10',
      'no',
      undefined,
    ]) {
      expect(parseUsd(no), String(no)).toBeUndefined();
    }
    for (const yes of ['yes', 'Y', 'ok.', 'run it', 'go ahead!'])
      expect(isYes(yes), yes).toBe(true);
    for (const no of ['no', 'yes, but only once', 'not yes', '', undefined]) {
      expect(isYes(no), String(no)).toBe(false);
    }
  });
});
